const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

/**
 * Drop-in express-session Store backed by better-sqlite3, keeping exact schema
 * compatibility with legacy connect-sqlite3 (`sessions` table: sid, expired, sess).
 */
module.exports = function createBetterSqliteSessionStore(session) {
  const Store = session.Store;
  const ONE_DAY_MS = 86400000;

  class BetterSqliteSessionStore extends Store {
    constructor(options = {}) {
      super(options);
      this.table = options.table || 'sessions';
      const dir = options.dir || path.join(__dirname);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const dbFile = options.db || 'sessions.sqlite';
      const fullPath = dbFile.includes(':memory:') ? dbFile : path.join(dir, dbFile);

      this.db = new Database(fullPath);
      this.db.pragma('journal_mode = WAL');
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${this.table} (sid PRIMARY KEY, expired, sess)`);

      this.cleanup();
      const timer = setInterval(() => this.cleanup(), ONE_DAY_MS);
      if (typeof timer.unref === 'function') timer.unref();
    }

    cleanup() {
      try {
        this.db.prepare(`DELETE FROM ${this.table} WHERE ? > expired`).run(Date.now());
      } catch (_) {}
    }

    get(sid, fn) {
      try {
        const row = this.db
          .prepare(`SELECT sess FROM ${this.table} WHERE sid = ? AND ? <= expired`)
          .get(sid, Date.now());
        if (!row) return fn(null, null);
        return fn(null, JSON.parse(row.sess));
      } catch (err) {
        return fn(err);
      }
    }

    set(sid, sess, fn) {
      try {
        const maxAge = sess?.cookie?.maxAge;
        const expired = Date.now() + (typeof maxAge === 'number' ? maxAge : ONE_DAY_MS);
        this.db
          .prepare(`INSERT OR REPLACE INTO ${this.table} (sid, expired, sess) VALUES (?, ?, ?)`)
          .run(sid, expired, JSON.stringify(sess));
        if (fn) fn(null);
      } catch (err) {
        if (fn) fn(err);
      }
    }

    destroy(sid, fn) {
      try {
        this.db.prepare(`DELETE FROM ${this.table} WHERE sid = ?`).run(sid);
        if (fn) fn(null);
      } catch (err) {
        if (fn) fn(err);
      }
    }

    touch(sid, sess, fn) {
      try {
        const maxAge = sess?.cookie?.maxAge;
        const expired = Date.now() + (typeof maxAge === 'number' ? maxAge : ONE_DAY_MS);
        this.db
          .prepare(`UPDATE ${this.table} SET expired = ? WHERE sid = ?`)
          .run(expired, sid);
        if (fn) fn(null);
      } catch (err) {
        if (fn) fn(err);
      }
    }
  }

  return BetterSqliteSessionStore;
};
