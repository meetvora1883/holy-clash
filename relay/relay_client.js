/**
 * HOLY CLASH Node.js Relay Client (relay/relay_client.js)
 *
 * Connects outbound via WebSocket to RELAY_URL and forwards incoming HTTP
 * requests concurrently to LOCAL_URL (the local Express server).
 *
 * Features:
 * - Preserves raw request bodies (base64 "b64" or "body") for POST/PUT/PATCH/refresh.
 * - Uses Node http/https directly so redirects are NEVER followed and compressed
 *   bytes pass through unmodified (matching Content-Encoding).
 * - Preserves repeated Set-Cookie headers as an array without collapsing.
 * - Handles concurrent requests in parallel.
 * - Forwards client IP safely with X-Relay-Proxy-Secret.
 * - Exponential backoff reconnect (1s -> 60s) with 30s WebSocket ping heartbeat.
 */
require('dotenv').config();

const http = require('http');
const https = require('https');
const { URL } = require('url');
const WebSocket = require('ws');

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'host',
]);

function loadRelayConfig(overrides = {}) {
  const relayUrl = String(overrides.relayUrl ?? process.env.RELAY_URL ?? '').trim();
  const relaySecret = String(overrides.relaySecret ?? process.env.RELAY_SECRET ?? '');
  const port = process.env.PORT || '3000';
  const localUrl = String(overrides.localUrl ?? process.env.LOCAL_URL ?? `http://127.0.0.1:${port}`).trim().replace(/\/+$/, '');
  const relayName = String(overrides.relayName ?? (process.env.RELAY_NAME || process.env.SERVER_NAME || 'HOLY CLASH')).trim();
  const relayMount = String(overrides.relayMount ?? (process.env.RELAY_MOUNT || process.env.RELAY_MOUNT_PATH || '/')).trim() || '/';
  const allowInsecureWs = overrides.allowInsecureWs ?? (process.env.RELAY_ALLOW_INSECURE_WS === '1');
  return { relayUrl, relaySecret, localUrl, relayName, relayMount, allowInsecureWs };
}

function decodeRequestBody(d) {
  const b64 = d.body_b64 || d.b64;
  if (b64) return Buffer.from(b64, 'base64');
  if (d.body !== undefined && d.body !== null) {
    return Buffer.isBuffer(d.body) ? d.body : Buffer.from(String(d.body), 'utf8');
  }
  return null;
}

function buildUpstreamHeaders(rawHeaders, relaySecret, remoteIp) {
  const headers = {};
  if (Array.isArray(rawHeaders)) {
    for (const pair of rawHeaders) {
      if (Array.isArray(pair) && pair.length >= 2) {
        const k = String(pair[0]);
        if (!HOP_BY_HOP.has(k.toLowerCase())) {
          headers[k] = String(pair[1]);
        }
      }
    }
  } else if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined || v === null) continue;
      headers[k] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
    }
  }

  const forwardedIp = remoteIp || headers['X-Forwarded-For'] || headers['x-forwarded-for'];
  if (forwardedIp) {
    headers['X-Forwarded-For'] = String(forwardedIp);
    headers['X-Relay-Proxy-Secret'] = relaySecret;
  }
  return headers;
}

function buildResponseHeaders(nodeHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(nodeHeaders || {})) {
    const low = k.toLowerCase();
    if (HOP_BY_HOP.has(low) || low === 'set-cookie' || v === undefined) continue;
    out[k] = v;
  }
  if (Array.isArray(nodeHeaders?.['set-cookie']) && nodeHeaders['set-cookie'].length > 0) {
    out['Set-Cookie'] = nodeHeaders['set-cookie'];
  } else if (typeof nodeHeaders?.['set-cookie'] === 'string') {
    out['Set-Cookie'] = [nodeHeaders['set-cookie']];
  }
  return out;
}

function validateRelaySecurity(config) {
  try {
    const u = new URL(config.relayUrl);
    const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (u.protocol === 'ws:' && !isLocal) {
      console.warn(
        '[Relay-JS] WARNING: RELAY_URL uses unencrypted ws://. Cookies, OAuth codes, and RELAY_SECRET can be intercepted. Use wss:// via Caddy or Cloudflare Tunnel.'
      );
    }
  } catch (_) {}
}

function handleRelayRequest(ws, config, d) {
  const reqId = d.id;
  let started = false;

  const sendJson = (obj) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  };

  try {
    const rawPath = d.path && String(d.path).startsWith('/') ? String(d.path) : '/' + String(d.path || '');
    const query = d.query ? `?${d.query}` : '';
    const targetUrl = new URL(`${config.localUrl}${rawPath}${query}`);
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const method = String(d.method || 'GET').toUpperCase();
    const body = decodeRequestBody(d);
    const headers = buildUpstreamHeaders(d.headers, config.relaySecret, d.remote_ip);
    if (body) {
      headers['Content-Length'] = String(body.length);
    }

    const req = transport.request(
      targetUrl,
      { method, headers, timeout: 30000 },
      (resp) => {
        started = true;
        sendJson({
          type: 'resp_start',
          id: reqId,
          status: resp.statusCode || 502,
          headers: buildResponseHeaders(resp.headers),
        });

        resp.on('data', (chunk) => {
          if (chunk && chunk.length > 0) {
            // Send in <= 32KB slices
            for (let off = 0; off < chunk.length; off += 32768) {
              const slice = chunk.subarray(off, Math.min(off + 32768, chunk.length));
              sendJson({
                type: 'resp_chunk',
                id: reqId,
                b64: slice.toString('base64'),
              });
            }
          }
        });

        resp.on('end', () => {
          sendJson({ type: 'resp_end', id: reqId });
        });

        resp.on('error', (err) => {
          console.warn('[Relay-JS] Upstream response error:', err.message);
          sendJson({ type: 'resp_end', id: reqId, aborted: true });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Upstream timeout'));
    });

    req.on('error', (err) => {
      console.warn(`[Relay-JS] Request ${reqId} failed:`, err.message);
      if (!started) {
        sendJson({
          type: 'resp_start',
          id: reqId,
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
        sendJson({
          type: 'resp_chunk',
          id: reqId,
          b64: Buffer.from('{"error":"Upstream unavailable"}').toString('base64'),
        });
        sendJson({ type: 'resp_end', id: reqId });
      } else {
        sendJson({ type: 'resp_end', id: reqId, aborted: true });
      }
    });

    if (body) req.write(body);
    req.end();
  } catch (err) {
    console.warn(`[Relay-JS] Request ${reqId} setup failed:`, err.message);
    if (!started) {
      sendJson({ type: 'resp_start', id: reqId, status: 502, headers: {} });
    }
    sendJson({ type: 'resp_end', id: reqId, aborted: true });
  }
}

function startRelayClient(overrides = {}) {
  const config = loadRelayConfig(overrides);
  if (!config.relayUrl || !config.relaySecret) {
    throw new Error('RELAY_URL and RELAY_SECRET are required to start relay client');
  }
  validateRelaySecurity(config);

  let stopped = false;
  let delayMs = 1000;
  let activeWs = null;
  let reconnectTimer = null;
  let pingTimer = null;

  function connect() {
    if (stopped) return;
    console.log(`[Relay-JS] Connecting to ${config.relayUrl} -> ${config.localUrl}`);
    const ws = new WebSocket(config.relayUrl, {
      headers: {
        'X-Relay-Secret': config.relaySecret,
        'X-Relay-Mount': config.relayMount,
        'X-Relay-Name': config.relayName,
      },
      maxPayload: 32 * 1024 * 1024,
      handshakeTimeout: 10000,
    });
    activeWs = ws;

    ws.on('open', () => {
      delayMs = 1000;
      console.log(`[Relay-JS] Connected to relay as ${config.relayName}`);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.ping(); } catch (_) {}
        }
      }, 30000);
      if (typeof pingTimer.unref === 'function') pingTimer.unref();
    });

    ws.on('message', (raw) => {
      try {
        const d = JSON.parse(raw.toString('utf8'));
        if (d && d.type === 'req') {
          handleRelayRequest(ws, config, d);
        }
      } catch (_) {}
    });

    const scheduleReconnect = () => {
      clearInterval(pingTimer);
      if (stopped) return;
      const wait = delayMs;
      delayMs = Math.min(delayMs * 2, 60000);
      reconnectTimer = setTimeout(connect, wait);
      if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
    };

    ws.on('close', (code) => {
      if (!stopped) console.warn(`[Relay-JS] Disconnected (code ${code}), reconnecting in ${delayMs}ms`);
      scheduleReconnect();
    });

    ws.on('error', (err) => {
      if (!stopped) console.warn('[Relay-JS] WebSocket error:', err.message);
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      if (activeWs) {
        try { activeWs.close(); } catch (_) {}
      }
    },
  };
}

if (require.main === module) {
  startRelayClient();
}

module.exports = {
  loadRelayConfig,
  decodeRequestBody,
  buildUpstreamHeaders,
  buildResponseHeaders,
  handleRelayRequest,
  startRelayClient,
};
