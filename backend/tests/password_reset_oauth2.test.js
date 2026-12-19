/**
 * Комплексный тест восстановления пароля по email и системной почты OAuth2 (SMTP XOAUTH2).
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const db = require('../db');
const { JWT_SECRET, authenticateToken, invalidateUserCache } = require('../middleware/auth');
const { encrypt } = require('../utils/crypto');
const systemMailer = require('../utils/system_mailer');
const authRouter = require('../routes/auth');
const systemMailRouter = require('../routes/system_mail');

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function run() {
  const prevEnv = {
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
    PASSWORD_RESET_TTL_MINUTES: process.env.PASSWORD_RESET_TTL_MINUTES,
    SYSTEM_MAIL_PROVIDER: process.env.SYSTEM_MAIL_PROVIDER,
    SYSTEM_MAIL_USER: process.env.SYSTEM_MAIL_USER,
    SYSTEM_MAIL_FROM: process.env.SYSTEM_MAIL_FROM,
    SYSTEM_MAIL_SMTP_HOST: process.env.SYSTEM_MAIL_SMTP_HOST,
    SYSTEM_MAIL_SMTP_PORT: process.env.SYSTEM_MAIL_SMTP_PORT,
    SYSTEM_MAIL_SMTP_SECURE: process.env.SYSTEM_MAIL_SMTP_SECURE,
    SYSTEM_MAIL_OAUTH_CLIENT_ID: process.env.SYSTEM_MAIL_OAUTH_CLIENT_ID,
    SYSTEM_MAIL_OAUTH_CLIENT_SECRET: process.env.SYSTEM_MAIL_OAUTH_CLIENT_SECRET,
    SYSTEM_MAIL_OAUTH_REFRESH_TOKEN: process.env.SYSTEM_MAIL_OAUTH_REFRESH_TOKEN,
    SYSTEM_MAIL_OAUTH_TENANT_ID: process.env.SYSTEM_MAIL_OAUTH_TENANT_ID,
    SYSTEM_MAIL_OAUTH_AUTH_URL: process.env.SYSTEM_MAIL_OAUTH_AUTH_URL,
    SYSTEM_MAIL_OAUTH_TOKEN_URL: process.env.SYSTEM_MAIL_OAUTH_TOKEN_URL,
    SYSTEM_MAIL_OAUTH_SCOPE: process.env.SYSTEM_MAIL_OAUTH_SCOPE
  };

  let testSrv = null;
  let adminUserId = null;
  let regularUserId = null;
  let savedSettingRow = null;

  try {
    await db.initDb();

    // Сохраняем текущую системную настройку refresh_token (если была), чтобы восстановить после теста
    const existingSetting = await db.query(
      'SELECT key, value_enc, meta, updated_by, updated_at FROM system_settings WHERE key = $1',
      [systemMailer.SETTINGS_REFRESH_TOKEN_KEY]
    );
    if (existingSetting.rows.length > 0) {
      savedSettingRow = existingSetting.rows[0];
    }
    await db.query('DELETE FROM system_settings WHERE key = $1', [systemMailer.SETTINGS_REFRESH_TOKEN_KEY]);

    // Подготовка тестового Express-приложения
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    app.use('/api/admin/system-mail', systemMailRouter);
    app.get('/api/test/protected', authenticateToken, (req, res) => {
      res.json({ ok: true, id: req.user.id, tv: req.user.token_version });
    });

    testSrv = await startServer(app);

    // 1. Создаём тестовых пользователей (админ и обычный сотрудник с включённой 2FA)
    const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const adminEmail = `reset_admin_${uniqueSuffix}@example.test`;
    const userEmail = `reset_user_${uniqueSuffix}@example.test`;
    const initialPassHash = await bcrypt.hash('OldPassword!123', 10);
    const encTotpSecret = encrypt('JBSWY3DPEHPK3PXP');

    const rolesRes = await db.query("SELECT id, code FROM roles WHERE code IN ('admin', 'employee')");
    const adminRoleId = rolesRes.rows.find(r => r.code === 'admin')?.id || null;
    const empRoleId = rolesRes.rows.find(r => r.code === 'employee')?.id || null;

    const admIns = await db.query(
      `INSERT INTO users (email, password_hash, full_name, role, role_id, totp_enabled, totp_secret_enc, token_version)
       VALUES ($1, $2, $3, 'ADMIN', $4, TRUE, $5, 1) RETURNING id`,
      [adminEmail, initialPassHash, 'Тестовый Админ', adminRoleId, encTotpSecret]
    );
    adminUserId = admIns.rows[0].id;

    const usrIns = await db.query(
      `INSERT INTO users (email, password_hash, full_name, role, role_id, totp_enabled, totp_secret_enc, token_version)
       VALUES ($1, $2, $3, 'USER', $4, TRUE, $5, 1) RETURNING id`,
      [userEmail, initialPassHash, 'Иван <Сотрудник>', empRoleId, encTotpSecret]
    );
    regularUserId = usrIns.rows[0].id;

    const adminJwt = jwt.sign(
      { id: adminUserId, email: adminEmail, role: 'ADMIN', role_code: 'admin', tv: 1 },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const userJwt = jwt.sign(
      { id: regularUserId, email: userEmail, role: 'USER', role_code: 'employee', tv: 1 },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    // 2. Unit-тесты пресетов провайдеров и URL авторизации
    process.env.APP_PUBLIC_URL = testSrv.baseUrl;
    process.env.PASSWORD_RESET_TTL_MINUTES = '30';
    process.env.SYSTEM_MAIL_PROVIDER = 'yandex';
    process.env.SYSTEM_MAIL_USER = 'noreply@company.test';
    process.env.SYSTEM_MAIL_FROM = 'DocFlow <noreply@company.test>';
    process.env.SYSTEM_MAIL_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.SYSTEM_MAIL_OAUTH_CLIENT_SECRET = 'test-client-secret';
    process.env.SYSTEM_MAIL_OAUTH_REFRESH_TOKEN = '';
    systemMailer.resetCacheForTests();

    const yandexCfg = systemMailer.getSystemMailConfig();
    assert.equal(yandexCfg.smtpHost, 'smtp.yandex.ru');
    assert.equal(yandexCfg.smtpPort, 465);
    assert.equal(yandexCfg.smtpSecure, true);
    assert.equal(yandexCfg.scope, 'mail:smtp');
    const yandexAuthUrl = new URL(systemMailer.buildOAuth2AuthorizeUrl(yandexCfg, `${testSrv.baseUrl}/cb`, 'st1'));
    assert.equal(yandexAuthUrl.searchParams.get('force_confirm'), 'yes');

    process.env.SYSTEM_MAIL_PROVIDER = 'google';
    const googleCfg = systemMailer.getSystemMailConfig();
    assert.equal(googleCfg.smtpHost, 'smtp.gmail.com');
    const googleAuthUrl = new URL(systemMailer.buildOAuth2AuthorizeUrl(googleCfg, `${testSrv.baseUrl}/cb`, 'st2'));
    assert.equal(googleAuthUrl.searchParams.get('access_type'), 'offline');
    assert.equal(googleAuthUrl.searchParams.get('prompt'), 'consent');

    process.env.SYSTEM_MAIL_PROVIDER = 'microsoft';
    process.env.SYSTEM_MAIL_OAUTH_TENANT_ID = 'tenant-123';
    const msCfg = systemMailer.getSystemMailConfig();
    assert.equal(msCfg.smtpHost, 'smtp.office365.com');
    assert.equal(msCfg.smtpPort, 587);
    assert.equal(msCfg.smtpSecure, false);
    assert.ok(msCfg.tokenUrl.includes('/tenant-123/'));

    process.env.SYSTEM_MAIL_PROVIDER = 'yandex';
    delete process.env.SYSTEM_MAIL_OAUTH_TENANT_ID;
    systemMailer.resetCacheForTests();

    // 3. Проверка статуса до подключения refresh_token
    const stDisabled = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/status`).then(r => r.json());
    assert.equal(stDisabled.enabled, false, 'До появления refresh_token password-reset должен быть отключён');

    const reqDisabled = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail })
    });
    assert.equal(reqDisabled.status, 503);

    // 4. Мокируем HTTP-обмен OAuth2 и SMTP транспорт
    let tokenCalls = [];
    let currentIssuedAccessToken = 'access-token-1';
    let rotateRefreshTo = null;

    systemMailer.setFetchForTests(async (url, opts) => {
      const params = new URLSearchParams(opts.body);
      const grantType = params.get('grant_type');
      tokenCalls.push({ url, grantType, code: params.get('code'), refresh_token: params.get('refresh_token') });

      if (grantType === 'authorization_code') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: 'access-from-code',
            refresh_token: 'refresh-token-db-1',
            expires_in: 3600
          })
        };
      }
      if (grantType === 'refresh_token') {
        const payload = {
          access_token: currentIssuedAccessToken,
          expires_in: 3600
        };
        if (rotateRefreshTo) {
          payload.refresh_token = rotateRefreshTo;
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload)
        };
      }
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: 'unsupported_grant_type' }) };
    });

    const sentEmails = [];
    let failFirstSmtpAuth = false;
    systemMailer.setTransportFactoryForTests((cfg, accessToken) => ({
      sendMail: async (mailOptions) => {
        if (failFirstSmtpAuth) {
          failFirstSmtpAuth = false;
          const authErr = new Error('535 5.7.8 Authentication failed');
          authErr.code = 'EAUTH';
          authErr.responseCode = 535;
          throw authErr;
        }
        sentEmails.push({ cfg, accessToken, mailOptions });
        return { messageId: `<msg-${sentEmails.length}@docflow.test>` };
      }
    }));

    // 5. Проверка RBAC на /api/admin/system-mail/*
    const rbacUserRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/status`, {
      headers: { Authorization: `Bearer ${userJwt}` }
    });
    assert.equal(rbacUserRes.status, 403, 'Обычный пользователь не должен иметь доступа к настройкам системной почты');

    const adminStatusBefore = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/status`, {
      headers: { Authorization: `Bearer ${adminJwt}` }
    }).then(r => r.json());
    assert.equal(adminStatusBefore.configured, false);
    assert.equal(adminStatusBefore.canStartOAuth, true);
    assert.ok(adminStatusBefore.missingFields.includes('SYSTEM_MAIL_OAUTH_REFRESH_TOKEN'));
    assert.equal(adminStatusBefore.clientSecret, undefined, 'Секрет не должен попадать в ответ API');

    // 6. Запуск OAuth2-помощника и проверка CSRF state на callback
    const oauthStartRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/oauth/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}` }
    });
    assert.equal(oauthStartRes.status, 200);
    const oauthStartData = await oauthStartRes.json();
    const parsedAuthUrl = new URL(oauthStartData.authorizeUrl);
    const state = parsedAuthUrl.searchParams.get('state');
    assert.ok(state && state.length >= 20);

    // Проверка поддельного state
    const badCbRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/oauth/callback?code=abc&state=forged_state`, {
      headers: { Cookie: `docflow_token=${adminJwt}` },
      redirect: 'manual'
    });
    assert.equal(badCbRes.status, 302);
    assert.ok(badCbRes.headers.get('location').includes('mail_oauth_error='));

    // Валидный callback сохраняет зашифрованный refresh_token в system_settings
    const goodCbRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/oauth/callback?code=valid_code_123&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `docflow_token=${adminJwt}` },
      redirect: 'manual'
    });
    assert.equal(goodCbRes.status, 302);
    assert.ok(goodCbRes.headers.get('location').includes('mail_oauth=success'));

    const dbSettingCheck = await db.query(
      'SELECT value_enc, meta FROM system_settings WHERE key = $1',
      [systemMailer.SETTINGS_REFRESH_TOKEN_KEY]
    );
    assert.equal(dbSettingCheck.rows.length, 1);
    assert.notEqual(dbSettingCheck.rows[0].value_enc, 'refresh-token-db-1', 'Refresh token в БД должен быть зашифрован');
    assert.equal(dbSettingCheck.rows[0].value_enc.split(':').length, 3);

    const adminStatusAfter = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/status`, {
      headers: { Authorization: `Bearer ${adminJwt}` }
    }).then(r => r.json());
    assert.equal(adminStatusAfter.configured, true);
    assert.equal(adminStatusAfter.refreshTokenSource, 'database');

    // 7. Проверка тестовой отправки и повторной попытки при EAUTH + ротации refresh_token
    failFirstSmtpAuth = true;
    currentIssuedAccessToken = 'access-token-initial';
    // При forceRefresh выдадим обновлённый access_token и ротацию refresh_token
    const origFetch = tokenCalls;
    let refreshCount = 0;
    systemMailer.setFetchForTests(async (url, opts) => {
      const params = new URLSearchParams(opts.body);
      const grantType = params.get('grant_type');
      origFetch.push({ url, grantType, refresh_token: params.get('refresh_token') });
      refreshCount++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: `access-token-refreshed-${refreshCount}`,
          refresh_token: refreshCount >= 2 ? 'refresh-token-rotated-2' : undefined,
          expires_in: 3600
        })
      };
    });

    const testMailRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ to: adminEmail })
    });
    assert.equal(testMailRes.status, 200);
    const testMailData = await testMailRes.json();
    assert.equal(testMailData.success, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].accessToken, 'access-token-refreshed-2', 'После EAUTH должен использоваться принудительно обновлённый accessToken');

    const resolvedRotated = await systemMailer.resolveRefreshToken(systemMailer.getSystemMailConfig());
    assert.equal(resolvedRotated.token, 'refresh-token-rotated-2', 'Ротированный refresh_token должен сохраняться в БД');

    // 8. Полный цикл восстановления пароля пользователя с сохранением 2FA
    const stEnabled = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/status`).then(r => r.json());
    assert.equal(stEnabled.enabled, true);

    // Несуществующий email -> нейтральный 200, письмо не уходит
    const unknownResetRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'no-such-user@example.test' })
    });
    assert.equal(unknownResetRes.status, 200);
    assert.equal(sentEmails.length, 1);

    // Защита от Host Header Poisoning в production при пустом APP_PUBLIC_URL
    {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevAppUrl = process.env.APP_PUBLIC_URL;
      const prevCors = process.env.CORS_ALLOWED_ORIGINS;
      process.env.NODE_ENV = 'production';
      process.env.APP_PUBLIC_URL = '';
      process.env.CORS_ALLOWED_ORIGINS = 'https://docflow.trusted.test';
      const fakeReq = { protocol: 'https', secure: true, get: () => 'evil.attacker.test' };
      const safeOrigin = systemMailer.getPublicAppOrigin(fakeReq);
      assert.equal(safeOrigin, 'https://docflow.trusted.test', 'Поддельный Host-заголовок в production должен игнорироваться');
      process.env.NODE_ENV = prevNodeEnv;
      process.env.APP_PUBLIC_URL = prevAppUrl;
      if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
      else process.env.CORS_ALLOWED_ORIGINS = prevCors;
    }

    // При сбое SMTP возвращается тот же нейтральный 200 (без user enumeration), а токен помечается использованным
    {
      const savedFactory = systemMailer.setTransportFactoryForTests;
      savedFactory(() => ({
        sendMail: async () => {
          throw new Error('Temporary SMTP failure');
        }
      }));
      const failSmtpRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userEmail })
      });
      assert.equal(failSmtpRes.status, 200, 'При сбое SMTP должен возвращаться нейтральный 200 без утечки существования email');
      const activeAfterFail = await db.query(
        'SELECT id FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL',
        [regularUserId]
      );
      assert.equal(activeAfterFail.rows.length, 0, 'Неотправленный токен должен быть отозван');

      // Восстанавливаем мок транспорта
      systemMailer.setTransportFactoryForTests((cfg, accessToken) => ({
        sendMail: async (mailOptions) => {
          sentEmails.push({ cfg, accessToken, mailOptions });
          return { messageId: `<msg-${sentEmails.length}@docflow.test>` };
        }
      }));
    }

    // Реальный email -> письмо уходит, токен захеширован в БД
    const resetReq1 = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail })
    });
    assert.equal(resetReq1.status, 200);
    assert.equal(sentEmails.length, 2);

    const resetEmailHtml = sentEmails[1].mailOptions.html;
    assert.ok(!resetEmailHtml.includes('Иван <Сотрудник>'), 'Имя в HTML письма должно быть экранировано');
    assert.ok(resetEmailHtml.includes('Иван &lt;Сотрудник&gt;'));

    const match1 = sentEmails[1].mailOptions.text.match(/\?reset_token=([A-Za-z0-9_-]+)/);
    assert.ok(match1 && match1[1], 'В письме должна присутствовать ссылка ?reset_token=...');
    const rawToken1 = decodeURIComponent(match1[1]);

    const tokRows1 = await db.query('SELECT token_hash, used_at FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL', [regularUserId]);
    assert.equal(tokRows1.rows.length, 1);
    assert.notEqual(tokRows1.rows[0].token_hash, rawToken1, 'Сырой токен не должен храниться в БД');

    // Повторный запрос отзывает первый токен
    const resetReq2 = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail })
    });
    assert.equal(resetReq2.status, 200);
    assert.equal(sentEmails.length, 3);
    const match2 = sentEmails[2].mailOptions.text.match(/\?reset_token=([A-Za-z0-9_-]+)/);
    const rawToken2 = decodeURIComponent(match2[1]);

    // Проверка, что первый токен стал недействителен, а второй валиден
    const valOldRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/validate?token=${encodeURIComponent(rawToken1)}`);
    assert.equal(valOldRes.status, 400);

    const valNewRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/validate?token=${encodeURIComponent(rawToken2)}`);
    assert.equal(valNewRes.status, 200);
    const valNewData = await valNewRes.json();
    assert.equal(valNewData.valid, true);
    assert.ok(valNewData.emailMasked.includes('***@example.test'));

    // Слабый пароль отклоняется
    const weakConfirmRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken2, newPassword: '123' })
    });
    assert.equal(weakConfirmRes.status, 400);

    // До смены пароля старый JWT работает
    const protBefore = await fetch(`${testSrv.baseUrl}/api/test/protected`, {
      headers: { Authorization: `Bearer ${userJwt}` }
    });
    assert.equal(protBefore.status, 200);

    // Подтверждение нового пароля
    const confirmRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken2, newPassword: 'NewStrongPassword!789' })
    });
    assert.equal(confirmRes.status, 200);

    // Старый JWT отозван через token_version++
    invalidateUserCache(regularUserId);
    const protAfter = await fetch(`${testSrv.baseUrl}/api/test/protected`, {
      headers: { Authorization: `Bearer ${userJwt}` }
    });
    assert.equal(protAfter.status, 401, 'После сброса пароля старый JWT должен быть отозван');

    // Повторное использование токена запрещено
    const replayConfirmRes = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken2, newPassword: 'AnotherPassword!999' })
    });
    assert.equal(replayConfirmRes.status, 400);

    // Проверяем вход со старым и новым паролем + сохранение 2FA
    const oldLoginRes = await fetch(`${testSrv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail, password: 'OldPassword!123' })
    });
    assert.equal(oldLoginRes.status, 401);

    const newLoginRes = await fetch(`${testSrv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail, password: 'NewStrongPassword!789' })
    });
    assert.equal(newLoginRes.status, 200);
    const newLoginData = await newLoginRes.json();
    assert.equal(newLoginData.requires2FA, true, 'Обязательная 2FA должна оставаться активной после сброса пароля');

    // 9. Проверка disconnect
    const discRes = await fetch(`${testSrv.baseUrl}/api/admin/system-mail/oauth/disconnect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminJwt}` }
    });
    assert.equal(discRes.status, 200);
    const stAfterDisc = await fetch(`${testSrv.baseUrl}/api/auth/password-reset/status`).then(r => r.json());
    assert.equal(stAfterDisc.enabled, false);

    console.log('✅ password_reset_oauth2.test.js: ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ');
  } finally {
    systemMailer.setFetchForTests(null);
    systemMailer.setTransportFactoryForTests(null);
    systemMailer.resetCacheForTests();

    if (testSrv && testSrv.server) {
      await stopServer(testSrv.server);
    }

    if (regularUserId) {
      await db.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [regularUserId]).catch(() => {});
      await db.query('DELETE FROM users WHERE id = $1', [regularUserId]).catch(() => {});
    }
    if (adminUserId) {
      await db.query('DELETE FROM users WHERE id = $1', [adminUserId]).catch(() => {});
    }

    await db.query('DELETE FROM system_settings WHERE key = $1', [systemMailer.SETTINGS_REFRESH_TOKEN_KEY]).catch(() => {});
    if (savedSettingRow) {
      await db.query(
        `INSERT INTO system_settings (key, value_enc, meta, updated_by, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5)
         ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, meta = EXCLUDED.meta`,
        [
          savedSettingRow.key,
          savedSettingRow.value_enc,
          JSON.stringify(savedSettingRow.meta || {}),
          savedSettingRow.updated_by || null,
          savedSettingRow.updated_at || new Date()
        ]
      ).catch(() => {});
    }

    Object.entries(prevEnv).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });

    await db.pool.end().catch(() => {});
  }
}

run().catch((err) => {
  console.error('❌ Ошибка в password_reset_oauth2.test.js:', err);
  process.exit(1);
});
