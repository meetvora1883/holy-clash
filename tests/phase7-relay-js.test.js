const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const { startRelayClient } = require('../relay/relay_client');

test('Phase 7 (Node.js Relay): GET, POST body, 302 redirect, 3x Set-Cookie, large binary, parallel, reconnect', async () => {
  const largePayload = crypto.randomBytes(300 * 1024);

  // 1. Local HTTP backend
  const backend = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        q: u.searchParams.get('q') || '',
        xff: req.headers['x-forwarded-for'] || '',
        proxySecret: req.headers['x-relay-proxy-secret'] || '',
      }));
    }
    if (u.pathname === '/echo' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: Buffer.concat(chunks).toString('utf8') }));
      });
      return;
    }
    if (u.pathname === '/oauth') {
      res.writeHead(302, { Location: 'https://discord.com/oauth2/authorize?test=1' });
      return res.end();
    }
    if (u.pathname === '/cookies') {
      res.writeHead(200, {
        'Set-Cookie': ['access_token=a1; Path=/; HttpOnly', 'refresh_token=r2; Path=/; HttpOnly', 'session_id=99; Path=/; HttpOnly'],
      });
      return res.end('ok');
    }
    if (u.pathname === '/large.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(largePayload);
    }
    if (u.pathname === '/slow') {
      const delay = Number(u.searchParams.get('delay') || 20);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ n: u.searchParams.get('n') }));
      }, delay);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = backend.address().port;

  // 2. Fake relay WebSocket server
  const relayHttp = http.createServer();
  const wss = new WebSocketServer({ server: relayHttp });
  const pending = new Map();
  let activeWs = null;
  let connections = 0;
  let onConnectResolve = null;

  wss.on('connection', (ws, req) => {
    assert.equal(req.headers['x-relay-secret'], 'js-relay-secret');
    connections++;
    activeWs = ws;
    if (onConnectResolve) {
      const r = onConnectResolve;
      onConnectResolve = null;
      r();
    }
    ws.on('message', (raw) => {
      const d = JSON.parse(raw.toString('utf8'));
      const slot = pending.get(d.id);
      if (!slot) return;
      if (d.type === 'resp_start') {
        slot.status = d.status;
        slot.headers = d.headers;
      } else if (d.type === 'resp_chunk') {
        slot.chunks.push(Buffer.from(d.b64, 'base64'));
      } else if (d.type === 'resp_end') {
        slot.resolve({ status: slot.status, headers: slot.headers, body: Buffer.concat(slot.chunks) });
        pending.delete(d.id);
      }
    });
  });

  await new Promise((r) => relayHttp.listen(0, '127.0.0.1', r));
  const relayPort = relayHttp.address().port;

  const waitConnected = () => activeWs && activeWs.readyState === 1
    ? Promise.resolve()
    : new Promise((r) => { onConnectResolve = r; });

  const client = startRelayClient({
    relayUrl: `ws://127.0.0.1:${relayPort}/ws`,
    relaySecret: 'js-relay-secret',
    localUrl: `http://127.0.0.1:${backendPort}`,
    relayName: 'HOLY CLASH',
  });

  const sendViaRelay = (id, method, p, opts = {}) => new Promise((resolve, reject) => {
    pending.set(id, { status: null, headers: {}, chunks: [], resolve, reject });
    const msg = {
      type: 'req',
      id,
      method,
      path: p,
      query: opts.query || '',
      headers: opts.headers || {},
    };
    if (opts.body) msg.b64 = Buffer.from(opts.body).toString('base64');
    if (opts.remoteIp) msg.remote_ip = opts.remoteIp;
    activeWs.send(JSON.stringify(msg));
  });

  try {
    await waitConnected();

    // 1. GET + XFF + Proxy secret
    const r1 = await sendViaRelay('r1', 'GET', '/hello', { query: 'q=knight', remoteIp: '203.0.113.5' });
    assert.equal(r1.status, 200);
    const j1 = JSON.parse(r1.body.toString('utf8'));
    assert.equal(j1.q, 'knight');
    assert.equal(j1.xff, '203.0.113.5');
    assert.equal(j1.proxySecret, 'js-relay-secret');

    // 2. POST body (both b64 and body_b64 as sent by Patel/Ludus relay)
    const r2 = await sendViaRelay('r2', 'POST', '/echo', {
      body: '{"action":"save"}',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r2.status, 200);
    assert.equal(JSON.parse(r2.body.toString('utf8')).received, '{"action":"save"}');

    const r2b = await new Promise((resolve) => {
      pending.set('r2b', { status: null, headers: {}, chunks: [], resolve });
      activeWs.send(JSON.stringify({
        type: 'req',
        id: 'r2b',
        method: 'POST',
        path: '/echo',
        query: '',
        headers: { 'Content-Type': 'application/json' },
        body_b64: Buffer.from('{"via":"patel_body_b64"}').toString('base64'),
      }));
    });
    assert.equal(r2b.status, 200);
    assert.equal(JSON.parse(r2b.body.toString('utf8')).received, '{"via":"patel_body_b64"}');

    // 3. 302 redirect preserved
    const r3 = await sendViaRelay('r3', 'GET', '/oauth');
    assert.equal(r3.status, 302);
    assert.equal(r3.headers.location, 'https://discord.com/oauth2/authorize?test=1');

    // 4. 3x Set-Cookie preserved
    const r4 = await sendViaRelay('r4', 'GET', '/cookies');
    assert.equal(r4.status, 200);
    assert.equal(r4.headers['Set-Cookie'].length, 3);
    assert.match(r4.headers['Set-Cookie'].join('; '), /access_token=a1.*refresh_token=r2.*session_id=99/);

    // 5. Large binary > 300KB
    const r5 = await sendViaRelay('r5', 'GET', '/large.png');
    assert.equal(r5.status, 200);
    assert.equal(Buffer.compare(r5.body, largePayload), 0);

    // 6. Parallel requests
    const par = await Promise.all([
      sendViaRelay('p1', 'GET', '/slow', { query: 'n=1&delay=90' }),
      sendViaRelay('p2', 'GET', '/slow', { query: 'n=2&delay=10' }),
      sendViaRelay('p3', 'GET', '/slow', { query: 'n=3&delay=50' }),
      sendViaRelay('p4', 'GET', '/slow', { query: 'n=4&delay=5' }),
    ]);
    assert.deepEqual(par.map((x) => JSON.parse(x.body.toString('utf8')).n), ['1', '2', '3', '4']);

    // 7. Reconnect after drop
    const prev = connections;
    const waitNext = new Promise((r) => { onConnectResolve = r; });
    activeWs.close();
    await waitNext;
    assert.ok(connections > prev);
    const rAfter = await sendViaRelay('ra', 'GET', '/hello', { query: 'q=reconnected' });
    assert.equal(JSON.parse(rAfter.body.toString('utf8')).q, 'reconnected');
  } finally {
    client.stop();
    wss.close();
    relayHttp.close();
    backend.close();
  }
});
