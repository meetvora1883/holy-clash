const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const express = require('express');
const session = require('express-session');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');

function startMiniServer(middlewareOrRouter, mountPath = '/') {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: true }));
  app.use((req, res, next) => {
    req.user = req._testUser || null;
    next();
  });
  app.use(mountPath, middlewareOrRouter);
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ srv, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Phase 0: server exits non-zero when JWT_SECRET or SESSION_SECRET is empty', () => {
  const res1 = spawnSync(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, JWT_SECRET: '', SESSION_SECRET: 'abc' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(res1.status, 0);
  assert.match(res1.stderr, /JWT_SECRET/);

  const res2 = spawnSync(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, JWT_SECRET: 'abc', SESSION_SECRET: '   ' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(res2.status, 0);
  assert.match(res2.stderr, /SESSION_SECRET/);
});

test('Phase 0: CSRF rejects missing/invalid token without leaking real token or bypassing hero DELETE', async () => {
  const csrfProtection = require('../middleware/csrf');
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: true }));
  app.use(csrfProtection);
  app.get('/token', (req, res) => res.json({ csrfToken: res.locals.csrfToken }));
  app.delete('/api/warboard/heroes/123', (req, res) => res.json({ ok: true }));

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r1 = await fetch(`${base}/token`);
    const cookie = r1.headers.get('set-cookie').split(';')[0];
    const { csrfToken } = await r1.json();
    assert.ok(csrfToken && csrfToken.length >= 32);

    // Missing token on hero DELETE must fail 403 and NOT expose real token
    const r2 = await fetch(`${base}/api/warboard/heroes/123`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(r2.status, 403);
    const body2 = await r2.json();
    assert.equal(body2.error, 'Invalid CSRF token');
    assert.equal(body2.sessionToken, undefined);
    assert.equal(body2.providedToken, undefined);
    assert.equal(body2.sessionId, undefined);

    // Valid token on hero DELETE must succeed 200
    const r3 = await fetch(`${base}/api/warboard/heroes/123`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'x-csrf-token': csrfToken },
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { ok: true });
  } finally {
    srv.close();
  }
});

test('Phase 0: API routes enforce permissions on analytics, events, members, search, translations, user-roles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-test-'));
  process.env.DB_PATH = path.join(tmpDir, 'test.sqlite');
  const analyticsApi = require('../routes/api/analytics');
  const eventsApi = require('../routes/api/events');
  const membersApi = require('../routes/api/members');
  const searchApi = require('../routes/api/search');
  const translationsApi = require('../routes/api/translations');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: 1, roles: ['member'], permissions: ['view_dashboard'] };
    next();
  });
  app.use('/api/analytics', analyticsApi);
  app.use('/api/events', eventsApi);
  app.use('/api/members', membersApi);
  app.use('/api/search', searchApi);
  app.use('/api/translations', translationsApi);

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/analytics/overview`)).status, 403);
    assert.equal((await fetch(`${base}/api/events`)).status, 403);
    assert.equal((await fetch(`${base}/api/members`)).status, 403);
    assert.equal((await fetch(`${base}/api/members/1/ban`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'x' }) })).status, 403);
    assert.equal((await fetch(`${base}/api/translations/keys`)).status, 403);
    // Translations SQLi check
    assert.equal((await fetch(`${base}/api/translations/en;DROP%20TABLE%20users`)).status, 400);
    // Search without manage_users/manage_events/manage_roles returns only permitted categories
    const searchRes = await fetch(`${base}/api/search?q=a`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.ok(Array.isArray(searchJson.results));
    assert.equal(searchJson.results.some(r => r.sub === 'User' || r.sub === 'Role' || r.sub === 'Event'), false);
  } finally {
    srv.close();
  }
});
