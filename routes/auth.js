const crypto = require('crypto');
const express = require('express');
const passport = require('passport');
const { UAParser } = require('ua-parser-js');
const router = express.Router();

const {
  signAccessToken,
  generateRefreshToken,
  hashToken,
  verifyAccessToken,
  ACCESS_TOKEN_MAX_AGE_MS,
  REFRESH_TOKEN_TTL_DAYS,
  REMEMBER_TOKEN_TTL_DAYS,
} = require('../utils/tokens');
const {
  createSession,
  getSessionByRawToken,
  rotateSession,
  revokeSession,
  getUserById,
  recordFailedLogin,
  auditLog,
  consoleLog,
  createOauthAppState,
  getOauthAppState,
  markOauthStateRetried,
  consumeOauthAppState,
  createAppAuthCode,
  consumeAppAuthCode,
  db,
} = require('../db');
const { isAppRequest } = require('../middleware/appMode');

// NEW: IP location utilities
const { updateUserLocation, normalizeIP } = require('../utils/ip-lookup');

const COOKIE_BASE = {
  httpOnly: true,
  secure: process.env.USE_SSL === 'true',
  sameSite: 'lax',
  path: '/',
};

function parseUtcDate(str) {
  if (!str) return new Date(0);
  const s = String(str).trim();
  if (s.includes('T') && s.endsWith('Z')) return new Date(s);
  return new Date(s.replace(' ', 'T') + 'Z');
}

function deviceInfoFrom(req) {
  const parser = new UAParser(req.headers['user-agent'] || '');
  const result = parser.getResult();
  return {
    device_type: result.device.type || 'desktop',
    browser: [result.browser.name, result.browser.version].filter(Boolean).join(' ') || 'Unknown browser',
    os: [result.os.name, result.os.version].filter(Boolean).join(' ') || 'Unknown OS',
    user_agent: req.headers['user-agent'] || null,
    ip_address: req.ip, // raw IP (may include ::ffff:)
  };
}

/**
 * Set authentication cookies and create the session.
 * Keeps one active session per platform ('web' vs 'app') so logging in on
 * Android does not log out the web dashboard (and vice versa).
 */
function setAuthCookies(res, user, req, remember, platform = 'web') {
  const safePlatform = platform === 'app' ? 'app' : 'web';

  // --- Revoke previous sessions only for the same platform ---
  const existingSessions = db.prepare(`
    SELECT id FROM sessions
    WHERE user_id = ? AND platform = ? AND revoked_at IS NULL
  `).all(user.id, safePlatform);
  if (existingSessions.length > 0) {
    const ids = existingSessions.map(s => s.id);
    db.prepare(`
      UPDATE sessions SET revoked_at = datetime('now')
      WHERE id IN (${ids.map(() => '?').join(',')})
    `).run(...ids);
  }

  // Determine refresh token lifetime
  const refreshDays = remember ? REMEMBER_TOKEN_TTL_DAYS : REFRESH_TOKEN_TTL_DAYS;
  const refreshMaxAge = refreshDays * 24 * 60 * 60 * 1000;

  // Create new session
  const accessToken = signAccessToken(user);
  const { raw, hash, expiresAt } = generateRefreshToken(refreshDays);
  const info = createSession.run({
    user_id: user.id,
    refresh_token_hash: hash,
    ...deviceInfoFrom(req),
    country: null,
    remember: remember ? 1 : 0,
    platform: safePlatform,
    expires_at: expiresAt,
  });

  // Set cookies
  res.cookie('access_token', accessToken, { ...COOKIE_BASE, maxAge: ACCESS_TOKEN_MAX_AGE_MS });
  res.cookie('refresh_token', raw, { ...COOKIE_BASE, maxAge: refreshMaxAge });
  res.cookie('session_id', String(info.lastInsertRowid), { ...COOKIE_BASE, maxAge: refreshMaxAge });

  // ---- Update IP location asynchronously ----
  const rawIp = req.ip || req.socket.remoteAddress || req.connection.remoteAddress || '';
  const normalizedIp = normalizeIP(rawIp);
  if (normalizedIp) {
    updateUserLocation(user.id, normalizedIp).catch(err =>
      console.error('[Auth] IP location update failed for user', user.id, err)
    );
  }
}

function verifyPkceChallenge(verifier, challenge) {
  if (typeof verifier !== 'string' || typeof challenge !== 'string' || verifier.length < 16 || !challenge) {
    return false;
  }
  const digest = crypto.createHash('sha256').update(verifier).digest();
  const b64url = digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const hex = digest.toString('hex');
  for (const candidate of [b64url, hex]) {
    if (candidate.length === challenge.length && crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(challenge))) {
      return true;
    }
  }
  return false;
}

// ── GET /auth/discord ──
router.get('/discord', (req, res, next) => {
  const isApp = req.query.app === '1';
  const remember = req.query.remember === '1';
  const codeChallenge = String(req.query.code_challenge || req.query.challenge || req.query.hash || '').trim();

  if (isApp && !codeChallenge) {
    return res.status(400).json({ error: 'code_challenge is required for app login' });
  }

  const state = crypto.randomBytes(24).toString('hex');
  const shouldTryPromptNone = req.query.prompt === 'none' || req.cookies.hc_returning === '1' || req.query.returning === '1';
  const promptMode = shouldTryPromptNone ? 'none' : 'default';

  createOauthAppState({
    state,
    isApp,
    codeChallenge: isApp ? codeChallenge : null,
    remember,
    promptMode,
  });

  res.cookie('remember_pref', remember ? '1' : '0', { ...COOKIE_BASE, maxAge: 10 * 60 * 1000 });

  const authOpts = { session: false, state };
  if (promptMode === 'none') {
    authOpts.prompt = 'none';
  }
  passport.authenticate('discord', authOpts)(req, res, next);
});

// ── GET /auth/discord/callback ──
router.get('/discord/callback', (req, res, next) => {
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  const savedState = stateParam ? getOauthAppState(stateParam) : null;

  // If Discord returned an error while using prompt=none, retry once without prompt=none
  if (req.query.error && savedState && savedState.prompt_mode === 'none' && !savedState.retried) {
    markOauthStateRetried(savedState.state);
    return passport.authenticate('discord', { session: false, state: savedState.state })(req, res, next);
  }

  if (!req.query.code) {
    const error = req.query.error || 'missing_code';
    recordFailedLogin.run(null, `oauth_${error}`, req.ip);
    if (savedState) consumeOauthAppState(savedState.state);
    if (savedState && savedState.is_app) {
      return res.redirect(`holyclash://auth?error=${encodeURIComponent(error)}`);
    }
    return res.redirect('/?login=failed&reason=' + encodeURIComponent(error));
  }

  passport.authenticate('discord', { session: false }, (err, user) => {
    if (err || !user) {
      const reason = err ? (err.message || String(err)) : 'oauth_denied';
      if (savedState) consumeOauthAppState(savedState.state);
      recordFailedLogin.run(null, reason, req.ip);
      consoleLog('auth', 'Discord OAuth login failed', { ip: req.ip, reason });
      if (savedState && savedState.is_app) {
        return res.redirect(`holyclash://auth?error=${encodeURIComponent('oauth_denied')}`);
      }
      return res.redirect('/?login=failed');
    }
    req.user = user;
    req.oauthSavedState = savedState ? consumeOauthAppState(savedState.state) : null;
    next();
  })(req, res, next);
}, (req, res) => {
  const savedState = req.oauthSavedState;
  const remember = savedState ? Boolean(savedState.remember) : req.cookies.remember_pref === '1';

  // Mark this browser / Custom Tab as a returning user for silent prompt=none next time
  res.cookie('hc_returning', '1', { ...COOKIE_BASE, maxAge: 365 * 24 * 60 * 60 * 1000 });
  res.clearCookie('remember_pref', COOKIE_BASE);

  if (savedState && savedState.is_app) {
    const code = crypto.randomBytes(32).toString('hex');
    createAppAuthCode({
      code,
      userId: req.user.id,
      codeChallenge: savedState.code_challenge,
      remember,
    });
    auditLog(req.user.id, 'app_login_code_issued', 'user', req.user.id, { via: 'discord_app' }, req.ip);
    return res.redirect(`holyclash://auth?code=${encodeURIComponent(code)}`);
  }

  setAuthCookies(res, req.user, req, remember, 'web');
  auditLog(req.user.id, 'login', 'user', req.user.id, { via: 'discord' }, req.ip);
  consoleLog('auth', `${req.user.username} logged in`, { userId: req.user.id, ip: req.ip });
  res.redirect('/dashboard');
});

// ── POST /auth/app/exchange (Android WebView exchanges 60s code + PKCE verifier for httpOnly cookies) ──
router.post('/app/exchange', (req, res) => {
  const { code, verifier, code_verifier } = req.body || {};
  const rawVerifier = verifier || code_verifier;
  if (!code || !rawVerifier) {
    return res.status(400).json({ error: 'code and verifier are required' });
  }

  const record = consumeAppAuthCode(String(code));
  if (!record) {
    return res.status(401).json({ error: 'Invalid or expired authorization code' });
  }

  if (!verifyPkceChallenge(String(rawVerifier), record.code_challenge)) {
    recordFailedLogin.run(null, 'app_pkce_mismatch', req.ip);
    return res.status(401).json({ error: 'Invalid PKCE verifier' });
  }

  const user = getUserById(record.user_id);
  if (!user || user.banned) {
    return res.status(403).json({ error: 'User unavailable or banned' });
  }

  setAuthCookies(res, user, req, Boolean(record.remember), 'app');
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  auditLog(user.id, 'login', 'user', user.id, { via: 'discord_app' }, req.ip);
  consoleLog('auth', `${user.username} logged in (Android app)`, { userId: user.id, ip: req.ip });

  res.json({
    ok: true,
    csrfToken: req.session.csrfToken,
    user: {
      id: user.id,
      username: user.username,
      avatar: user.avatar || null,
    },
  });
});

// ── POST /auth/refresh ──
router.post('/refresh', (req, res) => {
  const rawToken = req.cookies.refresh_token;
  const sessionId = req.cookies.session_id;
  if (!rawToken || !sessionId) {
    return res.status(401).json({ error: 'Missing refresh token', code: 'NO_TOKEN' });
  }

  const hash = hashToken(rawToken);
  const { session } = getSessionByRawToken(hash);

  if (!session || String(session.id) !== String(sessionId)) {
    return res.status(401).json({ error: 'Invalid or expired refresh token', code: 'INVALID_TOKEN' });
  }
  if (session.revoked_at) {
    return res.status(401).json({ error: 'Session revoked', code: 'REVOKED' });
  }
  if (parseUtcDate(session.expires_at) < new Date()) {
    return res.status(401).json({ error: 'Refresh token expired', code: 'EXPIRED' });
  }

  const user = getUserById(session.user_id);
  if (!user) {
    return res.status(401).json({ error: 'User not found', code: 'NO_USER' });
  }

  const refreshDays = session.remember ? REMEMBER_TOKEN_TTL_DAYS : REFRESH_TOKEN_TTL_DAYS;
  const refreshMaxAge = refreshDays * 24 * 60 * 60 * 1000;

  // Rotate refresh token
  const { raw, hash: newHash, expiresAt } = generateRefreshToken(refreshDays);
  rotateSession.run(newHash, expiresAt, session.id);

  // Issue new tokens
  const accessToken = signAccessToken(user);
  res.cookie('access_token', accessToken, { ...COOKIE_BASE, maxAge: ACCESS_TOKEN_MAX_AGE_MS });
  res.cookie('refresh_token', raw, { ...COOKIE_BASE, maxAge: refreshMaxAge });
  res.cookie('session_id', String(session.id), { ...COOKIE_BASE, maxAge: refreshMaxAge });

  const payload = verifyAccessToken(accessToken).payload;
  const expiresIn = payload ? Math.max(0, payload.exp - Math.floor(Date.now() / 1000)) : null;
  res.json({ ok: true, expiresIn });
});

// ── GET /auth/status ──
router.get('/status', (req, res) => {
  try {
    const token = req.cookies.access_token;
    let payload = null;
    let expired = false;

    if (token) {
      const verified = verifyAccessToken(token);
      payload = verified.payload;
      expired = verified.expired;
    }

    if (!payload || expired) {
      const rawToken = req.cookies.refresh_token;
      const sessionId = req.cookies.session_id;
      if (rawToken && sessionId) {
        const hash = hashToken(rawToken);
        const { session } = getSessionByRawToken(hash);
        if (session && String(session.id) === String(sessionId) && !session.revoked_at && parseUtcDate(session.expires_at) >= new Date()) {
          const user = getUserById(session.user_id);
          if (user && !user.banned) {
            const newAccessToken = signAccessToken(user);
            res.cookie('access_token', newAccessToken, { ...COOKIE_BASE, maxAge: ACCESS_TOKEN_MAX_AGE_MS });
            const newPayload = verifyAccessToken(newAccessToken).payload;
            const now = Math.floor(Date.now() / 1000);
            const expiresInSeconds = Math.max(0, (newPayload?.exp || now) - now);
            return res.json({
              authenticated: true,
              refreshed: true,
              expiresIn: expiresInSeconds,
              expiresAt: newPayload?.exp ? new Date(newPayload.exp * 1000).toISOString() : null,
              userId: user.id,
              username: user.username || null,
            });
          }
        }
      }
      return res.json({ authenticated: false, expired: Boolean(expired) });
    }

    const now = Math.floor(Date.now() / 1000);
    const expiresInSeconds = Math.max(0, (payload.exp || now) - now);

    return res.json({
      authenticated: true,
      expiresIn: expiresInSeconds,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      userId: payload.sub,
      username: payload.username || null,
    });
  } catch (err) {
    console.error('[Auth] Status error:', err);
    return res.json({ authenticated: false });
  }
});

// ── POST /auth/logout ──
router.post('/logout', (req, res) => {
  const sessionId = req.cookies.session_id;
  const token = req.cookies.access_token;
  const { payload } = token ? verifyAccessToken(token) : { payload: null };

  if (sessionId && payload) {
    revokeSession.run(sessionId, payload.sub);
    auditLog(payload.sub, 'logout', 'session', sessionId, null, req.ip);
  }

  res.clearCookie('access_token', COOKIE_BASE);
  res.clearCookie('refresh_token', COOKIE_BASE);
  res.clearCookie('session_id', COOKIE_BASE);
  if (isAppRequest(req) || req.headers.accept?.includes('application/json')) {
    return res.json({ ok: true });
  }
  res.redirect('/');
});

module.exports = router;
module.exports.setAuthCookies = setAuthCookies;
module.exports.verifyPkceChallenge = verifyPkceChallenge;