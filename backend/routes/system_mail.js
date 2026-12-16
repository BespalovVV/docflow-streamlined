const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { authenticateToken, authenticateTokenOptional, requireAdmin } = require('../middleware/auth');
const { appCache } = require('../utils/cache');
const systemMailer = require('../utils/system_mailer');

const STATE_CACHE_PREFIX = 'sysmail_oauth_state:';
const STATE_TTL_MS = 10 * 60 * 1000;

function isValidEmail(raw) {
  const email = String(raw || '').trim();
  if (!email || email.length > 255 || /\s/.test(email)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function redirectWithOAuthOutcome(req, res, { success = false, error = '' }) {
  const origin = systemMailer.getPublicAppOrigin(req);
  const url = new URL(origin);
  if (success) {
    url.searchParams.set('mail_oauth', 'success');
  } else if (error) {
    url.searchParams.set('mail_oauth_error', String(error).slice(0, 300));
  }
  url.hash = 'users';
  return res.redirect(302, url.toString());
}

// GET /api/admin/system-mail/status
router.get('/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const status = await systemMailer.getSystemMailDiagnosticStatus(req);
    res.json(status);
  } catch (err) {
    console.error('[SystemMail] Ошибка получения статуса:', err.message);
    res.status(500).json({ error: 'Не удалось получить статус системной почты' });
  }
});

// POST /api/admin/system-mail/oauth/start
router.post('/oauth/start', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const cfg = systemMailer.getSystemMailConfig();
    const missing = [];
    if (!cfg.user) missing.push('SYSTEM_MAIL_USER');
    if (!cfg.clientId) missing.push('SYSTEM_MAIL_OAUTH_CLIENT_ID');
    if (!cfg.clientSecret) missing.push('SYSTEM_MAIL_OAUTH_CLIENT_SECRET');
    if (!cfg.authUrl) missing.push('SYSTEM_MAIL_OAUTH_AUTH_URL');
    if (!cfg.tokenUrl) missing.push('SYSTEM_MAIL_OAUTH_TOKEN_URL');

    if (missing.length > 0) {
      return res.status(400).json({
        error: `Перед OAuth2-подключением заполните переменные .env: ${missing.join(', ')}`
      });
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const redirectUri = systemMailer.getOAuthRedirectUri(req);

    appCache.set(
      `${STATE_CACHE_PREFIX}${state}`,
      {
        adminUserId: req.user.id,
        redirectUri
      },
      STATE_TTL_MS
    );

    const authorizeUrl = systemMailer.buildOAuth2AuthorizeUrl(cfg, redirectUri, state);
    res.json({ authorizeUrl, redirectUri });
  } catch (err) {
    console.error('[SystemMail] Ошибка инициализации OAuth2:', err.message);
    res.status(400).json({ error: err.message || 'Не удалось сформировать ссылку OAuth2' });
  }
});

// GET /api/admin/system-mail/oauth/callback
router.get('/oauth/callback', authenticateTokenOptional, async (req, res) => {
  try {
    if (!req.user || (req.user.role !== 'ADMIN' && req.user.role_code !== 'admin')) {
      return redirectWithOAuthOutcome(req, res, {
        error: 'Подключение системной почты OAuth2 доступно только авторизованному администратору.'
      });
    }

    const state = String(req.query.state || '').trim();
    if (!state) {
      return redirectWithOAuthOutcome(req, res, {
        error: 'Отсутствует параметр безопасности state при возврате от OAuth2-провайдера.'
      });
    }

    const cacheKey = `${STATE_CACHE_PREFIX}${state}`;
    const stateData = appCache.get(cacheKey);
    appCache.delete(cacheKey);

    if (!stateData || Number(stateData.adminUserId) !== Number(req.user.id)) {
      return redirectWithOAuthOutcome(req, res, {
        error: 'Недействительный или просроченный OAuth2 state. Запустите подключение повторно.'
      });
    }

    if (req.query.error) {
      const desc = req.query.error_description || req.query.error;
      return redirectWithOAuthOutcome(req, res, {
        error: `OAuth2-провайдер отклонил авторизацию: ${desc}`
      });
    }

    const code = String(req.query.code || '').trim();
    if (!code) {
      return redirectWithOAuthOutcome(req, res, {
        error: 'OAuth2-провайдер не передал код авторизации.'
      });
    }

    const cfg = systemMailer.getSystemMailConfig();
    const tokenData = await systemMailer.exchangeOAuth2Code(cfg, code, stateData.redirectUri);
    const refreshToken = String(tokenData.refresh_token || '').trim();

    if (!refreshToken) {
      return redirectWithOAuthOutcome(req, res, {
        error:
          'Провайдер не вернул refresh_token. Удалите приложение из выданных разрешений в аккаунте почты и повторите подключение с подтверждением доступа.'
      });
    }

    await systemMailer.saveStoredRefreshToken({
      refreshToken,
      cfg,
      userId: req.user.id
    });

    return redirectWithOAuthOutcome(req, res, { success: true });
  } catch (err) {
    console.error('[SystemMail] Ошибка OAuth2 callback:', err.message);
    return redirectWithOAuthOutcome(req, res, {
      error: err.message || 'Ошибка завершения OAuth2-подключения системной почты.'
    });
  }
});

// POST /api/admin/system-mail/oauth/disconnect
router.post('/oauth/disconnect', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await systemMailer.clearStoredRefreshToken();
    res.json({
      success: true,
      message: 'Сохранённый в БД OAuth2 refresh_token удалён.'
    });
  } catch (err) {
    console.error('[SystemMail] Ошибка удаления OAuth2 токена:', err.message);
    res.status(500).json({ error: 'Не удалось удалить сохранённый токен' });
  }
});

// POST /api/admin/system-mail/test
router.post('/test', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const rawTo = req.body && req.body.to ? String(req.body.to).trim() : '';
    const to = rawTo || req.user.email;
    if (!isValidEmail(to)) {
      return res.status(400).json({ error: 'Укажите корректный email получателя для тестового письма' });
    }

    const isConfigured = await systemMailer.isSystemMailConfigured();
    if (!isConfigured) {
      return res.status(400).json({
        error: 'Системная почта ещё не готова к отправке: проверьте переменные .env и наличие OAuth2 refresh_token.'
      });
    }

    const result = await systemMailer.sendTestEmail({
      to,
      requestedByEmail: req.user.email
    });

    res.json({
      success: true,
      to,
      messageId: result.messageId,
      provider: result.provider,
      smtpHost: result.smtpHost
    });
  } catch (err) {
    console.error('[SystemMail] Ошибка тестовой отправки:', err.message);
    res.status(502).json({
      error: `Не удалось отправить тестовое письмо: ${err.message}`
    });
  }
});

module.exports = router;
