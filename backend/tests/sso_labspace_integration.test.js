/**
 * Интеграционный тест двустороннего SSO (DocFlow <-> LabSpace)
 * Проверяет соответствие протоколу одноразового кода в LabSpace-v2-DocFlow-SSO/labspace/accounts/sso.py.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const db = require('../db');
const { JWT_SECRET } = require('../middleware/auth');

const OPAQUE_RE = /^[A-Za-z0-9_-]{32,128}$/;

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
  // 1. Локальный HTTP-мок LabSpace (имитирует /accounts/sso/code/exchange/ из accounts/sso.py)
  const expectedDocflowSecret = crypto.randomBytes(32).toString('base64url');
  const expectedLabspaceSecret = crypto.randomBytes(32).toString('base64url');
  const labspaceCodes = new Map();
  const labspaceUsersByEmail = new Map([
    ['labspace_match@example.test', { id: 'ls_101', email: 'labspace_match@example.test' }],
    ['labspace_second@example.test', { id: 'ls_102', email: 'labspace_second@example.test' }],
    ['labspace_conflict@example.test', { id: 'ls_103', email: 'labspace_conflict@example.test', existingExternalId: '999999' }]
  ]);
  const labspaceLinks = new Map(); // userId -> external_id

  const labspaceMock = express();
  labspaceMock.use(express.json());
  labspaceMock.use(express.urlencoded({ extended: false }));
  labspaceMock.post('/accounts/sso/code/exchange/', (req, res) => {
    const expectedAuth = `Bearer ${expectedDocflowSecret}`;
    if (req.headers.authorization !== expectedAuth) {
      return res.status(401).json({ error: 'invalid_client' });
    }
    const { code, state } = req.body || {};
    const rec = labspaceCodes.get(code);
    if (!rec || rec.state !== state) {
      return res.status(400).json({ error: 'invalid_grant' });
    }
    labspaceCodes.delete(code);
    return res.json({ sub: rec.sub, email: rec.email, amr: ['totp'] });
  });

  labspaceMock.post('/accounts/sso/link-by-email/', (req, res) => {
    const expectedAuth = `Bearer ${expectedDocflowSecret}`;
    if (req.headers.authorization !== expectedAuth) {
      return res.status(401).json({ error: 'invalid_client' });
    }
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const externalId = String(req.body?.external_id || '').trim();
    if (!cleanEmail || !externalId) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const lsUser = labspaceUsersByEmail.get(cleanEmail);
    if (!lsUser) {
      return res.json({ linked: false, reason: 'not_found' });
    }
    const bound = labspaceLinks.get(lsUser.id) || lsUser.existingExternalId || null;
    if (bound) {
      if (bound === externalId) {
        return res.json({ linked: true, already_linked: true, external_user_id: lsUser.id, email: lsUser.email });
      }
      return res.status(409).json({ linked: false, reason: 'conflict' });
    }
    labspaceLinks.set(lsUser.id, externalId);
    return res.json({ linked: true, already_linked: false, external_user_id: lsUser.id, email: lsUser.email });
  });

  const mockSrv = await startServer(labspaceMock);

  // Сохраняем исходные env
  const prevEnv = {
    SSO_LABSPACE_URL: process.env.SSO_LABSPACE_URL,
    SSO_LABSPACE_INTERNAL_URL: process.env.SSO_LABSPACE_INTERNAL_URL,
    SSO_LABSPACE_CLIENT_SECRET: process.env.SSO_LABSPACE_CLIENT_SECRET,
    SSO_DOCFLOW_CLIENT_SECRET: process.env.SSO_DOCFLOW_CLIENT_SECRET,
    SSO_ALLOW_HTTP: process.env.SSO_ALLOW_HTTP
  };

  let docflowSrv = null;
  let createdAdminId = null;
  const createdUserIds = [];

  try {
    // Настраиваем env до подключения роутера
    process.env.SSO_LABSPACE_URL = 'https://labspace.example.test';
    process.env.SSO_LABSPACE_INTERNAL_URL = mockSrv.baseUrl;
    process.env.SSO_LABSPACE_CLIENT_SECRET = expectedLabspaceSecret;
    process.env.SSO_DOCFLOW_CLIENT_SECRET = expectedDocflowSecret;
    delete process.env.SSO_ALLOW_HTTP;

    const ssoRouter = require('../routes/sso');
    const usersRouter = require('../routes/users');
    const docflowApp = express();
    docflowApp.use(express.json());
    docflowApp.use(express.urlencoded({ extended: true }));
    docflowApp.use('/api/sso', ssoRouter);
    docflowApp.use('/api/users', usersRouter);
    docflowSrv = await startServer(docflowApp);

    // Проверка конфигурации: неполная / http без SSO_ALLOW_HTTP должна отключать SSO
    process.env.SSO_LABSPACE_URL = 'http://labspace.example.test';
    let r = await fetch(`${docflowSrv.baseUrl}/api/sso/config`);
    let j = await r.json();
    assert.equal(j.enabled, false, 'HTTP без SSO_ALLOW_HTTP должен отключаться');

    // Проверка одинаковых секретов — должно быть отключено
    process.env.SSO_LABSPACE_URL = 'https://labspace.example.test';
    process.env.SSO_DOCFLOW_CLIENT_SECRET = expectedLabspaceSecret;
    r = await fetch(`${docflowSrv.baseUrl}/api/sso/config`);
    j = await r.json();
    assert.equal(j.enabled, false, 'Одинаковые секреты должны отключать SSO');

    // Возвращаем корректную пару секретов
    process.env.SSO_DOCFLOW_CLIENT_SECRET = expectedDocflowSecret;
    r = await fetch(`${docflowSrv.baseUrl}/api/sso/config`);
    j = await r.json();
    assert.equal(j.enabled, true, 'При корректной конфигурации SSO должно быть включено');
    assert.equal(j.mode, 'authorization_code');
    assert.equal(j.labspaceLoginUrl, 'https://labspace.example.test/accounts/sso/login/');

    // Находим пользователя с totp_enabled=true (или временно включаем у первого админа и вернём после теста)
    const userQ = await db.query('SELECT id, email, role, full_name, totp_enabled FROM users ORDER BY id ASC LIMIT 1');
    assert.ok(userQ.rows.length > 0, 'В БД должен быть хотя бы 1 пользователь для теста');
    const testUser = userQ.rows[0];
    const origTotp = Boolean(testUser.totp_enabled);
    if (!origTotp) {
      await db.query('UPDATE users SET totp_enabled = TRUE WHERE id = $1', [testUser.id]);
      createdAdminId = testUser.id;
    }

    const userToken = jwt.sign(
      { id: testUser.id, email: testUser.email, role: testUser.role, full_name: testUser.full_name },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    // 2. Сценарий: вход в LabSpace (LabSpace -> DocFlow /api/sso/labspace?state=... -> LabSpace /accounts/sso/callback -> DocFlow POST /api/sso/code/exchange)
    const lsState = crypto.randomBytes(32).toString('base64url');
    const authRes = await fetch(`${docflowSrv.baseUrl}/api/sso/labspace?state=${encodeURIComponent(lsState)}`, {
      headers: { Authorization: `Bearer ${userToken}` },
      redirect: 'manual'
    });
    assert.equal(authRes.status, 302, 'Должен быть редирект 302 на callback LabSpace');
    const loc = authRes.headers.get('location');
    assert.ok(loc && loc.startsWith('https://labspace.example.test/accounts/sso/callback/?'), `Неожиданный Location: ${loc}`);
    const cbUrl = new URL(loc);
    const issuedCode = cbUrl.searchParams.get('code');
    const returnedState = cbUrl.searchParams.get('state');
    assert.equal(returnedState, lsState, 'State должен совпадать');
    assert.match(issuedCode, OPAQUE_RE, 'Выданный code должен быть URL-safe 32-128 символов');

    // Неверный Bearer секрет -> 401 invalid_client
    const badClientRes = await fetch(`${docflowSrv.baseUrl}/api/sso/code/exchange`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong_secret_value_12345678901234567890',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ code: issuedCode, state: lsState }).toString()
    });
    assert.equal(badClientRes.status, 401);
    assert.equal((await badClientRes.json()).error, 'invalid_client');

    // Неверный state -> 400 invalid_grant
    const badStateExchange = await fetch(`${docflowSrv.baseUrl}/api/sso/code/exchange`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${expectedLabspaceSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ code: issuedCode, state: crypto.randomBytes(32).toString('base64url') }).toString()
    });
    assert.equal(badStateExchange.status, 400);
    assert.equal((await badStateExchange.json()).error, 'invalid_grant');

    // Успешный обмен -> 200 { sub, email, amr: ['totp'] }
    const okExchange = await fetch(`${docflowSrv.baseUrl}/api/sso/code/exchange`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${expectedLabspaceSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ code: issuedCode, state: lsState }).toString()
    });
    assert.equal(okExchange.status, 200);
    const okPayload = await okExchange.json();
    assert.equal(okPayload.sub, String(testUser.id));
    assert.equal(okPayload.email, testUser.email);
    assert.deepEqual(okPayload.amr, ['totp']);

    // Повторное использование того же кода -> 400 invalid_grant (атомарное погашение)
    const replayRes = await fetch(`${docflowSrv.baseUrl}/api/sso/code/exchange`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${expectedLabspaceSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ code: issuedCode, state: lsState }).toString()
    });
    assert.equal(replayRes.status, 400);
    assert.equal((await replayRes.json()).error, 'invalid_grant');

    // 3. Сценарий: вход в DocFlow (DocFlow /api/sso/login -> LabSpace authorize -> DocFlow /api/sso/callback -> LabSpace POST /accounts/sso/code/exchange/)
    const loginRes = await fetch(`${docflowSrv.baseUrl}/api/sso/login`, { redirect: 'manual' });
    assert.equal(loginRes.status, 302);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookieMatch = setCookie.match(/docflow_sso_state=([^;]+)/);
    assert.ok(cookieMatch, 'Должна установиться cookie docflow_sso_state');
    const docflowStateCookie = `docflow_sso_state=${cookieMatch[1]}`;
    const authorizeLoc = new URL(loginRes.headers.get('location'));
    assert.equal(authorizeLoc.pathname, '/accounts/sso/authorize/');
    const dfState = authorizeLoc.searchParams.get('state');
    assert.match(dfState, OPAQUE_RE);

    // Имитация выдачи кода со стороны LabSpace
    const mockLabspaceCode = crypto.randomBytes(32).toString('base64url');
    labspaceCodes.set(mockLabspaceCode, {
      state: dfState,
      sub: 'ls_test_user_999',
      email: 'labspace_user@example.test'
    });

    const dfCallbackRes = await fetch(
      `${docflowSrv.baseUrl}/api/sso/callback?code=${encodeURIComponent(mockLabspaceCode)}&state=${encodeURIComponent(dfState)}`,
      {
        headers: { Cookie: docflowStateCookie },
        redirect: 'manual'
      }
    );
    assert.equal(dfCallbackRes.status, 302);
    const dfRedirect = new URL(dfCallbackRes.headers.get('location'), 'https://docflow.example.test');
    assert.ok(
      dfRedirect.searchParams.has('sso_link') || dfRedirect.searchParams.has('sso_code'),
      `Ожидался sso_link или sso_code в редиректе: ${dfRedirect.toString()}`
    );
    assert.equal(labspaceCodes.size, 0, 'Код на стороне LabSpace должен быть погашен');

    // 4. Автосопряжение по email (входящий POST /api/sso/link-by-email и исходящий при POST/PATCH /api/users)
    const adminQ = await db.query("SELECT id, email, role, full_name FROM users WHERE role = 'ADMIN' ORDER BY id ASC LIMIT 1");
    assert.ok(adminQ.rows.length > 0, 'В БД должен быть ADMIN для теста управления пользователями');
    const adminUser = adminQ.rows[0];
    const adminToken = jwt.sign(
      { id: adminUser.id, email: adminUser.email, role: 'ADMIN', full_name: adminUser.full_name },
      JWT_SECRET,
      { expiresIn: '5m' }
    );

    // 4.1 Исходящее сопряжение: пользователь создан в DocFlow, email уже есть в LabSpace
    const createMatchedRes = await fetch(`${docflowSrv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'labspace_match@example.test',
        password: 'StrongPassword2026!',
        full_name: 'Matched SSO User',
        role: 'USER'
      })
    });
    assert.equal(createMatchedRes.status, 201);
    const matchedUser = await createMatchedRes.json();
    createdUserIds.push(matchedUser.id);
    assert.equal(matchedUser.sso_linked, true);
    assert.equal(matchedUser.sso_sync?.status, 'linked');
    assert.equal(matchedUser.sso_sync?.external_user_id, 'ls_101');
    assert.equal(labspaceLinks.get('ls_101'), String(matchedUser.id));

    const dfLinkRow = await db.query('SELECT external_user_id FROM sso_links WHERE user_id = $1 AND provider = $2', [matchedUser.id, 'labspace']);
    assert.equal(dfLinkRow.rows[0]?.external_user_id, 'ls_101');

    // 4.2 Исходящее сопряжение: email ещё НЕТ в LabSpace -> not_found, затем обновление email связывает аккаунт
    const createUnmatchedRes = await fetch(`${docflowSrv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'not_in_labspace_yet@example.test',
        password: 'StrongPassword2026!',
        full_name: 'Pending SSO User',
        role: 'USER'
      })
    });
    assert.equal(createUnmatchedRes.status, 201);
    const unmatchedUser = await createUnmatchedRes.json();
    createdUserIds.push(unmatchedUser.id);
    assert.equal(unmatchedUser.sso_linked, false);
    assert.equal(unmatchedUser.sso_sync?.status, 'not_found');

    const patchEmailRes = await fetch(`${docflowSrv.baseUrl}/api/users/${unmatchedUser.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'labspace_second@example.test' })
    });
    assert.equal(patchEmailRes.status, 200);
    const patchedUser = await patchEmailRes.json();
    assert.equal(patchedUser.sso_linked, true);
    assert.equal(patchedUser.sso_sync?.status, 'linked');
    assert.equal(labspaceLinks.get('ls_102'), String(unmatchedUser.id));

    // 4.3 Ручная синхронизация восстанавливает одностороннюю связку (half-linked) без ошибки
    await db.query('DELETE FROM sso_links WHERE user_id = $1 AND provider = $2', [unmatchedUser.id, 'labspace']);
    const manualSyncRes = await fetch(`${docflowSrv.baseUrl}/api/sso/admin/sync-user/${unmatchedUser.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(manualSyncRes.status, 200);
    const manualSyncJson = await manualSyncRes.json();
    assert.equal(manualSyncJson.sso_sync?.status, 'linked');
    assert.equal(manualSyncJson.sso_sync?.already_linked, false);
    const restoredLink = await db.query('SELECT external_user_id FROM sso_links WHERE user_id = $1 AND provider = $2', [unmatchedUser.id, 'labspace']);
    assert.equal(restoredLink.rows[0]?.external_user_id, 'ls_102');

    // 4.4 Конфликт 409 со стороны LabSpace не срывает создание пользователя
    const createConflictRes = await fetch(`${docflowSrv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'labspace_conflict@example.test',
        password: 'StrongPassword2026!',
        full_name: 'Conflict SSO User',
        role: 'USER'
      })
    });
    assert.equal(createConflictRes.status, 201);
    const conflictUser = await createConflictRes.json();
    createdUserIds.push(conflictUser.id);
    assert.equal(conflictUser.sso_linked, false);
    assert.equal(conflictUser.sso_sync?.status, 'conflict');

    // 4.5 Входящий POST /api/sso/link-by-email от LabSpace
    const createReverseUserRes = await fetch(`${docflowSrv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'reverse_link_user@example.test',
        password: 'StrongPassword2026!',
        full_name: 'Reverse SSO User',
        role: 'USER'
      })
    });
    assert.equal(createReverseUserRes.status, 201);
    const reverseUser = await createReverseUserRes.json();
    createdUserIds.push(reverseUser.id);

    const badInSecret = await fetch(`${docflowSrv.baseUrl}/api/sso/link-by-email`, {
      method: 'POST',
      headers: { Authorization: 'Bearer invalid_secret_12345678901234567890123456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'reverse_link_user@example.test', external_id: 'ls_777' })
    });
    assert.equal(badInSecret.status, 401);

    const unknownInEmail = await fetch(`${docflowSrv.baseUrl}/api/sso/link-by-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expectedLabspaceSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing_in_docflow@example.test', external_id: 'ls_777' })
    });
    assert.equal(unknownInEmail.status, 200);
    assert.deepEqual(await unknownInEmail.json(), { linked: false, reason: 'not_found' });

    const okInLink = await fetch(`${docflowSrv.baseUrl}/api/sso/link-by-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expectedLabspaceSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ' REVERSE_LINK_USER@example.test ', external_id: 'ls_777' })
    });
    assert.equal(okInLink.status, 200);
    const okInJson = await okInLink.json();
    assert.equal(okInJson.linked, true);
    assert.equal(okInJson.already_linked, false);
    assert.equal(okInJson.external_user_id, String(reverseUser.id));

    // Повторный вызов с тем же external_id идемпотентен
    const repeatInLink = await fetch(`${docflowSrv.baseUrl}/api/sso/link-by-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expectedLabspaceSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'reverse_link_user@example.test', external_id: 'ls_777' })
    });
    assert.equal(repeatInLink.status, 200);
    assert.equal((await repeatInLink.json()).already_linked, true);

    // Попытка перезаписать другой external_id -> 409 conflict
    const conflictInLink = await fetch(`${docflowSrv.baseUrl}/api/sso/link-by-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expectedLabspaceSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'reverse_link_user@example.test', external_id: 'ls_888' })
    });
    assert.equal(conflictInLink.status, 409);

    console.log('SSO_LABSPACE_INTEGRATION_OK: all checks passed');
  } finally {
    if (createdUserIds.length > 0) {
      await db.query('DELETE FROM sso_links WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await db.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    if (createdAdminId) {
      await db.query('UPDATE users SET totp_enabled = FALSE WHERE id = $1', [createdAdminId]).catch(() => {});
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (docflowSrv) await stopServer(docflowSrv.server);
    await stopServer(mockSrv.server);
    await db.pool.end().catch(() => {});
  }
}

run().catch((err) => {
  console.error('SSO_TEST_FAILED:', err);
  process.exit(1);
});
