const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const http = require('node:http');

const { getBrand, truncateGraphemes, resolveServerName, getAppConfig, escapeHtml } = require('../config/brand');

test('Phase 1: brand defaults to HOLY CLASH and respects SERVER_NAME from env', () => {
  const prevName = process.env.SERVER_NAME;
  const prevShort = process.env.SERVER_SHORT_NAME;
  const prevTag = process.env.SERVER_TAGLINE;
  try {
    delete process.env.SERVER_NAME;
    delete process.env.SERVER_SHORT_NAME;
    delete process.env.SERVER_TAGLINE;

    const b1 = getBrand();
    assert.equal(b1.serverName, 'HOLY CLASH');
    assert.equal(b1.app, 'holy-clash-dashboard');

    process.env.SERVER_NAME = 'PATEL';
    process.env.SERVER_SHORT_NAME = 'PATEL';
    process.env.SERVER_TAGLINE = 'Guild dashboard and control room';
    const b2 = getBrand();
    assert.equal(b2.serverName, 'PATEL');
    assert.equal(b2.shortName, 'PATEL');
    assert.notEqual(b2.brandRevision, b1.brandRevision);

    const cfg = getAppConfig();
    assert.deepEqual(Object.keys(cfg).sort(), [
      'apiVersion',
      'app',
      'brandRevision',
      'minAppVersion',
      'serverName',
      'shortName',
      'tagline',
    ]);
    assert.equal(resolveServerName('{SERVER_NAME} Bot', b2), 'PATEL Bot');
  } finally {
    if (prevName === undefined) delete process.env.SERVER_NAME; else process.env.SERVER_NAME = prevName;
    if (prevShort === undefined) delete process.env.SERVER_SHORT_NAME; else process.env.SERVER_SHORT_NAME = prevShort;
    if (prevTag === undefined) delete process.env.SERVER_TAGLINE; else process.env.SERVER_TAGLINE = prevTag;
  }
});

test('Phase 1: 32-grapheme limit preserves non-English scripts and escapeHtml escapes XSS', () => {
  const hindi = 'क'.repeat(40);
  const cluster = 'क्ष'.repeat(20); // 20 grapheme clusters (>32 code units)
  assert.equal(Array.from(truncateGraphemes(hindi, 32)).length, 32);
  assert.equal(truncateGraphemes(cluster, 32), cluster);
  assert.equal(escapeHtml('<script>"x"</script>'), '&lt;script&gt;&quot;x&quot;&lt;/script&gt;');
});

test('Phase 1: /app/config and /manifest.json reflect SERVER_NAME dynamically', async () => {
  const prevName = process.env.SERVER_NAME;
  const app = express();
  app.get('/app/config', (req, res) => res.json(getAppConfig()));
  app.get('/manifest.json', (req, res) => {
    const b = getBrand();
    res.json({ name: b.serverName, short_name: b.shortName, description: b.tagline });
  });

  const srv = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    process.env.SERVER_NAME = 'PATEL';
    process.env.SERVER_SHORT_NAME = 'PATEL';
    const cfg = await (await fetch(`${base}/app/config`)).json();
    assert.equal(cfg.serverName, 'PATEL');
    assert.equal(cfg.app, 'holy-clash-dashboard');

    const manifest = await (await fetch(`${base}/manifest.json`)).json();
    assert.equal(manifest.name, 'PATEL');
    assert.equal(manifest.short_name, 'PATEL');
  } finally {
    srv.close();
    if (prevName === undefined) delete process.env.SERVER_NAME; else process.env.SERVER_NAME = prevName;
  }
});
