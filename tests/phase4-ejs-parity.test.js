const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadPrecompiledRenderer() {
  const bundlePath = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'web', 'app-templates.js');
  assert.ok(fs.existsSync(bundlePath), 'app-templates.js must exist (run scripts/bundle-app-assets.js)');
  const code = fs.readFileSync(bundlePath, 'utf8');
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return { renderView: sandbox.window.__EJS_RENDER__, fns: sandbox.window.__EJS_PRECOMPILED__ };
}

test('Phase 4: every page renders cleanly via precompiled bundled EJS templates with zero CDN links', () => {
  const { renderView, fns } = loadPrecompiledRenderer();

  const brand = {
    app: 'holy-clash-dashboard',
    apiVersion: 1,
    serverName: 'HOLY CLASH',
    shortName: 'HOLY CLASH',
    tagline: 'Guild dashboard and control room',
    brandRevision: 'testrev123',
  };
  const mockUser = {
    id: 1,
    discord_id: '1001',
    username: 'Crusader',
    avatar: '/icons/icon-96x96.png',
    timezone: 'UTC',
    roles: ['owner'],
    permissions: [
      'view_dashboard', 'manage_users', 'manage_roles', 'manage_permissions',
      'view_analytics', 'manage_bot', 'manage_events', 'moderate_members',
      'console_access', 'owner_panel', 'ban_users', 'manage_user_roles',
      'manage_sessions', 'bypass_maintenance', 'manage_translations',
      'view_warboard', 'manage_warboard', 'view_attack_plans',
      'manage_attack_plans', 'view_flag_calls', 'manage_flag_calls',
      'view_my_hero_images', 'view_user_location',
    ],
    isOwner: true,
    highestRolePosition: 100,
  };

  const pagesToTest = [
    ['splash', { user: null, loginFailed: false, sessionExpired: false }],
    ['dashboard', { active: 'dashboard', stats: { totalUsers: 1, activeSessions: 1, announcements: 0, events: 0 }, announcements: [], notifications: [] }],
    ['members', { active: 'members', members: [] }],
    ['analytics', { active: 'analytics' }],
    ['bot', { active: 'bot', botSettings: { nickname: '{SERVER_NAME} Bot', status: 'online', presence_text: 'Watching {SERVER_NAME}' } }],
    ['bot-manager', { active: 'bot', botSettings: { nickname: '{SERVER_NAME} Bot', status: 'online', presence_text: 'Watching {SERVER_NAME}' } }],
    ['moderation', { active: 'moderation', bans: [], timeouts: [] }],
    ['events', { active: 'events', events: [] }],
    ['profile', { active: 'profile' }],
    ['settings', { active: 'settings', settings: { theme: 'dark', language: 'en', time_format: '24' } }],
    ['sessions', { active: 'sessions', sessions: [], currentSessionId: '1' }],
    ['owner', { active: 'owner', allUsers: [], allSessions: [], logs: [], announcements: [], events: [] }],
    ['roles/index', { active: 'roles' }],
    ['roles', { active: 'roles', roles: [], permissions: [] }],
    ['users', { active: 'users' }],
    ['user-detail', { active: 'users', canViewLocation: true }],
    ['console', { active: 'console' }],
    ['languages/index', { active: 'languages' }],
    ['warboard', { active: 'warboard' }],
    ['warboard/warboard_logs', { active: 'warboard' }],
    ['warboard/warboard_dm', { active: 'warboard' }],
    ['warboard/bulk-edit', { active: 'warboard' }],
    ['warboard/player_heroes', { player: { id: 1, name: 'Crusader', type: 'discord', avatar: null }, images: [] }],
    ['my_hero_images', { active: 'my-hero-images' }],
    ['flag_calls', { active: 'flag_calls' }],
    ['attack-plans', { active: 'attack-plans' }],
    ['widgets', { active: 'widgets' }],
    ['security-notice', { title: 'Security Notice', active: '' }],
    ['maintenance', { message: 'HOLY CLASH is undergoing scheduled maintenance.' }],
    ['error', { title: 'Forbidden', message: 'Access denied' }],
  ];

  const timings = [];
  for (const [view, extra] of pagesToTest) {
    assert.ok(fns[view], `Precompiled template ${view} missing`);

    const t0 = performance.now();
    const html = renderView(view, {
      t: {},
      csrfToken: 'csrf-test-token',
      user: mockUser,
      active: '',
      domain: 'https://example.com',
      brand,
      userLanguage: 'en',
      userSettings: { theme: 'dark', language: 'en', time_format: '24' },
      globalSettings: { appName: 'HOLY CLASH' },
      envConfig: { MAX_HERO_IMAGE_SIZE: 5 * 1024 * 1024, DISCORD_GUILD_ID: '123' },
      resolveServerName: (s) => String(s || '').replace(/\{SERVER_NAME\}/g, brand.serverName),
      ...extra,
    });
    const ms = +(performance.now() - t0).toFixed(2);
    timings.push({ view, ms });

    assert.ok(html.length > 100, `Rendered HTML too short for ${view}`);
    assert.equal(/https:\/\/(cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com)/i.test(html), false, `CDN reference remained in ${view}`);
    assert.equal(/Arise To Light/i.test(html), false, `Legacy ATL brand remained in ${view}`);
  }
  console.log('[Phase 4] Rendered', timings.length, 'pages; max render time:', Math.max(...timings.map(t => t.ms)), 'ms');
  assert.ok(timings.every((x) => x.ms < 500));
});
