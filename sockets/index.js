const cookie = require('cookie');
const { verifyAccessToken } = require('../utils/tokens');
const { getUserById, getDataVersions } = require('../db');

function parseCookies(header) {
  return header ? cookie.parse(header) : {};
}

function initSockets(io) {
  io.use((socket, next) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const raw = cookies.access_token;
    const { payload } = raw ? verifyAccessToken(raw) : { payload: null };
    if (!payload) return next(new Error('Unauthorized'));

    const user = getUserById(payload.sub);
    if (!user) return next(new Error('Unauthorized'));

    socket.user = user;
    next();
  });

  io.on('connection', (socket) => {
    socket.join(`user:${socket.user.id}`);

    socket.on('disconnect', () => {
      // no-op for now; hook for presence tracking if needed later
    });
  });

  return io;
}

// Helper other parts of the app can use to push a live notification,
// e.g. require('../sockets').notifyUser(io, userId, {...})
function notifyUser(io, userId, payload) {
  io.to(`user:${userId}`).emit('notification', payload);
}

function startDataVersionWatcher(io, intervalMs = 1500) {
  const lastSeen = new Map();
  for (const row of getDataVersions()) {
    lastSeen.set(row.topic, row.version);
  }
  const timer = setInterval(() => {
    try {
      const rows = getDataVersions();
      for (const row of rows) {
        const prev = lastSeen.get(row.topic);
        if (prev !== undefined && row.version !== prev) {
          io.emit('data:changed', {
            topic: row.topic,
            version: row.version,
            updatedAt: row.updated_at,
          });
        }
        lastSeen.set(row.topic, row.version);
      }
    } catch (_) {
      // ignore transient errors
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { initSockets, notifyUser, startDataVersionWatcher };
