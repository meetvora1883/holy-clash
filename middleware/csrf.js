const crypto = require('crypto');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Generates a per-session CSRF token and exposes it to views as
// `csrfToken`. State-changing requests must echo it back either as a
// `_csrf` body field or an `x-csrf-token` header.
function csrfProtection(req, res, next) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  res.locals.csrfToken = req.session.csrfToken;

  if (SAFE_METHODS.has(req.method) || req.path === '/auth/app/exchange') {
    return next();
  }

  const provided = (req.body && req.body._csrf) || req.headers['x-csrf-token'];

  if (
    typeof provided !== 'string' ||
    provided.length !== req.session.csrfToken.length ||
    !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(req.session.csrfToken))
  ) {
    if (req.originalUrl.startsWith('/api/') || req.headers['x-app-client'] === '1' || req.headers['x-app-data'] === '1') {
      return res.status(403).json({ error: 'Invalid CSRF token' });
    }
    return res.status(403).send('Invalid CSRF token');
  }

  next();
}

module.exports = csrfProtection;