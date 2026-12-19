const crypto = require('crypto');
const nodemailer = require('nodemailer');
const db = require('../db');
const { encrypt, decryptStrict } = require('./crypto');

const SETTINGS_REFRESH_TOKEN_KEY = 'system_mail_oauth_refresh_token';
const OAUTH_CALLBACK_PATH = '/api/admin/system-mail/oauth/callback';

const accessTokenCache = new Map();
let customFetchImpl = null;
let customTransportFactory = null;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderCrlf(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function parseBoolEnv(raw, defaultValue) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parsePortEnv(raw, defaultPort) {
  const num = parseInt(String(raw || '').trim(), 10);
  if (!Number.isFinite(num) || num < 1 || num > 65535) return defaultPort;
  return num;
}

function getProviderPreset(rawProvider) {
  const provider = String(rawProvider || 'yandex').trim().toLowerCase();
  const tenant = (process.env.SYSTEM_MAIL_OAUTH_TENANT_ID || '').trim() || 'common';

  switch (provider) {
    case 'yandex':
      return {
        provider: 'yandex',
        smtpHost: 'smtp.yandex.ru',
        smtpPort: 465,
        smtpSecure: true,
        authUrl: 'https://oauth.yandex.ru/authorize',
        tokenUrl: 'https://oauth.yandex.ru/token',
        scope: 'mail:smtp'
      };
    case 'google':
      return {
        provider: 'google',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 465,
        smtpSecure: true,
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scope: 'https://mail.google.com/'
      };
    case 'microsoft':
      return {
        provider: 'microsoft',
        smtpHost: 'smtp.office365.com',
        smtpPort: 587,
        smtpSecure: false,
        authUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
        tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
        scope: 'https://outlook.office.com/SMTP.Send offline_access'
      };
    case 'custom':
    default:
      return {
        provider: 'custom',
        smtpHost: '',
        smtpPort: 465,
        smtpSecure: true,
        authUrl: '',
        tokenUrl: '',
        scope: ''
      };
  }
}

function getSystemMailConfig() {
  const preset = getProviderPreset(process.env.SYSTEM_MAIL_PROVIDER || 'yandex');
  const user = stripHeaderCrlf(process.env.SYSTEM_MAIL_USER || '');
  const rawFrom = stripHeaderCrlf(process.env.SYSTEM_MAIL_FROM || '');
  const from = rawFrom || (user ? `DocFlow <${user}>` : '');

  const smtpHost = stripHeaderCrlf(process.env.SYSTEM_MAIL_SMTP_HOST || preset.smtpHost || '');
  const smtpPort = parsePortEnv(process.env.SYSTEM_MAIL_SMTP_PORT, preset.smtpPort || 465);
  const smtpSecure = parseBoolEnv(process.env.SYSTEM_MAIL_SMTP_SECURE, Boolean(preset.smtpSecure));

  const authUrl = String(process.env.SYSTEM_MAIL_OAUTH_AUTH_URL || preset.authUrl || '').trim();
  const tokenUrl = String(process.env.SYSTEM_MAIL_OAUTH_TOKEN_URL || preset.tokenUrl || '').trim();
  const scope = String(process.env.SYSTEM_MAIL_OAUTH_SCOPE || preset.scope || '').trim();

  const clientId = String(process.env.SYSTEM_MAIL_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.SYSTEM_MAIL_OAUTH_CLIENT_SECRET || '').trim();
  const envRefreshToken = String(process.env.SYSTEM_MAIL_OAUTH_REFRESH_TOKEN || '').trim();
  const tenantId = String(process.env.SYSTEM_MAIL_OAUTH_TENANT_ID || 'common').trim();

  return {
    provider: preset.provider,
    user,
    from,
    smtpHost,
    smtpPort,
    smtpSecure,
    authUrl,
    tokenUrl,
    scope,
    clientId,
    clientSecret,
    envRefreshToken,
    tenantId
  };
}

function getMissingBaseFields(cfg) {
  const missing = [];
  if (!cfg.user) missing.push('SYSTEM_MAIL_USER');
  if (!cfg.smtpHost) missing.push('SYSTEM_MAIL_SMTP_HOST');
  if (!cfg.clientId) missing.push('SYSTEM_MAIL_OAUTH_CLIENT_ID');
  if (!cfg.clientSecret) missing.push('SYSTEM_MAIL_OAUTH_CLIENT_SECRET');
  if (!cfg.authUrl) missing.push('SYSTEM_MAIL_OAUTH_AUTH_URL');
  if (!cfg.tokenUrl) missing.push('SYSTEM_MAIL_OAUTH_TOKEN_URL');
  return missing;
}

function normalizeHttpOrigin(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch (e) {
    return '';
  }
}

function getPublicAppOrigin(req) {
  const explicitOrigin = normalizeHttpOrigin(process.env.APP_PUBLIC_URL);
  if (explicitOrigin) {
    return explicitOrigin;
  }

  const corsCandidates = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => normalizeHttpOrigin(s))
    .filter(Boolean);
  const corsSet = new Set(corsCandidates);

  if (req && typeof req.get === 'function') {
    const host = stripHeaderCrlf(req.get('host') || '');
    if (host && !/[\\/@\s]/.test(host)) {
      const proto = req.protocol === 'https' || req.secure ? 'https' : 'http';
      const reqOrigin = normalizeHttpOrigin(`${proto}://${host}`);
      if (reqOrigin) {
        // В production защищаемся от Host Header Poisoning: принимаем только origin из CORS_ALLOWED_ORIGINS
        if (process.env.NODE_ENV !== 'production' || corsSet.has(reqOrigin)) {
          return reqOrigin;
        }
      }
    }
  }

  if (corsCandidates.length > 0) {
    return corsCandidates[0];
  }

  const port = parsePortEnv(process.env.PORT, 3000);
  return `http://localhost:${port}`;
}

function getOAuthRedirectUri(req) {
  return `${getPublicAppOrigin(req)}${OAUTH_CALLBACK_PATH}`;
}

async function resolveRefreshToken(cfg) {
  const clientIdHash = cfg.clientId ? sha256Hex(cfg.clientId) : '';
  const userNorm = (cfg.user || '').toLowerCase();

  try {
    const res = await db.query(
      'SELECT value_enc, meta, updated_at FROM system_settings WHERE key = $1 LIMIT 1',
      [SETTINGS_REFRESH_TOKEN_KEY]
    );
    if (res.rows.length > 0 && res.rows[0].value_enc) {
      const row = res.rows[0];
      const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
      const metaUser = String(meta.user || '').toLowerCase();
      const metaClientHash = String(meta.client_id_hash || '');

      if (metaUser === userNorm && metaClientHash === clientIdHash) {
        const decrypted = decryptStrict(row.value_enc);
        if (decrypted) {
          return {
            token: decrypted,
            source: 'database',
            updatedAt: row.updated_at || null
          };
        }
      }
    }
  } catch (err) {
    // Таблица system_settings может ещё не существовать до применения миграции, либо ошибка расшифровки
    if (err && err.code !== '42P01') {
      console.warn('[SystemMailer] Ошибка чтения refresh_token из БД:', err.message);
    }
  }

  if (cfg.envRefreshToken) {
    return {
      token: cfg.envRefreshToken,
      source: 'env',
      updatedAt: null
    };
  }

  return {
    token: '',
    source: 'none',
    updatedAt: null
  };
}

async function saveStoredRefreshToken({ refreshToken, cfg, userId = null }) {
  const cleanToken = String(refreshToken || '').trim();
  if (!cleanToken) {
    throw new Error('Refresh token отсутствует');
  }
  const encrypted = encrypt(cleanToken);
  const meta = {
    provider: cfg.provider,
    user: (cfg.user || '').toLowerCase(),
    client_id_hash: cfg.clientId ? sha256Hex(cfg.clientId) : ''
  };

  await db.query(
    `INSERT INTO system_settings (key, value_enc, meta, updated_by, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET
       value_enc = EXCLUDED.value_enc,
       meta = EXCLUDED.meta,
       updated_by = EXCLUDED.updated_by,
       updated_at = CURRENT_TIMESTAMP`,
    [SETTINGS_REFRESH_TOKEN_KEY, encrypted, JSON.stringify(meta), userId || null]
  );

  resetCacheForTests();
}

async function clearStoredRefreshToken() {
  await db.query('DELETE FROM system_settings WHERE key = $1', [SETTINGS_REFRESH_TOKEN_KEY]);
  resetCacheForTests();
}

function buildOAuth2AuthorizeUrl(cfg, redirectUri, state) {
  if (!cfg.authUrl || !cfg.clientId) {
    throw new Error('Не заданы OAuth2 параметры SYSTEM_MAIL_OAUTH_AUTH_URL и SYSTEM_MAIL_OAUTH_CLIENT_ID');
  }
  const url = new URL(cfg.authUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  if (cfg.scope) {
    url.searchParams.set('scope', cfg.scope);
  }
  url.searchParams.set('state', state);

  if (cfg.provider === 'google') {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    if (cfg.user) url.searchParams.set('login_hint', cfg.user);
  } else if (cfg.provider === 'yandex') {
    url.searchParams.set('force_confirm', 'yes');
    if (cfg.user) url.searchParams.set('login_hint', cfg.user);
  } else if (cfg.provider === 'microsoft') {
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('prompt', 'consent');
    if (cfg.user) url.searchParams.set('login_hint', cfg.user);
  }

  return url.toString();
}

async function postTokenRequest(tokenUrl, paramsObj) {
  const fetchFn = customFetchImpl || global.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('HTTP-клиент fetch недоступен в текущей среде Node.js');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const body = new URLSearchParams(paramsObj).toString();
    const response = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body,
      signal: controller.signal
    });

    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (e) {
      data = {};
    }

    if (!response.ok) {
      const detail = data.error_description || data.error || `HTTP ${response.status}`;
      const err = new Error(`Ошибка OAuth2 провайдера: ${detail}`);
      err.status = response.status;
      err.oauthError = data.error || null;
      throw err;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function exchangeOAuth2Code(cfg, code, redirectUri) {
  if (!cfg.tokenUrl || !cfg.clientId || !cfg.clientSecret) {
    throw new Error('Не заданы OAuth2 параметры для обмена кода на токен');
  }
  const params = {
    grant_type: 'authorization_code',
    code: String(code || '').trim(),
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: redirectUri
  };
  if (cfg.provider === 'microsoft' && cfg.scope) {
    params.scope = cfg.scope;
  }
  return postTokenRequest(cfg.tokenUrl, params);
}

async function getValidAccessToken(cfg, { forceRefresh = false } = {}) {
  const refreshInfo = await resolveRefreshToken(cfg);
  if (!refreshInfo.token) {
    throw new Error('OAuth2 refresh_token не задан. Подключите системную почту в админ-панели или укажите SYSTEM_MAIL_OAUTH_REFRESH_TOKEN.');
  }

  const cacheKey = `${cfg.provider}:${(cfg.user || '').toLowerCase()}:${sha256Hex(refreshInfo.token)}`;
  const now = Date.now();

  if (!forceRefresh) {
    const cached = accessTokenCache.get(cacheKey);
    if (cached && cached.accessToken && cached.expiresAtMs - 60 * 1000 > now) {
      return cached.accessToken;
    }
  }

  const params = {
    grant_type: 'refresh_token',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: refreshInfo.token
  };
  if (cfg.provider === 'microsoft' && cfg.scope) {
    params.scope = cfg.scope;
  }

  const tokenData = await postTokenRequest(cfg.tokenUrl, params);
  const accessToken = String(tokenData.access_token || '').trim();
  if (!accessToken) {
    throw new Error('OAuth2 провайдер не вернул access_token при обновлении');
  }

  const expiresInSec = parseInt(tokenData.expires_in, 10);
  const ttlSec = Number.isFinite(expiresInSec) && expiresInSec > 60 ? expiresInSec : 3600;
  let activeRefreshToken = refreshInfo.token;

  if (tokenData.refresh_token && String(tokenData.refresh_token).trim() !== refreshInfo.token) {
    const rotated = String(tokenData.refresh_token).trim();
    if (refreshInfo.source === 'database') {
      try {
        await saveStoredRefreshToken({ refreshToken: rotated, cfg, userId: null });
        activeRefreshToken = rotated;
      } catch (err) {
        console.warn('[SystemMailer] Не удалось сохранить обновлённый refresh_token:', err.message);
      }
    }
  }

  const newCacheKey = `${cfg.provider}:${(cfg.user || '').toLowerCase()}:${sha256Hex(activeRefreshToken)}`;
  accessTokenCache.set(newCacheKey, {
    accessToken,
    expiresAtMs: now + ttlSec * 1000
  });

  return accessToken;
}

function isSmtpAuthError(err) {
  if (!err) return false;
  if (err.code === 'EAUTH') return true;
  const codeNum = Number(err.responseCode);
  if (codeNum === 535 || codeNum === 534 || codeNum === 530) return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('invalid login') || msg.includes('authentication failed') || msg.includes('xoauth2');
}

function createSmtpTransport(cfg, accessToken) {
  if (typeof customTransportFactory === 'function') {
    return customTransportFactory(cfg, accessToken);
  }
  return nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    auth: {
      type: 'OAuth2',
      user: cfg.user,
      accessToken
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
}

async function isSystemMailConfigured() {
  const cfg = getSystemMailConfig();
  if (getMissingBaseFields(cfg).length > 0) return false;
  const refreshInfo = await resolveRefreshToken(cfg);
  return Boolean(refreshInfo.token);
}

async function getSystemMailDiagnosticStatus(req = null) {
  const cfg = getSystemMailConfig();
  const baseMissing = getMissingBaseFields(cfg);
  const refreshInfo = await resolveRefreshToken(cfg);
  const missingFields = [...baseMissing];
  if (!refreshInfo.token) {
    missingFields.push('SYSTEM_MAIL_OAUTH_REFRESH_TOKEN');
  }

  return {
    configured: missingFields.length === 0,
    canStartOAuth: baseMissing.length === 0,
    provider: cfg.provider,
    user: cfg.user,
    from: cfg.from,
    smtpHost: cfg.smtpHost,
    smtpPort: cfg.smtpPort,
    smtpSecure: cfg.smtpSecure,
    authUrl: cfg.authUrl,
    tokenUrl: cfg.tokenUrl,
    scope: cfg.scope,
    hasClientId: Boolean(cfg.clientId),
    hasClientSecret: Boolean(cfg.clientSecret),
    refreshTokenSource: refreshInfo.source,
    oauthUpdatedAt: refreshInfo.updatedAt,
    redirectUri: getOAuthRedirectUri(req),
    hasExplicitPublicUrl: Boolean(normalizeHttpOrigin(process.env.APP_PUBLIC_URL)),
    missingFields
  };
}

async function sendSystemMail({ to, subject, text, html }) {
  const cfg = getSystemMailConfig();
  const missingBase = getMissingBaseFields(cfg);
  if (missingBase.length > 0) {
    throw new Error(`Системная почта не настроена. Отсутствуют параметры: ${missingBase.join(', ')}`);
  }

  const cleanTo = stripHeaderCrlf(to);
  if (!cleanTo || !cleanTo.includes('@')) {
    throw new Error('Некорректный email получателя');
  }

  const mailOptions = {
    from: cfg.from,
    to: cleanTo,
    subject: stripHeaderCrlf(subject),
    text: String(text || ''),
    html: String(html || '')
  };

  let accessToken = await getValidAccessToken(cfg, { forceRefresh: false });
  try {
    const transport = createSmtpTransport(cfg, accessToken);
    const info = await transport.sendMail(mailOptions);
    return {
      messageId: info && info.messageId ? info.messageId : null,
      provider: cfg.provider,
      smtpHost: cfg.smtpHost
    };
  } catch (err) {
    if (!isSmtpAuthError(err)) {
      throw err;
    }
    // Повторяем отправку 1 раз с принудительно обновлённым access_token
    accessToken = await getValidAccessToken(cfg, { forceRefresh: true });
    const retryTransport = createSmtpTransport(cfg, accessToken);
    const retryInfo = await retryTransport.sendMail(mailOptions);
    return {
      messageId: retryInfo && retryInfo.messageId ? retryInfo.messageId : null,
      provider: cfg.provider,
      smtpHost: cfg.smtpHost
    };
  }
}

async function sendPasswordResetEmail({ to, fullName, resetUrl, ttlMinutes }) {
  const safeName = escapeHtml(fullName || 'коллега');
  const safeUrl = escapeHtml(resetUrl);
  const safeTtl = parseInt(ttlMinutes, 10) || 30;

  const subject = 'Восстановление пароля в DocFlow';
  const text = [
    `Здравствуйте, ${fullName || 'коллега'}!`,
    '',
    'Мы получили запрос на сброс пароля для вашей учётной записи в DocFlow.',
    `Чтобы задать новый пароль, перейдите по ссылке (действует ${safeTtl} мин.):`,
    resetUrl,
    '',
    'После смены пароля все активные сессии будут завершены, а обязательная двухфакторная аутентификация (2FA) сохранится.',
    'Если вы не запрашивали сброс пароля, просто проигнорируйте это письмо.'
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="margin: 0 0 12px; font-size: 20px; color: #0f172a;">Восстановление пароля DocFlow</h2>
      <p style="margin: 0 0 12px; line-height: 1.55;">Здравствуйте, <strong>${safeName}</strong>!</p>
      <p style="margin: 0 0 18px; line-height: 1.55;">
        Поступил запрос на изменение пароля вашей учётной записи. Нажмите на кнопку ниже, чтобы задать новый пароль:
      </p>
      <p style="margin: 0 0 20px;">
        <a href="${safeUrl}" style="display: inline-block; padding: 12px 22px; background: #109e77; color: #ffffff; text-decoration: none; font-weight: 600; border-radius: 8px;">
          Сбросить пароль
        </a>
      </p>
      <p style="margin: 0 0 12px; font-size: 13px; color: #475569; line-height: 1.5;">
        Ссылка одноразовая и действует <strong>${safeTtl} мин.</strong> После смены пароля прежние сессии будут завершены, а 2FA останется активной.
      </p>
      <p style="margin: 0 0 8px; font-size: 12px; color: #64748b; word-break: break-all;">
        Если кнопка не открывается, скопируйте ссылку в браузер:<br>${safeUrl}
      </p>
      <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 18px 0;">
      <p style="margin: 0; font-size: 12px; color: #94a3b8;">
        Если вы не запрашивали восстановление пароля, ничего делать не нужно — ваш текущий пароль остаётся прежним.
      </p>
    </div>
  `;

  return sendSystemMail({ to, subject, text, html });
}

async function sendTestEmail({ to, requestedByEmail }) {
  const cfg = getSystemMailConfig();
  const safeActor = escapeHtml(requestedByEmail || cfg.user);
  const safeProvider = escapeHtml(cfg.provider);
  const safeHost = escapeHtml(`${cfg.smtpHost}:${cfg.smtpPort}`);
  const nowStr = new Date().toLocaleString('ru-RU');

  const subject = 'DocFlow: тестовое письмо SMTP OAuth2';
  const text = [
    'Проверка системной почты DocFlow выполнена успешно.',
    `Провайдер: ${cfg.provider}`,
    `SMTP: ${cfg.smtpHost}:${cfg.smtpPort}`,
    `Отправитель: ${cfg.user}`,
    `Инициатор: ${requestedByEmail || cfg.user}`,
    `Время: ${nowStr}`
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; color: #1e293b;">
      <h2 style="margin: 0 0 10px; font-size: 18px; color: #109e77;">Системная почта DocFlow работает</h2>
      <p style="margin: 0 0 10px; line-height: 1.5;">Отправка писем по SMTP XOAUTH2 настроена корректно.</p>
      <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #475569; line-height: 1.7;">
        <li>Провайдер: <strong>${safeProvider}</strong></li>
        <li>SMTP-сервер: <strong>${safeHost}</strong></li>
        <li>Инициатор проверки: <strong>${safeActor}</strong></li>
        <li>Время отправки: <strong>${escapeHtml(nowStr)}</strong></li>
      </ul>
    </div>
  `;

  return sendSystemMail({ to, subject, text, html });
}

function resetCacheForTests() {
  accessTokenCache.clear();
}

function setFetchForTests(fn) {
  customFetchImpl = typeof fn === 'function' ? fn : null;
}

function setTransportFactoryForTests(fn) {
  customTransportFactory = typeof fn === 'function' ? fn : null;
}

module.exports = {
  SETTINGS_REFRESH_TOKEN_KEY,
  OAUTH_CALLBACK_PATH,
  getProviderPreset,
  getSystemMailConfig,
  getPublicAppOrigin,
  getOAuthRedirectUri,
  resolveRefreshToken,
  saveStoredRefreshToken,
  clearStoredRefreshToken,
  buildOAuth2AuthorizeUrl,
  exchangeOAuth2Code,
  getValidAccessToken,
  isSystemMailConfigured,
  getSystemMailDiagnosticStatus,
  sendSystemMail,
  sendPasswordResetEmail,
  sendTestEmail,
  resetCacheForTests,
  setFetchForTests,
  setHttpClientForTests: setFetchForTests,
  setTransportFactoryForTests
};
