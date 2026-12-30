const { getBrand } = require('../config/brand');

function isAppRequest(req) {
  return req.headers['x-app-client'] === '1' || req.headers['x-app-data'] === '1';
}

function sanitizeUserForApp(user) {
  if (!user) return null;
  return {
    id: user.id,
    discord_id: user.discord_id,
    username: user.username,
    discriminator: user.discriminator || null,
    avatar: user.avatar || null,
    timezone: user.timezone || 'UTC',
    roles: Array.isArray(user.roles) ? user.roles : [],
    permissions: Array.isArray(user.permissions) ? user.permissions : [],
    isOwner: Boolean(user.isOwner),
    highestRolePosition: user.highestRolePosition || 0,
  };
}

function sanitizeGlobalSettings(gs) {
  if (!gs || typeof gs !== 'object') return {};
  const clone = { ...gs };
  delete clone.discordClientSecret;
  delete clone.webhookUrl;
  return clone;
}

const SKIP_LOCALS = new Set([
  'settings',
  '_locals',
  'cache',
  'resolveServerName',
  'reloadTranslations',
]);

function buildAppLocals(res, options) {
  const raw = { ...res.locals, ...(options && typeof options === 'object' ? options : {}) };
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SKIP_LOCALS.has(k)) continue;
    if (typeof v === 'function') continue;
    if (k === 'user') {
      out.user = sanitizeUserForApp(v);
    } else if (k === 'globalSettings') {
      out.globalSettings = sanitizeGlobalSettings(v);
    } else {
      out[k] = v;
    }
  }
  if (!out.brand) {
    out.brand = getBrand();
  }
  return out;
}

function appRenderMiddleware(req, res, next) {
  const origRender = res.render.bind(res);
  res.render = function (view, options, callback) {
    if (!isAppRequest(req)) {
      return origRender(view, options, callback);
    }
    const opts = typeof options === 'function' ? {} : (options || {});
    const locals = buildAppLocals(res, opts);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'X-App-Client, X-App-Data');
    return res.json({ view, locals });
  };
  next();
}

module.exports = {
  isAppRequest,
  sanitizeUserForApp,
  buildAppLocals,
  appRenderMiddleware,
};
