const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

describe('APK startup & loading screen dismissal', () => {
  it('app-shell.js dismisses #hc-loading-screen immediately when readyState is complete', async () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-shell.js'), 'utf8');

    const loaderEl = {
      dataset: {},
      classList: {
        classes: new Set(),
        add(c) { this.classes.add(c); },
      },
      parentNode: { id: 'body' },
      removeCalled: false,
      remove() { this.removeCalled = true; },
    };

    const windowLoadHandlers = [];
    const fakeDocument = {
      readyState: 'complete',
      documentElement: { setAttribute() {} },
      body: { appendChild() {} },
      createElement: () => ({ id: '', className: '', innerHTML: '', appendChild() {}, addEventListener() {} }),
      getElementById(id) {
        if (id === 'hc-loading-screen') return loaderEl;
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      dispatchEvent() {},
    };
    const fakeWindow = {
      __HOLY_CLASH_APP__: true,
      document: fakeDocument,
      localStorage: { getItem: () => null, setItem: () => {} },
      location: { pathname: '/', href: '/' },
      addEventListener(evt, fn) {
        if (evt === 'load') windowLoadHandlers.push(fn);
      },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout,
      showToast: () => {},
    };
    fakeWindow.window = fakeWindow;

    vm.runInNewContext(code, {
      window: fakeWindow,
      document: fakeDocument,
      localStorage: fakeWindow.localStorage,
      location: fakeWindow.location,
      setTimeout,
      clearTimeout,
      console,
    });

    assert.equal(loaderEl.dataset.dismissed, '1', 'loader should be marked dismissed without waiting for window load');
    assert.equal(windowLoadHandlers.length, 0, 'should not rely on future window load event when already complete');

    await new Promise((r) => setTimeout(r, 750));
    assert.ok(loaderEl.classList.classes.has('fade-out'), 'loader should receive fade-out class');
    assert.equal(loaderEl.removeCalled, true, 'loader should be removed from DOM');
  });

  it('app-renderer.js handles subpath mounts (/castle_hunt) and offline empty error state', async () => {
    const code = fs.readFileSync(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'app', 'app-renderer.js'),
      'utf8'
    );

    const fetchedUrls = [];
    const createdNodes = [];
    function makeEl(tag) {
      return {
        tagName: tag.toUpperCase(),
        id: '',
        style: {},
        children: [],
        innerHTML: '',
        textContent: '',
        type: '',
        addEventListener() {},
        appendChild(child) { this.children.push(child); return child; },
        remove() { this.removed = true; },
        querySelector() { return { addEventListener() {}, textContent: '' }; },
      };
    }

    const fakeSkeleton = makeEl('div');
    fakeSkeleton.id = 'app-skeleton';
    let offlineEmptyBox = null;
    let offlineBanner = null;

    const fakeDocument = {
      title: 'HOLY CLASH',
      head: { appendChild() {}, innerHTML: '' },
      body: {
        className: '',
        innerHTML: '',
        appendChild(el) {
          if (el.id === 'hc-offline-empty-state') offlineEmptyBox = el;
          createdNodes.push(el);
          return el;
        },
      },
      documentElement: {
        appendChild(el) {
          if (el.id === 'hc-offline-banner') offlineBanner = el;
        },
      },
      createElement: makeEl,
      getElementById(id) {
        if (id === 'app-skeleton') return fakeSkeleton;
        if (id === 'hc-offline-empty-state') return offlineEmptyBox;
        if (id === 'hc-offline-banner') return offlineBanner;
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      dispatchEvent() {},
    };

    const fakeWindow = {
      location: {
        origin: 'http://144.217.64.5:9339',
        pathname: '/castle_hunt/dashboard',
        search: '',
        replace() {},
        reload() {},
      },
      AndroidBridge: {
        getBootState: () => JSON.stringify({
          serverUrl: 'http://144.217.64.5:9339/castle_hunt',
          basePath: '/castle_hunt',
          lastUserId: 'anon',
        }),
      },
      HolyClashDb: {
        getPage: async () => null,
        putPage: async () => {},
        purgeScope: async () => {},
        stableHash: () => 'h',
      },
      fetch: async (url) => {
        fetchedUrls.push(url);
        throw new Error('Network offline');
      },
      addEventListener() {},
      setTimeout,
      clearTimeout,
    };

    vm.runInNewContext(code, {
      window: fakeWindow,
      document: fakeDocument,
      location: fakeWindow.location,
      URL,
      Event: function Event(name) { this.type = name; },
      setTimeout,
      clearTimeout,
      console,
    });

    await new Promise((r) => setTimeout(r, 50));

    assert.equal(fetchedUrls[0], '/castle_hunt/dashboard', 'initial X-App-Data fetch must preserve server basePath');
    assert.ok(offlineEmptyBox, 'empty offline state UI should render when initial fetch fails without cache');
    assert.equal(fakeSkeleton.style.display, 'none', 'skeleton should hide when error state displays');
  });

  it('Android AssetInterceptor strips configured basePath and intro.html preserves basePath', () => {
    const interceptorKt = fs.readFileSync(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'holyclash', 'dashboard', 'AssetInterceptor.kt'),
      'utf8'
    );
    const introHtml = fs.readFileSync(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'app', 'intro.html'),
      'utf8'
    );

    assert.match(interceptorKt, /configuredBasePath\(\)/);
    assert.match(interceptorKt, /rawPath\.removePrefix\(basePath\)/);
    assert.match(introHtml, /withBase\('\/app\/config'\)/);
    assert.match(introHtml, /withBase\('\/auth\/status'\)/);
  });

  it('Modals force opaque child box rendering without nested backdrop-filter and confirmationModal toggles display:flex', () => {
    const styleCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
    const confirmPartial = fs.readFileSync(
      path.join(__dirname, '..', 'views', 'partials', 'confirmation-modal.ejs'),
      'utf8'
    );
    const warboardLogs = fs.readFileSync(
      path.join(__dirname, '..', 'views', 'warboard', 'warboard_logs.ejs'),
      'utf8'
    );
    const rendererJs = fs.readFileSync(
      path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'app', 'app-renderer.js'),
      'utf8'
    );
    const appShellJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-shell.js'), 'utf8');

    assert.doesNotMatch(confirmPartial, /id="confirmationModal"[^>]*style="display:\s*none/i, 'confirmation-modal.ejs should not hardcode inline display:none');
    assert.doesNotMatch(warboardLogs, /<div[^>]*id="confirmationModal"/, 'warboard_logs.ejs must not duplicate #confirmationModal');
    assert.match(appShellJs, /this\.el\.style\.display\s*=\s*'flex'/, 'confirmModal.open must explicitly set flex');
    assert.match(styleCss, /backdrop-filter:\s*none\s*!important/, 'open modal boxes must disable nested backdrop-filter');
    assert.match(styleCss, /\.topbar\s+\.icon-btn[\s\S]*overflow:\s*visible\s*!important/, 'topbar icon buttons must not clip notification badges');
    assert.match(rendererJs, /body\s*\{\s*padding-top:\s*0\s*!important/, 'Android polish must not double-pad body top above sticky header');
  });
});
