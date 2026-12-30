/**
 * HOLY CLASH IndexedDB Client Cache & Sync Store (Section 9)
 * Keyed strictly by `${serverOrigin}:${userId}` so multi-server and multi-user
 * caches never bleed across accounts or servers. Never stores auth tokens.
 */
(function (global) {
  const DB_NAME = 'holyclash_client_db';
  const DB_VERSION = 1;
  const MAX_CACHE_BYTES = 24 * 1024 * 1024; // 24 MB soft cap

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        return reject(new Error('IndexedDB unavailable'));
      }
      const req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pages')) {
          const pages = db.createObjectStore('pages', { keyPath: 'key' });
          pages.createIndex('scope', 'scope', { unique: false });
          pages.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('apiCache')) {
          const api = db.createObjectStore('apiCache', { keyPath: 'key' });
          api.createIndex('scope', 'scope', { unique: false });
          api.createIndex('topic', 'topic', { unique: false });
          api.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  function scopeOf(origin, userId) {
    return `${origin || location.origin}:${userId || 'anon'}`;
  }

  function stableHash(obj) {
    const str = typeof obj === 'string' ? obj : JSON.stringify(obj || {});
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= c + i;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16));
  }

  function txOp(storeName, mode, fn) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const result = fn(store, tx);
      tx.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
      tx.onerror = () => reject(tx.error);
    }));
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function enforceSizeLimit() {
    try {
      const db = await openDb();
      const all = [];
      for (const storeName of ['pages', 'apiCache']) {
        await new Promise((resolve) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).getAll();
          req.onsuccess = () => {
            for (const row of req.result || []) {
              all.push({ storeName, key: row.key, updatedAt: row.updatedAt || 0, sizeBytes: row.sizeBytes || 0 });
            }
            resolve();
          };
          req.onerror = () => resolve();
        });
      }
      let total = all.reduce((s, r) => s + r.sizeBytes, 0);
      if (total <= MAX_CACHE_BYTES) return;
      all.sort((a, b) => a.updatedAt - b.updatedAt);
      for (const item of all) {
        if (total <= MAX_CACHE_BYTES * 0.8) break;
        await txOp(item.storeName, 'readwrite', (s) => s.delete(item.key));
        total -= item.sizeBytes;
      }
    } catch (_) {
      // non-fatal
    }
  }

  const AppDb = {
    stableHash,

    async getPage(origin, userId, pathAndQuery) {
      const scope = scopeOf(origin, userId);
      const key = `${scope}:${pathAndQuery}`;
      const db = await openDb();
      const tx = db.transaction('pages', 'readonly');
      return reqToPromise(tx.objectStore('pages').get(key));
    },

    async putPage(origin, userId, pathAndQuery, payload) {
      const scope = scopeOf(origin, userId);
      const key = `${scope}:${pathAndQuery}`;
      const jsonStr = JSON.stringify(payload);
      const record = {
        key,
        scope,
        origin,
        userId: userId || 'anon',
        path: pathAndQuery,
        view: payload.view,
        locals: payload.locals,
        hash: stableHash(jsonStr),
        updatedAt: Date.now(),
        sizeBytes: jsonStr.length * 2,
      };
      await txOp('pages', 'readwrite', (s) => s.put(record));
      enforceSizeLimit();
      return record;
    },

    async getApi(origin, userId, url) {
      const scope = scopeOf(origin, userId);
      const key = `${scope}:${url}`;
      const db = await openDb();
      const tx = db.transaction('apiCache', 'readonly');
      return reqToPromise(tx.objectStore('apiCache').get(key));
    },

    async putApi(origin, userId, url, data, topic) {
      const scope = scopeOf(origin, userId);
      const key = `${scope}:${url}`;
      const jsonStr = JSON.stringify(data);
      const record = {
        key,
        scope,
        url,
        topic: topic || inferTopicFromUrl(url),
        data,
        hash: stableHash(jsonStr),
        updatedAt: Date.now(),
        sizeBytes: jsonStr.length * 2,
      };
      await txOp('apiCache', 'readwrite', (s) => s.put(record));
      enforceSizeLimit();
      return record;
    },

    async getMeta(origin, userId) {
      const key = scopeOf(origin, userId);
      const db = await openDb();
      const tx = db.transaction('meta', 'readonly');
      return reqToPromise(tx.objectStore('meta').get(key));
    },

    async putMeta(origin, userId, meta) {
      const key = scopeOf(origin, userId);
      return txOp('meta', 'readwrite', (s) => s.put({ key, ...meta, updatedAt: Date.now() }));
    },

    async purgeScope(origin, userId) {
      const scope = scopeOf(origin, userId);
      const db = await openDb();
      for (const storeName of ['pages', 'apiCache']) {
        await new Promise((resolve) => {
          const tx = db.transaction(storeName, 'readwrite');
          const idx = tx.objectStore(storeName).index('scope');
          const req = idx.openCursor(IDBKeyRange.only(scope));
          req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            } else {
              resolve();
            }
          };
          req.onerror = () => resolve();
        });
      }
      await txOp('meta', 'readwrite', (s) => s.delete(scope));
    },

    async purgeTopic(origin, userId, topic) {
      const scope = scopeOf(origin, userId);
      const db = await openDb();
      await new Promise((resolve) => {
        const tx = db.transaction('apiCache', 'readwrite');
        const idx = tx.objectStore('apiCache').index('topic');
        const req = idx.openCursor(IDBKeyRange.only(topic));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            if (cursor.value.scope === scope) cursor.delete();
            cursor.continue();
          } else {
            resolve();
          }
        };
        req.onerror = () => resolve();
      });
    },

    async clearAll() {
      const db = await openDb();
      for (const storeName of ['pages', 'apiCache', 'meta']) {
        await txOp(storeName, 'readwrite', (s) => s.clear());
      }
    },

    async getStats() {
      const db = await openDb();
      let count = 0;
      let totalBytes = 0;
      let lastUpdatedAt = 0;
      for (const storeName of ['pages', 'apiCache']) {
        await new Promise((resolve) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).getAll();
          req.onsuccess = () => {
            for (const r of req.result || []) {
              count++;
              totalBytes += r.sizeBytes || 0;
              if ((r.updatedAt || 0) > lastUpdatedAt) lastUpdatedAt = r.updatedAt;
            }
            resolve();
          };
          req.onerror = () => resolve();
        });
      }
      return { count, totalBytes, lastUpdatedAt };
    },
  };

  function inferTopicFromUrl(url) {
    if (!url) return 'general';
    if (url.includes('/api/warboard/my-hero') || url.includes('/api/warboard/heroes')) return 'hero_images';
    if (url.includes('/api/warboard/flags')) return 'flag_calls';
    if (url.includes('/api/warboard')) return 'warboard';
    if (url.includes('/api/attack-plans')) return 'attack_plans';
    if (url.includes('/api/members')) return 'members';
    if (url.includes('/api/events')) return 'events';
    if (url.includes('/api/roles') || url.includes('/api/permissions')) return 'roles';
    if (url.includes('/api/users')) return 'users';
    if (url.includes('/api/settings') || url.includes('/api/widgets')) return 'settings';
    if (url.includes('/api/notifications')) return 'notifications';
    if (url.includes('/api/sessions')) return 'sessions';
    if (url.includes('/api/translations')) return 'translations';
    if (url.includes('/api/commands') || url.includes('/api/system')) return 'bot';
    return 'general';
  }

  global.HolyClashDb = AppDb;
})(window);
