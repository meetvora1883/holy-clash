const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const { getDataVersions } = require('../../db');
const { getBrand } = require('../../config/brand');

// Map each sync topic to the permission(s) required to read it (null = all authenticated users)
const TOPIC_PERMISSIONS = {
  dashboard: ['view_dashboard'],
  members: ['manage_users', 'moderate_members'],
  moderation: ['moderate_members'],
  events: ['manage_events'],
  warboard: ['view_warboard'],
  hero_images: ['view_my_hero_images', 'view_warboard'],
  flag_calls: ['view_flag_calls'],
  attack_plans: ['view_attack_plans'],
  roles: ['manage_roles'],
  users: ['manage_users'],
  bot: ['manage_bot'],
  translations: ['manage_translations'],
  settings: null,
  notifications: null,
  sessions: null,
};

function filterVersionsForUser(rows, user) {
  const userPerms = new Set(user?.permissions || []);
  const versions = {};
  for (const row of rows) {
    const reqPerms = TOPIC_PERMISSIONS[row.topic];
    if (reqPerms === undefined) continue;
    if (reqPerms === null || reqPerms.some((p) => userPerms.has(p))) {
      versions[row.topic] = row.version;
    }
  }
  return versions;
}

router.get('/versions', (req, res) => {
  const rows = getDataVersions();
  const versions = filterVersionsForUser(rows, req.user);
  const permsSorted = [...(req.user?.permissions || [])].sort().join(',');
  const permissionsHash = crypto.createHash('sha256').update(permsSorted).digest('hex').slice(0, 16);
  const brand = getBrand();

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    serverTime: new Date().toISOString(),
    brandRevision: brand.brandRevision,
    userId: req.user.id,
    permissionsHash,
    versions,
  });
});

module.exports = router;
module.exports.filterVersionsForUser = filterVersionsForUser;
module.exports.TOPIC_PERMISSIONS = TOPIC_PERMISSIONS;
