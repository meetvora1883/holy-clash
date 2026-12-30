const { getServerSettings } = require('../db');
const { getBrand, resolveServerName } = require('../config/brand');

function maintenanceCheck(req, res, next) {
  // Exclude auth, health, app config, manifest, static assets, API routes, AND the splash page
  if (
    req.path.startsWith('/auth') ||
    req.path === '/health' ||
    req.path === '/app/config' ||
    req.path === '/manifest.json' ||
    req.path.startsWith('/css') ||
    req.path.startsWith('/js') ||
    req.path.startsWith('/icons') ||
    req.path.startsWith('/api') ||
    req.path === '/'  // ✅ allow the splash page
  ) {
    return next();
  }

  const settings = getServerSettings();
  if (process.env.DEBUG === '1') {
    console.log('[Maintenance] Settings:', settings);
  }

  if (settings && settings.maintenance_mode) {
    // Check bypass conditions
    let canBypass = false;

    if (req.user) {
      if (req.user.permissions?.includes('bypass_maintenance')) {
        canBypass = true;
      } else if (req.user.roles?.includes('owner')) {
        canBypass = true;
      } else if (req.user.isOwner) {
        canBypass = true;
      } else if (req.user.permissions?.includes('owner_panel')) {
        canBypass = true;
      }
    }

    if (canBypass) {
      return next();
    }

    const brand = getBrand();
    const rawMsg = settings.maintenance_message || '{SERVER_NAME} is undergoing scheduled maintenance. Please check back soon.';
    return res.status(503).render('maintenance', {
      message: resolveServerName(rawMsg, brand),
      brand,
    });
  }

  // Maintenance mode is OFF – proceed normally
  next();
}

module.exports = maintenanceCheck;