// server.js
require('dotenv').config();

if (!process.env.JWT_SECRET || !process.env.JWT_SECRET.trim()) {
  console.error('FATAL: JWT_SECRET environment variable is required and must not be empty.');
  process.exit(1);
}
if (!process.env.SESSION_SECRET || !process.env.SESSION_SECRET.trim()) {
  console.error('FATAL: SESSION_SECRET environment variable is required and must not be empty.');
  process.exit(1);
}

const IS_DEBUG = process.env.DEBUG === '1';

const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const SQLiteStore = require('./db/sessionStore')(session);
const { Server } = require('socket.io');
const { Client, GatewayIntentBits, Collection } = require('discord.js');

// ── Color helper ──
let chalk;
try {
  chalk = require('chalk');
} catch (_) {
  chalk = null;
}
const color = {
  green: (str) => chalk ? chalk.green(str) : str,
  red: (str) => chalk ? chalk.red(str) : str,
  yellow: (str) => chalk ? chalk.yellow(str) : str,
  blue: (str) => chalk ? chalk.blue(str) : str,
  magenta: (str) => chalk ? chalk.magenta(str) : str,
  cyan: (str) => chalk ? chalk.cyan(str) : str,
  gray: (str) => chalk ? chalk.gray(str) : str,
};

// ── Global unhandled error handlers ──
process.on('unhandledRejection', (reason, promise) => {
  console.error(color.red('❌ Unhandled Rejection at:'), promise);
  console.error(color.red('Reason:'), reason);
});
process.on('uncaughtException', (error) => {
  console.error(color.red('❌ Uncaught Exception:'), error);
  // Do not exit immediately; let the bot handle it
});

const passport = require('./config/passport');
const { attachUser, requireAuth } = require('./middleware/auth');
const attachSettings = require('./middleware/settings');
const { translationMiddleware, reloadTranslations } = require('./middleware/translations');
const maintenanceCheck = require('./middleware/maintenance');
const csrfProtection = require('./middleware/csrf');
const { initSockets, startDataVersionWatcher } = require('./sockets');
const { requirePermission } = require('./middleware/roles');
const { appRenderMiddleware } = require('./middleware/appMode');

// ── API Logger ──
const { apiLogger, requestId } = require('./middleware/apiLogger');

// Auth & pages
const authRoutes = require('./routes/auth');
const pageRoutes = require('./routes/pages');

// APIs
const userApi = require('./routes/api/user');
const settingsApi = require('./routes/api/settings');
const sessionsApi = require('./routes/api/sessions');
const ownerApi = require('./routes/api/owner');
const notificationsApi = require('./routes/api/notifications');
const membersApi = require('./routes/api/members');
const analyticsApi = require('./routes/api/analytics');
const eventsApi = require('./routes/api/events');
const translationsApi = require('./routes/api/translations');
const rolesApi = require('./routes/api/roles');
const userRolesApi = require('./routes/api/user-roles');
const permissionsApi = require('./routes/api/permissions');
const usersApi = require('./routes/api/users');
const consoleApi = require('./routes/api/console');
const systemApi = require('./routes/api/system');
const dbApi = require('./routes/api/db');
const warboardApi = require('./routes/api/warboard');
const dmApi = require('./routes/api/dm');
const commandsApi = require('./routes/api/commands');
const syncApi = require('./routes/api/sync');
const attackPlansApi = require('./routes/attack-plans');
const flagCallsApi = require('./routes/api/flag_calls');
const { setupFlagCallInteractions } = require('./routes/api/flag_calls');

const { syncGuildMembers } = require('./routes/api/warboard');

const securityHeaders = require('./middleware/security-headers');
const { apiRateLimiter, authRateLimiter, blockIfFlagged } = require('./middleware/rate-limit');
const securityRoutes = require('./routes/security');
const { getBrand, getAppConfig, resolveServerName } = require('./config/brand');

// ── Button Handlers ──
const buttonHandlers = [
  require('./events/button/uploadQueue'),
];

// ── Database Backup Scheduler ──
const { initBackupScheduler } = require('./utils/databaseBackup');

const app = express();

// Conditional server creation with robust SSL file loading
let server;
if (process.env.USE_SSL === 'true') {
  try {
    const sslKey = fs.readFileSync(path.resolve(process.env.SSL_KEY));
    const sslCert = fs.readFileSync(path.resolve(process.env.SSL_CERT));
    server = https.createServer(
      {
        key: sslKey,
        cert: sslCert,
      },
      app
    );
    console.log(color.green('🔒 Starting in HTTPS mode...'));
  } catch (err) {
    console.error(color.red('❌ Failed to load SSL certificates:'), err.message);
    process.exit(1);
  }
} else {
  server = http.createServer(app);
  console.log(color.cyan('🌐 Starting in HTTP mode...'));
}

const io = new Server(server, {
  transports: ['polling', 'websocket'],
  allowUpgrades: true,
});

// Export io for other modules
module.exports.io = io;

// Trust proxy automatically when using HTTPS, or if explicitly enabled
if (
  process.env.TRUST_PROXY === '1' ||
  process.env.USE_SSL === 'true'
) {
  app.set('trust proxy', 1);
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.brand = getBrand();
app.locals.resolveServerName = resolveServerName;

app.use((req, res, next) => {
  const brand = getBrand();
  app.locals.brand = brand;
  res.locals.brand = brand;
  res.locals.resolveServerName = resolveServerName;
  res.locals.envConfig = {
    MAX_HERO_IMAGE_SIZE: Number(process.env.MAX_HERO_IMAGE_SIZE) || 5 * 1024 * 1024,
    DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID || '',
  };
  next();
});

// Public dynamic PWA manifest (served from brand config before static fallback)
app.get('/manifest.json', (req, res) => {
  const brand = getBrand();
  res.setHeader('Cache-Control', 'no-cache');
  res.json({
    lang: 'en',
    dir: 'ltr',
    id: '/',
    name: brand.serverName,
    short_name: brand.shortName,
    description: brand.tagline,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait-primary',
    background_color: '#07050f',
    theme_color: '#0a0716',
    prefer_related_applications: false,
    categories: ['productivity'],
    icons: [
      {
        src: '/icons/icon-192x192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any maskable',
      },
      {
        src: '/icons/icon-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any maskable',
      },
    ],
  });
});

// Public app config endpoint for Android app connect screen & brand sync
app.get('/app/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getAppConfig());
});

app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads'), { maxAge: '365d', immutable: true }));
app.use('/images', express.static(path.join(__dirname, 'public', 'images'), { maxAge: '30d' }));
app.use('/icons', express.static(path.join(__dirname, 'public', 'icons'), { maxAge: '30d' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  setHeaders(res, filePath) {
    if (filePath.endsWith('service-worker.js') || filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// ─── SESSION FIX: Use sqlite3 explicitly ──────────────────

app.use(
  session({
    store: new SQLiteStore({
  db: 'sessions.sqlite',
  dir: path.join(__dirname, 'db')
}), // pass the sqlite3 database instance
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.USE_SSL === 'true',
      sameSite: 'lax',
      maxAge: (parseInt(process.env.SESSION_DAYS, 10) || 30) * 24 * 60 * 60 * 1000,
    },
  })
);

// ── API Logger (after body parsing, before routes) ──
app.use(requestId);
app.use(apiLogger);

app.use(securityRoutes);
app.use(passport.initialize());
app.use(attachUser);
app.use(attachSettings);
app.use(translationMiddleware);

app.use(securityHeaders);
app.use(appRenderMiddleware);

app.use(csrfProtection);
app.use(maintenanceCheck);

app.use('/api', blockIfFlagged, apiRateLimiter());
app.use('/auth/login', authRateLimiter());

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Auth
app.use('/auth', authRoutes);

// Pages
app.use('/', pageRoutes);

// API routes
app.use('/api/user', requireAuth, userApi);
app.use('/api/settings', requireAuth, settingsApi);
app.use('/api/sessions', requireAuth, sessionsApi);
app.use('/api/owner', requireAuth, ownerApi);
app.use('/api/notifications', requireAuth, notificationsApi);
app.use('/api/members', requireAuth, membersApi);
app.use('/api/analytics', requireAuth, analyticsApi);
app.use('/api/events', requireAuth, eventsApi);
app.use('/api/translations', translationsApi);
app.use('/api/roles', requireAuth, rolesApi);
app.use('/api/users', requireAuth, userRolesApi);
app.use('/api/permissions', requireAuth, permissionsApi);
app.use('/api/users', requireAuth, usersApi);
app.use('/api/console', requireAuth, consoleApi);
app.use('/api/system', requireAuth, systemApi);
app.use('/api/db', requireAuth, dbApi);
app.use('/api/warboard', requireAuth, warboardApi);
app.use('/api/warboard', requireAuth, dmApi);
app.use('/api/warboard/flags', requireAuth, flagCallsApi);
app.use('/api/attack-plans', requireAuth, attackPlansApi);
app.use('/api/commands', requireAuth, commandsApi.router);
app.use('/api/sync', requireAuth, syncApi);

app.use('/api', apiRateLimiter());

// Apply stricter rate limiting to login
app.use('/auth/login', authRateLimiter());

// Attack Plans page
app.get('/attack-plans', requireAuth, requirePermission('view_attack_plans'), (req, res) => {
  res.render('attack-plans', {
    user: req.user,
    csrfToken: res.locals.csrfToken || '',
    t: res.locals.t || {},
    active: 'attack-plans'
  });
});

// 404
app.use((req, res) => {
  if (req.originalUrl.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.status(404).render('error', {
    title: 'Not found',
    message: 'The page you are looking for does not exist.',
  });
});

initSockets(io);
startDataVersionWatcher(io);
app.set('io', io);

// ── Seed commands on startup ──
const { seedCommands } = require('./routes/api/commands');
seedCommands();

const PORT = process.env.PORT || 6297;
const HOST = process.env.HOST || '0.0.0.0';
server.listen(PORT, HOST, () => {
  const brand = getBrand();
  console.log(`\n╔════════════════════════════════════════╗`);
  console.log(`║  ⚔️  ${brand.serverName} Dashboard Starting  ⚔️`);
  console.log(`╠════════════════════════════════════════╣`);
  console.log(`║  URL: ${process.env.DOMAIN || `http://localhost:${PORT}`}`);
  console.log(`║  Port: ${PORT}`);
  console.log(`║  Node: ${process.version.split('v')[1]}`);
  console.log(`║  Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`╚════════════════════════════════════════╝\n`);

  const { cleanupSessions } = require('./db');
  cleanupSessions();
  setInterval(cleanupSessions, 3600000);
  console.log(color.gray('[Scheduler] Session cleanup scheduled every hour.'));

  syncGuildMembers();
  setInterval(syncGuildMembers, 5 * 60 * 1000);
  console.log(color.gray('[Warboard] Guild member sync scheduled every 5 minutes.'));

  // Optional built-in Node.js relay client (useful on Node.js Pterodactyl hosting)
  if (process.env.RELAY_URL && process.env.RELAY_SECRET && process.env.RELAY_AUTO_START !== '0') {
    try {
      const { startRelayClient } = require('./relay/relay_client');
      startRelayClient({ localUrl: process.env.LOCAL_URL || `http://127.0.0.1:${PORT}` });
    } catch (err) {
      console.error(color.red('[Relay-JS] Failed to auto-start relay client:'), err.message);
    }
  }
});

// ============================================================
// DISCORD BOT + COMMAND AUTO-DEPLOY + SLASH COMMAND HANDLER
// ============================================================
const botToken = process.env.DISCORD_BOT_TOKEN;

if (IS_DEBUG) {
  console.log(color.cyan(`[Diagnostic] Current working directory: ${process.cwd()}`));
  console.log(color.cyan(`[Diagnostic] Bot token configured: ${!!botToken}`));
}
if (!botToken) {
  console.warn(color.yellow('[Diagnostic] DISCORD_BOT_TOKEN is not set in environment.'));
}

if (botToken) {
  const botClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ]
  });

  // ── EVENT LISTENERS (verbose debug behind DEBUG=1) ──
  if (IS_DEBUG) {
    botClient.on('debug', m => console.log(color.gray('[DEBUG]'), m));
    botClient.on('shardReady', id => {
      console.log(color.green(`[SHARD READY] Shard ${id} is ready.`));
    });
    botClient.on('shardReconnecting', id => {
      console.log(color.yellow(`[SHARD RECONNECTING] Shard ${id} is reconnecting...`));
    });
    botClient.on('shardDisconnect', (event, id) => {
      console.log(color.magenta(`[SHARD DISCONNECT] Shard ${id} disconnected:`), event);
    });
  }
  botClient.on('warn', m => console.warn(color.yellow('[WARN]'), m));
  botClient.on('error', e => console.error(color.red('[CLIENT ERROR]'), e));
  botClient.on('shardError', e => console.error(color.red('[SHARD ERROR]'), e));

  // ========== 1. LOAD SLASH COMMANDS ==========
  botClient.commands = new Collection();
  const commandsPath = path.join(__dirname, 'commands');
  if (require('fs').existsSync(commandsPath)) {
    const commandFiles = require('fs').readdirSync(commandsPath).filter(file => file.endsWith('.js'));
    for (const file of commandFiles) {
      const command = require(path.join(commandsPath, file));
      if (command.data && command.execute) {
        botClient.commands.set(command.data.name, command);
        console.log(color.green(`[Bot] Loaded command: /${command.data.name}`));
      } else {
        console.warn(color.yellow(`[Bot] Skipping ${file} – missing data or execute.`));
      }
    }
  } else {
    console.warn(color.yellow('[Bot] Commands folder not found – create a "commands" directory at the project root.'));
  }

  // ========== 2. INTERACTION HANDLER (commands + buttons) ==========
  botClient.on('interactionCreate', async interaction => {
    // ── Chat Input Commands ──
    if (interaction.isChatInputCommand()) {
      const commandName = interaction.commandName;
      const db = require('./db').db;

      // Check if command is enabled
      const stmt = db.prepare('SELECT enabled FROM bot_commands WHERE command_name = ?');
      const row = stmt.get(commandName);
      if (row && row.enabled === 0) {
        return interaction.reply({
          content: '⛔ This command is currently disabled.',
          ephemeral: true
        });
      }

      console.log(`[Interaction] /${commandName} from ${interaction.user.tag}`);

      const command = botClient.commands.get(commandName);
      if (!command) {
        console.warn(`[Interaction] Command not found: ${commandName}`);
        return interaction.reply({ content: 'Unknown command.', ephemeral: true });
      }

      try {
        await command.execute(interaction);
      } catch (error) {
        console.error(`[Interaction] Error executing /${commandName}:`, error);
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: 'An error occurred while executing this command.', ephemeral: true });
        } else {
          await interaction.reply({ content: 'An error occurred.', ephemeral: true });
        }
      }
      return;
    }

    // ── Buttons ──
    if (interaction.isButton()) {
      for (const handler of buttonHandlers) {
        if (interaction.customId.startsWith(handler.customIdPrefix)) {
          try {
            await handler.execute(interaction);
          } catch (err) {
            console.error(`[Button] Error in ${handler.customIdPrefix}:`, err);
            if (!interaction.replied) {
              await interaction.reply({ content: 'An error occurred.', ephemeral: true });
            }
          }
          return;
        }
      }
      // If no handler matched, ignore
      return;
    }
  });

  // ========== 3. FLAG CALL INTERACTIONS ==========
  // (set up after bot is ready)

  // ========== 4. READY EVENT ==========
  botClient.once('clientReady', () => {
    console.log(color.green(`🤖 Discord bot logged in as ${botClient.user.tag}`));

    // 🔥 Register botClient with Express so routes can use req.app.get('discordClient')
    app.set('discordClient', botClient);
    console.log(color.gray('[Discord] Client registered with Express'));

    setupFlagCallInteractions(botClient);

    // ── Provide bot client to the queue module ──
    const queue = require('./utils/uploadQueue');
    queue.setBotClient(botClient);

    // ── Initialize database backup scheduler ──
    initBackupScheduler(botClient);

    if (process.env.DEPLOY_COMMANDS === 'true') {
      const deployCommands = require('./scripts/deploy-commands');
      const clientId = process.env.DISCORD_CLIENT_ID;
      const guildId = process.env.DISCORD_GUILD_ID || null;
      if (!clientId) {
        console.warn(color.yellow('[Deploy] DISCORD_CLIENT_ID not set. Skipping command deployment.'));
      } else {
        deployCommands(botToken, clientId, guildId)
          .then(() => console.log(color.green('[Deploy] Command deployment completed.')))
          .catch(err => console.error(color.red('[Deploy] Failed:'), err));
      }
    }
  });

  // ── DIAGNOSTIC LOGS AROUND LOGIN ──
  if (IS_DEBUG) {
    console.log(color.blue('[Diagnostic] Starting Discord login...'));
  }
  botClient.login(botToken)
    .then(() => {
      if (IS_DEBUG) {
        console.log(color.green('[Diagnostic] Login promise resolved successfully.'));
      }
    })
    .catch(err => {
      console.error(color.red('[Diagnostic] Login promise rejected with error:'));
      console.error(err);
      if (IS_DEBUG && err.stack) console.error(color.red(err.stack));
    });

  // ── TIMEOUT CHECK (only when DEBUG=1) ──
  if (IS_DEBUG) {
    setTimeout(() => {
      console.log('\n' + '═'.repeat(50));
      console.log(color.blue('🔍 BOT STATE CHECK (15s after login attempt):'));
      console.log(`  • botClient.isReady()   : ${color.cyan(botClient.isReady())}`);
      console.log(`  • botClient.ws.status   : ${color.cyan(botClient.ws.status)}`);
      console.log(`  • botClient.user        : ${color.cyan(botClient.user?.tag || 'null')}`);
      console.log(`  • botClient.guilds.cache.size : ${color.cyan(botClient.guilds.cache.size)}`);
      console.log('═'.repeat(50) + '\n');
    }, 15000);
  }

  // Export botClient so other modules can use it if needed
  module.exports.botClient = botClient;

} else {
  console.warn(color.yellow('⚠️ DISCORD_BOT_TOKEN not set – Discord bot not started.'));
}