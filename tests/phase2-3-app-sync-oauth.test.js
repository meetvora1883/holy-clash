const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const http = require('node:http');

// Ensure isolated test DB and secrets before requiring app modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-p23-'));
process.env.DB_PATH = path.join(tmpDir, 'test.sqlite');
process.env.JWT_SECRET = 'test-jwt-secret-key-32-chars-minimum';
process.env.SESSION_SECRET = 'test-session-secret-key-32-chars';

const dbMod = require('../db');
const { appRenderMiddleware } = require('../middleware/appMode');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/roles');
const csrfProtection = require('../middleware/csrf');
const syncApi = require('../routes/api/sync');
const authRoutes = require('../routes/auth');

test('Phase 2/3: X-App-Data and X-App-Client return { view, locals } and enforce auth/permissions', async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: true }));
  app.use(appRenderMiddleware);
  app.use((req, res, next) => {
    res.locals.globalSettings = { appName: 'HOLY CLASH', discordClientSecret: 'TOP_SECRET', webhookUrl: 'https://secret' };
    if (req.headers['x-test-user'] === 'member') {
      req.user = { id: 1, discord_id: '111', username: 'Knight', roles: ['member'], permissions: ['view_dashboard'] };
      res.locals.user = req.user;
    }
    next();
  });

  app.get('/dashboard', requireAuth, requirePermission('view_dashboard'), (req, res) => {
    res.render('dashboard', { active: 'dashboard', stats: { totalUsers: 5 } });
  });
  app.get('/owner', requireAuth, requirePermission('owner_panel'), (req, res) => {
    res.render('owner', { active: 'owner' });
  });

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    // Unauthenticated app request -> 401 JSON
    const rUnauth = await fetch(`${base}/dashboard`, { headers: { 'X-App-Data': '1' } });
    assert.equal(rUnauth.status, 401);

    // Authenticated member -> { view: 'dashboard', locals: ... } without secrets
    const rDash = await fetch(`${base}/dashboard`, {
      headers: { 'X-App-Client': '1', 'x-test-user': 'member' },
    });
    assert.equal(rDash.status, 200);
    const dashJson = await rDash.json();
    assert.equal(dashJson.view, 'dashboard');
    assert.equal(dashJson.locals.active, 'dashboard');
    assert.equal(dashJson.locals.stats.totalUsers, 5);
    assert.equal(dashJson.locals.globalSettings.discordClientSecret, undefined);
    assert.equal(dashJson.locals.globalSettings.webhookUrl, undefined);

    // Forbidden route -> 403 JSON { view: 'error', ... }
    const rOwner = await fetch(`${base}/owner`, {
      headers: { 'X-App-Data': '1', 'x-test-user': 'member' },
    });
    assert.equal(rOwner.status, 403);
    const ownerJson = await rOwner.json();
    assert.equal(ownerJson.view, 'error');
  } finally {
    srv.close();
  }
});

test('Phase 5 (DB): SQLite triggers bump data_versions and /api/sync/versions filters by permissions', async () => {
  const before = Object.fromEntries(dbMod.getDataVersions().map(r => [r.topic, r.version]));
  dbMod.db.prepare(`INSERT INTO members (discord_id, username) VALUES ('999001', 'Paladin')`).run();
  const after = Object.fromEntries(dbMod.getDataVersions().map(r => [r.topic, r.version]));
  assert.equal(after.members, before.members + 1);

  const app = express();
  app.use((req, res, next) => {
    req.user = { id: 42, permissions: ['view_dashboard', 'view_warboard'] };
    next();
  });
  app.use('/api/sync', syncApi);

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const res = await fetch(`${base}/api/sync/versions`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.userId, 42);
    assert.ok(data.versions.dashboard >= 1);
    assert.ok(data.versions.warboard >= 1);
    assert.ok(data.versions.settings >= 1);
    // Should NOT include topics user has no permission for
    assert.equal(data.versions.members, undefined);
    assert.equal(data.versions.roles, undefined);
    assert.equal(data.versions.bot, undefined);
  } finally {
    srv.close();
  }
});

test('Phase 3 (Auth): multi-platform sessions stay independent and PKCE /auth/app/exchange is single-use', async () => {
  const user = dbMod.findOrCreateUser({
    discord_id: '555123456',
    username: 'SirLancelot',
    discriminator: null,
    avatar: null,
    banner: null,
    email: null,
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: true }));
  app.use(csrfProtection);
  app.use('/auth', authRoutes);

  // Helper route to simulate web login using setAuthCookies
  app.post('/test-web-login', (req, res) => {
    authRoutes.setAuthCookies(res, user, req, false, 'web');
    res.json({ ok: true });
  });

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    // 1. Get CSRF for test-web-login
    const tokRes = await fetch(`${base}/auth/status`);
    const sessCookie = tokRes.headers.get('set-cookie')?.split(';')[0] || '';
    // Directly create a web session via setAuthCookies mock req/res or test DB
    const fakeRes = { cookie() {}, clearCookie() {} };
    const fakeReq = { headers: {}, ip: '127.0.0.1', socket: {} };
    authRoutes.setAuthCookies(fakeRes, user, fakeReq, false, 'web');

    const webSessionsBefore = dbMod.db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND platform = 'web' AND revoked_at IS NULL`
    ).all(user.id);
    assert.equal(webSessionsBefore.length, 1);

    // 2. Create PKCE challenge & 60s code
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const code = crypto.randomBytes(24).toString('hex');
    dbMod.createAppAuthCode({ code, userId: user.id, codeChallenge: challenge, remember: true });

    // Wrong verifier fails
    const badRes = await fetch(`${base}/auth/app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, verifier: 'wrong-verifier-value-1234567890' }),
    });
    assert.equal(badRes.status, 401);

    // Re-issue fresh code and exchange with valid verifier
    const code2 = crypto.randomBytes(24).toString('hex');
    dbMod.createAppAuthCode({ code: code2, userId: user.id, codeChallenge: challenge, remember: true });
    const okRes = await fetch(`${base}/auth/app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code2, verifier }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.ok(okJson.csrfToken);
    const setCookies = okRes.headers.getSetCookie ? okRes.headers.getSetCookie() : [okRes.headers.get('set-cookie')];
    const joined = setCookies.join('; ');
    assert.match(joined, /access_token=/);
    assert.match(joined, /refresh_token=/);
    assert.match(joined, /session_id=/);

    // Replay of same code2 must fail 401
    const replayRes = await fetch(`${base}/auth/app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code2, verifier }),
    });
    assert.equal(replayRes.status, 401);

    // Confirm web session is STILL active alongside app session
    const webAfter = dbMod.db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND platform = 'web' AND revoked_at IS NULL`
    ).all(user.id);
    const appAfter = dbMod.db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND platform = 'app' AND revoked_at IS NULL`
    ).all(user.id);
    assert.equal(webAfter.length, 1);
    assert.equal(appAfter.length, 1);
  } finally {
    srv.close();
  }
});
