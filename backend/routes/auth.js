const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET, authenticateToken, authenticateTokenOptional, invalidateUserCache } = require('../middleware/auth');
const { loginRateLimiter, twoFaRateLimiter, passwordResetRateLimiter } = require('../middleware/rateLimiter');
const { encrypt, decryptStrict } = require('../utils/crypto');
const { appCache } = require('../utils/cache');
const systemMailer = require('../utils/system_mailer');
const {
  generateSecret,
  verifyTotp,
  buildOtpAuthUrl,
  generateQrDataUrl,
  generateBackupCodes,
  normalizeBackupCode
} = require('../utils/totp');

const USER_WITH_ROLE_SQL = `
  SELECT u.*, r.code AS role_code, r.name AS role_name
  FROM users u
  LEFT JOIN roles r ON u.role_id = r.id
`;

function buildTokenPayload(user) {
  return {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    role_id: user.role_id,
    role_code: user.role_code || (user.role === 'ADMIN' ? 'admin' : 'employee'),
    department: user.department,
    tv: Number(user.token_version || 1)
  };
}

function issueSessionToken(req, res, user) {
  const tokenPayload = buildTokenPayload(user);
  const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' });

  res.cookie('docflow_token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' && req.secure,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });

  return { token, tokenPayload };
}

function verifyPreAuthToken(preAuthToken, expectedPurpose) {
  if (!preAuthToken) {
    throw Object.assign(new Error('Отсутствует временный токен авторизации'), { status: 400 });
  }
  let decoded;
  try {
    decoded = jwt.verify(preAuthToken, JWT_SECRET);
  } catch (err) {
    throw Object.assign(new Error('Срок действия сессии подтверждения истёк. Войдите заново.'), { status: 401 });
  }
  if (!decoded || decoded.purpose !== expectedPurpose || !decoded.id) {
    throw Object.assign(new Error('Недействительный токен этапа 2FA'), { status: 403 });
  }
  return decoded;
}

async function createAndStoreBackupCodes(client, userId, count = 8) {
  await client.query('DELETE FROM user_backup_codes WHERE user_id = $1', [userId]);
  const plainCodes = generateBackupCodes(count);

  for (const plain of plainCodes) {
    const hash = await bcrypt.hash(normalizeBackupCode(plain), 10);
    await client.query(
      'INSERT INTO user_backup_codes (user_id, code_hash) VALUES ($1, $2)',
      [userId, hash]
    );
  }

  return plainCodes;
}

function checkAndMarkTotpReplay(userId, secret, rawCode) {
  const cleanCode = String(rawCode || '').replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, replayed: false, cleanCode };
  }

  const replayKey = `totp_used:${userId}:${cleanCode}`;
  if (appCache.get(replayKey)) {
    return { valid: false, replayed: true, cleanCode };
  }

  const isValid = verifyTotp(secret, cleanCode, 1);
  if (!isValid) {
    return { valid: false, replayed: false, cleanCode };
  }

  appCache.set(replayKey, true, 90 * 1000);
  return { valid: true, replayed: false, cleanCode };
}

// POST /api/auth/login
router.post('/login', loginRateLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Укажите email и пароль' });

    const userRes = await db.query(`${USER_WITH_ROLE_SQL} WHERE LOWER(u.email) = $1`, [
      email.trim().toLowerCase()
    ]);

    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }

    const user = userRes.rows[0];
    const isMatch = await bcrypt.compare(password, user.password_hash);

    if (!isMatch) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }

    // Обязательная 2FA для всех пользователей:
    // 1. Если 2FA уже активирована — требуем подтверждение одноразовым кодом.
    if (user.totp_enabled && user.totp_secret_enc) {
      const preAuthToken = jwt.sign(
        { id: user.id, email: user.email, purpose: '2fa_verify' },
        JWT_SECRET,
        { expiresIn: '5m' }
      );
      return res.json({
        requires2FA: true,
        preAuthToken,
        email: user.email
      });
    }

    // 2. Первый вход или после сброса 2FA админом — генерируем секрет и QR-код для настройки.
    const secret = generateSecret(20);
    const encryptedSecret = encrypt(secret);

    await db.query(
      'UPDATE users SET totp_secret_enc = $1, totp_enabled = FALSE, totp_verified_at = NULL WHERE id = $2',
      [encryptedSecret, user.id]
    );

    const otpauthUrl = buildOtpAuthUrl(user.email, secret, 'DocFlow');
    const qrDataUrl = await generateQrDataUrl(otpauthUrl);

    const preAuthToken = jwt.sign(
      { id: user.id, email: user.email, purpose: '2fa_setup' },
      JWT_SECRET,
      { expiresIn: '10m' }
    );

    return res.json({
      requires2FASetup: true,
      preAuthToken,
      qrDataUrl,
      manualSecret: secret,
      otpauthUrl,
      email: user.email
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Ошибка сервера при авторизации' });
  }
});

// POST /api/auth/2fa/confirm-setup - Подтверждение первичной настройки 2FA и выдача резервных кодов
router.post('/2fa/confirm-setup', twoFaRateLimiter, async (req, res) => {
  try {
    const { preAuthToken, code } = req.body;
    const decoded = verifyPreAuthToken(preAuthToken, '2fa_setup');

    const userRes = await db.query(`${USER_WITH_ROLE_SQL} WHERE u.id = $1`, [decoded.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Пользователь не найден' });
    }

    const user = userRes.rows[0];
    if (!user.totp_secret_enc) {
      return res.status(400).json({ error: 'Секрет 2FA не инициализирован. Повторите вход.' });
    }

    const secret = decryptStrict(user.totp_secret_enc);
    const check = checkAndMarkTotpReplay(user.id, secret, code);
    if (!check.valid) {
      const msg = check.replayed
        ? 'Этот 6-значный код уже был использован. Дождитесь следующего кода.'
        : 'Неверный 6-значный код из приложения-аутентификатора';
      return res.status(401).json({ error: msg });
    }

    const backupCodes = await db.withTransaction(async (client) => {
      await client.query(
        'UPDATE users SET totp_enabled = TRUE, totp_verified_at = CURRENT_TIMESTAMP WHERE id = $1',
        [user.id]
      );
      return createAndStoreBackupCodes(client, user.id, 8);
    });

    invalidateUserCache(user.id);
    const { token, tokenPayload } = issueSessionToken(req, res, user);

    res.json({
      token,
      user: { ...tokenPayload, totp_enabled: true },
      backupCodes
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('2FA confirm-setup error:', err);
    res.status(500).json({ error: 'Ошибка активации двухфакторной аутентификации' });
  }
});

// POST /api/auth/2fa/verify - Проверка TOTP-кода или одноразового резервного кода
router.post('/2fa/verify', twoFaRateLimiter, async (req, res) => {
  try {
    const { preAuthToken, code } = req.body;
    const decoded = verifyPreAuthToken(preAuthToken, '2fa_verify');

    const userRes = await db.query(`${USER_WITH_ROLE_SQL} WHERE u.id = $1`, [decoded.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Пользователь не найден' });
    }

    const user = userRes.rows[0];
    if (!user.totp_enabled || !user.totp_secret_enc) {
      return res.status(400).json({ error: 'Двухфакторная аутентификация для аккаунта не настроена' });
    }

    const rawInput = String(code || '').trim();
    const digitsOnly = rawInput.replace(/[\s-]+/g, '');
    let authenticated = false;
    let usedBackupCode = false;
    let remainingBackupCodes = null;

    if (/^\d{6}$/.test(digitsOnly)) {
      const secret = decryptStrict(user.totp_secret_enc);
      const check = checkAndMarkTotpReplay(user.id, secret, digitsOnly);
      if (check.replayed) {
        return res.status(401).json({
          error: 'Этот код уже был использован. Дождитесь обновления таймера (30 сек).'
        });
      }
      authenticated = check.valid;
    } else {
      const normalizedBackup = normalizeBackupCode(rawInput);
      if (normalizedBackup.length >= 6) {
        const codesRes = await db.query(
          'SELECT id, code_hash FROM user_backup_codes WHERE user_id = $1 AND used_at IS NULL ORDER BY id ASC',
          [user.id]
        );

        for (const row of codesRes.rows) {
          if (await bcrypt.compare(normalizedBackup, row.code_hash)) {
            const useRes = await db.query(
              'UPDATE user_backup_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1 AND used_at IS NULL RETURNING id',
              [row.id]
            );
            if (useRes.rows.length === 1) {
              authenticated = true;
              usedBackupCode = true;
              remainingBackupCodes = Math.max(0, codesRes.rows.length - 1);
            }
            break;
          }
        }
      }
    }

    if (!authenticated) {
      return res.status(401).json({ error: 'Неверный код подтверждения или резервный код' });
    }

    const { token, tokenPayload } = issueSessionToken(req, res, user);
    res.json({
      token,
      user: { ...tokenPayload, totp_enabled: true },
      usedBackupCode,
      remainingBackupCodes
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('2FA verify error:', err);
    res.status(500).json({ error: 'Ошибка проверки кода подтверждения' });
  }
});

// POST /api/auth/2fa/regenerate-backup-codes - Перевыпуск резервных кодов с проверкой TOTP
router.post('/2fa/regenerate-backup-codes', authenticateToken, twoFaRateLimiter, async (req, res) => {
  try {
    const { code } = req.body;
    const userRes = await db.query('SELECT id, totp_enabled, totp_secret_enc FROM users WHERE id = $1', [req.user.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Пользователь не найден' });
    }

    const user = userRes.rows[0];
    if (!user.totp_enabled || !user.totp_secret_enc) {
      return res.status(400).json({ error: '2FA не активирована для этого аккаунта' });
    }

    const secret = decryptStrict(user.totp_secret_enc);
    const check = checkAndMarkTotpReplay(user.id, secret, code);
    if (!check.valid) {
      const msg = check.replayed
        ? 'Этот 6-значный код уже был использован. Дождитесь следующего кода.'
        : 'Неверный текущий 6-значный TOTP-код';
      return res.status(401).json({ error: msg });
    }

    const backupCodes = await db.withTransaction(async (client) => {
      return createAndStoreBackupCodes(client, user.id, 8);
    });

    res.json({ backupCodes });
  } catch (err) {
    console.error('2FA regenerate backup codes error:', err);
    res.status(500).json({ error: 'Ошибка перевыпуска резервных кодов' });
  }
});

// POST /api/auth/logout - Revoke active JWT sessions (token_version++) & clear auth cookie
router.post('/logout', authenticateTokenOptional, async (req, res) => {
  try {
    if (req.user && req.user.id) {
      await db.query(
        'UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = $1',
        [req.user.id]
      );
      invalidateUserCache(req.user.id);
    }
  } catch (err) {
    console.warn('[Logout] Failed to bump token_version:', err.message);
  }
  res.clearCookie('docflow_token', {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && req.secure
  });
  res.json({ success: true, message: 'Сессия завершена' });
});

// GET /api/auth/me
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const userRes = await db.query(`
      SELECT u.id, u.email, u.full_name, u.role, u.department, u.avatar_url, u.role_id, u.created_at,
             u.totp_enabled, u.totp_verified_at,
             (SELECT COUNT(*)::int FROM user_backup_codes bc WHERE bc.user_id = u.id AND bc.used_at IS NULL) AS backup_codes_remaining,
             r.code AS role_code, r.name AS role_name,
             COALESCE(json_agg(p.code) FILTER (WHERE p.code IS NOT NULL), '[]') AS permissions
      FROM users u
      LEFT JOIN roles r ON u.role_id = r.id
      LEFT JOIN role_permissions rp ON rp.role_id = r.id
      LEFT JOIN permissions p ON rp.permission_id = p.id
      WHERE u.id = $1
      GROUP BY u.id, r.code, r.name
    `, [req.user.id]);

    if (userRes.rows.length === 0) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json(userRes.rows[0]);
  } catch (err) {
    console.error('Auth/me error:', err);
    res.status(500).json({ error: 'Ошибка получения профиля' });
  }
});

// ==============================================================================
// ВОССТАНОВЛЕНИЕ ПАРОЛЯ ПО EMAIL (OAUTH2 SMTP)
// ==============================================================================

const RESET_TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/;

function getResetTtlMinutes() {
  const raw = parseInt(String(process.env.PASSWORD_RESET_TTL_MINUTES || '30'), 10);
  if (!Number.isFinite(raw)) return 30;
  return Math.min(120, Math.max(5, raw));
}

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
}

function maskEmail(email) {
  const clean = String(email || '').trim();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function isValidEmailSyntax(email) {
  const clean = String(email || '').trim();
  if (!clean || clean.length > 255 || /\s/.test(clean)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

// GET /api/auth/password-reset/status
router.get('/password-reset/status', async (req, res) => {
  try {
    const enabled = await systemMailer.isSystemMailConfigured();
    res.json({ enabled: Boolean(enabled) });
  } catch (err) {
    res.json({ enabled: false });
  }
});

// POST /api/auth/password-reset/request
router.post('/password-reset/request', passwordResetRateLimiter, async (req, res) => {
  try {
    const rawEmail = req.body && req.body.email ? String(req.body.email).trim().toLowerCase() : '';
    if (!isValidEmailSyntax(rawEmail)) {
      return res.status(400).json({ error: 'Укажите корректный адрес электронной почты' });
    }

    const enabled = await systemMailer.isSystemMailConfigured();
    if (!enabled) {
      return res.status(503).json({
        error: 'Восстановление пароля по почте не настроено. Обратитесь к администратору.'
      });
    }

    const neutralResponse = {
      success: true,
      message: 'Если учётная запись с таким email существует, на неё отправлена ссылка для сброса пароля.'
    };

    const userRes = await db.query(
      'SELECT id, email, full_name FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [rawEmail]
    );
    if (userRes.rows.length === 0) {
      return res.json(neutralResponse);
    }

    const user = userRes.rows[0];
    const ttlMinutes = getResetTtlMinutes();
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashResetToken(rawToken);
    const requestedIp = String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);

    const tokenId = await db.withTransaction(async (client) => {
      await client.query(
        "DELETE FROM password_reset_tokens WHERE expires_at < NOW() - INTERVAL '1 day'"
      );
      await client.query(
        'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
      );
      const insertRes = await client.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip)
         VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 minute'), $4)
         RETURNING id`,
        [user.id, tokenHash, ttlMinutes, requestedIp]
      );
      return insertRes.rows[0].id;
    });

    const resetUrl = `${systemMailer.getPublicAppOrigin(req)}/?reset_token=${encodeURIComponent(rawToken)}`;

    try {
      await systemMailer.sendPasswordResetEmail({
        to: user.email,
        fullName: user.full_name,
        resetUrl,
        ttlMinutes
      });
    } catch (mailErr) {
      await db.query(
        'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = $1',
        [tokenId]
      ).catch(() => {});
      console.error('[PasswordReset] Ошибка отправки письма восстановления для user_id=%s: %s', user.id, mailErr.message);
      return res.status(503).json({
        error: 'Не удалось отправить письмо восстановления. Попробуйте позже или обратитесь к администратору.'
      });
    }

    return res.json(neutralResponse);
  } catch (err) {
    console.error('[PasswordReset] Request error:', err.message);
    res.status(500).json({ error: 'Ошибка обработки запроса на восстановление пароля' });
  }
});

// GET /api/auth/password-reset/validate?token=...
router.get('/password-reset/validate', passwordResetRateLimiter, async (req, res) => {
  try {
    const rawToken = req.query && req.query.token ? String(req.query.token).trim() : '';
    if (!RESET_TOKEN_RE.test(rawToken)) {
      return res.status(400).json({
        valid: false,
        error: 'Ссылка для сброса пароля недействительна или истекла'
      });
    }

    const tokenHash = hashResetToken(rawToken);
    const resDb = await db.query(
      `SELECT t.id, t.expires_at, u.email
       FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = $1
         AND t.used_at IS NULL
         AND t.expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );

    if (resDb.rows.length === 0) {
      return res.status(400).json({
        valid: false,
        error: 'Ссылка для сброса пароля недействительна или истекла'
      });
    }

    const row = resDb.rows[0];
    res.json({
      valid: true,
      emailMasked: maskEmail(row.email),
      expiresAt: row.expires_at
    });
  } catch (err) {
    console.error('[PasswordReset] Validate error:', err.message);
    res.status(500).json({ valid: false, error: 'Ошибка проверки ссылки сброса пароля' });
  }
});

// POST /api/auth/password-reset/confirm
router.post('/password-reset/confirm', passwordResetRateLimiter, async (req, res) => {
  try {
    const rawToken = req.body && req.body.token ? String(req.body.token).trim() : '';
    const newPassword = req.body && typeof req.body.newPassword === 'string' ? req.body.newPassword : '';

    if (!RESET_TOKEN_RE.test(rawToken)) {
      return res.status(400).json({ error: 'Ссылка для сброса пароля недействительна или истекла' });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ error: 'Пароль должен содержать от 8 до 128 символов' });
    }

    const tokenHash = hashResetToken(rawToken);
    const passwordHash = await bcrypt.hash(newPassword, 10);

    const updatedUserId = await db.withTransaction(async (client) => {
      const tokRes = await client.query(
        `SELECT id, user_id, used_at, expires_at
         FROM password_reset_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash]
      );

      if (tokRes.rows.length === 0) {
        throw Object.assign(new Error('Ссылка для сброса пароля недействительна или истекла'), { status: 400 });
      }

      const tok = tokRes.rows[0];
      if (tok.used_at || new Date(tok.expires_at).getTime() <= Date.now()) {
        throw Object.assign(new Error('Ссылка для сброса пароля недействительна или истекла'), { status: 400 });
      }

      await client.query(
        'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 1) + 1 WHERE id = $2',
        [passwordHash, tok.user_id]
      );

      await client.query(
        'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND used_at IS NULL',
        [tok.user_id]
      );

      return tok.user_id;
    });

    invalidateUserCache(updatedUserId);

    res.json({
      success: true,
      message: 'Пароль успешно изменён. Все прежние сессии завершены. Войдите с новым паролем и кодом 2FA.'
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('[PasswordReset] Confirm error:', err.message);
    res.status(500).json({ error: 'Ошибка сохранения нового пароля' });
  }
});

router.issueSessionToken = issueSessionToken;
router.USER_WITH_ROLE_SQL = USER_WITH_ROLE_SQL;

module.exports = router;
