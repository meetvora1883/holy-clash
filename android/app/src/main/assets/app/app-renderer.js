/**
 * HOLY CLASH Bundled EJS Page Renderer & Offline/Sync Controller (Sections 5, 6, 9)
 *
 * 1. Immediately displays bundled skeleton + cached page from IndexedDB.
 * 2. Renders bundled EJS templates locally using ejs.min.js + window.__EJS_TEMPLATES__.
 * 3. Executes page scripts cleanly ONCE per visit.
 * 4. Fetches fresh { view, locals } with X-App-Data: 1 and checks /api/sync/versions.
 * 5. Handles offline banner, 401/403 cache purges, role changes, and fallback to server HTML.
 */
(function (global) {
  global.__HOLY_CLASH_APP__ = true;

  let bootState = {};
  try {
    if (global.AndroidBridge && typeof global.AndroidBridge.getBootState === 'function') {
      bootState = JSON.parse(global.AndroidBridge.getBootState());
    }
  } catch (_) {}

  const origin = location.origin;
  const basePath = (function () {
    if (bootState.basePath) return String(bootState.basePath).replace(/\/+$/, '');
    if (bootState.serverUrl) {
      try { return new URL(bootState.serverUrl).pathname.replace(/\/+$/, ''); } catch (_) {}
    }
    return '';
  })();

  function withBase(p) {
    const path = String(p || '/');
    if (!path.startsWith('/')) return path;
    if (!basePath || path === basePath || path.startsWith(basePath + '/') || path.startsWith('/__app/')) {
      return path;
    }
    return basePath + path;
  }

  const logicalPath = (basePath && (location.pathname === basePath || location.pathname.startsWith(basePath + '/')))
    ? (location.pathname.slice(basePath.length) || '/')
    : location.pathname;
  const currentPathAndQuery = logicalPath + location.search;
  const fetchPathAndQuery = withBase(currentPathAndQuery);
  const scopeOrigin = origin + basePath;
  let activeUserId = null;
  let renderedHash = null;
  let isOffline = false;
  let syncVersions = {};
  let permissionsHash = null;

  function dismissHcLoadingScreen(immediate) {
    const loader = document.getElementById('hc-loading-screen');
    if (!loader || loader.dataset.dismissed) return;
    loader.dataset.dismissed = '1';
    if (immediate) {
      loader.remove();
      return;
    }
    loader.classList.add('fade-out');
    setTimeout(() => { if (loader.parentNode) loader.remove(); }, 500);
  }

  function renderEmptyErrorState(message) {
    showSkeleton(false);
    let box = document.getElementById('hc-offline-empty-state');
    if (!box) {
      box = document.createElement('div');
      box.id = 'hc-offline-empty-state';
      box.style.cssText = 'position:fixed;inset:0;z-index:9000;background:#07050f;display:flex;align-items:center;justify-content:center;padding:24px;';
      document.body.appendChild(box);
    }
    box.innerHTML = '';
    const card = document.createElement('div');
    card.style.cssText = 'max-width:390px;width:100%;background:#14102c;border:1px solid rgba(245,196,81,0.34);border-radius:18px;padding:24px;text-align:center;color:#f2efff;box-shadow:0 20px 56px rgba(0,0,0,0.65);';
    const title = document.createElement('h2');
    title.style.cssText = 'margin:0 0 8px;font-size:1.2rem;';
    title.textContent = 'Unable to Reach Server';
    const desc = document.createElement('p');
    desc.style.cssText = 'margin:0 0 18px;color:#b8b0d8;font-size:0.88rem;line-height:1.45;';
    desc.textContent = message || 'Check your internet connection and verify the server is running.';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:center;flex-wrap:wrap;';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.textContent = 'Retry';
    retryBtn.style.cssText = 'background:#f5c451;color:#161024;border:none;border-radius:10px;padding:10px 16px;font-weight:700;cursor:pointer;';
    retryBtn.addEventListener('click', () => {
      box.remove();
      showSkeleton(true);
      refreshFromServer(true);
    });

    const changeBtn = document.createElement('button');
    changeBtn.type = 'button';
    changeBtn.textContent = 'Change Server';
    changeBtn.style.cssText = 'background:rgba(255,255,255,0.1);color:#f2efff;border:1px solid rgba(255,255,255,0.16);border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer;';
    changeBtn.addEventListener('click', () => {
      global.AndroidBridge?.changeServer?.();
    });

    row.appendChild(retryBtn);
    row.appendChild(changeBtn);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(row);
    box.appendChild(card);
  }

  function showSkeleton(show) {
    const sk = document.getElementById('app-skeleton');
    if (sk) sk.style.display = show ? 'flex' : 'none';
  }

  function showOfflineBanner(show, lastUpdatedMs) {
    isOffline = show;
    let banner = document.getElementById('hc-offline-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'hc-offline-banner';
      banner.style.cssText = [
        'position:fixed',
        'left:12px',
        'right:12px',
        'bottom:calc(12px + env(safe-area-inset-bottom, 0px))',
        'z-index:99999',
        'background:rgba(20,16,44,0.95)',
        'border:1px solid rgba(255,180,84,0.45)',
        'border-radius:14px',
        'padding:10px 14px',
        'display:none',
        'align-items:center',
        'justify-content:space-between',
        'gap:10px',
        'color:#ffd49e',
        'font-size:0.84rem',
        'box-shadow:0 12px 32px rgba(0,0,0,0.55)',
        'backdrop-filter:blur(12px)',
      ].join(';');
      banner.innerHTML =
        '<span id="hc-offline-text">Offline — showing cached data</span>' +
        '<button id="hc-offline-retry" type="button" style="background:#f5c451;color:#161024;border:none;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer;">Retry</button>';
      document.documentElement.appendChild(banner);
      banner.querySelector('#hc-offline-retry').addEventListener('click', () => {
        refreshFromServer(true);
      });
    }
    banner.style.display = show ? 'flex' : 'none';
    if (show) {
      const ts = lastUpdatedMs ? new Date(lastUpdatedMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'recently';
      banner.querySelector('#hc-offline-text').textContent = `Offline · Last updated ${ts}`;
    }
    applyOfflineWriteLocks(show);
  }

  function applyOfflineWriteLocks(offline) {
    const selectors = 'form button[type="submit"], button[data-requires-online], .btn-danger';
    document.querySelectorAll(selectors).forEach((btn) => {
      if (offline) {
        if (!btn.dataset.hcWasDisabled) {
          btn.dataset.hcWasDisabled = btn.disabled ? '1' : '0';
        }
        btn.disabled = true;
        btn.title = 'Unavailable offline';
      } else if (btn.dataset.hcWasDisabled !== undefined) {
        btn.disabled = btn.dataset.hcWasDisabled === '1';
        delete btn.dataset.hcWasDisabled;
      }
    });
  }

  function resolveServerNameClient(text, brand) {
    if (text === null || text === undefined) return '';
    const b = brand || { serverName: 'HOLY CLASH', shortName: 'HOLY CLASH', tagline: 'Guild dashboard and control room' };
    return String(text)
      .replace(/\{SERVER_NAME\}/g, b.serverName || 'HOLY CLASH')
      .replace(/\{SHORT_NAME\}/g, b.shortName || b.serverName || 'HOLY CLASH')
      .replace(/\{TAGLINE\}/g, b.tagline || '');
  }

  function renderEjsToHtml(viewName, locals) {
    if (typeof global.__EJS_RENDER__ !== 'function') {
      throw new Error('Precompiled EJS renderer missing');
    }
    const cleanView = String(viewName || '').replace(/^\/+/, '').replace(/\.ejs$/, '');
    const brand = locals.brand || { serverName: 'HOLY CLASH', shortName: 'HOLY CLASH', tagline: 'Guild dashboard and control room' };
    const safeLocals = Object.assign(
      {
        t: {},
        csrfToken: '',
        user: null,
        active: '',
        domain: origin,
        brand,
        userLanguage: 'en',
        userSettings: { theme: 'dark', language: 'en', time_format: '24' },
        globalSettings: {},
        envConfig: { MAX_HERO_IMAGE_SIZE: 5 * 1024 * 1024, DISCORD_GUILD_ID: '' },
        resolveServerName: (txt) => resolveServerNameClient(txt, brand),
      },
      locals || {}
    );
    return global.__EJS_RENDER__(cleanView, safeLocals);
  }

  function injectAndroidEnhancements(viewName) {
    // 1. Safe-area, header, and modal compositing polish stylesheet
    if (!document.getElementById('hc-android-polish-style')) {
      const st = document.createElement('style');
      st.id = 'hc-android-polish-style';
      st.textContent = `
        body { padding-top: 0 !important; padding-bottom: env(safe-area-inset-bottom, 0px); }
        .topbar {
          min-height: var(--topbar-h, 64px);
          height: auto !important;
          padding-top: max(10px, env(safe-area-inset-top, 0px)) !important;
          padding-bottom: 10px !important;
        }
        .sidebar { padding-top: env(safe-area-inset-top, 0px); padding-bottom: env(safe-area-inset-bottom, 0px); }
        #installAppBtn { display: none !important; }
        .modal-overlay.open,
        .selector-overlay.open,
        .might-modal-overlay.open,
        .hc-modal-overlay.open,
        .dm-completion-modal-overlay.open,
        .ap-modal-overlay:not([hidden]) {
          opacity: 1 !important;
          visibility: visible !important;
        }
        .modal-overlay.open .modal-box,
        .selector-overlay.open .selector-box,
        .might-modal-overlay.open .might-modal-box,
        .hc-modal-overlay.open .hc-modal-box,
        .dm-completion-modal-overlay.open .dm-completion-modal,
        .ap-modal-overlay:not([hidden]) .ap-modal,
        .modal[style*="display: flex"] .modal-box,
        .modal[style*="display: flex"] .modal-content {
          opacity: 1 !important;
          transform: none !important;
          visibility: visible !important;
          backdrop-filter: none !important;
          -webkit-backdrop-filter: none !important;
          background-color: #14102c !important;
        }
      `;
      document.head.appendChild(st);
    }

    // 2. Add "Updates" tab to sidebar nav
    const nav = document.querySelector('.sidebar-nav');
    if (nav && !document.getElementById('hc-nav-updates')) {
      const a = document.createElement('a');
      a.id = 'hc-nav-updates';
      a.href = '/__app/updates.html';
      a.className = 'nav-item';
      a.innerHTML = '<i class="bi bi-cloud-arrow-down"></i><span>Updates</span>';
      nav.appendChild(a);
    }

    // 3. Intercept Discord login on splash to launch Chrome Custom Tab (never inside WebView!)
    if (viewName === 'splash') {
      const loginForm = document.getElementById('login-form');
      if (loginForm) {
        loginForm.addEventListener('submit', (e) => {
          e.preventDefault();
          const remember = Boolean(loginForm.querySelector('input[name="remember"]')?.checked);
          try { global.AndroidBridge?.hapticTap?.(); } catch (_) {}
          global.AndroidBridge?.startDiscordLogin?.(remember);
        });
      }
      document.querySelectorAll('a[href*="/auth/discord"]').forEach((link) => {
        link.addEventListener('click', (e) => {
          e.preventDefault();
          try { global.AndroidBridge?.hapticTap?.(); } catch (_) {}
          global.AndroidBridge?.startDiscordLogin?.(true);
        });
      });
    }

    // 4. Add App Settings card on /settings (Intro toggle, Sound toggle, Cache stats + Clear, Change server)
    if (viewName === 'settings' && !document.getElementById('hc-app-settings-card')) {
      const container = document.querySelector('.page-content .container') || document.querySelector('.container');
      if (container) {
        const card = document.createElement('div');
        card.id = 'hc-app-settings-card';
        card.className = 'glass card';
        card.style.marginTop = '20px';
        card.innerHTML = `
          <h3 class="section-title"><i class="bi bi-phone"></i> Android App Settings</h3>
          <div class="setting-row" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
            <span>Movie-style Intro Animation</span>
            <input type="checkbox" id="hc-intro-toggle" />
          </div>
          <div class="setting-row" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
            <span>Intro Chime Sound</span>
            <input type="checkbox" id="hc-sound-toggle" />
          </div>
          <div id="hc-cache-info" class="text-muted" style="font-size:0.84rem;margin-bottom:12px;">Calculating cache...</div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button type="button" id="hc-clear-cache-btn" class="btn btn-ghost btn-sm"><i class="bi bi-trash"></i> Clear Cache</button>
            <button type="button" id="hc-updates-btn" class="btn btn-ghost btn-sm"><i class="bi bi-cloud-arrow-down"></i> App Updates</button>
            <button type="button" id="hc-change-server-btn" class="btn btn-danger btn-sm"><i class="bi bi-hdd-network"></i> Change Server</button>
          </div>
        `;
        container.appendChild(card);

        let boot = {};
        try { boot = JSON.parse(global.AndroidBridge.getBootState()); } catch (_) {}
        const introToggle = card.querySelector('#hc-intro-toggle');
        const soundToggle = card.querySelector('#hc-sound-toggle');
        introToggle.checked = boot.introEnabled !== false;
        soundToggle.checked = boot.muted === false;

        introToggle.addEventListener('change', () => {
          global.AndroidBridge?.setIntroPreferences?.(introToggle.checked, !soundToggle.checked);
        });
        soundToggle.addEventListener('change', () => {
          global.AndroidBridge?.setIntroPreferences?.(introToggle.checked, !soundToggle.checked);
        });

        global.HolyClashDb.getStats().then((st) => {
          const mb = (st.totalBytes / 1048576).toFixed(2);
          const last = st.lastUpdatedAt ? new Date(st.lastUpdatedAt).toLocaleString() : 'Never';
          card.querySelector('#hc-cache-info').textContent = `Cached items: ${st.count} (${mb} MB) · Last updated: ${last}`;
        });

        card.querySelector('#hc-clear-cache-btn').addEventListener('click', async () => {
          await global.HolyClashDb.clearAll();
          card.querySelector('#hc-cache-info').textContent = 'Cached items: 0 (0.00 MB) · Cleared';
        });
        card.querySelector('#hc-updates-btn').addEventListener('click', () => {
          location.href = '/__app/updates.html';
        });
        card.querySelector('#hc-change-server-btn').addEventListener('click', async () => {
          if (!confirm('Disconnect from this server, clear cached data, and log out?')) return;
          await global.HolyClashDb.clearAll();
          global.AndroidBridge?.changeServer?.();
        });
      }
    }

    // 5. Clear IndexedDB on logout form submit
    document.querySelectorAll('form[action$="/auth/logout"]').forEach((form) => {
      form.addEventListener('submit', async () => {
        try { await global.HolyClashDb.clearAll(); } catch (_) {}
      });
    });

    // 6. Prefix root-relative links & forms when mounted on a subpath (e.g. /castle_hunt)
    if (basePath) {
      document.querySelectorAll('a[href^="/"]').forEach((a) => {
        const href = a.getAttribute('href');
        if (href) a.setAttribute('href', withBase(href));
      });
      document.querySelectorAll('form[action^="/"]').forEach((form) => {
        const act = form.getAttribute('action');
        if (act) form.setAttribute('action', withBase(act));
      });
    }

    // 6. Haptic feedback on nav taps
    document.querySelectorAll('.nav-item, .btn').forEach((el) => {
      el.addEventListener('click', () => {
        try { global.AndroidBridge?.hapticTap?.(); } catch (_) {}
      }, { passive: true });
    });
  }

  function installFetchCacheLayer() {
    if (global.__hcFetchWrapped) return;
    global.__hcFetchWrapped = true;
    const rawFetch = global.fetch.bind(global);
    global.__rawFetch = rawFetch;

    global.fetch = async function (input, init) {
      const rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      const cacheKeyUrl = (basePath && rawUrl.startsWith(basePath + '/')) ? rawUrl.slice(basePath.length) : rawUrl;
      const networkInput = (typeof input === 'string' && input.startsWith('/')) ? withBase(input) : input;
      const method = (init && init.method ? init.method : 'GET').toUpperCase();
      const isApiGet = method === 'GET' && cacheKeyUrl.startsWith('/api/') && !cacheKeyUrl.startsWith('/api/sync/');

      try {
        const res = await rawFetch(networkInput, init);
        if (res.status === 401 && activeUserId) {
          global.HolyClashDb.purgeScope(scopeOrigin, activeUserId).catch(() => {});
        } else if (res.status === 403 && activeUserId) {
          global.HolyClashDb.purgeScope(scopeOrigin, activeUserId).catch(() => {});
        } else if (isApiGet && res.ok && activeUserId) {
          res.clone().json().then((data) => {
            global.HolyClashDb.putApi(scopeOrigin, activeUserId, cacheKeyUrl, data).catch(() => {});
          }).catch(() => {});
        }
        return res;
      } catch (err) {
        if (isApiGet && activeUserId) {
          const cached = await global.HolyClashDb.getApi(scopeOrigin, activeUserId, cacheKeyUrl).catch(() => null);
          if (cached && cached.data !== undefined) {
            showOfflineBanner(true, cached.updatedAt);
            return new Response(JSON.stringify(cached.data), {
              status: 200,
              headers: { 'Content-Type': 'application/json', 'X-From-Cache': '1' },
            });
          }
        }
        throw err;
      }
    };
  }

  /**
   * Replace document body & head stylesheets/scripts cleanly from rendered HTML
   * and execute scripts sequentially ONCE per visit.
   */
  let mountedOnce = false;
  async function applyRenderedHtml(viewName, html) {
    if (mountedOnce) {
      // Avoid double-running page scripts on live refresh if DOM structure is already mounted;
      // reload cleanly to apply updated data with single-execution guarantee.
      location.reload();
      return;
    }
    mountedOnce = true;

    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    document.title = doc.title || 'HOLY CLASH';

    // Sync head links and styles (skip external scripts already loaded in shell)
    const headNodes = Array.from(doc.head.children).filter((el) => {
      const src = el.getAttribute('src') || '';
      if (src.includes('ejs.min.js') || src.includes('app-templates.js')) return false;
      return true;
    });

    // Clear skeleton and swap body content
    const inlineAndExtScripts = [];
    doc.querySelectorAll('script').forEach((s) => {
      inlineAndExtScripts.push({
        src: s.getAttribute('src'),
        text: s.textContent,
        defer: s.hasAttribute('defer'),
      });
      s.remove();
    });

    document.head.innerHTML = '';
    for (const node of headNodes) {
      if (node.tagName === 'SCRIPT') continue;
      document.head.appendChild(document.importNode(node, true));
    }

    document.body.className = doc.body.className || '';
    document.body.innerHTML = doc.body.innerHTML;

    // Execute head + body scripts sequentially so dependencies (Sortable, Leaflet, etc.) resolve in order
    for (const sc of inlineAndExtScripts) {
      await new Promise((resolve) => {
        const el = document.createElement('script');
        if (sc.src) {
          el.src = sc.src;
          el.async = false;
          el.onload = () => {
            if (basePath && sc.src.includes('socket.io.js') && typeof global.io === 'function' && !global.io.__hcWrapped) {
              const rawIo = global.io;
              const wrappedIo = function (uri, opts) {
                if (typeof uri === 'object' && uri !== null) {
                  return rawIo(Object.assign({ path: basePath + '/socket.io/' }, uri));
                }
                if (uri === undefined) {
                  return rawIo(Object.assign({ path: basePath + '/socket.io/' }, opts || {}));
                }
                return rawIo(uri, Object.assign({ path: basePath + '/socket.io/' }, opts || {}));
              };
              wrappedIo.__hcWrapped = true;
              Object.assign(wrappedIo, rawIo);
              global.io = wrappedIo;
            }
            resolve();
          };
          el.onerror = resolve;
          document.body.appendChild(el);
        } else {
          el.textContent = sc.text || '';
          document.body.appendChild(el);
          resolve();
        }
      });
    }

    const emptyErr = document.getElementById('hc-offline-empty-state');
    if (emptyErr) emptyErr.remove();

    // Trigger DOMContentLoaded-bound handlers if any script attached them after load
    document.dispatchEvent(new Event('DOMContentLoaded'));
    injectAndroidEnhancements(viewName);
    showSkeleton(false);
    dismissHcLoadingScreen(false);
    setTimeout(() => dismissHcLoadingScreen(true), 1200);
    applyOfflineWriteLocks(isOffline);
  }

  async function checkVersionGate(cfg) {
    if (!cfg) return;
    try {
      const boot = JSON.parse(global.AndroidBridge.getBootState());
      if (cfg.apiVersion > (boot.supportedApiVersion || 1) || isVersionOlder(boot.appVersion || '1.0.0', cfg.minAppVersion || '1.0.0')) {
        const gate = document.createElement('div');
        gate.style.cssText = 'position:fixed;inset:0;z-index:999999;background:rgba(7,5,15,0.96);display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;color:#f2efff;';
        gate.innerHTML = `
          <div style="max-width:360px;background:#130f2c;border:1px solid rgba(245,196,81,0.4);border-radius:18px;padding:24px;">
            <h2 style="margin-bottom:10px;">Update Required</h2>
            <p style="color:#9a92bd;font-size:0.9rem;margin-bottom:18px;">This server requires HOLY CLASH v${cfg.minAppVersion} or newer.</p>
            <a href="/__app/updates.html" style="display:inline-block;background:#f5c451;color:#161024;padding:12px 20px;border-radius:10px;font-weight:700;text-decoration:none;">Open Updates</a>
          </div>`;
        document.body.appendChild(gate);
      }
    } catch (_) {}
  }

  function isVersionOlder(cur, min) {
    const a = String(cur).split('.').map(Number);
    const b = String(min).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((a[i] || 0) < (b[i] || 0)) return true;
      if ((a[i] || 0) > (b[i] || 0)) return false;
    }
    return false;
  }

  async function syncVersionsInBackground() {
    if (!activeUserId) return;
    try {
      const res = await (global.__rawFetch || fetch)(withBase('/api/sync/versions'), { cache: 'no-store', credentials: 'include' });
      if (!res.ok) return;
      const data = await res.json();
      if (permissionsHash && data.permissionsHash && data.permissionsHash !== permissionsHash) {
        // Role or permission changed -> purge cached data cleanly
        await global.HolyClashDb.purgeScope(scopeOrigin, activeUserId);
        permissionsHash = data.permissionsHash;
        location.reload();
        return;
      }
      permissionsHash = data.permissionsHash;
      const prevVersions = syncVersions || {};
      syncVersions = data.versions || {};
      for (const [topic, ver] of Object.entries(syncVersions)) {
        if (prevVersions[topic] !== undefined && prevVersions[topic] !== ver) {
          await global.HolyClashDb.purgeTopic(scopeOrigin, activeUserId, topic);
        }
      }
      await global.HolyClashDb.putMeta(scopeOrigin, activeUserId, { versions: syncVersions, permissionsHash });
    } catch (_) {}
  }

  async function refreshFromServer(manualRetry) {
    const fetcher = global.__rawFetch || fetch;
    try {
      const res = await fetcher(fetchPathAndQuery, {
        headers: { 'X-App-Data': '1', 'X-App-Client': '1' },
        credentials: 'include',
        cache: 'no-store',
      });

      if (res.status === 401) {
        if (activeUserId) await global.HolyClashDb.purgeScope(scopeOrigin, activeUserId);
        location.replace(withBase('/'));
        return;
      }

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new Error(`Unexpected response (${res.status}) from server`);
      }

      const payload = await res.json();
      if (res.status === 403 && activeUserId) {
        await global.HolyClashDb.purgeScope(scopeOrigin, activeUserId);
      }

      if (!payload || !payload.view) {
        throw new Error('Invalid app data payload');
      }

      const uid = payload.locals?.user?.id || 'anon';
      activeUserId = uid;
      try { global.AndroidBridge?.setLastAuthenticated?.(uid !== 'anon', String(uid)); } catch (_) {}

      const newHash = global.HolyClashDb.stableHash(payload);
      await global.HolyClashDb.putPage(scopeOrigin, uid, currentPathAndQuery, payload);
      showOfflineBanner(false);

      if (newHash !== renderedHash) {
        renderedHash = newHash;
        const html = renderEjsToHtml(payload.view, payload.locals);
        await applyRenderedHtml(payload.view, html);
      } else if (manualRetry) {
        location.reload();
      }

      // Refresh config & sync versions in parallel
      fetcher(withBase('/app/config'), { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).then(checkVersionGate).catch(() => {});
      syncVersionsInBackground();
    } catch (err) {
      if (!mountedOnce) {
        // If bundled render failed or server couldn't be reached with no cache:
        if (err && String(err.message || '').includes('EJS')) {
          try { global.AndroidBridge?.logError?.(err.message); } catch (_) {}
          const sep = fetchPathAndQuery.includes('?') ? '&' : '?';
          location.replace(fetchPathAndQuery + sep + '__fallback=1');
          return;
        }
        renderEmptyErrorState(err && err.message ? err.message : 'Server unreachable or returned an invalid response.');
        showOfflineBanner(true, Date.now());
      } else {
        showOfflineBanner(true, Date.now());
      }
    }
  }

  async function bootPageShell() {
    installFetchCacheLayer();

    // Try reading cached user meta + cached page immediately (< 50ms)
    const hintUserId = bootState.lastUserId || 'anon';

    try {
      const cached = await global.HolyClashDb.getPage(scopeOrigin, hintUserId, currentPathAndQuery)
        || (hintUserId !== 'anon' ? await global.HolyClashDb.getPage(scopeOrigin, 'anon', currentPathAndQuery) : null);

      if (cached && cached.view) {
        activeUserId = cached.userId || hintUserId;
        renderedHash = cached.hash;
        try {
          const html = renderEjsToHtml(cached.view, cached.locals || {});
          await applyRenderedHtml(cached.view, html);
        } catch (renderErr) {
          try { global.AndroidBridge?.logError?.('Cached EJS render failed: ' + renderErr.message); } catch (_) {}
        }
      }
    } catch (_) {}

    // Always verify / refresh from server in background
    refreshFromServer(false);
  }

  // Listen to native resume / reconnect events to re-check sync versions
  global.__onAppResume = function () {
    syncVersionsInBackground();
    refreshFromServer(false);
  };

  bootPageShell();
})(window);
