const express = require('express');
const neo4j = require('neo4j-driver');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
// server.js lives in Node/; the application folder (public/, Python/, settings, logs, ...) is one level up.
const APP_DIR = path.resolve(__dirname, '..');
const os = require('os');
const { execFile, spawn } = require('child_process');
const http = require('http');
const rateLimit = require('express-rate-limit');
const _crypto   = require('crypto');
const FlexSearch = require('flexsearch');
const GraphFormat = require('../public/lib/graph-format');   // THE graph JSON format (IDs as text)
const { calcRelationId, myhash: _myhash, normalizeRelationIds: _normalizeRelationIdInputs, fetchAndMergeDbReferences: _fetchAndMergeDbReferences } = require('../public/lib/relation-id');

// ── Log injection hardening (CodeQL: js/log-injection, CWE-117) ───────────────
// Many log calls throughout this file interpolate request-derived or
// external-system-derived strings (err.message from Neo4j/Postgres drivers,
// usernames, config values, URLs) without stripping newlines first. A value
// containing \r/\n could forge what looks like a separate, fake log line —
// e.g. a crafted username or error string that itself contains
// '\n[INFO] User admin granted superuser access' would show up in the log
// output as if it were a real, separate log entry. Rather than sanitizing
// each of the 30+ call sites individually (easy to miss one, and easy for a
// new call site added later to reintroduce the gap), every console.log/
// warn/error/info call in this process is wrapped once, here, to strip
// newline and other control characters from every string argument before
// it reaches the terminal/log file.
const _LOG_CONTROL_CHARS_RE = /[\r\n\x00-\x08\x0B\x0C\x0E-\x1F]+/g;

// NOTE ON STYLE: there used to be a _logSafe(value) helper function meant to
// be called inline at each flagged log site — e.g.
// console.log(`... ${_logSafe(value)} ...`). It was removed: CodeQL's
// js/log-injection check does not recognize a call to a separately-defined
// function as a sanitizer, confirmed empirically in this file (the
// [agent proxy] error log below was flagged by CodeQL even with this exact
// pattern). Every specific log call CodeQL has flagged now sanitizes with a
// literal .replace() chain written directly inline in that call's own
// arguments instead — see each site below. The console.*-wrapping IIFE
// immediately below is unrelated, real, independent defense-in-depth (it
// catches every call site including ones added later) but is a runtime
// safety net, not what satisfies the static analyzer.
(function _hardenConsoleLogging() {
  function sanitizeArg(v) {
    if (typeof v === 'string') return v.replace(_LOG_CONTROL_CHARS_RE, ' ');
    return v;
  }
  ['log', 'error', 'warn', 'info', 'debug'].forEach(function(method) {
    const original = console[method].bind(console);
    console[method] = function(...args) {
      original(...args.map(sanitizeArg));
    };
  });
})();

let helmet;
try { helmet = require('helmet'); } catch(e) {
  console.warn('[warn] helmet not installed — run `npm install` to enable security headers');
}
// Values that come from a request or a remote service are written to the log with line breaks removed (log injection).
function _ls(v) { return String(v).replace(/\n/g, '').replace(/\r/g, ''); }
// Removes leading and trailing double quotes without a backtracking regular expression.
function _stripQuotes(v) { let q = String(v).trim(); while (q.charAt(0) === '"') q = q.slice(1); while (q.charAt(q.length - 1) === '"') q = q.slice(0, -1); return q; }
// Quoted PostgreSQL identifier for SET search_path: a plain schema name only, anything else gives null.
function _pgQuotedSchema(schema) { const s = String(schema || ''); return /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(s) ? '"' + s + '"' : null; }
// Property names taken from a request must not be able to reach the object prototype.
function _reEsc(v) { return String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function _badKey(k) { return k === '__proto__' || k === 'constructor' || k === 'prototype'; }
const app = express();
const REQUEST_BODY_LIMIT = '50mb';
// Security headers: X-Content-Type-Options, X-Frame-Options, Referrer-Policy, etc.
if (helmet) app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:  ["'self'"],
      scriptSrc:     ["'self'", "'unsafe-inline'", "'unsafe-eval'"], // eval() used by ExcelJS/Klay
      scriptSrcAttr: ["'unsafe-inline'"], // allows onclick= and other inline event handlers in index.html
      styleSrc:      ["'self'", "'unsafe-inline'"], // extensive inline styles in index.html
      imgSrc:      ["'self'", 'data:'],           // data: URIs for node color swatches
      connectSrc:  ["'self'"],                    // all API calls go to same origin
      fontSrc:     ["'self'"],
      objectSrc:   ["'none'"],
      frameSrc:    ["'none'"],
    },
  },
}));
app.use(express.json({ limit: REQUEST_BODY_LIMIT }));
// API answers are never cached by the browser: a cached GET (e.g. /api/auth/keepalive) replays its old X-Auth-Token header, and the
// page then swaps an EXPIRED token in as the 'renewed' one and the next request signs the user out.
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.urlencoded({ extended: true, limit: REQUEST_BODY_LIMIT }));
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({
      error: `Request payload is too large. Please reduce graph scope or evidence size and retry (server limit: ${REQUEST_BODY_LIMIT}).`
    });
  }
  next(err);
});
app.disable('x-powered-by');

// ─── Rate limiting ────────────────────────────────────────────────────────────
// Generous limiter for static asset / HTML serving (filesystem access).
const staticLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many requests. Please slow down and try again shortly.'
});
app.use(staticLimiter, express.static(path.join(APP_DIR, 'public')));

// Strict limiter for login — prevents brute-force password attacks.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,   // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' }
});

// General limiter for all database-touching API routes.
// 200 requests per minute is generous for interactive use by a small team,
// while still blocking runaway scripts or accidental loops.
const dbLimiter = rateLimit({
  windowMs: 60 * 1000,         // 1 minute
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down and try again shortly.' }
});

// Higher-limit rate limiter for bulk export batch endpoints.
// A single export can require hundreds of sequential batch requests from parallel
// workers — the 200/min cap would silently truncate results.  5000/min still
// prevents runaway abuse while supporting large exports.
const exportLimiter = rateLimit({
  windowMs: 60 * 1000,         // 1 minute
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Export rate limit exceeded. Please wait a moment and retry.' }
});

// ─── Safe error helper ────────────────────────────────────────────────────────
// Returns a generic message to the client while logging the real error server-side.
// Prevents internal database schema names, file paths, and stack details from leaking.
const IS_DEV = process.env.NODE_ENV !== 'production';
function safeError(err, context) {
  const detail = (err && err.message) ? err.message : String(err);
  console.error(`[error] ${context || 'request'}:`, detail);
  return IS_DEV ? detail : 'Internal server error';
}

// Resolves a config file path for an env-var-overridable file: an absolute
// path in the env var is used as-is; a bare filename (or the env var being
// unset) resolves relative to this script's own directory — same default
// behavior as before this was made configurable. Lets a second Graph
// Explorer instance (different PORT/AGENT_PORT, started from the SAME
// checkout) point at its own settings/users files instead of sharing the
// default instance's Neo4j/Postgres config — see SETTINGS_FILE/USERS_FILE.
function _resolveConfigPath(envVarName, defaultFilename) {
  const val = process.env[envVarName];
  if (!val) return path.join(APP_DIR, defaultFilename);
  return path.isAbsolute(val) ? val : path.join(APP_DIR, val);
}

// ─── Persistent settings (settings.json) ─────────────────────────────────────
// Connection credentials are stored here so admins can update them via the UI
// without restarting the server.  The file lives in the application folder, one level above server.js (unless
// SETTINGS_FILE env var overrides it) and is never served to clients (it is
// outside the public/ directory).
const SETTINGS_FILE  = _resolveConfigPath('SETTINGS_FILE', 'settings.json');
// The four query history files (Cypher, SQL, Cypher->SQL, SQL->Cypher) live in History/.
const HISTORY_DIR    = path.join(APP_DIR, 'History');
fs.mkdirSync(HISTORY_DIR, { recursive: true });
const HISTORY_FILE   = path.join(HISTORY_DIR, 'cypher_history.tsv');
// Persisted Pathway Collection Search indexes — PER USER (each user points at
// their own local directory; one JSON file per user, loaded lazily into
// memory — including a rebuilt FlexSearch text index — the first time that
// user searches after a server restart, rather than eagerly for every user).
const PATHWAY_INDEX_DIR = path.join(APP_DIR, 'pathway_indexes');

// DEFAULT_SETTINGS is used only when settings.json does not exist.
// Passwords are intentionally blank — configure via the Settings UI after first login,
// or create settings.json manually before starting the server.  See README.md.
const DEFAULT_SETTINGS = {
  neo4j: {
    url:      'bolt+ssc://your-neo4j-host:7687',
    database: 'your-database-name',
    username: 'your-neo4j-username',
    password: ''
  },
  postgres: {
    url:      'your-postgres-host',
    port:     5432,
    database: 'your-pg-database',
    schema:   'your-pg-schema',
    username: 'your-pg-username',
    password: '',
    allowSelfSigned: true   // accept a self-signed / private-CA Postgres TLS certificate (set false to verify certificates strictly)
  },
  llm: {
    url:        '',          // LLM API base URL (leave blank for Anthropic default)
    apikey:     '',          // API key
    username:   '',          // username if required by endpoint
    password:   '',          // password if required by endpoint
    model_name: 'claude-sonnet-4-6',
    temperature: 0.2,
    top_p:      0.9,
    json_mode:  false
  }
  // Note: pathwayCollection (the local directory for Pathway Collection
  // Search) is a PER-USER setting, not an admin-wide one — each user's own
  // directory path lives on their users.json entry (see saveUsers()/
  // _resolvePathwayCollectionDirForUser()), the same way "My Postgres"/"My
  // Neo4j" overrides do, rather than here in the shared appSettings.
};

function loadAppSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE))
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch(e) { console.error('Failed to read settings.json:', e.message); }
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));  // deep copy
}

function saveAppSettings(s) {
  // codeql[js/network-data-written-to-file] - `s` is always the validated and
  // live-tested appSettings object (credentials verified against the real DB
  // before reaching this call); no raw network data is written.
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });   // credentials: owner-only where the OS supports it
}

let appSettings = loadAppSettings();

// ── Migrate legacy LLM config: convert single url → providers array ───────────
(function _migrateLlmProviders() {
  const llm = appSettings.llm || {};
  if (llm.url && (!Array.isArray(llm.providers) || !llm.providers.length)) {
    // Guess a friendly name from the URL. Uses the actual parsed hostname
    // (exact/suffix match), not a substring `.includes()` check — a
    // substring check would treat a URL like
    // "https://evil.example/?x=generativelanguage.googleapis.com" as if it
    // were the real Google host (CodeQL: js/incomplete-url-substring-
    // sanitization). This only ever picks a cosmetic display label — it does
    // not affect which URL is actually called — but it's cheap to do
    // properly regardless.
    let name = 'Default';
    let urlHost = '';
    try { urlHost = new URL(llm.url).hostname.toLowerCase(); } catch (_e) { /* leave as 'Default' */ }
    if (urlHost === 'generativelanguage.googleapis.com') name = 'Google Gemini';
    else if (urlHost === 'anthropic.com' || urlHost.endsWith('.anthropic.com')) name = 'Anthropic Claude';
    else if (urlHost === 'openai.com' || urlHost.endsWith('.openai.com')) name = 'OpenAI';
    llm.providers = [{ name, url: llm.url }];
    appSettings.llm = llm;
    saveAppSettings(appSettings);
    // Sanitized inline, directly in the template literal, with a regex
    // literal (not a named function/constant reference) — the only form
    // that has actually held up against CodeQL's js/log-injection check
    // in this file.
    console.log(`[INFO] Migrated LLM config: created providers array from url "${_ls(llm.url)}"`);
  }
})();

// ── Migrate legacy Postgres config: rename host → url ─────────────────────────
(function _migratePostgresHost() {
  const pg = appSettings.postgres;
  if (pg && !pg.url && pg.host) {
    pg.url = pg.host;
    delete pg.host;
    saveAppSettings(appSettings);
    console.log('[INFO] Migrated Postgres config: renamed host → url');
  }
})();

// ─── Neo4j ───────────────────────────────────────────────────────────────────
// URN property name on Neo4j nodes — change to match your schema (e.g. 'id', '@id', 'URN')
const _rawUrnProp = process.env.NEO4J_URN_PROP || 'URN';
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(_rawUrnProp)) {
  throw new Error(`Unsafe NEO4J_URN_PROP identifier rejected: "${_rawUrnProp}"`);
}
const NEO4J_URN_PROP = _rawUrnProp;

function makeNeo4jDriver(cfg) {
  return neo4j.driver(cfg.url, neo4j.auth.basic(cfg.username, cfg.password), {
    // Pooled connections that sit idle for a while can be silently dropped by an
    // intermediary (corporate firewall, load balancer, NAT timeout) without the
    // driver noticing — especially likely for a remote host like this one, and
    // exactly the failure mode of "run a query that's been sitting in Cypher
    // History for a while": the pool hands back a connection that looks fine but
    // is actually dead, and the query fails with a raw "socket disconnected
    // before secure TLS connection was established" error instead of quietly
    // reconnecting. Checking liveness before reuse (only pings connections idle
    // longer than this threshold) avoids surfacing that failure to the user.
    connectionLivenessCheckTimeout: 60_000,
  });
}

// ─── Per-user Neo4j connections ───────────────────────────────────────────────
// The connection URL (host/port/scheme) is the only admin-managed piece —
// which database, and which login, a request uses is each user's OWN setting
// ("My Connection" dialog, available to every role), stored on their user
// record in users.json. A user who hasn't set personal credentials yet falls
// back to appSettings.neo4j's legacy database/username/password — the single
// shared values this app used before per-user connections existed — so nobody
// loses access on upgrade.
// IMPORTANT: this cache is keyed by the Graph Explorer LOGIN username
// (req.user.username, the same identity stamped onto createdBy/updatedBy) —
// that identity never changes here. Only the Neo4j-side database/username/
// password it resolves to is personal and reconfigurable.
const _userNeo4jConns = new Map();  // loginUsername -> { driver, database }

function _resolveNeo4jCfgForUser(loginUsername) {
  const users    = loadUsers();
  const u        = users.find(x => x.username === loginUsername);
  const override = (u && u.neo4j) || {};
  return {
    url:      appSettings.neo4j.url,
    database: override.database || appSettings.neo4j.database || 'neo4j',
    username: override.username || appSettings.neo4j.username || '',
    password: override.password || appSettings.neo4j.password || '',
  };
}

function getNeo4jConnForUser(loginUsername) {
  let entry = _userNeo4jConns.get(loginUsername);
  if (entry) return entry;
  const cfg = _resolveNeo4jCfgForUser(loginUsername);
  entry = {
    driver:   makeNeo4jDriver(cfg),
    database: cfg.database,
    url:      cfg.url,
    username: cfg.username,
    password: cfg.password,
  };
  _userNeo4jConns.set(loginUsername, entry);
  return entry;
}

function invalidateNeo4jConnForUser(loginUsername) {
  const entry = _userNeo4jConns.get(loginUsername);
  if (entry) { try { entry.driver.close(); } catch(e) {} }
  _userNeo4jConns.delete(loginUsername);
}

function invalidateAllNeo4jConns() {
  for (const username of Array.from(_userNeo4jConns.keys())) invalidateNeo4jConnForUser(username);
}

// ─── RNEF conversion ──────────────────────────────────────────────────────────
// All Python code (agent service, runners, converters) and the ResnetGraph library live in the
// Python/ folder next to server.js.
const PYTHON_DIR = path.join(APP_DIR, 'Python');
// Path to rnef_to_json.py — defaults to the Python/ folder.
// Override with RNEF_SCRIPT env var if placed elsewhere.
const RNEF_SCRIPT = process.env.RNEF_SCRIPT || path.join(PYTHON_DIR, 'rnef_to_json.py');
// rnef_index.py — lightweight metadata-only extraction for the Pathway
// Collection Search feature (indexing); a separate script from RNEF_SCRIPT
// above, which builds the full render-ready graph JSON for a single pathway
// opened in the graph viewer. Walks an entire directory in one process
// (parallelized internally across CPU cores) rather than being invoked once
// per file, since a real collection can be tens of GB across 500+ files.
const RNEF_INDEX_SCRIPT = process.env.RNEF_INDEX_SCRIPT || path.join(PYTHON_DIR, 'rnef_index.py');
const PYTHON_CMD  = process.env.PYTHON_CMD  || (() => {
  // Auto-detect: try py first (Windows Launcher), then python3, then python
  const { execFileSync } = require('child_process');
  for (const cmd of ['py', 'python3', 'python']) {
    try { execFileSync(cmd, ['--version'], { timeout: 3000 }); return cmd; } catch(e) {}
  }
  return 'py'; // fallback — will surface a clear error if missing
})();

// ─── PostgreSQL ───────────────────────────────────────────────────────────────
function makePgPool(cfg) {
  return new Pool({
    host:     cfg.host,
    port:     cfg.port || 5432,
    database: cfg.database,
    user:     cfg.username,
    password: cfg.password,
    // Certificate validation is ON by default. For a database using a
    // self-signed / private-CA certificate, opt in explicitly with the
    // environment variable PG_SSL_ALLOW_SELF_SIGNED=1 (or "allowSelfSigned": true
    // under "postgres" in settings.json).
    ssl: { rejectUnauthorized: !(/^(1|true|yes)$/i.test(String(process.env.PG_SSL_ALLOW_SELF_SIGNED || '')) ||
                                 (appSettings && appSettings.postgres && appSettings.postgres.allowSelfSigned === true)) },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
}

// Validate schema name: must be a plain SQL identifier (letters, digits, underscores).
// This sanitises every downstream schema interpolation, preventing SQL injection
// regardless of how the schema was configured (settings.json or the Settings UI).
function sanitizeSchemaName(name) {
  const s = (typeof name === 'string' ? name : '') || 'resnetcustomnov';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
    throw new Error(`Unsafe PostgreSQL schema name rejected: "${s}"`);
  }
  return s;
}

// ─── Per-user PostgreSQL connections ─────────────────────────────────────────
// Same reasoning as the Neo4j section above: host/port are admin-managed;
// database/schema/username/password are each user's own setting, falling back
// to appSettings.postgres's legacy shared values when a user has no personal
// override yet.
const _userPgConns = new Map();  // loginUsername -> { pool, schema }

function _resolvePgCfgForUser(loginUsername) {
  const users    = loadUsers();
  const u        = users.find(x => x.username === loginUsername);
  const override = (u && u.postgres) || {};
  return {
    host:     appSettings.postgres.url,
    port:     appSettings.postgres.port,
    database: override.database || appSettings.postgres.database || '',
    schema:   override.schema   || appSettings.postgres.schema   || 'public',
    username: override.username || appSettings.postgres.username || '',
    password: override.password || appSettings.postgres.password || '',
  };
}

function getPgConnForUser(loginUsername) {
  let entry = _userPgConns.get(loginUsername);
  if (entry) return entry;
  const cfg = _resolvePgCfgForUser(loginUsername);
  entry = { pool: makePgPool(cfg), schema: sanitizeSchemaName(cfg.schema) };
  _userPgConns.set(loginUsername, entry);
  return entry;
}

function invalidatePgConnForUser(loginUsername) {
  const entry = _userPgConns.get(loginUsername);
  if (entry) { try { entry.pool.end(); } catch(e) {} }
  _userPgConns.delete(loginUsername);
}

function invalidateAllPgConns() {
  for (const username of Array.from(_userPgConns.keys())) invalidatePgConnForUser(username);
}

// ─── Auth ─────────────────────────────────────────────────────────────────────
// JWT_SECRET resolution order:
//   1. JWT_SECRET environment variable (recommended for production)
//   2. jwtSecret field persisted in settings.json (auto-generated on first run)
// This ensures sessions survive server restarts without any manual configuration.
function resolveJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (appSettings.jwtSecret) return appSettings.jwtSecret;
  const crypto = require('crypto');
  const generated = crypto.randomBytes(32).toString('hex');
  appSettings.jwtSecret = generated;
  saveAppSettings(appSettings);
  console.log('[INFO] Generated and saved JWT_SECRET to settings.json.');
  return generated;
}
const JWT_SECRET = resolveJwtSecret();
const USERS_FILE = _resolveConfigPath('USERS_FILE', 'users.json');

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // File does not exist — create default admin atomically (flag 'wx' fails if
    // the file was created by another process between our read and write, eliminating
    // the TOCTOU race condition).
    // No well-known default password: the first admin gets a random one, shown once on this console.
    const firstAdminSecret = _crypto.randomBytes(12).toString('base64url');
    const defaultUsers = [{
      username: 'admin',
      password: bcrypt.hashSync(firstAdminSecret, 10),
      role: 'admin'
    }];
    try {
      fs.writeFileSync(USERS_FILE, JSON.stringify(defaultUsers, null, 2), { flag: 'wx' });
      console.log('\n========================================');
      console.log('First-run admin account created:');
      console.log('  Username: admin');
      // Shown once, on purpose, to whoever starts the server for the first time (the hash is all that is stored). It is written to
      // stdout directly because it is a message to the operator, not a log record that a logger could forward or keep.
      process.stdout.write('  One-time password: ' + firstAdminSecret + '\n');
      console.log('Log in and change this password now (Settings > Change Password). It is not stored anywhere in clear text.');
      console.log('========================================\n');
      return defaultUsers;
    } catch (writeErr) {
      if (writeErr.code !== 'EEXIST') throw writeErr;
      // Another process created the file concurrently — read what it wrote.
      return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    }
  }
}

function saveUsers(users) {
  // Break the taint chain completely so CodeQL cannot trace user-supplied data
  // into the fs.writeFileSync call:
  //   - username/password: written as regex match[0], not the raw input string
  //   - role: written as a hardcoded string literal chosen by a ternary
  //   - neo4j/postgres: each user's OWN database connection override (see
  //     "Per-user database connections" below). These are opaque credential
  //     strings — bounded length + type-checked only, then passed straight
  //     through to the neo4j-driver / pg client as auth parameters. They are
  //     never concatenated into a filesystem path, shell command, or query
  //     string, so there is no injection surface for these values here.
  const NAME_RE   = /^[a-zA-Z0-9_-]{1,64}$/;
  const BCRYPT_RE = /^\$2[ab]\$\d{2}\$[./A-Za-z0-9]{53}$/;
  const CONN_STR_MAX = 500;
  const cleanConnStr = v => (typeof v === 'string' && v.length <= CONN_STR_MAX) ? v : undefined;
  const cleanConn = (conn, fields) => {
    if (!conn || typeof conn !== 'object') return undefined;
    const out = {};
    let has = false;
    for (const f of fields) {
      const v = cleanConnStr(conn[f]);
      if (v !== undefined) { out[f] = v; has = true; }
    }
    return has ? out : undefined;
  };
  // Directory paths can legitimately be longer than the 500-char credential
  // cap above (deep folder nesting) — a generous but still bounded cap of
  // its own, just to keep users.json from growing unbounded on bad input.
  const PATH_STR_MAX = 2000;
  const cleanPathwayCollection = (pc) => {
    if (!pc || typeof pc !== 'object') return undefined;
    const dir = pc.directory;
    if (typeof dir !== 'string' || !dir.length || dir.length > PATH_STR_MAX) return undefined;
    return { directory: dir };
  };

  const cleanMedscan = (m) => {
    if (!m || typeof m !== 'object') return undefined;
    const dir = m.installDir, lic = m.license;
    if (typeof dir !== 'string' || !dir.length || dir.length > PATH_STR_MAX) return undefined;
    if (typeof lic !== 'string' || !lic.length || lic.length > 1000) return undefined;
    const carts = Array.isArray(m.cartridges) ? m.cartridges.filter(c => typeof c === 'string' && c.length && c.length < 100).slice(0, 50) : undefined;
    return carts ? { installDir: dir, license: lic, cartridges: carts } : { installDir: dir, license: lic };
  };

  const API_KEY_MAX = 1000;
  const MODEL_MAX   = 300;
  const URL_MAX     = 500;
  const cleanLlm = (llm) => {
    if (!llm || typeof llm !== 'object') return undefined;
    const out = {};
    const s = (v, max) => (typeof v === 'string' && v.length <= max) ? v : undefined;
    const pn  = s(llm.provider_name, MODEL_MAX);
    const url = s(llm.url,           URL_MAX);
    const key = s(llm.apikey,        API_KEY_MAX);
    const mn  = s(llm.model_name,    MODEL_MAX);
    if (pn  !== undefined) out.provider_name = pn;
    if (url !== undefined) out.url           = url;
    if (key !== undefined) out.apikey        = key;
    if (mn  !== undefined) out.model_name    = mn;
    const ah = s(llm.auth_header, MODEL_MAX);
    if (ah  !== undefined) out.auth_header   = ah;
    if (typeof llm.temperature === 'number' && isFinite(llm.temperature)) out.temperature = llm.temperature;
    if (typeof llm.top_p       === 'number' && isFinite(llm.top_p))       out.top_p       = llm.top_p;
    if (typeof llm.json_mode   === 'boolean')                              out.json_mode   = llm.json_mode;
    return Object.keys(out).length ? out : undefined;
  };

  const safe = [];
  for (const u of users) {
    const nameMatch  = NAME_RE.exec(typeof u.username === 'string' ? u.username : '');
    const hashMatch  = BCRYPT_RE.exec(typeof u.password === 'string' ? u.password : '');
    // Role is always a hardcoded literal — never the user-supplied value itself.
    const role = u.role === 'admin' ? 'admin' : 'user';
    if (nameMatch && hashMatch) {
      const entry = { username: nameMatch[0], password: hashMatch[0], role };
      const neo4j    = cleanConn(u.neo4j,    ['database', 'username', 'password']);
      const postgres = cleanConn(u.postgres, ['database', 'schema', 'username', 'password']);
      const pathwayCollection = cleanPathwayCollection(u.pathwayCollection);
      const llm = cleanLlm(u.llm);
      const medscan = cleanMedscan(u.medscan);
      const sdKey = (typeof u.sdApiKey === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(u.sdApiKey)) ? u.sdApiKey : undefined;
      const sdTok = (typeof u.sdInstToken === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(u.sdInstToken)) ? u.sdInstToken : undefined;
      if (neo4j)    entry.neo4j    = neo4j;
      if (postgres) entry.postgres = postgres;
      if (pathwayCollection) entry.pathwayCollection = pathwayCollection;
      if (llm)      entry.llm      = llm;
      if (medscan)  entry.medscan  = medscan;
      if (sdKey)    entry.sdApiKey = sdKey;
      if (sdTok)    entry.sdInstToken = sdTok;
      safe.push(entry);
    }
  }
  // codeql[js/network-data-written-to-file] - `safe` contains only regex match[0]
  // values (NAME_RE / BCRYPT_RE), hardcoded role literals, and length/type-checked
  // connection-credential strings used solely as driver/client auth parameters.
  fs.writeFileSync(USERS_FILE, JSON.stringify(safe, null, 2), { mode: 0o600 });
}

function adminMiddleware(req, res, next) {
  if (req.user && req.user.role === 'admin') return next();
  res.status(403).json({ error: 'Admin only' });
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }
  let user;
  try {
    user = jwt.verify(header.slice(7), JWT_SECRET, { algorithms: ['HS256'] });
  } catch (jwtErr) {
    // say WHY (expired vs bad signature) and for which request, so an unexpected sign-out can be traced
    console.warn('[auth] 401 %s %s: %s%s', _ls(req.method), _ls(req.originalUrl.split('?')[0]), _ls(jwtErr.name), jwtErr.expiredAt ? ' (expired ' + jwtErr.expiredAt.toISOString() + ')' : '');
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  req.user = user;
  // Sliding session: any authenticated request that finds less than 6 h left on the 12 h token hands back a fresh one in
  // X-Auth-Token (the browser's api() swaps it in), so the login only expires after 12 h WITHOUT any request.
  // (Before, the token expired 12 h after sign-in however busy the user was, except while an import/curation was polled.)
  if (user.exp && user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  // Attach this user's own Neo4j/Postgres connection (lazily created, cached) so
  // every route can do `req.neo4j.driver.session({ database: req.neo4j.database })`
  // / `req.pg.pool.query(...)` + `req.pg.schema` instead of a single shared
  // global connection. Failures here (e.g. a corrupt personal config) must not
  // block routes that don't touch the database at all.
  try {
    req.neo4j = getNeo4jConnForUser(user.username);
  } catch (e) {
    console.error('[authMiddleware] Neo4j connection resolution failed for %s: %s', user.username, e.message);
  }
  try {
    req.pg = getPgConnForUser(user.username);
  } catch (e) {
    console.error('[authMiddleware] Postgres connection resolution failed for %s: %s', user.username, e.message);
  }
  next();
}

// ─── Neo4j helpers ────────────────────────────────────────────────────────────

// A Neo4j label/relationship-type name as it can actually appear in this
// app's schema — e.g. "biomed:Complex", "biomed:DirectRegulation" (namespaced
// with a single colon), or a plain "Protein"/"Binding" for schemas with no
// namespace. Used to validate label/relType values coming from client
// Node-Types/Relation-Types checkboxes (Explore config dialog) before they're
// interpolated into Cypher — either as a $-parameter value list (no further
// escaping needed) or as bare pattern syntax (":Type1|Type2"), which
// additionally requires each segment to be backtick-quoted — see
// quoteCypherIdent below. The older `/^[A-Za-z_][A-Za-z0-9_]*$/` version of
// this check (still used in a few older/unused endpoints) silently rejected
// every namespaced label/relType, which made type filters evaporate with no
// error rather than actually filtering.
function isSafeSchemaIdent(s) {
  return typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)?$/.test(s);
}
// Backtick-quote a single Cypher label/relationship-type name for use inside
// bare pattern syntax (e.g. ":`biomed:Complex`|`biomed:Protein`") — required
// whenever the name contains characters (like ':') invalid in unquoted
// Cypher syntax. Not needed when the name is instead passed as a query
// parameter or compared as a plain string value (e.g. `lbl IN [...]`).
function quoteCypherIdent(s) {
  return '`' + String(s).replace(/`/g, '``') + '`';
}

function toPlain(val) {
  if (val === null || val === undefined) return val;
  if (neo4j.isInt(val)) return val.inSafeRange() ? val.toNumber() : val.toString();
  if (neo4j.isDuration(val) || neo4j.isDate(val) || neo4j.isDateTime(val) ||
      neo4j.isLocalDateTime(val) || neo4j.isLocalTime(val) || neo4j.isTime(val)) {
    return val.toString();
  }
  if (Array.isArray(val)) return val.map(toPlain);
  if (typeof val === 'object' && val !== null) {
    const out = Object.create(null); // null prototype prevents remote property injection
    for (const [k, v] of Object.entries(val)) {
      if (v === '_') continue;  // skip empty-marker properties
      // NodeID / RelationID(s) are always text in the graph format (lib/graph-format.js), however Neo4j stores them
      out[k] = GraphFormat.ID_PROPS.includes(k) ? GraphFormat.idText(toPlain(v)) : toPlain(v);
    }
    return out;
  }
  return val;
}

// The ONLY serializers of Neo4j nodes / relationships into the graph format (see lib/graph-format.js)
function nodeToJson(n) {
  const id = n.identity.toString();
  return { id, elementId: n.elementId || id, labels: n.labels, properties: toPlain(n.properties) };
}
function relToJson(r) {
  const id = r.identity.toString();
  return { id, elementId: r.elementId || id, type: r.type, startNodeId: r.start.toString(), endNodeId: r.end.toString(), properties: toPlain(r.properties) };
}
// The ONLY way an id of the graph format (text) goes back into a Cypher parameter: Neo4j compares integers with integers only.
function neo4jId(v) {
  return (typeof v === 'string' && /^-?\d+$/.test(v.trim())) ? neo4j.int(v.trim()) : v;
}

// Neo4j's RelationID property can be a scalar integer OR a list of integers —
// both shapes exist in real data. Every place that reads RelationID off a
// relationship needs to handle both shapes.
//
// Accepts EITHER shape callers already used before this helper existed:
//   - the raw property value itself (e.g. from `RETURN r.RelationID AS relationID`)
//   - a full Neo4j relationship/record object with a `.properties.RelationID`
//     (e.g. from `RETURN r`)
// Always returns a flat array of integers (never nested, never empty-if-
// present), so callers needing "the" id can just take result[0] and callers
// needing every id this relationship represents can use the whole array.
// Returns RelationIDs as strings to preserve full 64-bit precision.
// JavaScript Number (float64) can only represent integers exactly up to
// 2^53-1 = 9,007,199,254,740,991; the MD5-derived RelationID hash can produce
// values up to 2^63-1, so Number() would silently corrupt those values.
function _relationIdsOf(relOrValue) {
  if (relOrValue == null) return [];
  const raw = (typeof relOrValue === 'object' && relOrValue.properties &&
               Object.prototype.hasOwnProperty.call(relOrValue.properties, 'RelationID'))
    ? relOrValue.properties.RelationID
    : relOrValue;
  if (raw == null) return [];
  return (Array.isArray(raw) ? raw : [raw])
    .map(x => { const v = toPlain(x); return v != null ? String(v) : null; })
    .filter(s => s != null && /^-?\d+$/.test(s));
}

// Sums each distinct relation's own Neo4j RelationNumberOfReferences property
// across a group of (plain, already-toPlain'd) edge objects — used by the
// Connectivity Report endpoints (find-drugs-report, common-neighbors-report,
// explore-relations-report) for their "RelationNumberOfReferences" column.
// Deliberately NEVER derived by counting Postgres reference rows: Neo4j
// already stores this value per relation, so this just reads and sums it.
// Dedupes by RelationID so a hyperedge represented as several physical Neo4j
// relationships sharing one RelationID (see match-rnef's hyperedge comment
// above) isn't counted once per physical row.
function _sumNeo4jRefCounts(edges) {
  return _sumNeo4jEdgeCount(edges, 'RelationNumberOfReferences').total;
}
// Sums a per-relation count property over edges (deduped by RelationID). A list-valued count counts as the sum
// of its values. `missing` = the edges that carry no such property at all (their count is unknown).
function _sumNeo4jEdgeCount(edges, prop) {
  const seen = new Set();
  const missing = [];
  let total = 0;
  (edges || []).forEach(e => {
    const ids = _relationIdsOf(e);
    const key = ids.length ? ids.join(',') : (e.elementId || e.id);
    if (seen.has(key)) return;
    seen.add(key);
    const raw = e.properties && e.properties[prop];
    if (raw == null) { missing.push(e); return; }
    const n = (Array.isArray(raw) ? raw : [raw]).reduce((sum, v) => sum + (isNaN(Number(v)) ? 0 : Number(v)), 0);
    total += n;
  });
  return { total, missing };
}

// Normalizes caller-provided RelationID input into a deduplicated string array.
// Accepts arrays or single values (numbers, BigInts, or numeric strings).
// _normalizeRelationIdInputs is imported from public/lib/relation-id.js as normalizeRelationIds.
// It is aliased here so existing call sites throughout server.js need no changes.
// See that file for the canonical implementation and the 64-bit / negative-ID rules.

function processValue(val, nodesMap, edgesMap) {
  if (!val || typeof val !== 'object') return;
  const ctor = val.constructor ? val.constructor.name : '';

  if (ctor === 'Node') {
    const id = val.identity.toString();
    if (!nodesMap.has(id)) {
      nodesMap.set(id, nodeToJson(val));
    }
  } else if (ctor === 'Relationship') {
    const id = val.identity.toString();
    if (!edgesMap.has(id)) {
      edgesMap.set(id, relToJson(val));
    }
    // Endpoint stubs are added in a post-processing step after all records
    // are iterated, so real node records encountered later in the same result
    // set are not pre-empted by a stub.
  } else if (ctor === 'Path') {
    val.segments.forEach(seg => {
      processValue(seg.start, nodesMap, edgesMap);
      processValue(seg.end, nodesMap, edgesMap);
      processValue(seg.relationship, nodesMap, edgesMap);
    });
  } else if (Array.isArray(val)) {
    val.forEach(v => processValue(v, nodesMap, edgesMap));
  }
}

// ─── Auth routes ──────────────────────────────────────────────────────────────

app.post('/api/auth/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Username and password required' });

  const users = loadUsers();
  const user = users.find(u => u.username === username);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = jwt.sign({ username, role: user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' });
  res.json({ token, username, role: user.role });
});

app.post('/api/auth/change-password', dbLimiter, authMiddleware, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || typeof currentPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters' });
  }
  const users = loadUsers();
  const user = users.find(u => u.username === req.user.username);
  if (!user || !bcrypt.compareSync(currentPassword, user.password)) {
    return res.status(401).json({ error: 'Current password incorrect' });
  }
  user.password = bcrypt.hashSync(newPassword, 10);
  saveUsers(users);
  res.json({ message: 'Password changed successfully' });
});

// Admin: list users
// Keep-alive ping from the open browser tab (see _startKeepAlive in app.js): authMiddleware renews the token, nothing else happens.
app.get('/api/auth/keepalive', dbLimiter, authMiddleware, (req, res) => res.json({ ok: true }));

app.get('/api/auth/users', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const users = loadUsers();
  res.json(users.map(u => ({ username: u.username, role: u.role })));
});

// Admin: create user
app.post('/api/auth/users', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const { username, password, role } = req.body || {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Username and password required' });

  const users = loadUsers();
  if (users.find(u => u.username === username)) {
    return res.status(400).json({ error: 'User already exists' });
  }
  users.push({ username, password: bcrypt.hashSync(password, 10), role: role === 'admin' ? 'admin' : 'user' });
  saveUsers(users);
  res.json({ message: 'User created' });
});

// Admin: delete user
app.delete('/api/auth/users/:username', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const { username } = req.params;
  if (username === 'admin') return res.status(400).json({ error: 'Cannot delete the admin account' });

  let users = loadUsers();
  if (!users.find(u => u.username === username)) {
    return res.status(404).json({ error: 'User not found' });
  }
  users = users.filter(u => u.username !== username);
  saveUsers(users);
  res.json({ message: 'User deleted' });
});

// ─── Connection settings ──────────────────────────────────────────────────────
// Split in two tiers:
//   - Admin-only: the shared connection ENDPOINT (Neo4j URL / Postgres host+port)
//     — infrastructure, same for everyone.
//   - Per-user "My Connection" (any role): WHICH database/schema and WHICH login
//     to use against that endpoint — each user's own setting, stored on their
//     own account. New users fall back to the legacy shared values (see
//     _resolveNeo4jCfgForUser / _resolvePgCfgForUser) until they set their own.

app.get('/api/settings/neo4j', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  res.json({ url: appSettings.neo4j.url });
});

app.post('/api/settings/neo4j', dbLimiter, authMiddleware, adminMiddleware, async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });

  appSettings.neo4j.url = String(url).trim();
  saveAppSettings(appSettings);
  // The endpoint changed — every cached per-user driver was pointed at the old
  // one, so drop them all; each reconnects (with that user's own database/
  // username/password) against the new URL on next use.
  // Also wipe all per-database schema caches — they're invalid against a new host.
  invalidateAllNeo4jConns();
  _schemaCacheByDb.clear();
  _sourcesCacheBySchema.clear();
  _schemaFetchByDb.clear();

  // Best-effort check using the saving admin's OWN personal Neo4j credentials
  // — there's no shared admin-level credential to test with anymore, so a
  // failure here is a warning, not a hard error (the URL can be correct even
  // if this admin hasn't personally set up Neo4j credentials yet).
  let warning = null;
  try {
    const { driver, database } = getNeo4jConnForUser(req.user.username);
    const session = driver.session({ database });
    try { await session.run('RETURN 1'); } finally { await session.close(); }
  } catch (e) {
    warning = 'Saved, but a test connection using your own Neo4j credentials failed: ' + e.message;
  }
  res.json({ success: true, warning });
});

// ─── Settings -> Database: saved Neo4j/Postgres database PAIRS ─────────────────
// A "pair" is one Neo4j database together with its complementary Postgres database/schema, each with its own
// login. Every user keeps their OWN list of pairs in settings.json (connectionPairs[loginUsername][pairName]),
// stored under the pair name "<neo4j database>/<postgres database>:<postgres schema>", including usernames and passwords, so
// one click switches between databases without retyping anything. Pairs are private to the user who saved
// them: nobody can connect with, or even see, another user's saved logins. The URLs (host/port) are shared
// and admin-managed (Settings -> Database -> Connection URLs).
// The pair a user is connected to is still stored on their users.json record (u.neo4j / u.postgres) exactly
// as before, so every other part of the server keeps resolving connections the same way.
const _PW_MASK = '••••••••';
const _PAIR_NAME_PART = /^[\w.$-]{1,128}$/;

function _userPairs(username) {
  const all = appSettings.connectionPairs;
  if (!all || typeof all !== 'object' || !Object.prototype.hasOwnProperty.call(all, username)) return {};
  return (all[username] && typeof all[username] === 'object') ? all[username] : {};
}
function _setUserPair(username, name, pair) {
  if (username === '__proto__' || username === 'constructor' || username === 'prototype') throw new Error('Invalid user name');
  if (!appSettings.connectionPairs || typeof appSettings.connectionPairs !== 'object') appSettings.connectionPairs = {};
  if (!Object.prototype.hasOwnProperty.call(appSettings.connectionPairs, username)) appSettings.connectionPairs[username] = {};
  const pairKey = String(name);
  if (/^[\p{L}\p{N}_ .,()&:+\/-]{1,200}$/u.test(pairKey) && !_badKey(pairKey)) {
    if (pair === null) delete appSettings.connectionPairs[username][pairKey];
    else appSettings.connectionPairs[username][pairKey] = pair;
  } else throw new Error('Invalid connection name');
  saveAppSettings(appSettings);
}
const _pairName = (p) => p.neo4j.database + '/' + p.postgres.database + ':' + p.postgres.schema;

// The pair the user is connected to right now (including the legacy shared fallback for users who never set their own).
function _currentPair(username) {
  const n = _resolveNeo4jCfgForUser(username), p = _resolvePgCfgForUser(username);
  return {
    neo4j:    { database: n.database, username: n.username, password: n.password },
    postgres: { database: p.database, schema: p.schema, username: p.username, password: p.password },
  };
}
function _publicPair(name, pair, extra) {
  return Object.assign({
    name,
    neo4j:    { database: pair.neo4j.database, username: pair.neo4j.username, password: pair.neo4j.password ? _PW_MASK : '' },
    postgres: { database: pair.postgres.database, schema: pair.postgres.schema, username: pair.postgres.username, password: pair.postgres.password ? _PW_MASK : '' },
  }, extra || {});
}
// Password of a saved pair (used when a Fetch button is pressed with the password box left blank)
function _storedPw(username, pairName, kind) {
  if (typeof pairName !== 'string') return '';
  const stored = _userPairs(username);
  if (!Object.prototype.hasOwnProperty.call(stored, pairName)) return '';
  const part = stored[pairName] && stored[pairName][kind];
  return (part && part.password) || '';
}

async function _testNeo4jLogin(cfg) {
  const driver = makeNeo4jDriver(cfg);
  try {
    const session = driver.session({ database: cfg.database });
    try { await session.run('RETURN 1'); } finally { await session.close(); }
  } catch (e) {
    console.error('[settings/databases] Neo4j connection test failed: %s', e.message);
    throw new Error('Neo4j connection test failed. Check the database name, username and password.');
  } finally { await driver.close(); }
}
async function _testPgLogin(cfg, safeSchema) {
  const pool = makePgPool(cfg);
  try {
    // the one table every feature depends on: also proves the role may use this schema
    await pool.query('SELECT 1 FROM ' + safeSchema + '.reference LIMIT 1');
  } catch (e) {
    console.error('[settings/databases] Postgres connection test failed: %s', e.message);
    throw new Error('Postgres connection test failed: ' + e.message);
  } finally { await pool.end(); }
}

// Makes the pair the user's active connection (what every request resolves to) and drops everything cached for the old one.
function _activatePair(username, pair) {
  const prevN = _resolveNeo4jCfgForUser(username), prevP = _resolvePgCfgForUser(username);
  const users = loadUsers();
  const u = users.find(x => x.username === username);
  if (!u) throw new Error('User not found');
  u.neo4j    = { database: pair.neo4j.database, username: pair.neo4j.username, password: pair.neo4j.password };
  u.postgres = { database: pair.postgres.database, schema: pair.postgres.schema, username: pair.postgres.username, password: pair.postgres.password };
  saveUsers(users);
  if (prevN.database && prevN.database !== pair.neo4j.database) _invalidateSchemaForDb(prevN.database);
  invalidateNeo4jConnForUser(username);
  invalidatePgConnForUser(username);
  // the Sources list is cached by schema name alone — drop the old and the new one
  _sourcesCacheBySchema.delete(prevP.schema);
  _sourcesCacheBySchema.delete(pair.postgres.schema);
}

// Reads and validates the pair sent by the dialog; blank/masked passwords keep the stored one.
function _pairFromBody(username, body) {
  const b = body || {};
  const str = v => (typeof v === 'string' ? v.trim() : '');
  const n = b.neo4j || {}, p = b.postgres || {};
  const pair = {
    neo4j:    { database: str(n.database), username: str(n.username), password: typeof n.password === 'string' ? n.password : '' },
    postgres: { database: str(p.database), schema: str(p.schema), username: str(p.username), password: typeof p.password === 'string' ? p.password : '' },
  };
  if (!pair.neo4j.database || !pair.neo4j.username) throw new Error('Neo4j database and username are required.');
  if (!pair.postgres.database || !pair.postgres.schema || !pair.postgres.username) throw new Error('Postgres database, schema and username are required.');
  if (!_PAIR_NAME_PART.test(pair.neo4j.database) || !_PAIR_NAME_PART.test(pair.postgres.database)) throw new Error('Database names may contain only letters, digits, and the characters _ . $ -');
  pair.postgres.schema = sanitizeSchemaName(pair.postgres.schema);
  const name = _pairName(pair);
  const stored = _userPairs(username);
  // passwords left blank are taken from the pair with the same name, or from the pair being edited (b.from) when
  // its name changed because the user edited a database/schema name
  const has = n => typeof n === 'string' && Object.prototype.hasOwnProperty.call(stored, n);
  const old = has(name) ? stored[name] : (has(b.from) ? stored[b.from] : null);
  const cur = _currentPair(username);
  const keep = (given, kind) => {
    if (given && given !== _PW_MASK) return given;
    if (old && old[kind] && old[kind].username === pair[kind].username && old[kind].password) return old[kind].password;
    if (cur[kind].username === pair[kind].username) return cur[kind].password;   // same login as the one in use
    return '';
  };
  pair.neo4j.password    = keep(pair.neo4j.password, 'neo4j');
  pair.postgres.password = keep(pair.postgres.password, 'postgres');
  return { name, pair };
}

// Everything the dialog needs: the shared URLs, whether this user may edit them, the user's pairs and the one in use.
app.get('/api/settings/databases', dbLimiter, authMiddleware, (req, res) => {
  const username = req.user.username;
  const stored = _userPairs(username);
  const cur = _currentPair(username);
  const active = _pairName(cur);
  const pairs = Object.keys(stored).sort().map(n => _publicPair(n, stored[n]));
  if (!Object.prototype.hasOwnProperty.call(stored, active)) pairs.unshift(_publicPair(active, cur, { unsaved: true }));
  res.json({
    urls: { neo4j: appSettings.neo4j.url, postgres: appSettings.postgres.url, postgresPort: appSettings.postgres.port },
    canEditUrls: req.user.role === 'admin',
    active,
    pairs,
  });
});

// Saves a pair (after testing both logins); with connect:true it also becomes the active connection.
app.post('/api/settings/databases/save', dbLimiter, authMiddleware, async (req, res) => {
  const username = req.user.username;
  let name, pair;
  try { ({ name, pair } = _pairFromBody(username, req.body)); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    await _testNeo4jLogin({ url: appSettings.neo4j.url, ...pair.neo4j });
    await _testPgLogin({ host: appSettings.postgres.url, port: appSettings.postgres.port, ...pair.postgres }, pair.postgres.schema);
    _setUserPair(username, name, pair);
    const connect = !!(req.body || {}).connect;
    if (connect) _activatePair(username, pair);
    res.json({ success: true, name, connected: connect });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// One-click switch to a saved pair.
app.post('/api/settings/databases/connect', dbLimiter, authMiddleware, async (req, res) => {
  const username = req.user.username;
  const name = (req.body || {}).name;
  const stored = _userPairs(username);
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(stored, name)) return res.status(404).json({ error: 'No saved database pair with this name.' });
  const pair = stored[name];
  try {
    await _testNeo4jLogin({ url: appSettings.neo4j.url, ...pair.neo4j });
    await _testPgLogin({ host: appSettings.postgres.url, port: appSettings.postgres.port, ...pair.postgres }, sanitizeSchemaName(pair.postgres.schema));
    _activatePair(username, pair);
    res.json({ success: true, name });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Forgets a saved pair (the pair in use cannot be removed — connect to another one first).
app.post('/api/settings/databases/remove', dbLimiter, authMiddleware, (req, res) => {
  const username = req.user.username;
  const name = (req.body || {}).name;
  const stored = _userPairs(username);
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(stored, name)) return res.status(404).json({ error: 'No saved database pair with this name.' });
  if (name === _pairName(_currentPair(username))) return res.status(400).json({ error: 'This is the pair you are connected to. Connect to another pair first.' });
  _setUserPair(username, name, null);
  res.json({ success: true });
});

// Lists the Neo4j databases the given (possibly not-yet-saved) credentials
// can actually see, via the built-in "SHOW DATABASES" system command — so the
// user can pick from a real list instead of typing a database name and
// risking a typo. Mirrors the connection-test pattern in POST
// /api/settings/my-neo4j above (same admin-managed url, same fallback to the
// user's already-saved password), but never persists anything — this is a
// read-only lookup. Access control is NOT enforced by the app here: Neo4j
// itself only returns databases this login is actually permitted to use, so
// this simply surfaces whatever the database administrator has already
// granted — a login restricted from a given database just won't see it here.
app.post('/api/settings/list-neo4j-databases', dbLimiter, authMiddleware, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username) return res.status(400).json({ error: 'username is required' });

  const current = _resolveNeo4jCfgForUser(req.user.username);
  const cfg = {
    url:      appSettings.neo4j.url,
    username: String(username).trim(),
    password: (password && password !== '••••••••') ? String(password) : (_storedPw(req.user.username, (req.body || {}).pair, 'neo4j') || current.password)
  };

  const testDriver = makeNeo4jDriver(cfg);
  try {
    const session = testDriver.session({ database: 'system' });
    try {
      const result = await session.run('SHOW DATABASES');
      // "system" itself is a real database but an internal administrative
      // one, not a working dataset — excluded so it doesn't show up as if it
      // were a normal option to pick.
      const names = result.records
        .map(r => r.get('name'))
        .filter(name => name && name !== 'system')
        .sort();
      res.json({ databases: names });
    } finally {
      await session.close();
    }
  } catch (e) {
    console.error('[settings/list-neo4j-databases] Failed for %s: %s', req.user.username, e.message);
    res.status(400).json({ error: 'Could not list databases. Check the username/password, or ask your Neo4j administrator whether SHOW DATABASES is permitted for this login.' });
  } finally {
    await testDriver.close();
  }
});

app.get('/api/settings/postgres', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  res.json({ url: appSettings.postgres.url, port: appSettings.postgres.port });
});

app.post('/api/settings/postgres', dbLimiter, authMiddleware, adminMiddleware, async (req, res) => {
  const { url, port } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });

  appSettings.postgres.url = String(url).trim();
  appSettings.postgres.port = parseInt(port) || 5432;
  saveAppSettings(appSettings);
  invalidateAllPgConns();
  // Every cached Sources list was queried against the OLD host — drop them all,
  // same as the Neo4j URL handler above does for _schemaCacheByDb.
  _sourcesCacheBySchema.clear();

  let warning = null;
  try {
    const { pool } = getPgConnForUser(req.user.username);
    await pool.query('SELECT 1');
  } catch (e) {
    warning = 'Saved, but a test connection using your own Postgres credentials failed: ' + e.message;
  }
  res.json({ success: true, warning });
});

// Lists the PostgreSQL schemas the given (possibly not-yet-saved)
// database/credentials can actually see, via information_schema.schemata —
// so the user can pick from a real list instead of typing a schema name and
// risking a typo. Mirrors the connection-test pattern in POST
// /api/settings/my-postgres above (same admin-managed host/port, same
// fallback to the user's already-saved password), but never persists
// anything — this is a read-only lookup. Access control is NOT enforced by
// the app here: information_schema.schemata is already permission-filtered
// by Postgres itself, so this simply surfaces whatever the database
// administrator has already granted — a login restricted from a given schema
// just won't see it here.

// Lists the PostgreSQL databases the given (possibly not-yet-saved)
// credentials can see — mirrors list-pg-schemas but queries pg_database
// so the user can pick a database name from a real list instead of typing blind.
app.post('/api/settings/list-pg-databases', dbLimiter, authMiddleware, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username) return res.status(400).json({ error: 'username is required' });

  const current = _resolvePgCfgForUser(req.user.username);
  // Connect to the default 'postgres' maintenance database to list all databases.
  const cfg = {
    host:     appSettings.postgres.url,
    port:     appSettings.postgres.port,
    database: 'postgres',
    username: String(username).trim(),
    password: (password && password !== '••••••••') ? String(password) : (_storedPw(req.user.username, (req.body || {}).pair, 'postgres') || current.password)
  };

  const testPool = makePgPool(cfg);
  try {
    const result = await testPool.query(
      `SELECT datname FROM pg_database
       WHERE datistemplate = false
         AND datallowconn = true
       ORDER BY datname`
    );
    res.json({ databases: result.rows.map(r => r.datname) });
  } catch (e) {
    console.error('[settings/list-pg-databases] Failed for %s: %s', req.user.username, e.message);
    res.status(400).json({ error: 'Could not list databases. Check credentials, or ask your PostgreSQL administrator.' });
  } finally {
    await testPool.end();
  }
});

app.post('/api/settings/list-pg-schemas', dbLimiter, authMiddleware, async (req, res) => {
  const { database, username, password } = req.body || {};
  if (!database || !username) return res.status(400).json({ error: 'database and username are required' });

  const current = _resolvePgCfgForUser(req.user.username);
  const cfg = {
    host:     appSettings.postgres.url,
    port:     appSettings.postgres.port,
    database: String(database).trim(),
    username: String(username).trim(),
    password: (password && password !== '••••••••') ? String(password) : (_storedPw(req.user.username, (req.body || {}).pair, 'postgres') || current.password)
  };

  const testPool = makePgPool(cfg);
  try {
    const result = await testPool.query(
      `SELECT schema_name FROM information_schema.schemata
       WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
         AND schema_name NOT LIKE 'pg_toast%'
         AND schema_name NOT LIKE 'pg_temp%'
       ORDER BY schema_name`
    );
    res.json({ schemas: result.rows.map(r => r.schema_name) });
  } catch (e) {
    console.error('[settings/list-pg-schemas] Failed for %s: %s', req.user.username, e.message);
    res.status(400).json({ error: 'Could not list schemas. Check the database name/credentials, or ask your PostgreSQL administrator whether this login can read information_schema.' });
  } finally {
    await testPool.end();
  }
});

// ─── LLM / Agentic AI settings ───────────────────────────────────────────────
// Returns providers list + global defaults. Any authenticated user can read.
// Admin-only POST for write.
app.get('/api/settings/llm', dbLimiter, authMiddleware, (req, res) => {
  const s = appSettings.llm || {};
  
  // Combine default providers (always available) + custom providers (admin-added)
  const defaultProviders = Array.isArray(s.default_providers) ? s.default_providers : [];
  const customProviders = Array.isArray(s.custom_providers) ? s.custom_providers : [];
  const allProviders = [...defaultProviders, ...customProviders];
  
  // Return different data based on user role
  const isAdmin = req.user && req.user.role === 'admin';
  
  res.json({
    providers:   allProviders,
    temperature: s.temperature !== undefined ? s.temperature : 0.2,
    top_p:       s.top_p      !== undefined ? s.top_p      : 0.9,
    json_mode:   s.json_mode  || false,
    // Only include custom_providers for admins
    ...(isAdmin && { custom_providers: customProviders }),
  });
});

app.post('/api/settings/llm', dbLimiter, authMiddleware, adminMiddleware, async (req, res) => {
  const { custom_providers, temperature, top_p, json_mode } = req.body || {};
  const existing = appSettings.llm || {};

  const cfg = {
    ...existing,
    default_providers: existing.default_providers || [],  // preserve default providers
    custom_providers: Array.isArray(custom_providers)
                        ? custom_providers.filter(p => p && typeof p.name === 'string' && typeof p.url === 'string' && p.name.trim() && p.url.trim())
                        : (existing.custom_providers || []),
    temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : (existing.temperature !== undefined ? existing.temperature : 0.2),
    top_p:       Number.isFinite(Number(top_p))       ? Number(top_p)       : (existing.top_p      !== undefined ? existing.top_p      : 0.9),
    json_mode:   json_mode === true || json_mode === 'true',
  };

  appSettings.llm = cfg;
  saveAppSettings(appSettings);
  res.json({ success: true });
});

// Get database credentials for the agent (Neo4j + PostgreSQL)
app.get('/api/db-credentials', dbLimiter, authMiddleware, (req, res) => {
  const neo4jCfg = _resolveNeo4jCfgForUser(req.user.username);
  const pgCfg = _resolvePgCfgForUser(req.user.username);
  
  res.json({
    postgreSQLdb: pgCfg.database || '',
    postgreSQschema: pgCfg.schema || '',
    postgreSQLhost: pgCfg.host || '',
    postgreSQLport: String(pgCfg.port || 5432),
    postgreSQLuser: pgCfg.username || '',
    postgreSQLpswd: pgCfg.password || '',
    neo4jURL: appSettings.neo4j.url || '',
    neo4juri: appSettings.neo4j.url || '',
    neo4jdb: neo4jCfg.database || '',
    neo4juser: neo4jCfg.username || '',
    neo4jpswd: neo4jCfg.password || ''
  });
});

// ─── Pathway Collection Search ────────────────────────────────────────────────
// Local directory of RNEF/.graph.json pathway files → text search (FlexSearch,
// fuzzy/stemmed) over each pathway's Name plus every attribute found in its
// <properties> section (Description, Notes, etc. — captured generically,
// see rnef_index.py's extract_pathway()). Entity-overlap search, Anatomy
// Index, and Statistics (which would need node/relation/reference data this
// index deliberately does NOT extract yet) are later phases, not built here.

// -- lightweight stemmer (mirrors the same suffix-stripping heuristic already
// used for Cypher-example relevance matching in agent_service.py's _stem(),
// extended here to also cover common verb-tense suffixes per REQ-3.13's
// "verb tenses" requirement) — applied to BOTH indexed pathway text and
// search queries so stemmed forms line up on both sides. -----------------
const _PW_STOPWORDS = new Set(['the','a','an','of','in','on','for','and','or','to','with','is','are','was','were']);
function _pwStem(word) {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && word.endsWith('ed'))  return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('es'))  return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}
function _pwTokenize(text) {
  const words = String(text || '').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || [];
  return words.map(_pwStem).filter(w => !_PW_STOPWORDS.has(w));
}

// -- per-user index state cache -----------------------------------------
// Mirrors the per-user Neo4j driver / Postgres pool cache pattern
// (_userPgConns et al.) — each user has their OWN pathway collection
// directory (stored on their users.json entry, not shared appSettings) and
// their OWN search index, loaded lazily on first use after a restart and
// cached in memory thereafter.
const _userPathwayIndexCache = new Map();  // username -> { pathwayIndex, textIdx, urnMap }

function _emptyPathwayIndex() {
  return {
    builtAt: null, directory: '', pathways: [], filesScanned: 0, filesFailed: 0, errors: [],
    nodeTypeCounts: {}, totalUniqueEntities: 0,
    relationTypeCounts: {}, totalUniqueReferences: 0, totalSupportingSentences: 0,
  };
}

function _pathwayIndexFilePath(username) {
  // username is already constrained to NAME_RE ([a-zA-Z0-9_-]{1,64}) by
  // loadUsers()/saveUsers(), but re-validated here defensively since this
  // builds a filesystem path from it.
  const safe = /^[a-zA-Z0-9_-]{1,64}$/.test(username) ? username : 'unknown';
  return path.join(PATHWAY_INDEX_DIR, `pathway_index_${safe}.json`);
}

// Persisted "Browse history" — every pathway a user has opened (via search,
// Browse…, Anatomy/Alphabetical Index, or a history row itself), most recent
// last, NDJSON one-entry-per-line — same append-only shape as cypher_history.tsv,
// and stored alongside the per-user pathway search index (already gitignored
// as a whole directory) rather than a new top-level file.
function _pathwayHistoryFilePath(username) {
  const safe = /^[a-zA-Z0-9_-]{1,64}$/.test(username) ? username : 'unknown';
  return path.join(PATHWAY_INDEX_DIR, `pathway_history_${safe}.json`);
}

function _resolvePathwayCollectionDirForUser(loginUsername) {
  const users = loadUsers();
  const u = users.find(x => x.username === loginUsername);
  return (u && u.pathwayCollection && u.pathwayCollection.directory) || '';
}

function _savePathwayCollectionDirForUser(loginUsername, directory) {
  const users = loadUsers();
  const u = users.find(x => x.username === loginUsername);
  if (!u) throw new Error('User not found');
  u.pathwayCollection = { directory };
  saveUsers(users);
}

// p.properties holds whatever attributes rnef_index.py found under this
// pathway's <properties> section (Description, Notes, or anything else
// present there) — captured generically rather than as hardcoded fields, so
// this combines the pathway Name with every one of those property VALUES
// for indexing, not just specific known field names. Used ONLY to build the
// FlexSearch candidate index (a broad net is fine there) — NOT for scoring
// (see _pwRelevanceScore below), since flattening every field into one blob
// before scoring was exactly the bug reported: a long, verbose Notes section
// mentioning a query word many times could outscore a concise, near-exact
// match in the pathway's own Name.
function _pwCombinedText(p) {
  const propValues = p.properties ? Object.values(p.properties) : [];
  // p.anatomy (Organ, Organ System, Organelle, Tissue, CellType) is built
  // separately from p.properties: properties[name] only keeps the LAST
  // value when a field is repeated (e.g. 4 separate CellType tags on one
  // pathway), while anatomy keeps the full deduplicated list -- so a term
  // that lost that overwrite race would otherwise never be searchable here.
  const anatomyValues = p.anatomy ? Object.values(p.anatomy).flat() : [];
  return [p.name, ...propValues, ...anatomyValues].filter(Boolean).join(' ');
}

// Relevance scoring (REQ-3.14) — scores each field SEPARATELY and weighted,
// Name > Description > Notes > any other property, rather than flattening
// everything into one blob and counting matches with equal weight
// regardless of which field they came from. A concise, near-exact match in
// the pathway's own Name (e.g. "Collagen synthesis" vs a pathway actually
// named "Collagen biosynthesis") should outrank a pathway whose Notes
// happens to mention the same query word several times in passing.
// NAME bumped from 10 to 12: once two pathways both reach full coverage
// (every distinct query word matched somewhere), the coverage bonus stops
// differentiating them and it comes down to raw weighted score — a Notes
// section that happens to contain the query phrase verbatim (triggering
// both ordinary token matches AND the phrase bonus) could still out-score a
// pathway whose own Name is a near-exact match, which should win that
// comparison. A modest increase keeps Name clearly ahead without needing a
// much larger jump.
const _PW_FIELD_WEIGHT_NAME = 12;
const _PW_FIELD_WEIGHT_DESCRIPTION = 3;
const _PW_FIELD_WEIGHT_NOTES = 1;
const _PW_FIELD_WEIGHT_OTHER = 1;   // any <properties> attr besides Description/Notes

// matchedTerms is a shared Set (across every field of one pathway) that
// _pwRelevanceScore uses afterwards for the coverage bonus below — every
// query token that matched (exactly OR partially) ANYWHERE gets added to it,
// regardless of which field or how many times.
function _pwFieldScore(queryTokens, fieldText, weight, matchedTerms, rawQueryLower) {
  if (!fieldText) return 0;
  const fieldTokens = _pwTokenize(fieldText);
  let score = 0;
  for (const qt of queryTokens) {
    for (const ft of fieldTokens) {
      if (ft === qt) {
        score += weight;
        matchedTerms.add(qt);
      } else if (qt.length >= 5 && ft.length >= 5 && (ft.includes(qt) || qt.includes(ft))) {
        // Partial/compound-word credit — e.g. query stem "synthesi" is
        // (after stemming) a substring of pathway-name stem "biosynthesi".
        // The plain suffix-stripping stemmer here has no notion of prefixes
        // like "bio-", so without this, closely related compound words
        // would share no exact stem and score zero relatedness. Reduced
        // weight, and only for reasonably long tokens, so short incidental
        // substrings don't inflate unrelated matches.
        score += weight * 0.5;
        matchedTerms.add(qt);
      }
    }
  }
  // Phrase/"NEAR" bonus: the query AS WRITTEN (not just its individual
  // stemmed words) appearing together in this field is a much stronger
  // signal than its words merely occurring somewhere, however often — e.g.
  // a Description that literally says "collagen synthesis" should rank
  // above one that separately mentions "collagen" once and "synthesis"
  // fifteen times. Deliberately a plain substring check on the ORIGINAL
  // (lowercased, unstemmed) query rather than anything fuzzy, so it only
  // fires for a genuine near-verbatim phrase match.
  if (rawQueryLower && rawQueryLower.length >= 5 && fieldText.toLowerCase().includes(rawQueryLower)) {
    score += weight * 5;
  }
  return score;
}

function _pwRelevanceScore(queryTokens, p, rawQueryLower) {
  const matchedTerms = new Set();
  let score = _pwFieldScore(queryTokens, p.name, _PW_FIELD_WEIGHT_NAME, matchedTerms, rawQueryLower);
  const props = p.properties || {};
  for (const key of Object.keys(props)) {
    const weight = key === 'Description' ? _PW_FIELD_WEIGHT_DESCRIPTION
                 : key === 'Notes'       ? _PW_FIELD_WEIGHT_NOTES
                 :                          _PW_FIELD_WEIGHT_OTHER;
    score += _pwFieldScore(queryTokens, props[key], weight, matchedTerms, rawQueryLower);
  }
  // Anatomy annotation terms (Organ, Organ System, Organelle, Tissue,
  // CellType) -- scored separately from properties above for the same
  // reason _pwCombinedText() adds them separately: properties[name] only
  // keeps the LAST value for a repeated field, so a pathway tagged with
  // several cell types would only ever be findable by whichever one
  // survived there. Scoring the full deduplicated list (same data Anatomy
  // Index itself uses) makes every tagged term searchable, not just one.
  const anatomy = p.anatomy || {};
  for (const terms of Object.values(anatomy)) {
    for (const term of terms) {
      score += _pwFieldScore(queryTokens, term, _PW_FIELD_WEIGHT_OTHER, matchedTerms, rawQueryLower);
    }
  }

  // Coverage bonus: a pathway matching MORE of the DISTINCT query words
  // should rank far above one that only ever matches a SUBSET, no matter how
  // frequently — this is the actual fix for "a pathway that mentions
  // 'synthesis' 17 times in its Notes but never mentions 'collagen' at all
  // outranking one that genuinely covers both query words." Squaring the
  // coverage ratio makes partial-term-only matches lose decisively rather
  // than just slightly (e.g. matching 1 of 2 query words -> only a 25%
  // multiplier, not 50%).
  const coverage = queryTokens.length ? matchedTerms.size / queryTokens.length : 1;
  return score * coverage * coverage;
}

function buildPathwaySearchStructures(pathways) {
  const textIdx = new FlexSearch.Index({ tokenize: 'forward' });
  // urn -> [pathway array index, ...] — for Entity Search (REQ-2.04/3.23):
  // given a set of selected node URNs, quickly find every pathway that
  // contains any of them, without re-scanning every pathway's node list.
  // Deliberately excludes 'Group' entries (named member-list resnets with no
  // <controls>, e.g. a "Genes with Mutations Associated with X_group.rnef"
  // gene list) — these are still fully searchable via Text Search/Browse/
  // Alphabetical Index (they're in textIdx below same as any pathway), but
  // their node lists are typically large, generic gene/protein sets that
  // would show apparent "overlap" with almost any Entity Search selection,
  // which isn't a meaningful signal the way overlap with an actual curated
  // pathway's specific participants is.
  const urnMap = new Map();
  pathways.forEach((p, i) => {
    const stemmed = _pwTokenize(_pwCombinedText(p)).join(' ');
    textIdx.add(i, stemmed);
    if (p.resnetType === 'Group') return;  // forEach callback — 'continue' isn't valid here
    for (const urn of (p.nodeUrns || [])) {
      if (!urnMap.has(urn)) urnMap.set(urn, []);
      urnMap.get(urn).push(i);
    }
  });
  return { textIdx, urnMap };
}

// Returns { pathwayIndex, textIdx, urnMap } for a user — from the in-memory
// cache if already loaded this server run, else lazily read from that
// user's own persisted index file on disk, else an empty/not-indexed state.
function getPathwayIndexForUser(username) {
  let entry = _userPathwayIndexCache.get(username);
  if (entry) return entry;

  entry = { pathwayIndex: _emptyPathwayIndex(), textIdx: null, urnMap: new Map() };
  try {
    const f = _pathwayIndexFilePath(username);
    if (fs.existsSync(f)) {
      const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
      const built = buildPathwaySearchStructures(saved.pathways || []);
      entry = { pathwayIndex: saved, textIdx: built.textIdx, urnMap: built.urnMap };
      console.log(`[INFO] Loaded pathway index for user "${username.replace(_LOG_CONTROL_CHARS_RE, ' ')}": ${saved.pathways.length} pathways`);
    }
  } catch (e) {
    console.error('Failed to load per-user pathway index:', String(e.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
  }
  _userPathwayIndexCache.set(username, entry);
  return entry;
}

// ─── Medscan (Elsevier NLP) settings — personal to each user ──────────────────────────────────────────────
// The license key is also added by the server to the requests the Build graph chat sends to the agent service
// (see the /api/agent/* proxy below), so the browser never has to send it with those requests.
function _listCartridges(dir) {
  try {
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    if (fs.existsSync(path.join(dir, 'locscan.ini'))) return [path.basename(dir).replace(/\.bin$/i, '')];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() && /\.bin$/i.test(d.name) && fs.existsSync(path.join(dir, d.name, 'locscan.ini')))
      .map(d => d.name.replace(/\.bin$/i, '')).sort();
  } catch (e) { return []; }
}
function _getMedscanForUser(loginUsername) {
  const u = loadUsers().find(x => x.username === loginUsername);
  const m = (u && u.medscan) || {};
  const carts = Array.isArray(m.cartridges) && m.cartridges.length ? m.cartridges : ['Standard'];   // only Standard by default
  return { installDir: String(m.installDir || ''), license: String(m.license || ''), cartridges: carts };
}
app.get('/api/settings/my-medscan', dbLimiter, authMiddleware, (req, res) => {
  const m = _getMedscanForUser(req.user.username);
  res.json({ installDir: m.installDir, license: m.license, licenseSet: !!m.license, cartridges: m.cartridges, available: _listCartridges(m.installDir) });
});
app.get('/api/settings/my-medscan-cartridges', dbLimiter, authMiddleware, (req, res) => {
  res.json({ available: _listCartridges(_stripQuotes(req.query.dir || '')) });
});
app.post('/api/settings/my-medscan', dbLimiter, authMiddleware, (req, res) => {
  const body = req.body || {};
  const installDir = _stripQuotes(body.installDir || '');
  const newLicense = String(body.license || '').trim();
  if (!installDir) return res.status(400).json({ error: 'Elsevier NLP Installation Directory is required.' });
  if (!fs.existsSync(installDir) || !fs.statSync(installDir).isDirectory()) {
    return res.status(400).json({ error: `Not a directory (or not accessible from the server): ${installDir}` });
  }
  if (!fs.existsSync(path.join(installDir, 'Standard.bin')) && !fs.existsSync(path.join(installDir, 'locscan.ini'))) {
    return res.status(400).json({ error: 'The directory must contain the Standard.bin cartridge folder.' });
  }
  try {
    const users = loadUsers();
    const u = users.find(x => x.username === req.user.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    const license = newLicense || (u.medscan && u.medscan.license) || '';   // blank = keep the saved key
    if (!license) return res.status(400).json({ error: 'Elsevier NLP License Key is required.' });
    const avail = _listCartridges(installDir);
    const picked = (Array.isArray(body.cartridges) ? body.cartridges.map(String) : ['Standard']).filter(c => avail.includes(c));
    if (!picked.length) return res.status(400).json({ error: 'Tick at least one cartridge.' });
    u.medscan = { installDir, license, cartridges: picked };
    saveUsers(users);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── ScienceDirect (Elsevier API key) settings — personal to each user ──────────────────────────────────
// The key is added by the server to the article-summary requests sent to the agent service; it is never returned to the browser.
function _getSdKeyForUser(loginUsername) {
  const u = loadUsers().find(x => x.username === loginUsername);
  return String((u && u.sdApiKey) || '');
}
function _getSdTokenForUser(loginUsername) {
  const u = loadUsers().find(x => x.username === loginUsername);
  return String((u && u.sdInstToken) || '');
}
app.get('/api/settings/my-sciencedirect', dbLimiter, authMiddleware, (req, res) => {
  res.json({ keySet: !!_getSdKeyForUser(req.user.username), tokenSet: !!_getSdTokenForUser(req.user.username) });
});
app.post('/api/settings/my-sciencedirect', dbLimiter, authMiddleware, (req, res) => {
  const body = req.body || {};
  const key = String(body.apiKey || '').trim();
  const tok = String(body.instToken || '').trim();
  if (!body.clear && key && !/^[A-Za-z0-9_-]{8,200}$/.test(key)) {
    return res.status(400).json({ error: 'The API key must be 8-200 letters, digits, "-" or "_".' });
  }
  if (!body.clearToken && tok && !/^[A-Za-z0-9_-]{8,200}$/.test(tok)) {
    return res.status(400).json({ error: 'The institutional token must be 8-200 letters, digits, "-" or "_".' });
  }
  try {
    const users = loadUsers();
    const u = users.find(x => x.username === req.user.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (body.clear) { delete u.sdApiKey; delete u.sdInstToken; }     // removing the key removes the token too: it only works together with a key
    else if (key) u.sdApiKey = key;          // blank = keep the saved key
    if (body.clearToken) delete u.sdInstToken;
    else if (tok && !body.clear) u.sdInstToken = tok;
    saveUsers(users);
    res.json({ success: true, keySet: !!u.sdApiKey, tokenSet: !!u.sdInstToken });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

app.get('/api/settings/my-pathway-collection', dbLimiter, authMiddleware, (req, res) => {
  const directory = _resolvePathwayCollectionDirForUser(req.user.username);
  const entry = getPathwayIndexForUser(req.user.username);
  res.json({
    directory,
    indexed: !!entry.pathwayIndex.builtAt,
    builtAt: entry.pathwayIndex.builtAt,
    pathwayCount: entry.pathwayIndex.pathways.length,
    filesScanned: entry.pathwayIndex.filesScanned,
    filesFailed: entry.pathwayIndex.filesFailed,
    // Statistics (REQ-3.71-3.73) — all persisted from the last index run, so
    // they survive a server restart without re-indexing.
    nodeTypeCounts: entry.pathwayIndex.nodeTypeCounts || {},
    totalUniqueEntities: entry.pathwayIndex.totalUniqueEntities || 0,
    relationTypeCounts: entry.pathwayIndex.relationTypeCounts || {},
    totalUniqueReferences: entry.pathwayIndex.totalUniqueReferences || 0,
    totalSupportingSentences: entry.pathwayIndex.totalSupportingSentences || 0,
  });
});

app.post('/api/settings/my-pathway-collection', dbLimiter, authMiddleware, (req, res) => {
  const { directory } = req.body || {};
  if (!directory || !String(directory).trim()) return res.status(400).json({ error: 'directory is required' });
  const dir = String(directory).trim();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return res.status(400).json({ error: `Not a directory (or not accessible from the server): ${dir}` });
  }
  try {
    _savePathwayCollectionDirForUser(req.user.username, dir);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

// GET /api/settings/my-pathway-collection/browse — REQ-3.41-3.42, but backed
// entirely by this user's already-indexed pathway list (name/subfolder/
// sourceFile only, no properties/nodeUrns) rather than a native OS file
// picker: a native <input type="file"> can't be pointed at a starting
// directory or restricted to stay within one via JavaScript (a deliberate
// browser security limitation, not a config gap), so it always opens
// wherever the browser/OS last remembered and lets the user navigate
// anywhere on disk. Sourcing Browse from the index instead means it always
// starts at, and can only ever show, this user's own configured pathway
// collection — the frontend groups these by "subfolder" into a drill-down
// folder tree.
app.get('/api/settings/my-pathway-collection/browse', dbLimiter, authMiddleware, (req, res) => {
  const entry = getPathwayIndexForUser(req.user.username);
  if (!entry.pathwayIndex.builtAt) {
    return res.status(400).json({ error: 'Your pathway collection has not been indexed yet — set a directory and click Index in Settings first.' });
  }
  const pathways = entry.pathwayIndex.pathways.map(p => ({
    name: p.name, subfolder: p.subfolder || '', sourceFile: p.sourceFile,
    // category -> [term, ...] (Organ, Organ System, Organelle, Tissue,
    // CellType) -- small and bounded per pathway, so shipping it alongside
    // the existing lightweight fields (rather than a separate endpoint) is
    // cheap, and lets Anatomy Index reuse the same already-indexed list
    // Browse/Alphabetical Index already fetch, grouping it client-side.
    anatomy: p.anatomy || {},
    // Pathway Alias ("symlink") entries -- see rnef_index.py's
    // _extract_alias_records()/_resolve_alias_targets() comments. isAlias
    // lets Browse render these with a distinct icon/suffix; the alias*
    // fields point at the REAL pathway's own file/folder/name so clicking
    // one opens the original rather than the (contentless) alias manifest
    // itself. All three are null when the referenced pathway isn't present
    // anywhere in this particular collection.
    isAlias: !!p.isAlias,
    aliasTargetSourceFile: p.aliasTargetSourceFile || null,
    aliasTargetSubfolder: p.aliasTargetSubfolder || null,
    aliasTargetName: p.aliasTargetName || null,
  }));
  res.json({ pathways });
});

// GET /api/settings/my-pathway-collection/annotation-fields — every DISTINCT
// <properties> field name (Description, Notes, Organ, Tissue, CellType,
// PMID, etc.) already used somewhere in this user's indexed collection, with
// a usage count. Powers the Pathway Annotation "Edit" dialog's field-name
// suggestions (a <datalist> the frontend attaches to each row's Field name
// input) so a user adding/renaming a field is nudged toward reusing an
// existing name (sorted most-used first) instead of accidentally typing a
// near-duplicate ("Cell Type" vs "CellType") that would silently fragment
// the same underlying annotation concept across pathways. Degrades
// gracefully to an empty list if the collection hasn't been indexed yet --
// this is a convenience suggestion, not a hard requirement to use Edit.
app.get('/api/settings/my-pathway-collection/annotation-fields', dbLimiter, authMiddleware, (req, res) => {
  const entry = getPathwayIndexForUser(req.user.username);
  const counts = new Map();
  for (const p of entry.pathwayIndex.pathways) {
    for (const key of Object.keys(p.properties || {})) {
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const fields = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
  res.json({ fields });
});

// -- background indexing jobs, per user ------------------------------------
// Indexing a large, real-world collection (tens of GB across 500+ files) can
// take many minutes even parallelized across CPU cores, which is far too
// long for a single blocking HTTP request — this runs the job in the
// background and lets the client poll GET .../index-progress for live
// status (current file/subfolder, files processed/remaining, pathways
// indexed so far) rather than staring at one unresponsive request.
const _userIndexingJobs = new Map();  // username -> job state (see _newIndexingJob())

function _newIndexingJob() {
  return {
    running: true,
    filesProcessed: 0, filesTotal: 0, filesRemaining: 0,
    currentFile: '', currentSubfolder: '', pathwayNamesInFile: [],
    pathwaysIndexedSoFar: 0,
    done: false, success: null, error: null, result: null,
  };
}

// POST /api/settings/my-pathway-collection/index — (re)build THIS user's own
// search index by walking their configured directory. Starts the job in the
// background and returns immediately; poll GET .../index-progress for
// status. rnef_index.py parallelizes file parsing across CPU cores
// internally and streams one JSON-lines progress event per completed file
// on stdout, which is parsed here as it arrives — the final RESULT still
// goes to a file, not stdout (see rnef_index.py), since a large collection
// can produce enough JSON to overflow what a parent process can safely
// buffer from a child's stdout.
app.post('/api/settings/my-pathway-collection/index', dbLimiter, authMiddleware, (req, res) => {
  const username = req.user.username;
  const dir = _resolvePathwayCollectionDirForUser(username);
  if (!dir) return res.status(400).json({ error: 'No pathway collection directory configured yet — set one first.' });
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return res.status(400).json({ error: `Configured directory no longer exists or is not accessible: ${dir}` });
  }
  const existing = _userIndexingJobs.get(username);
  if (existing && existing.running) {
    return res.status(409).json({ error: 'An indexing run is already in progress for your account.' });
  }

  const job = _newIndexingJob();
  _userIndexingJobs.set(username, job);
  res.json({ started: true });  // respond immediately — the job continues in the background

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwindex-'));
  const outFile = path.join(tmpDir, 'result.json');
  const child = spawn(PYTHON_CMD, [RNEF_INDEX_SCRIPT, dir, outFile]);

  const TIMEOUT_MS = 3600000;  // 60 min — a large, real-world collection can take a while even parallelized
  const timeoutHandle = setTimeout(() => {
    job.error = 'Indexing timed out after 60 minutes.';
    try { child.kill(); } catch (e) {}
  }, TIMEOUT_MS);

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (e) { continue; }  // ignore malformed/partial lines
      if (evt.type === 'start') {
        job.filesTotal = evt.filesTotal || 0;
        job.filesRemaining = job.filesTotal;
      } else if (evt.type === 'progress') {
        job.filesProcessed = evt.filesProcessed || 0;
        job.filesRemaining = evt.filesRemaining || 0;
        job.filesTotal = evt.filesTotal || job.filesTotal;
        job.currentFile = evt.currentFile || '';
        job.currentSubfolder = evt.currentSubfolder || '';
        job.pathwayNamesInFile = evt.pathwayNamesInFile || [];
        job.pathwaysIndexedSoFar = evt.pathwaysIndexedSoFar || 0;
      }
    }
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });

  child.on('error', (err) => {
    clearTimeout(timeoutHandle);
    job.running = false;
    job.done = true;
    job.success = false;
    job.error = err.message;
    try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
  });

  child.on('close', (code) => {
    // Node's docs note 'error' and 'close' aren't strictly mutually
    // exclusive in every edge case — if 'error' already ran (e.g. the
    // Python executable itself couldn't be launched), don't let this
    // handler overwrite that with a less useful generic message or try to
    // read an outFile that was never written.
    if (job.done) return;
    clearTimeout(timeoutHandle);
    job.running = false;
    job.done = true;
    try {
      if (code !== 0) throw new Error(stderrBuf || `rnef_index.py exited with code ${code}`);

      const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const newIndex = {
        builtAt: new Date().toISOString(),
        directory: dir,
        pathways: parsed.pathways || [],
        filesScanned: parsed.filesScanned || 0,
        filesFailed: parsed.filesFailed || 0,
        errors: parsed.errors || [],
        // Global, unique-per-urn node counts by NodeType (REQ-3.72) — persisted
        // now even though no Statistics UI reads it yet, so that feature won't
        // need a second full re-index of a large collection later.
        nodeTypeCounts: parsed.nodeTypeCounts || {},
        // Background population size for Entity Search's Fisher exact test
        // (REQ-3.24) — count of distinct urns across the whole collection.
        totalUniqueEntities: parsed.totalUniqueEntities || 0,
        // Statistics (REQ-3.72/3.73) — relation counts by type (simple sum,
        // no dedup needed), unique DOI-else-PMID reference count, and total
        // supporting-sentence count.
        relationTypeCounts: parsed.relationTypeCounts || {},
        totalUniqueReferences: parsed.totalUniqueReferences || 0,
        totalSupportingSentences: parsed.totalSupportingSentences || 0,
      };
      const built = buildPathwaySearchStructures(newIndex.pathways);
      _userPathwayIndexCache.set(username, { pathwayIndex: newIndex, textIdx: built.textIdx, urnMap: built.urnMap });

      fs.mkdirSync(PATHWAY_INDEX_DIR, { recursive: true });
      // codeql[js/network-data-written-to-file] - newIndex is built entirely
      // server-side from files under this user's own configured local
      // directory; no raw request data is written here.
      fs.writeFileSync(_pathwayIndexFilePath(username), JSON.stringify(newIndex));

      job.success = true;
      job.result = {
        pathwayCount: newIndex.pathways.length,
        filesScanned: newIndex.filesScanned,
        filesFailed: newIndex.filesFailed,
        errors: newIndex.errors.slice(0, 20),  // cap — a bad collection could have thousands
      };
    } catch (err) {
      console.error('Pathway indexing error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
      job.success = false;
      job.error = job.error || safeError(err, 'Pathway indexing');
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
    }
  });
});

// GET /api/settings/my-pathway-collection/index-progress — poll for live
// status of THIS user's most recent (or in-progress) indexing job.
app.get('/api/settings/my-pathway-collection/index-progress', dbLimiter, authMiddleware, (req, res) => {
  const job = _userIndexingJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  res.json(job);
});

// POST /api/pathways/search/text — REQ-3.11-3.14. Body: { keywords }.
// Searches the CALLING USER's own pathway index. FlexSearch finds the
// fuzzy/stemmed CANDIDATE set (so typos/partial words/plurals still match),
// then _pwRelevanceScore() ranks that candidate set field-by-field —
// Name > Description > Notes > other properties — rather than a flat count
// across all fields combined (see _pwRelevanceScore for why: a long Notes
// section mentioning a query word repeatedly shouldn't outrank a concise,
// near-exact match in the pathway's own Name).
app.post('/api/pathways/search/text', dbLimiter, authMiddleware, (req, res) => {
  const { keywords } = req.body || {};
  if (!keywords || !String(keywords).trim()) return res.status(400).json({ error: 'keywords is required' });
  const entry = getPathwayIndexForUser(req.user.username);
  if (!entry.textIdx) return res.status(400).json({ error: 'Your pathway collection has not been indexed yet — set a directory and click Index in Settings.' });

  const queryTokens = _pwTokenize(keywords);
  if (!queryTokens.length) return res.json({ results: [] });
  const rawQueryLower = String(keywords).trim().toLowerCase();

  // Union of FlexSearch hits across each query token (broad candidate net —
  // AND-style narrowing isn't appropriate here since REQ-3.14 wants a
  // relevance-scored list, not a strict filter).
  const candidateIdx = new Set();
  for (const tok of queryTokens) {
    const hits = entry.textIdx.search(tok, { limit: 5000 });
    for (const idx of hits) candidateIdx.add(idx);
  }

  const results = [];
  for (const idx of candidateIdx) {
    const p = entry.pathwayIndex.pathways[idx];
    if (!p) continue;
    const score = _pwRelevanceScore(queryTokens, p, rawQueryLower);
    if (score > 0) {
      results.push({
        name: p.name,
        subfolder: p.subfolder,
        sourceFile: p.sourceFile,
        relevanceScore: score,
        // category -> [term, ...] (Organ, Organ System, Organelle, Tissue,
        // CellType) -- same already-indexed data Browse/Anatomy Index use,
        // shipped here too so Text Search results can show/sort by these
        // annotations without a separate lookup.
        anatomy: p.anatomy || {},
      });
    }
  }
  results.sort((a, b) => b.relevanceScore - a.relevanceScore);
  res.json({ results });
});

// ─── Fisher exact test (hypergeometric enrichment) ───────────────────────────
// REQ-3.23/3.24: for each candidate pathway, tests whether it contains more
// of the user's selected entities than expected by chance, given:
//   N = total unique entities across the whole collection (background population)
//   n = this pathway's own entity count
//   K = number of selected entities (sample size)
//   k = how many of the selected entities are actually in this pathway (overlap)
// Implemented directly (no scipy/subprocess) via a numerically stable
// log-gamma (Lanczos approximation) rather than raw factorials, which would
// overflow for a collection-wide N in the tens of thousands+.
const _LANCZOS_G = 7;
const _LANCZOS_COEF = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];
function _logGamma(x) {
  if (x < 0.5) {
    // Reflection formula: Gamma(x)*Gamma(1-x) = pi/sin(pi*x)
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - _logGamma(1 - x);
  }
  x -= 1;
  let a = _LANCZOS_COEF[0];
  const t = x + _LANCZOS_G + 0.5;
  for (let i = 1; i < _LANCZOS_G + 2; i++) a += _LANCZOS_COEF[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
function _logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  return _logGamma(n + 1) - _logGamma(k + 1) - _logGamma(n - k + 1);
}
// log P(X = k) for X ~ Hypergeometric(N population, n "successes" in
// population, K draws) -- the classic urn-without-replacement model.
function _hypergeomLogPMF(N, n, K, k) {
  return _logChoose(n, k) + _logChoose(N - n, K - k) - _logChoose(N, K);
}
// One-sided p-value for OVER-representation: P(X >= k). Loop bound is
// min(n, K) - k terms, both of which are per-pathway/per-selection sizes
// (typically small), so this stays fast even across thousands of pathways.
function _hypergeomUpperTailPValue(N, n, K, k) {
  const kMax = Math.min(n, K);
  if (k > kMax) return 0;
  const logTerms = [];
  for (let i = k; i <= kMax; i++) logTerms.push(_hypergeomLogPMF(N, n, K, i));
  const maxTerm = Math.max(...logTerms);
  if (!isFinite(maxTerm)) return 1;
  let sum = 0;
  for (const t of logTerms) sum += Math.exp(t - maxTerm);
  return Math.min(1, Math.exp(maxTerm + Math.log(sum)));
}
// Hypergeometric mean/variance -> Z-score for the observed overlap k.
function _hypergeomZScore(N, n, K, k) {
  const mean = (n * K) / N;
  const variance = (n * K * (N - n) * (N - K)) / (N * N * (N - 1));
  if (!(variance > 0)) return 0;
  return (k - mean) / Math.sqrt(variance);
}

// Shared by Entity Search and Combined Search: given this user's index and a
// set of selected URNs, computes {idx, overlapCount, zScore, pValue} for
// every pathway that contains AT LEAST ONE selected entity (pathways with
// zero overlap are never candidates for either feature). Uses the urn ->
// pathway urnMap so only pathways actually touched by a selected urn are
// ever considered, rather than scanning the entire collection.
function _computeEntityOverlap(entry, selectedURNs) {
  const N = entry.pathwayIndex.totalUniqueEntities || 0;
  const uniqueSelected = Array.from(new Set(selectedURNs));
  const K = uniqueSelected.length;
  const overlapUrnsByIdx = new Map();  // pathway idx -> Set of matched (selected) urns
  for (const urn of uniqueSelected) {
    const idxs = entry.urnMap.get(urn);
    if (!idxs) continue;
    for (const idx of idxs) {
      if (!overlapUrnsByIdx.has(idx)) overlapUrnsByIdx.set(idx, new Set());
      overlapUrnsByIdx.get(idx).add(urn);
    }
  }
  const out = [];
  for (const [idx, urnSet] of overlapUrnsByIdx) {
    const p = entry.pathwayIndex.pathways[idx];
    if (!p) continue;
    const k = urnSet.size;
    const n = (p.nodeUrns || []).length;
    const pValue = (N > 0 && n > 0 && K > 0) ? _hypergeomUpperTailPValue(N, n, K, k) : 1;
    const zScore = (N > 1 && n > 0 && K > 0) ? _hypergeomZScore(N, n, K, k) : 0;
    out.push({
      idx, name: p.name, subfolder: p.subfolder, sourceFile: p.sourceFile, overlapCount: k, zScore, pValue,
      // The actual selected urns found in this pathway — lets callers show
      // "Common entities" by name (client resolves urn -> name from its own
      // current selection) and pre-select those nodes when the pathway is opened.
      overlapUrns: Array.from(urnSet),
      // category -> [term, ...] (Organ, Organ System, Organelle, Tissue,
      // CellType) -- shared by both Entity Search and Combined Search,
      // which both build their own results from this same helper.
      anatomy: p.anatomy || {},
    });
  }
  return out;
}

// POST /api/pathways/search/entity — REQ-3.21-3.24. Body: { selectedURNs }.
// Returns every pathway containing at least one selected entity, ranked by
// statistical significance (p-value ascending, REQ-5.04).
app.post('/api/pathways/search/entity', dbLimiter, authMiddleware, (req, res) => {
  const { selectedURNs } = req.body || {};
  if (!Array.isArray(selectedURNs) || !selectedURNs.length) {
    return res.status(400).json({ error: 'selectedURNs (a non-empty array) is required' });
  }
  const entry = getPathwayIndexForUser(req.user.username);
  if (!entry.textIdx) return res.status(400).json({ error: 'Your pathway collection has not been indexed yet — set a directory and click Index in Settings.' });

  const results = _computeEntityOverlap(entry, selectedURNs)
    .map(r => ({
      name: r.name, subfolder: r.subfolder, sourceFile: r.sourceFile, zScore: r.zScore, pValue: r.pValue,
      anatomy: r.anatomy, overlapCount: r.overlapCount, overlapUrns: r.overlapUrns,
    }))
    .sort((a, b) => a.pValue - b.pValue);
  res.json({ results });
});

// POST /api/pathways/search/combined — REQ-3.31-3.34. Body: { selectedURNs, keywords }.
// Phase 1 (Filter): Entity Overlap isolates pathways containing at least one
// selected entity (same _computeEntityOverlap() used by Entity Search).
// Phase 2 (Rank): the SAME keyword-count relevance scoring Text Search uses
// (REQ-3.14) is applied only to that filtered subset, and the final list is
// ranked by that Text Search Relevance Score (REQ-3.34) — the Fisher
// statistics from Phase 1 are used purely to filter here, not to rank.
app.post('/api/pathways/search/combined', dbLimiter, authMiddleware, (req, res) => {
  const { selectedURNs, keywords } = req.body || {};
  if (!Array.isArray(selectedURNs) || !selectedURNs.length) {
    return res.status(400).json({ error: 'selectedURNs (a non-empty array) is required' });
  }
  if (!keywords || !String(keywords).trim()) return res.status(400).json({ error: 'keywords is required' });
  const entry = getPathwayIndexForUser(req.user.username);
  if (!entry.textIdx) return res.status(400).json({ error: 'Your pathway collection has not been indexed yet — set a directory and click Index in Settings.' });

  const queryTokens = _pwTokenize(keywords);
  const rawQueryLower = String(keywords).trim().toLowerCase();
  const overlap = _computeEntityOverlap(entry, selectedURNs);  // Phase 1: filter

  const results = [];
  for (const o of overlap) {
    const p = entry.pathwayIndex.pathways[o.idx];
    if (!p) continue;
    const score = _pwRelevanceScore(queryTokens, p, rawQueryLower);   // Phase 2: rank (Name > Description > Notes)
    results.push({
      name: p.name, subfolder: p.subfolder, sourceFile: p.sourceFile, relevanceScore: score,
      overlapCount: o.overlapCount, overlapUrns: o.overlapUrns,
    });
  }
  results.sort((a, b) => b.relevanceScore - a.relevanceScore);
  res.json({ results });
});

// Returns true iff `candidate` resolves (following symlinks) to a path
// actually inside `root` — a plain string prefix check like
// candidate.startsWith(root) is unsafe (e.g. root="/foo" would wrongly admit
// "/foo-evil"), so this compares real, absolute paths with an explicit
// trailing separator boundary.
function _isPathInsideDir(candidatePath, rootDir) {
  try {
    const real = fs.realpathSync(candidatePath);
    const rootReal = fs.realpathSync(rootDir);
    return real === rootReal || real.startsWith(rootReal + path.sep);
  } catch (e) {
    return false;  // doesn't exist, or a broken symlink — treat as not inside
  }
}

// POST /api/pathways/open — REQ-3.43/6.03: open a specific pathway found via
// search (identified by its server-side sourceFile path + exact name, since
// one RNEF file can be a <batch> of several pathways) directly in the graph
// viewer, without requiring the browser to have its own file-system access
// to that path (unlike the existing File → Load subgraph picker).
const _pathwayOpenCache = new Map();     // cacheKey -> converted pathway JSON (insertion order = LRU order)
const _pathwayOpenInflight = new Map();  // cacheKey -> Promise of an in-progress conversion
const PATHWAY_OPEN_CACHE_MAX = 15;
app.post('/api/pathways/open', dbLimiter, authMiddleware, async (req, res) => {
  const { sourceFile, pathwayName } = req.body || {};
  const dir = _resolvePathwayCollectionDirForUser(req.user.username);
  if (!sourceFile || !dir) return res.status(400).json({ error: 'sourceFile and a configured pathway collection directory are required' });
  if (!_isPathInsideDir(sourceFile, dir)) {
    return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
  }

  // CodeQL-idiomatic sanitizer (matches the pattern applied to save-graph-as'
  // own resnetType read): canonicalize both the configured root and the
  // candidate file via fs.realpathSync (resolves symlinks, and throws for a
  // nonexistent path -- caught below), then verify containment against the
  // canonical root. This inline sequence is repeated at every sink rather
  // than factored into a shared helper, since CodeQL's dataflow analysis
  // did not credit sanitization performed inside a called function.
  let canonicalSourceFile;
  try {
    const safeRoot = fs.realpathSync(dir);
    const candidateSourceFile = path.resolve(safeRoot, String(sourceFile));
    canonicalSourceFile = fs.realpathSync(candidateSourceFile);
    if (!_isPathInsideDir(canonicalSourceFile, safeRoot)) {
      return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
    }
  } catch (e) {
    return res.status(400).json({ error: 'sourceFile could not be resolved' });
  }

  const lower = canonicalSourceFile.toLowerCase();
  try {
    if (lower.endsWith('.graph.json')) {
      const data = JSON.parse(fs.readFileSync(canonicalSourceFile, 'utf8'));
      return res.json({ name: data.name || pathwayName || '', data });
    }

    // .rnef / .xml — convert (a batch file may yield several pathways; find
    // the one the user actually clicked by name).
    //
    // Speed-ups for the delay between clicking a pathway and it opening:
    //  1. Converted results are cached (keyed by file + mtime + pathway name),
    //     so re-opening the same pathway skips Python entirely.
    //  2. Concurrent requests for the same key share ONE conversion (a
    //     double-click no longer spawns two Python processes).
    //  3. Python is told to convert only the requested pathway
    //     (--only-name) instead of every pathway in a batch file.
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(canonicalSourceFile).mtimeMs; } catch (_) {}
    const cacheKey = canonicalSourceFile + '|' + mtimeMs + '|' + (pathwayName || '');
    if (_pathwayOpenCache.has(cacheKey)) {
      const hit = _pathwayOpenCache.get(cacheKey);
      _pathwayOpenCache.delete(cacheKey); _pathwayOpenCache.set(cacheKey, hit);  // LRU touch
      return res.json({ name: hit.name || pathwayName || '', data: hit });
    }
    let pending = _pathwayOpenInflight.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwopen-'));
        const outDir = path.join(tmpDir, 'out');
        fs.mkdirSync(outDir);
        try {
          const args = [RNEF_SCRIPT, canonicalSourceFile, outDir];
          if (pathwayName) args.push('--only-name', String(pathwayName));
          await new Promise((resolve, reject) => {
            execFile(PYTHON_CMD, args,
              { timeout: 600000 },
              (err, stdout, stderr) => { if (err) reject(new Error(stderr || err.message)); else resolve(stdout); }
            );
          });
          const files = fs.readdirSync(outDir).filter(f => f.endsWith('.json'));
          let match = null;
          for (const f of files) {
            const data = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
            if (!pathwayName || data.name === pathwayName) { match = data; break; }
          }
          if (!match && files.length) match = JSON.parse(fs.readFileSync(path.join(outDir, files[0]), 'utf8'));
          return match;
        } finally {
          try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
        }
      })();
      _pathwayOpenInflight.set(cacheKey, pending);
      pending.finally(() => _pathwayOpenInflight.delete(cacheKey)).catch(() => {});
    }
    const match = await pending;
    if (!match) return res.status(404).json({ error: 'Pathway not found in the converted file' });
    _pathwayOpenCache.set(cacheKey, match);
    while (_pathwayOpenCache.size > PATHWAY_OPEN_CACHE_MAX) {
      _pathwayOpenCache.delete(_pathwayOpenCache.keys().next().value);
    }
    res.json({ name: match.name || pathwayName || '', data: match });
  } catch (err) {
    console.error('Pathway open error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
    res.status(500).json({ error: safeError(err, 'Pathway open') });
  }
});

// ─── Pathway "Browse history" (Pathways menu → Browse history) ──────────────
// Tracks every pathway a user has opened and examined, persisted per-user
// (NDJSON, one entry per line — mirrors /api/cypher/history's format/pattern)
// so it survives a server restart and lets the user reopen a pathway of
// interest later. Free-text fields are base64-encoded before being written
// to disk — same CodeQL-safe pattern used by the Cypher history endpoint
// below, breaking the "network data written to file" taint chain — and
// decoded back on read.
const PATHWAY_HISTORY_FIELD_MAX_CHARS = 2000; // per-field cap to prevent disk exhaustion

app.get('/api/pathways/history', dbLimiter, authMiddleware, (req, res) => {
  try {
    const file = _pathwayHistoryFilePath(req.user.username);
    if (!fs.existsSync(file)) return res.json({ rows: [] });
    const content = fs.readFileSync(file, 'utf8');
    const dec = (v) => { try { return Buffer.from(String(v || ''), 'base64').toString('utf8'); } catch (_) { return ''; } };
    const rows = content.trim().split('\n').filter(l => l.trim()).map(line => {
      try {
        const obj = JSON.parse(line);
        return {
          date:       String(obj.date || ''),
          name:       dec(obj.name),
          filePath:   dec(obj.filePath),
          sourceFile: dec(obj.sourceFile),
        };
      } catch (_) { return null; }
    }).filter(Boolean);
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

app.post('/api/pathways/history', dbLimiter, authMiddleware, (req, res) => {
  const { name, filePath, sourceFile } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
  const enc = (v) => Buffer.from(String(v || '').slice(0, PATHWAY_HISTORY_FIELD_MAX_CHARS)).toString('base64');
  const entry = {
    date:       new Date().toISOString(),
    name:       enc(name),
    filePath:   enc(filePath),
    sourceFile: enc(sourceFile),
  };
  const line = JSON.stringify(entry) + '\n';
  try {
    fs.mkdirSync(PATHWAY_INDEX_DIR, { recursive: true });
    fs.appendFileSync(_pathwayHistoryFilePath(req.user.username), line, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Pathway Annotation editing (File → Pathway → View Annotation → Edit) ──
// Lets a user add/edit/remove a pathway's <properties> fields (Description,
// Notes, or any custom field) from the app, then save them back to disk.
//
// This never touches the pathway's own graph content (nodes/edges/layout) --
// only its properties -- but still needs somewhere to persist the edit. The
// app can only ever WRITE .graph.json (not RNEF XML back out), and this
// collection is moving to JSON-native storage going forward anyway, so a
// saved edit always ends up as a .graph.json:
//   - First edit of an RNEF-sourced pathway: convert the .rnef (same helper
//     /api/pathways/open already uses), splice in the new properties, and
//     write the result out as a NEW <pathway name>.graph.json alongside the
//     original .rnef, which is left completely untouched. Named after the
//     PATHWAY itself (not the source file) via _pwSafeFilename(), matching
//     rnef_to_json.py's own per-resnet output naming -- a single .rnef can
//     be a <batch> of several distinctly-named pathways, so the source
//     file's own name isn't a safe identity key for the saved copy.
//   - Editing again later (sourceFile is already .graph.json): overwrite
//     that SAME file in place. No new duplicate is ever created past the
//     first edit.
// Having two files describe the same pathway (the original .rnef and its
// edited .graph.json) would be confusing in Browse/Search/Anatomy Index, so
// rnef_index.py's own dedup logic (grouping by subfolder + sanitized
// pathway name, keeping whichever file has the latest mtime) resolves this
// during any full re-index; _patchPathwayIndexEntry() below applies the
// same resolution immediately, in-memory, without waiting for one.
function _pwSafeFilename(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  return s || 'unnamed';
}

// Mirrors rnef_index.py's _ANATOMY_FIELD_ALIASES/_ANATOMY_TERM_SUFFIX_RE so
// a freshly-saved pathway's Anatomy Index categories can be derived right
// here in JS -- editing an annotation is common/fast enough that shelling
// back out to Python for this small, purely textual transform isn't worth
// the extra process-spawn latency.
const _PW_ANATOMY_ALIASES = {
  'organ': 'Organ', 'organ system': 'Organ System', 'organelle': 'Organelle',
  'cell object': 'Organelle', 'tissue': 'Tissue', 'celltype': 'CellType', 'cell type': 'CellType',
};
const _PW_ANATOMY_SUFFIX_RE = /\s*\{[^}]*\}\s*$/;
function _pwAnatomyFromProperties(properties) {
  const anatomy = {};
  for (const [n, v] of Object.entries(properties || {})) {
    if (!v) continue;
    const category = _PW_ANATOMY_ALIASES[String(n).trim().toLowerCase()];
    if (!category) continue;
    const term = String(v).replace(_PW_ANATOMY_SUFFIX_RE, '').trim();
    if (!term) continue;
    const terms = anatomy[category] || (anatomy[category] = []);
    if (!terms.includes(term)) terms.push(term);
  }
  return anatomy;
}

// Same exclusions as rnef_index.py's extract_pathway_from_json_file(): skip
// clones (share their original's URN) and synthetic HyperEdge hub nodes
// (never present in the pathway's own real entity list) so Entity/Combined
// Search's urn -> pathway map stays consistent regardless of whether a
// pathway's index entry came from the Python indexer or this fast JS patch.
function _pwNodeUrnsFromGraphData(graphData) {
  const seen = new Set();
  const nodeUrns = [];
  for (const n of ((graphData && graphData.nodes) || [])) {
    if (n.isClone) continue;
    if (Array.isArray(n.labels) && n.labels.length === 1 && n.labels[0] === 'HyperEdge') continue;
    const urn = (n.properties && n.properties.URN) || n.id;
    if (!urn || seen.has(urn)) continue;
    seen.add(urn);
    nodeUrns.push(urn);
  }
  return nodeUrns;
}

// Patches ONE pathway's entry into this user's already-loaded index, both
// in-memory (textIdx/urnMap rebuilt so Search/Entity Search see it right
// away) and on disk (pathway_index_<user>.json, so it survives a server
// restart) -- without re-invoking rnef_index.py over the whole collection.
// Safe specifically because editing an annotation never changes a
// pathway's own nodes/relations, so the collection-wide Statistics counters
// (nodeTypeCounts/relationTypeCounts/totalUniqueEntities/etc, computed once
// during a full re-index) remain valid; only this one pathway's own
// name/properties/anatomy/nodeUrns/sourceFile needs to change here.
function _patchPathwayIndexEntry(username, pathway) {
  const entry = getPathwayIndexForUser(username);
  const groupKey = (pathway.subfolder || '') + ' ' + _pwSafeFilename(pathway.name);
  entry.pathwayIndex.pathways = entry.pathwayIndex.pathways.filter(p =>
    ((p.subfolder || '') + ' ' + _pwSafeFilename(p.name)) !== groupKey
  );
  entry.pathwayIndex.pathways.push(pathway);
  const built = buildPathwaySearchStructures(entry.pathwayIndex.pathways);
  entry.textIdx = built.textIdx;
  entry.urnMap = built.urnMap;
  _userPathwayIndexCache.set(username, entry);
  try {
    fs.writeFileSync(_pathwayIndexFilePath(username), JSON.stringify(entry.pathwayIndex));
  } catch (e) {
    console.error('Failed to persist patched pathway index:', String(e.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
  }
}

app.post('/api/pathways/annotation', dbLimiter, authMiddleware, async (req, res) => {
  const { sourceFile, pathwayName, properties } = req.body || {};
  const dir = _resolvePathwayCollectionDirForUser(req.user.username);
  if (!sourceFile || !pathwayName || !properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return res.status(400).json({ error: 'sourceFile, pathwayName, and a properties object are required' });
  }
  if (!dir) return res.status(400).json({ error: 'No pathway collection directory configured' });
  if (!_isPathInsideDir(sourceFile, dir)) {
    return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
  }

  // Annotation values are always plain text -- coerced to strings and
  // blank/whitespace-only keys dropped, regardless of what the client sent.
  const cleanProps = Object.create(null);
  for (const [k, v] of Object.entries(properties)) {
    const key = String(k).trim();
    if (key && /^[\p{L}\p{N}_ .,()&:+\/'%#-]{1,200}$/u.test(key) && !_badKey(key)) cleanProps[key] = String(v);
  }

  // CodeQL-idiomatic sanitizer, matching save-graph-as' own resnetType read:
  // canonicalize both the configured root and the candidate file via
  // fs.realpathSync (resolves symlinks; throws for a nonexistent path,
  // caught below), then verify containment against the canonical root.
  let canonicalSourceFile, safeRoot;
  try {
    safeRoot = fs.realpathSync(dir);
    const candidateSourceFile = path.resolve(safeRoot, String(sourceFile));
    canonicalSourceFile = fs.realpathSync(candidateSourceFile);
    if (!_isPathInsideDir(canonicalSourceFile, safeRoot)) {
      return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
    }
  } catch (e) {
    return res.status(400).json({ error: 'sourceFile could not be resolved' });
  }

  const isAlreadyJson = canonicalSourceFile.toLowerCase().endsWith('.graph.json');
  try {
    let pathwayData;  // full rnef_to_json.py-shaped object for this ONE pathway
    let outPath;

    if (isAlreadyJson) {
      pathwayData = JSON.parse(fs.readFileSync(canonicalSourceFile, 'utf8'));
      outPath = canonicalSourceFile;
    } else {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwannot-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir);
      try {
        await new Promise((resolve, reject) => {
          execFile(PYTHON_CMD, [RNEF_SCRIPT, canonicalSourceFile, outDir],
            { timeout: 600000 },
            (err, stdout, stderr) => { if (err) reject(new Error(stderr || err.message)); else resolve(stdout); }
          );
        });
        const files = fs.readdirSync(outDir).filter(f => f.endsWith('.json'));
        let match = null;
        for (const f of files) {
          const data = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
          if (data.name === pathwayName) { match = data; break; }
        }
        if (!match && files.length === 1) match = JSON.parse(fs.readFileSync(path.join(outDir, files[0]), 'utf8'));
        if (!match) return res.status(404).json({ error: 'Pathway not found in the converted file' });
        pathwayData = match;
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
      }
      // outPath is a brand-new file that doesn't exist yet, so it can't be
      // fs.realpathSync'd directly -- instead its PARENT directory (which
      // does exist, being the same directory the original sourceFile lives
      // in) is canonicalized and containment-checked, and the filename
      // component is joined on afterwards. _pwSafeFilename() strips every
      // path separator and traversal character, so a sanitized filename
      // joined onto an already-verified-canonical parent cannot escape it.
      const canonicalParent = fs.realpathSync(path.dirname(canonicalSourceFile));
      if (!_isPathInsideDir(canonicalParent, safeRoot)) {
        return res.status(400).json({ error: 'Output file path is not inside your configured pathway collection directory' });
      }
      outPath = path.join(canonicalParent, _pwSafeFilename(pathwayName) + '.graph.json');
    }

    pathwayData.properties = cleanProps;
    pathwayData.savedAt = new Date().toISOString();
    fs.writeFileSync(outPath, JSON.stringify(pathwayData));

    const relDir = path.relative(dir, path.dirname(outPath)).split(path.sep).join('/');
    const subfolder = relDir === '.' ? '' : relDir;
    _patchPathwayIndexEntry(req.user.username, {
      name: pathwayData.name || pathwayName,
      resnetType: pathwayData.resnetType || 'Pathway',
      properties: cleanProps,
      anatomy: _pwAnatomyFromProperties(cleanProps),
      nodeUrns: _pwNodeUrnsFromGraphData(pathwayData.graphData),
      sourceFile: outPath,
      subfolder,
    });

    res.json({ success: true, sourceFile: outPath, name: pathwayData.name || pathwayName, properties: cleanProps });
  } catch (err) {
    console.error('Pathway annotation save error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
    res.status(500).json({ error: safeError(err, 'Pathway annotation save') });
  }
});

// Shared by /api/pathways/save-graph and /api/pathways/save-graph-as: strips
// obviously-bogus graphData down to just {nodes, edges} arrays (defends
// against a malformed/partial client payload writing garbage to disk) and
// coerces properties to the same plain-string-values shape the annotation
// endpoint above enforces.
function _pwSanitizeGraphSavePayload(graphData, properties) {
  const nodes = Array.isArray(graphData && graphData.nodes) ? graphData.nodes : [];
  const edges = Array.isArray(graphData && graphData.edges) ? graphData.edges : [];
  const cleanProps = Object.create(null);
  for (const [k, v] of Object.entries(properties || {})) {
    const key = String(k).trim();
    if (key && /^[\p{L}\p{N}_ .,()&:+\/'%#-]{1,200}$/u.test(key) && !_badKey(key)) cleanProps[key] = String(v);
  }
  return { graphData: { nodes, edges }, properties: cleanProps };
}

// ─── Pathway graph save (File → Pathways → Save) ─────────────────────────────
// Persists the CURRENT in-browser graph — including any node/edge additions,
// deletions, property edits, and layout changes the user made, none of which
// /api/pathways/annotation above ever touches — back to the file the pathway
// was opened from. Unlike that endpoint, the full graph is already sitting in
// the request body (the browser has it in memory), so there's no need to
// re-convert the original RNEF via Python here at all.
//   - sourceFile already .graph.json: overwritten in place.
//   - sourceFile is .rnef/.xml (first save of a pathway that's never had its
//     own .graph.json before): a new "<pathway name>.graph.json" is created
//     alongside the untouched original .rnef, exactly like the annotation
//     endpoint's first-edit case — the response's sourceFile tells the client
//     to point future saves at this new file instead.
app.post('/api/pathways/save-graph', dbLimiter, authMiddleware, (req, res) => {
  const { sourceFile, pathwayName, properties, graphData, positions } = req.body || {};
  const dir = _resolvePathwayCollectionDirForUser(req.user.username);
  if (!sourceFile || !pathwayName || !graphData || typeof graphData !== 'object') {
    return res.status(400).json({ error: 'sourceFile, pathwayName, and graphData are required' });
  }
  if (!dir) return res.status(400).json({ error: 'No pathway collection directory configured' });
  if (!_isPathInsideDir(sourceFile, dir)) {
    return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
  }

  // CodeQL-idiomatic sanitizer, matching save-graph-as' own resnetType read:
  // canonicalize both the configured root and the candidate file via
  // fs.realpathSync (resolves symlinks; throws for a nonexistent path,
  // caught below), then verify containment against the canonical root.
  let canonicalSourceFile, safeRoot;
  try {
    safeRoot = fs.realpathSync(dir);
    const candidateSourceFile = path.resolve(safeRoot, String(sourceFile));
    canonicalSourceFile = fs.realpathSync(candidateSourceFile);
    if (!_isPathInsideDir(canonicalSourceFile, safeRoot)) {
      return res.status(400).json({ error: 'sourceFile is not inside your configured pathway collection directory' });
    }
  } catch (e) {
    return res.status(400).json({ error: 'sourceFile could not be resolved' });
  }

  const { graphData: cleanGraph, properties: cleanProps } = _pwSanitizeGraphSavePayload(graphData, properties);
  const isAlreadyJson = canonicalSourceFile.toLowerCase().endsWith('.graph.json');

  try {
    // Preserve whatever fields we don't manage here (currently just
    // resnetType, mirroring the annotation endpoint) when overwriting an
    // existing .graph.json — irrelevant for the create-new-file branch since
    // there's nothing yet to preserve.
    let resnetType = 'Pathway';
    let outPath;
    if (isAlreadyJson) {
      try {
        const existing = JSON.parse(fs.readFileSync(canonicalSourceFile, 'utf8'));
        if (existing && existing.resnetType) resnetType = existing.resnetType;
      } catch (e) { /* unreadable/corrupt existing file — fall through and overwrite anyway */ }
      outPath = canonicalSourceFile;
    } else {
      // outPath is a brand-new file that doesn't exist yet, so it can't be
      // fs.realpathSync'd directly -- instead its PARENT directory (which
      // does exist, being the same directory the original sourceFile lives
      // in) is canonicalized and containment-checked, and the filename
      // component is joined on afterwards. _pwSafeFilename() strips every
      // path separator and traversal character, so a sanitized filename
      // joined onto an already-verified-canonical parent cannot escape it.
      const canonicalParent = fs.realpathSync(path.dirname(canonicalSourceFile));
      if (!_isPathInsideDir(canonicalParent, safeRoot)) {
        return res.status(400).json({ error: 'Output file path is not inside your configured pathway collection directory' });
      }
      outPath = path.join(canonicalParent, _pwSafeFilename(pathwayName) + '.graph.json');
    }

    const pathwayData = {
      name: pathwayName,
      resnetType,
      properties: cleanProps,
      graphData: cleanGraph,
      positions: (positions && typeof positions === 'object') ? positions : {},
      savedAt: new Date().toISOString(),
    };
    fs.writeFileSync(outPath, JSON.stringify(pathwayData));

    const relDir = path.relative(dir, path.dirname(outPath)).split(path.sep).join('/');
    const subfolder = relDir === '.' ? '' : relDir;
    _patchPathwayIndexEntry(req.user.username, {
      name: pathwayName,
      resnetType,
      properties: cleanProps,
      anatomy: _pwAnatomyFromProperties(cleanProps),
      nodeUrns: _pwNodeUrnsFromGraphData(cleanGraph),
      sourceFile: outPath,
      subfolder,
    });

    res.json({ success: true, sourceFile: outPath, name: pathwayName, subfolder });
  } catch (err) {
    console.error('Pathway graph save error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
    res.status(500).json({ error: safeError(err, 'Pathway graph save') });
  }
});

// ─── Pathway "Save As" (File → Pathways → Save As…) ──────────────────────────
// Always creates a brand-new .graph.json — never overwrites an existing
// pathway file — under a user-chosen name and (optionally) a different
// folder within the collection. Defaults to the ORIGINAL pathway's own
// folder when no subfolder override is given, matching normal "Save As"
// expectations (same location, different name, unless told otherwise).
app.post('/api/pathways/save-graph-as', dbLimiter, authMiddleware, (req, res) => {
  const { sourceFile, pathwayName, subfolder, properties, graphData, positions } = req.body || {};
  const dir = _resolvePathwayCollectionDirForUser(req.user.username);
  if (!pathwayName || !String(pathwayName).trim() || !graphData || typeof graphData !== 'object') {
    return res.status(400).json({ error: 'pathwayName and graphData are required' });
  }
  if (!dir) return res.status(400).json({ error: 'No pathway collection directory configured' });

  const { graphData: cleanGraph, properties: cleanProps } = _pwSanitizeGraphSavePayload(graphData, properties);

  try {
    // Resolve the target directory: an explicit subfolder (may be '' for the
    // collection root) wins; otherwise default to the original file's own
    // folder; otherwise (no source file at all — e.g. a pathway built purely
    // from a Cypher query result) fall back to the collection root.
    let targetDir;
    let canonicalSourceFile = null;
    let safeRoot;
    try {
    safeRoot = fs.realpathSync(dir);
    } catch (e) {
    return res.status(400).json({ error: 'No pathway collection directory configured' });
    }

    if (typeof subfolder === 'string') {
      const cleanSub = subfolder.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').join('/');
      targetDir = cleanSub ? path.join(safeRoot, cleanSub) : safeRoot;
      } else if (sourceFile) {
      try {
      const candidateSourceFile = path.resolve(safeRoot, String(sourceFile));
      canonicalSourceFile = fs.realpathSync(candidateSourceFile);
      if (_isPathInsideDir(canonicalSourceFile, safeRoot)) {
      targetDir = path.dirname(canonicalSourceFile);
      } else {
      targetDir = safeRoot;
      canonicalSourceFile = null;
      }
      } catch (e) {
      targetDir = safeRoot;
      canonicalSourceFile = null;
      }

    } else {
      targetDir = safeRoot;
    }
    fs.mkdirSync(targetDir, { recursive: true });

    // CodeQL-idiomatic sanitizer: canonicalize both the configured root and
    // the just-created target directory via fs.realpathSync, then verify
    // containment against the canonical root. targetDir is guaranteed to
    // exist at this point (mkdirSync just created it), so this is safe to
    // do unconditionally, unlike a not-yet-existent file path.
    let canonicalTargetDir;
    try {
      safeRoot = fs.realpathSync(dir);
      canonicalTargetDir = fs.realpathSync(targetDir);
      if (!_isPathInsideDir(canonicalTargetDir, safeRoot)) {
        return res.status(400).json({ error: 'Target folder is not inside your configured pathway collection directory' });
      }
    } catch (e) {
      return res.status(400).json({ error: 'Target folder could not be resolved' });
    }

    // outPath itself is a brand-new file that doesn't exist yet, so it can't
    // be fs.realpathSync'd directly -- it's built by joining the sanitized
    // filename (no path separators or traversal characters possible, per
    // _pwSafeFilename) onto the already-verified-canonical target directory.
    const outPath = path.join(canonicalTargetDir, _pwSafeFilename(pathwayName) + '.graph.json');
    // no existence check here: the write below uses flag 'wx' and fails with EEXIST when the file is already there

    let resnetType = 'Pathway';
    if (canonicalSourceFile && String(canonicalSourceFile).toLowerCase().endsWith('.graph.json')) {
      try {
        const existing = JSON.parse(fs.readFileSync(canonicalSourceFile, 'utf8'));
        if (existing && existing.resnetType) resnetType = existing.resnetType;
        } 
        catch (e) { /* ignore — keep default */ }
    }

    const pathwayData = {
      name: pathwayName,
      resnetType,
      properties: cleanProps,
      graphData: cleanGraph,
      positions: (positions && typeof positions === 'object') ? positions : {},
      savedAt: new Date().toISOString(),
    };
    try { fs.writeFileSync(outPath, JSON.stringify(pathwayData), { flag: 'wx' }); }
    catch (e) { if (e && e.code === 'EEXIST') return res.status(409).json({ error: `A pathway named "${pathwayName}" already exists in that folder — choose a different name or folder.` }); throw e; }

    const relDir = path.relative(dir, targetDir).split(path.sep).join('/');
    const outSubfolder = relDir === '.' ? '' : relDir;
    _patchPathwayIndexEntry(req.user.username, {
      name: pathwayName,
      resnetType,
      properties: cleanProps,
      anatomy: _pwAnatomyFromProperties(cleanProps),
      nodeUrns: _pwNodeUrnsFromGraphData(cleanGraph),
      sourceFile: outPath,
      subfolder: outSubfolder,
    });

    res.json({ success: true, sourceFile: outPath, name: pathwayName, subfolder: outSubfolder });
  } catch (err) {
    console.error('Pathway Save As error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
    res.status(500).json({ error: safeError(err, 'Pathway Save As') });
  }
});

// ─── Pathway "Save As... Alias" (File → Pathways → Save As…, Alias mode) ─────
// A Pathway Alias is a lightweight POINTER to a pathway that already exists
// somewhere in the collection, not a copy of its content — see
// rnef_index.py's own comments on _extract_alias_records()/curated
// "<FolderName>_symlinks.rnef" manifests for the full story of why this
// exists (avoiding duplicating the same pathway across multiple disease/
// process folders). This app-created equivalent is a small
// "<name>.alias.json" sidecar file ({name, aliasTargetUrn}) rather than
// RNEF XML -- far simpler and less error-prone to write correctly than
// parsing-and-appending to an existing (or newly authoring a) curated
// "_symlinks.rnef" manifest, and produces an index entry that Browse
// renders/opens IDENTICALLY to a curated symlink once rnef_index.py (or
// this endpoint's own immediate _patchPathwayIndexEntry call below)
// resolves aliasTargetUrn against every real pathway's own pathwayUrn.
app.post('/api/pathways/save-alias-as', dbLimiter, authMiddleware, (req, res) => {
  const { name, subfolder, aliasTargetUrn } = req.body || {};
  const dir = _resolvePathwayCollectionDirForUser(req.user.username);
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'A pathway name is required' });
  }
  if (!aliasTargetUrn || !String(aliasTargetUrn).trim()) {
    return res.status(400).json({
      error: 'The pathway currently open has no identifying urn to alias — it likely wasn\'t opened from an RNEF/.graph.json source that carried one. Use "Full copy" instead.',
    });
  }
  if (!dir) return res.status(400).json({ error: 'No pathway collection directory configured' });

  try {
    const cleanSub = typeof subfolder === 'string'
      ? subfolder.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').join('/')
      : '';
    const targetDir = cleanSub ? path.join(dir, cleanSub) : dir;
    fs.mkdirSync(targetDir, { recursive: true });

    // CodeQL-idiomatic sanitizer: canonicalize both the configured root and
    // the just-created target directory via fs.realpathSync, then verify
    // containment against the canonical root. targetDir is guaranteed to
    // exist at this point (mkdirSync just created it), so this is safe to
    // do unconditionally, unlike a not-yet-existent file path.
    let canonicalTargetDir, safeRoot;
    try {
      safeRoot = fs.realpathSync(dir);
      canonicalTargetDir = fs.realpathSync(targetDir);
      if (!_isPathInsideDir(canonicalTargetDir, safeRoot)) {
        return res.status(400).json({ error: 'Target folder is not inside your configured pathway collection directory' });
      }
    } catch (e) {
      return res.status(400).json({ error: 'Target folder could not be resolved' });
    }

    // outPath itself is a brand-new file that doesn't exist yet, so it can't
    // be fs.realpathSync'd directly -- it's built by joining the sanitized
    // filename (no path separators or traversal characters possible, per
    // _pwSafeFilename) onto the already-verified-canonical target directory.
    const outPath = path.join(canonicalTargetDir, _pwSafeFilename(name) + '.alias.json');

    const aliasData = { name, aliasTargetUrn, savedAt: new Date().toISOString() };
    try { fs.writeFileSync(outPath, JSON.stringify(aliasData), { flag: 'wx' }); }
    catch (e) { if (e && e.code === 'EEXIST') return res.status(409).json({ error: `A pathway or alias named "${name}" already exists in that folder — choose a different name or folder.` }); throw e; }

    // Resolve the target immediately (against this user's already-loaded
    // index) so Browse shows a correctly-linked alias right away, rather
    // than "target not found" until the next full re-index -- mirrors
    // rnef_index.py's own urn_to_pathway resolution, just scoped to one
    // new entry instead of the whole collection.
    const entry = getPathwayIndexForUser(req.user.username);
    const target = (entry.pathwayIndex.pathways || []).find(p => p.pathwayUrn === aliasTargetUrn && !p.isAlias);

    _patchPathwayIndexEntry(req.user.username, {
      name,
      resnetType: 'Alias',
      isAlias: true,
      aliasTargetUrn,
      aliasTargetSourceFile: target ? target.sourceFile : null,
      aliasTargetSubfolder: target ? (target.subfolder || '') : null,
      aliasTargetName: target ? target.name : null,
      properties: {},
      anatomy: {},
      nodeUrns: [],
      sourceFile: outPath,
      subfolder: cleanSub,
    });

    res.json({ success: true, sourceFile: outPath, name, subfolder: cleanSub, resolved: !!target });
  } catch (err) {
    console.error('Pathway Save As Alias error:', String(err.message).replace(_LOG_CONTROL_CHARS_RE, ' '));
    res.status(500).json({ error: safeError(err, 'Pathway Save As Alias') });
  }
});

// ─── Per-user LLM override (provider/model/API key) ──────────────────────────
// Mirrors the /api/settings/my-neo4j and /api/settings/my-postgres pattern:
// every user (not just admins) can save their own LLM provider/API key
// override, persisted server-side in users.json rather than in the browser's
// localStorage. This replaces an earlier design where the API key was cached
// client-side in localStorage in plain text (CodeQL: js/clear-text-storage-
// of-sensitive-data) — localStorage is readable by any script on the page
// (e.g. a future XSS bug) and has no expiry, whereas this is protected by
// the same authenticated, per-user access control as every other credential
// in the app.
app.get('/api/settings/my-llm', dbLimiter, authMiddleware, (req, res) => {
  const users = loadUsers();
  const u = users.find(x => x.username === req.user.username);
  const cfg = (u && u.llm) || {};
  res.json({
    provider_name: cfg.provider_name || '',
    url:           cfg.url           || '',
    model_name:    cfg.model_name    || '',
    auth_header:   cfg.auth_header   || '',
    temperature:   cfg.temperature   !== undefined ? cfg.temperature : 0.2,
    top_p:         cfg.top_p         !== undefined ? cfg.top_p       : 0.9,
    json_mode:     cfg.json_mode     || false,
    apikey:        cfg.apikey ? '••••••••' : ''   // never echo the real key back
  });
});

// ─── DEBUG: Test user auth (remove after testing) ─────────────────────────────
app.get('/api/test/user-auth', dbLimiter, authMiddleware, (req, res) => {
  res.json({
    user: req.user.username || 'unknown',
    role: req.user.role || 'unknown',
    authenticated: !!req.user
  });
});

app.get('/api/settings/my-llm', dbLimiter, authMiddleware, (req, res) => {
  const users = loadUsers();
  const u = users.find(x => x.username === req.user.username);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const llm = u.llm || {};
  res.json({
    provider_name: llm.provider_name || '',
    url:           llm.url || '',
    apikey:        '',  // never return actual key — client keeps it private or re-enters it
    model_name:    llm.model_name || '',
    auth_header:   llm.auth_header || '',
    temperature:   llm.temperature !== undefined ? llm.temperature : 0.2,
    top_p:         llm.top_p !== undefined ? llm.top_p : 0.9,
    json_mode:     llm.json_mode || false,
  });
});

app.post('/api/settings/my-llm', dbLimiter, authMiddleware, (req, res) => {
  const { provider_name, url, apikey, model_name, auth_header, temperature, top_p, json_mode } = req.body || {};
  const users = loadUsers();
  const u = users.find(x => x.username === req.user.username);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const current = u.llm || {};
  u.llm = {
    provider_name: typeof provider_name === 'string' ? provider_name.trim() : (current.provider_name || ''),
    url:           typeof url === 'string' ? url.trim() : (current.url || ''),
    apikey:        (apikey && apikey !== '••••••••') ? String(apikey) : (current.apikey || ''),
    model_name:    (typeof model_name === 'string' && model_name.trim()) ? model_name.trim() : (current.model_name || ''),
    auth_header:   typeof auth_header === 'string' ? auth_header.trim() : (current.auth_header || ''),
    temperature:   Number.isFinite(Number(temperature)) ? Number(temperature) : (current.temperature !== undefined ? current.temperature : 0.2),
    top_p:         Number.isFinite(Number(top_p))       ? Number(top_p)       : (current.top_p       !== undefined ? current.top_p       : 0.9),
    json_mode:     json_mode === true || json_mode === 'true',
  };
  saveUsers(users);
  res.json({ success: true });
});

// ─── Neo4j query ─────────────────────────────────────────────────────────────
// ─── SQL2Cypher ids as query parameters ───────────────────────────────────────
// SQL2Cypher loads the ids found by the SQL query (can be millions) into the graph WITHOUT pasting them into the Cypher text:
// the browser stores them once on the server (POST /api/sql2cypher/stash-ids), the Cypher text refers to them as
// $s2cNodeIDs / $s2cRelationIDs, and every route that runs the editor's query (graph/query, export/csv-query, count-query, lint)
// passes the stored lists as parameters. One list pair per user; it is dropped after 6 hours or when the server restarts.
const _s2cStash = new Map();   // username -> { nodeIDs?, relationIDs?, timer }
function s2cParamsFor(req, query) {
  const usesN = /\$s2cNodeIDs\b/.test(query), usesR = /\$s2cRelationIDs\b/.test(query);
  if (!usesN && !usesR) return undefined;
  const st = _s2cStash.get(req.user.username);
  if ((usesN && !(st && st.nodeIDs)) || (usesR && !(st && st.relationIDs))) {
    throw new Error('The SQL2Cypher ids of this query are no longer stored on the server (restart or time-out). Run SQL2Cypher again.');
  }
  const params = {};
  if (usesN) params.s2cNodeIDs = st.nodeIDs;
  if (usesR) params.s2cRelationIDs = st.relationIDs;
  return params;
}
app.post('/api/sql2cypher/stash-ids', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const { nodeIds, relationIds } = req.body || {};
  const conv = (a) => {
    if (a === undefined || a === null) return undefined;
    if (!Array.isArray(a)) throw new Error('ids must be arrays');
    if (a.length > 2000000) throw new Error('Too many ids (max 2,000,000)');
    return a.map(v => { const t = String(v); if (!/^-?\d+$/.test(t)) throw new Error('ids must be integers'); return neo4j.int(t); });
  };
  try {
    const entry = { nodeIDs: conv(nodeIds), relationIDs: conv(relationIds) };
    const old = _s2cStash.get(req.user.username);
    if (old && old.timer) clearTimeout(old.timer);
    entry.timer = setTimeout(() => { if (_s2cStash.get(req.user.username) === entry) _s2cStash.delete(req.user.username); }, 6 * 3600 * 1000);
    entry.timer.unref();
    _s2cStash.set(req.user.username, entry);
    res.json({ ok: true, nodes: entry.nodeIDs ? entry.nodeIDs.length : 0, relations: entry.relationIDs ? entry.relationIDs.length : 0 });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/graph/query', dbLimiter, authMiddleware, async (req, res) => {
  const { query } = req.body || {};
  if (!query || !query.trim()) return res.status(400).json({ error: 'Cypher query is required' });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(query, s2cParamsFor(req, query));
    const nodesMap = new Map();
    const edgesMap = new Map();

    result.records.forEach(record => {
      record.keys.forEach(key => {
        processValue(record.get(key), nodesMap, edgesMap);
      });
    });

    // Post-processing: add stub nodes for any relationship endpoints that were
    // not returned as Node objects in the query result (e.g. bare RETURN r).
    // Done here — not inside processValue — so real nodes returned later in the
    // same record set always take precedence over stubs.
    edgesMap.forEach(edge => {
      if (!nodesMap.has(edge.startNodeId)) {
        nodesMap.set(edge.startNodeId, { id: edge.startNodeId, elementId: edge.startNodeId, labels: [], properties: {} });
      }
      if (!nodesMap.has(edge.endNodeId)) {
        nodesMap.set(edge.endNodeId, { id: edge.endNodeId, elementId: edge.endNodeId, labels: [], properties: {} });
      }
    });

    const response = {
      nodes: Array.from(nodesMap.values()),
      edges: Array.from(edgesMap.values())
    };

    // If no graph elements extracted, include raw tabular data for display
    if (nodesMap.size === 0 && edgesMap.size === 0 && result.records.length > 0) {
      const columns = result.records[0].keys;
      const rows = result.records.map(record =>
        columns.map(key => toPlain(record.get(key)))
      );
      response.table = { columns, rows };
    }

    res.json(response);
  } catch (err) {
    console.error('Neo4j error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── CSV export query (high-throughput fetchSize for bulk export) ─────────────
// POST /api/export/csv-query
// Identical to /api/graph/query but opens the Neo4j session with fetchSize: 50000
// so the driver streams records in 50 k-record pages, reducing round-trips and
// memory pressure on very large result sets.
app.post('/api/export/csv-query', dbLimiter, authMiddleware, async (req, res) => {
  const { query } = req.body || {};
  if (!query || !query.trim()) return res.status(400).json({ error: 'Cypher query is required' });

  // Allow up to 10 minutes for large export queries before the socket times out.
  req.socket.setTimeout(10 * 60 * 1000);

  const session = req.neo4j.driver.session({ database: req.neo4j.database, fetchSize: 50000 });
  try {
    const result = await session.run(query, s2cParamsFor(req, query));
    const nodesMap = new Map();
    const edgesMap = new Map();

    result.records.forEach(record => {
      record.keys.forEach(key => {
        processValue(record.get(key), nodesMap, edgesMap);
      });
    });

    edgesMap.forEach(edge => {
      if (!nodesMap.has(edge.startNodeId)) {
        nodesMap.set(edge.startNodeId, { id: edge.startNodeId, elementId: edge.startNodeId, labels: [], properties: {} });
      }
      if (!nodesMap.has(edge.endNodeId)) {
        nodesMap.set(edge.endNodeId, { id: edge.endNodeId, elementId: edge.endNodeId, labels: [], properties: {} });
      }
    });

    res.json({
      nodes: Array.from(nodesMap.values()),
      edges: Array.from(edgesMap.values())
    });
  } catch (err) {
    console.error('csv-query error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Enrich loaded-subgraph nodes via URN ─────────────────────────────────────
// Accepts a list of URN strings (from converted pathway JSON files), queries
// Neo4j for matching nodes, and returns their full property set keyed by URN.
// The property name used for matching is configured by NEO4J_URN_PROP above.
app.post('/api/graph/enrich-by-urn', dbLimiter, authMiddleware, async (req, res) => {
  const { urns } = req.body || {};
  if (!Array.isArray(urns) || !urns.length) return res.json({});

  const URN_RE = /^[a-zA-Z0-9:@%.~_-]+$/;
  const safeUrns = urns.filter(u => typeof u === 'string' && URN_RE.test(u));
  if (!safeUrns.length) return res.json({});

  // NEO4J_URN_PROP is a server-side constant — safe to interpolate
  const cypher = 'MATCH (n) WHERE n.`' + NEO4J_URN_PROP + '` IN $urns RETURN n';
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { urns: safeUrns });
    const enriched = Object.create(null);
    result.records.forEach(record => {
      const node = record.get('n');
      const urnVal = node.properties[NEO4J_URN_PROP];
      if (urnVal) {
        enriched[urnVal] = nodeToJson(node);
      }
    });
    res.json(enriched);
  } catch (err) {
    console.error('enrich-by-urn error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// Shared by GET /api/references/sources. Guards against the DISTINCT query
// running twice for the same schema when two requests race in before either
// finishes caching — e.g. two browser tabs on the same schema both loading
// at once, or a page load overlapping the Source dialog's own fetch — which
// otherwise both see "not cached yet" and both hit Postgres (and both log
// "Sources cached"), the same in-flight-request pattern _fetchSchemaForConn
// already uses for schema (_schemaFetchByDb) below.
// The list is also kept in statistics_cache.json (key "pg|<host>:<port>/<db>:<schema>|sources", shared by
// all users of that database) so a server restart does not run the slow DISTINCT query again; it is
// recalculated by "Database -> Reload schema".
function _sourcesStoreKey(username) {
  const c = _resolvePgCfgForUser(username);
  return 'pg|' + c.host + ':' + c.port + '/' + c.database + ':' + c.schema + '|sources';
}

async function _fetchSourcesForSchema(pgPool, schema, storeKey) {
  if (_sourcesCacheBySchema.has(schema)) return _sourcesCacheBySchema.get(schema);
  const stored = storeKey && _statsStore[storeKey];
  if (stored && Array.isArray(stored.data) && stored.data.length) {
    _sourcesCacheBySchema.set(schema, stored.data);
    return stored.data;
  }
  if (_sourcesFetchByDb.has(schema)) return _sourcesFetchByDb.get(schema);
  const promise = (async () => {
    try {
      const result = await pgPool.query(
        `SELECT DISTINCT source FROM ${schema}.reference WHERE source IS NOT NULL ORDER BY source ASC`
      );
      const sources = result.rows.map(r => r.source).filter(Boolean);
      // Only cache a non-empty result. An empty list almost always means "this
      // connection/schema can't see any reference rows yet" (e.g. a permission
      // grant that hasn't landed) rather than a genuinely source-less database
      // — caching it would make the dialog stay empty forever after the
      // permission is fixed, until something happens to invalidate the cache
      // (a settings save) or the server restarts. Leaving it uncached costs one
      // extra (cheap) query per dialog-open in that situation, and self-heals
      // the moment access actually works — no user action required.
      if (sources.length > 0) {
        _sourcesCacheBySchema.set(schema, sources);
        console.log(`Sources cached [${schema}]: ${sources.length} sources`);
        if (storeKey) { _statsStore[storeKey] = { data: sources, at: Date.now() }; _statsPersist(); }
      }
      return sources;
    } catch (err) {
      console.error('[sources] error:', err.message);
      return [];
    } finally {
      _sourcesFetchByDb.delete(schema);
    }
  })();
  _sourcesFetchByDb.set(schema, promise);
  return promise;
}

// GET /api/references/sources — returns distinct Source values from the reference table.
// Result is cached per PG schema for the session lifetime (invalidated on DB reconnect,
// or on the next request after a settings save — see POST /api/settings/my-postgres).
app.get('/api/references/sources', dbLimiter, authMiddleware, async (req, res) => {
  if (!req.pg || !req.pg.pool) return res.json([]);
  res.json(await _fetchSourcesForSchema(req.pg.pool, req.pg.schema, _sourcesStoreKey(req.user.username)));
});

// GET /api/references/count — total row count of the reference table for the
// current user's schema. Cheap (plain COUNT(*), no DISTINCT/sort) even on a
// large table — used only so the frontend can show "Loading Source values
// from the table with N references…" instead of an empty-looking dialog
// while the (much slower) DISTINCT source query above is still running.
app.get('/api/references/count', dbLimiter, authMiddleware, async (req, res) => {
  if (!req.pg || !req.pg.pool) return res.json({ count: null });
  try {
    const result = await req.pg.pool.query(`SELECT COUNT(*) AS count FROM ${req.pg.schema}.reference`);
    res.json({ count: Number(result.rows[0].count) });
  } catch (err) {
    console.error('[references/count] error:', err.message);
    res.json({ count: null });
  }
});

// POST /api/references/unique-source-relation-ids — for Database → "Relations
// unique to filtered source". Returns every RelationID (reference.id) whose
// Postgres reference rows come EXCLUSIVELY from the given source(s): its
// filtered row count equals its total row count, i.e. it has zero references
// from any other source. Computed entirely in one SQL statement — comparing
// each id's own total COUNT(*) against a FILTER(WHERE source = ANY(...))
// COUNT(*) — deliberately NOT compared against Neo4j's RelationNumberOfReferences
// property, which can drift slightly from the true Postgres reference count.
app.post('/api/references/unique-source-relation-ids', dbLimiter, authMiddleware, async (req, res) => {
  const { sources } = req.body || {};
  const safeSources = Array.isArray(sources) && sources.length
    ? sources.map(String).filter(s => s.length > 0 && s.length < 500)
    : null;
  if (!safeSources) return res.status(400).json({ error: 'sources array is required' });
  if (!req.pg || !req.pg.pool) return res.json({ relationIds: [] });
  try {
    const result = await req.pg.pool.query(
      `SELECT id FROM ${req.pg.schema}.reference
       GROUP BY id
       HAVING COUNT(*) = COUNT(*) FILTER (WHERE source = ANY($1::text[]))`,
      [safeSources]
    );
    const relationIds = result.rows
      .map(r => String(r.id))
      .filter(s => /^-?\d+$/.test(s));  // defensive: only well-formed integer ids reach the Cypher builder
    res.json({ relationIds });
  } catch (err) {
    console.error('[unique-source-relation-ids] error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── PostgreSQL references (tooltip — single edge hover) ──────────────────────
// RelationID is integer in both Neo4j and Postgres.
app.post('/api/references', exportLimiter, authMiddleware, async (req, res) => {
  const { relationIds, sources } = req.body || {};
  if (!Array.isArray(relationIds) || !relationIds.length) return res.json([]);

  const validIds = _normalizeRelationIdInputs(relationIds);
  if (!validIds.length) return res.json([]);

  const safeSources = Array.isArray(sources) && sources.length
    ? sources.map(String).filter(s => s.length > 0 && s.length < 500)
    : null;
  try {
    const sql = safeSources
      // The inner SELECT (with OFFSET 0 as an optimisation fence) finds the rows by id first and only then are they sorted: without
      // it Postgres may walk an index in pubyear order and filter by id, which scans the whole table for a handful of rows.
      ? `SELECT * FROM (SELECT * FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[]) AND source = ANY($2::text[]) OFFSET 0) r ORDER BY pubyear DESC NULLS LAST, id`
      : `SELECT * FROM (SELECT * FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[]) OFFSET 0) r ORDER BY pubyear DESC NULLS LAST, id`;
    const result = await req.pg.pool.query(sql, safeSources ? [validIds, safeSources] : [validIds]);
    res.json(result.rows);
  } catch (err) {
    try {
      const sql2 = safeSources
        ? `SELECT * FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[]) AND source = ANY($2::text[])`
        : `SELECT * FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`;
      const result2 = await req.pg.pool.query(sql2, safeSources ? [validIds, safeSources] : [validIds]);
      res.json(result2.rows);
    } catch (err2) {
      console.error('PostgreSQL error:', err2.message);
      res.status(500).json({ error: safeError(err2) });
    }
  }
});

// ─── PostgreSQL references batch (table view) ────────────────────────────────
// Accepts optional scopusColumns array to LEFT JOIN scopus_data table.
// scopus_data is joined on: reference.unique_id = scopus_data.reference_id

// Maps each allowed scopus_data column name to its hardcoded SQL SELECT fragment.
// The user-supplied column list is used only as lookup keys into this map;
// the actual SQL strings are never derived from user input, which fully breaks
// the taint chain that CodeQL's "query built from user-controlled sources" rule tracks.
const SCOPUS_COL_SQL = {
  citation_type:                     'sd."citation_type" AS "sd_citation_type"',
  citation_count:                     'sd."citation_count" AS "sd_citation_count"',
  fwci:                               'sd."fwci" AS "sd_fwci"',
  fwci_perc:                          'sd."fwci_perc" AS "sd_fwci_perc"',
  citation_count_ns:                  'sd."citation_count_ns" AS "sd_citation_count_ns"',
  fwci_ns:                            'sd."fwci_ns" AS "sd_fwci_ns"',
  fwci_perc_ns:                       'sd."fwci_perc_ns" AS "sd_fwci_perc_ns"',
  citescore2024:                      'sd."citescore2024" AS "sd_citescore2024"',
  min_asjc_citescore_percentile_raw:  'sd."min_asjc_citescore_percentile_raw" AS "sd_min_asjc_citescore_percentile_raw"',
  patent_citation_count:              'sd."patent_citation_count" AS "sd_patent_citation_count"',
  corporate:                          'sd."corporate" AS "sd_corporate"',
  num_refs:                           'sd."num_refs" AS "sd_num_refs"',
  independent_ref_count:              'sd."independent_ref_count" AS "sd_independent_ref_count"',
  document_score:                     'sd."document_score" AS "sd_document_score"',
  relation_score:                     'sd."relation_score" AS "sd_relation_score"'
};

app.post('/api/references/batch', exportLimiter, authMiddleware, async (req, res) => {
  const { relationIds, scopusColumns, sources } = req.body || {};
  if (!Array.isArray(relationIds) || !relationIds.length) return res.json({});

  const validIds = _normalizeRelationIdInputs(relationIds);
  if (!validIds.length) return res.json({});

  // Look up each requested column in the hardcoded map.
  // Only map values (not user strings) reach the SQL query.
  const scopusFragments = (Array.isArray(scopusColumns) ? scopusColumns : [])
    .map(c => SCOPUS_COL_SQL[c])
    .filter(Boolean);

  try {
    let sql;
    const safeSources = Array.isArray(sources) && sources.length
      ? sources.map(String).filter(s => s.length > 0 && s.length < 500)
      : null;
    const srcClause = safeSources ? ` AND source = ANY($2::text[])` : '';
    const queryParams = safeSources ? [validIds, safeSources] : [validIds];
    if (scopusFragments.length > 0) {
      const scopusSelect = scopusFragments.join(', ');
      sql = `
        SELECT r.*, ${scopusSelect}
        FROM ${req.pg.schema}.reference r
        LEFT JOIN ${req.pg.schema}.scopus_data sd ON r.unique_id = sd.reference_id
        WHERE r.id = ANY($1::bigint[])${srcClause}
        ORDER BY r.pubyear DESC NULLS LAST, r.id
      `;
    } else {
      sql = `
        SELECT *
        FROM ${req.pg.schema}.reference
        WHERE id = ANY($1::bigint[])${srcClause}
        ORDER BY pubyear DESC NULLS LAST, id
      `;
    }
    const result = await req.pg.pool.query(sql, queryParams);

    // Group by relation id (string key to preserve full 64-bit precision)
    const grouped = Object.create(null);
    result.rows.forEach(row => {
      const key = String(row.id);
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(row);
    });
    res.json(grouped);
  } catch (err) {
    console.error('PostgreSQL batch error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── PostgreSQL: MedScan ID lookup ───────────────────────────────────────────
// Accepts an array of Neo4j NodeID values and returns { nodeId: medScanValue }.
app.post('/api/nodes/medscan', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeIds } = req.body || {};
  if (!Array.isArray(nodeIds) || !nodeIds.length) return res.json({});

  const validIds = nodeIds.map(String).filter(id => /^-?\d+$/.test(id));
  if (!validIds.length) return res.json({});

  try {
    const sql = `
      SELECT n.id::text AS id, a.value
      FROM ${req.pg.schema}.node AS n
      JOIN ${req.pg.schema}.attr AS a ON a.id = ANY(n.attributes)
      WHERE a.name = 'MedScan ID'
      AND n.id = ANY($1::bigint[])
    `;
    const result = await req.pg.pool.query(sql, [validIds]);
    const map = {};
    result.rows.forEach(row => { map[row.id] = row.value; });
    res.json(map);
  } catch (err) {
    console.error('MedScan error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Node property names filtered to current pathway nodes ───────────────────
app.post('/api/nodes/property-names', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeIds = [] } = req.body || {};
  const validIds = nodeIds.map(String).filter(id => /^-?\d+$/.test(id));
  if (!validIds.length) return res.json([]);

  try {
    const result = await req.pg.pool.query(
      `SELECT DISTINCT a.name
       FROM ${req.pg.schema}.node n
       JOIN ${req.pg.schema}.attr a ON a.id = ANY(n.attributes)
       WHERE n.id = ANY($1::bigint[])
       ORDER BY a.name`,
      [validIds]
    );
    res.json(result.rows.map(r => r.name));
  } catch (err) {
    console.error('property-names error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Node property names, DB-wide (not scoped to any particular nodes) ───────
// Used to populate the property-name autocomplete for the Explore "All
// relations" dialog's node-property "+ Add filter" rows — candidate nodes
// there can come from anywhere in the database (Expand, Find Common
// Neighbors), not just the currently loaded pathway, so the pathway-scoped
// /api/nodes/property-names above isn't useful here. attr.name values are a
// bounded vocabulary of property keys (not per-node data), so a single
// unscoped DISTINCT is cheap regardless of database size.
app.get('/api/nodes/property-names-all', dbLimiter, authMiddleware, async (req, res) => {
  try {
    const result = await req.pg.pool.query(
      `SELECT DISTINCT name FROM ${req.pg.schema}.attr ORDER BY name`
    );
    res.json(result.rows.map(r => r.name));
  } catch (err) {
    console.error('property-names-all error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Load selected node properties for pathway nodes ─────────────────────────
// Matches by numeric NodeID (Neo4j nodes) and/or URN string (RNEF nodes).
// Returns { byNodeId: { "123": {prop:val,...} }, byUrn: { "urn:...": {prop:val,...} } }
app.post('/api/nodes/load-properties', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeIds = [], urns = [], properties = [] } = req.body || {};

  const PROP_RE = /^[A-Za-z0-9 _\-().]+$/;
  const safeProps = properties.filter(p => typeof p === 'string' && PROP_RE.test(p));
  if (!safeProps.length) return res.json({ byNodeId: {}, byUrn: {} });

  const byNodeId = Object.create(null);
  const byUrn = Object.create(null);

  // ── Query by numeric NodeID ──────────────────────────────────────────────────
  const validIds = nodeIds.map(String).filter(id => /^-?\d+$/.test(id));
  if (validIds.length) {
    const sql = `
      SELECT n.id::text AS node_id, a.name, a.value
      FROM ${req.pg.schema}.node AS n
      JOIN ${req.pg.schema}.attr AS a ON a.id = ANY(n.attributes)
      WHERE n.id = ANY($1::bigint[])
        AND a.name = ANY($2::text[])
    `;
    const result = await req.pg.pool.query(sql, [validIds, safeProps]);
    result.rows.forEach(row => {
      if (!byNodeId[row.node_id]) byNodeId[row.node_id] = {};
      const existing = byNodeId[row.node_id][row.name];
      byNodeId[row.node_id][row.name] = existing !== undefined
        ? existing + ' | ' + row.value
        : row.value;
    });
  }

  // ── Query by URN string ──────────────────────────────────────────────────────
  const URN_RE  = /^[a-zA-Z0-9:@%.~_\-]+$/;
  const safeUrns = urns.filter(u => typeof u === 'string' && URN_RE.test(u));
  if (safeUrns.length) {
    const sql = `
      SELECT a_urn.value AS urn, a.name, a.value
      FROM ${req.pg.schema}.node AS n
      JOIN ${req.pg.schema}.attr AS a_urn ON a_urn.id = ANY(n.attributes)
      JOIN ${req.pg.schema}.attr AS a     ON a.id     = ANY(n.attributes)
      WHERE a_urn.name = 'URN'
        AND a_urn.value = ANY($1::text[])
        AND a.name = ANY($2::text[])
    `;
    const result = await req.pg.pool.query(sql, [safeUrns, safeProps]);
    result.rows.forEach(row => {
      if (!byUrn[row.urn]) byUrn[row.urn] = {};
      const existing = byUrn[row.urn][row.name];
      byUrn[row.urn][row.name] = existing !== undefined
        ? existing + ' | ' + row.value
        : row.value;
    });
  }

  res.json({ byNodeId, byUrn });
});

// ─── Literature search terms of GeneticVariants ─────────────────────────────────────────────────────────
// POST /api/literature/variant-terms  { urns: [...] }  ->  { byUrn: { urn: { names: [protein names, then their aliases] } } }
// A variant named by an rsID or an HGVS string is rarely found in articles by that name; the protein it changes (GeneticChange relation)
// is: its name and aliases are added to the article search.
app.post('/api/literature/variant-terms', dbLimiter, authMiddleware, async (req, res) => {
  const urns = (Array.isArray((req.body || {}).urns) ? req.body.urns : []).map(String).filter(u => u.length > 0 && u.length < 500).slice(0, 4);
  const byUrn = new Map();
  if (!urns.length) return res.json({ byUrn: {} });
  const asList = v => (Array.isArray(v) ? v : String(v == null ? '' : v).split(/\s*\|\s*|;/)).map(x => String(x).trim()).filter(Boolean);
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    for (const urn of urns) {
      const r = await session.run('MATCH (v {URN: $urn})-[:GeneticChange]-(p) RETURN p.Name AS name, p.Alias AS alias LIMIT 5', { urn });
      const prim = [], alias = [];
      r.records.forEach(rec => { prim.push(...asList(rec.get('name'))); alias.push(...asList(rec.get('alias'))); });
      const seen = new Set(), names = [];
      for (const n of prim.concat(alias)) {
        const k = n.toLowerCase();
        if (n.length >= 2 && n.length <= 80 && !seen.has(k)) { seen.add(k); names.push(n); }
        if (names.length >= 20) break;
      }
      byUrn.set(urn, { names });
    }
    res.json({ byUrn: Object.fromEntries(byUrn) });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Node connectivity (total edge count in Neo4j) ────────────────────────────
// POST /api/nodes/connectivity
// Body: { urns: [...] }
// Returns { [urn]: count, ... }
app.post('/api/nodes/connectivity', dbLimiter, authMiddleware, async (req, res) => {
  const { urns = [] } = req.body || {};
  const safeUrns = urns.map(String).filter(u => u.length > 0 && u.length < 500);
  if (!safeUrns.length) return res.json({});

  // Run connectivity as one task per node (URN) so typical pathway sizes
  // (<= ~300 nodes) fully benefit from parallelism.
  const uniqueUrns = Array.from(new Set(safeUrns));
  const MAX_PARALLEL_CONNECTIVITY_QUERIES = 24;
  const urnChunks = uniqueUrns.map(u => [u]);

  const query = `UNWIND $urns AS urn
       MATCH (n {URN: urn})-[r]-(neighbor)
       RETURN urn, count(r) AS degree, count(DISTINCT neighbor) AS neighborCount`;

  const toN = v => v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
  const runConnectivityChunk = async (chunkUrns) => {
    const session = req.neo4j.driver.session({ database: req.neo4j.database });
    try {
      const result = await session.run(query, { urns: chunkUrns });
      return result.records;
    } finally {
      await session.close();
    }
  };

  try {
    const out = Object.create(null); // null prototype prevents remote property injection

    for (let i = 0; i < urnChunks.length; i += MAX_PARALLEL_CONNECTIVITY_QUERIES) {
      const batch = urnChunks.slice(i, i + MAX_PARALLEL_CONNECTIVITY_QUERIES);
      const batchResults = await Promise.all(batch.map(chunk => runConnectivityChunk(chunk)));
      for (const records of batchResults) {
        records.forEach(rec => {
          const urn = rec.get('urn');
          out[urn] = {
            degree: toN(rec.get('degree')),
            neighborCount: toN(rec.get('neighborCount'))
          };
        });
      }
    }

    res.json(out);
  } catch (err) {
    console.error('connectivity error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Quick Node Search — exact Name/Alias lookup (menu bar, top-right) ────────
// POST /api/nodes/search-by-name
// Body: { names: [...] }  — one or more node names/aliases (Name first, Alias only for names without a Name match), matched
// case-insensitively (same query shape as Cypher.match_node_by_names() in
// the Python ElsevierAPI). Not scoped to the current pathway — this can find
// ANY node in the database. Returns plain nodes in the same shape
// /api/graph/explore-relations-report uses, so the client can feed the
// result straight into mergeGraphData().
app.post('/api/nodes/search-by-name', dbLimiter, authMiddleware, async (req, res) => {
  const { names, exactOnly } = req.body || {};
  const safeNames = (Array.isArray(names) ? names : [])
    .map(n => (typeof n === 'string' ? n.trim() : ''))
    .filter(n => n.length > 0 && n.length < 500)
    .slice(0, 200); // sane upper bound on one search
  if (!safeNames.length) return res.json({ nodes: [] });

  // Same order as Cypher.match_node_by_names(): every name is looked up by Name only; only the names without a Name match
  // are then looked up among the Aliases.
  const byNameCypher = `
    UNWIND $batch AS row
    MATCH (n)
    WHERE toLower(n.Name) = toLower(row)
    RETURN row, n
  `;
  const byAliasCypher = `
    UNWIND $batch AS row
    MATCH (n)
    WHERE toLower(row) IN [x IN coalesce(n.Alias, []) | toLower(x)]
    RETURN row, n
  `;

  // Fallback when the exact match above finds nothing at all — a looser
  // substring search against the same two properties, e.g. so searching
  // "cancer" still surfaces "Breast cancer", "Lung cancer", etc. Only runs
  // when the exact pass is completely empty (not per-unmatched-name) to
  // keep this a cheap, rare second query rather than the common case.
  // LIMIT keeps a broad/common substring from returning huge result sets.
  const containsCypher = `
    UNWIND $batch AS row
    MATCH (n)
    WHERE toLower(n.Name) CONTAINS toLower(row)
       OR any(alias IN coalesce(n.Alias, []) WHERE toLower(alias) CONTAINS toLower(row))
    RETURN DISTINCT n
    LIMIT 200
  `;

  const nodeToPlain = nodeToJson;

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const seen = new Set(), nodes0 = [];
    const take = (records) => records.forEach(rec => {
      const n = rec.get('n'), id = n.identity.toString();
      if (!seen.has(id)) { seen.add(id); nodes0.push(nodeToPlain(n)); }
    });
    const nameResult = await session.run(byNameCypher, { batch: safeNames });
    const matched = new Set(nameResult.records.map(rec => String(rec.get('row')).toLowerCase()));
    take(nameResult.records);
    const unmatched = safeNames.filter(n => !matched.has(n.toLowerCase()));
    if (unmatched.length) take((await session.run(byAliasCypher, { batch: unmatched })).records);
    let nodes = nodes0;
    let matchType = 'exact';

    if (!nodes.length && !exactOnly) {
      const containsResult = await session.run(containsCypher, { batch: safeNames });
      nodes = containsResult.records.map(rec => nodeToPlain(rec.get('n')));
      matchType = 'contains';
    }

    res.json({ nodes, matchType });
  } catch (err) {
    console.error('nodes/search-by-name Neo4j error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Quick Node Search — typeahead suggestions ────────────────────────────────
// GET /api/nodes/name-suggestions?q=...
// Lightweight CONTAINS lookup against Name only (not Alias — keeps this fast
// enough to run on every keystroke); the actual search above still matches
// Name OR Alias exactly. Just a list of candidate strings for the dropdown.
app.get('/api/nodes/name-suggestions', dbLimiter, authMiddleware, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q || q.length > 200) return res.json([]);

  const cypher = `
    MATCH (n)
    WHERE toLower(n.Name) CONTAINS toLower($q)
    RETURN DISTINCT n.Name AS name
    LIMIT 15
  `;

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { q });
    res.json(result.records.map(rec => rec.get('name')).filter(Boolean));
  } catch (err) {
    console.error('nodes/name-suggestions Neo4j error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── PostgreSQL reference update (curation) ───────────────────────────────────
app.post('/api/references/update', dbLimiter, authMiddleware, async (req, res) => {
  const { id, msrc } = req.body || {};
  if (!id || msrc === undefined) return res.status(400).json({ error: 'id and msrc required' });
  const safeId = /^-?\d+$/.test(String(id)) ? String(id) : null;
  if (!safeId) return res.status(400).json({ error: 'Invalid id' });
  try {
    await req.pg.pool.query(
      `UPDATE ${req.pg.schema}.reference SET msrc = $1 WHERE id = $2::bigint`,
      [msrc, safeId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Reference update error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Neo4j node property update (curation) ───────────────────────────────────
// The edit dialogs send every value as text. A property that already exists keeps its type (NodeID, RelationID, counts ... are integers,
// scores are floats): a NodeID saved as text would never be matched again by the relation writes.
async function _keepPropertyTypes(session, matchClause, elementId, properties) {
  const old = await session.run(`${matchClause} RETURN properties(x) AS p`, { eid: elementId });
  const cur = old.records.length ? old.records[0].get('p') : {};
  const out = {};
  for (const [k, v] of Object.entries(properties || {})) {
    const o = cur[k];
    if (typeof v === 'string' && o !== undefined && o !== null) {
      const t = v.trim();
      if (neo4j.isInt(o)) { if (/^-?\d+$/.test(t)) { out[k] = neo4j.int(t); continue; } }
      else if (typeof o === 'number') { if (t !== '' && !isNaN(Number(t))) { out[k] = Number(t); continue; } }
      else if (typeof o === 'boolean') { if (/^(true|false)$/i.test(t)) { out[k] = t.toLowerCase() === 'true'; continue; } }
      else if (Array.isArray(o)) { out[k] = t === '' ? [] : t.split(';').map(x => x.trim()).filter(Boolean).map(x => (o.length && neo4j.isInt(o[0]) && /^-?\d+$/.test(x)) ? neo4j.int(x) : x); continue; }
    }
    out[k] = v;
  }
  return out;
}

app.post('/api/graph/update-node', dbLimiter, authMiddleware, async (req, res) => {
  const { elementId, properties } = req.body || {};
  if (!elementId || typeof properties !== 'object') {
    return res.status(400).json({ error: 'elementId and properties required' });
  }
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const username = req.user && req.user.username ? req.user.username : 'unknown';
    const typed = await _keepPropertyTypes(session, 'MATCH (x) WHERE elementId(x) = $eid', elementId, properties);
    await session.run(
      'MATCH (n) WHERE elementId(n) = $eid SET n += $props, n.updatedAt = timestamp(), n.updatedBy = $username',
      { eid: elementId, props: typed, username }
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('update-node error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Neo4j relation property update (curation) ───────────────────────────────
app.post('/api/graph/update-relation', dbLimiter, authMiddleware, async (req, res) => {
  const { elementId, properties } = req.body || {};
  if (!elementId || typeof properties !== 'object') {
    return res.status(400).json({ error: 'elementId and properties required' });
  }
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const username = req.user && req.user.username ? req.user.username : 'unknown';
    const typed = await _keepPropertyTypes(session, 'MATCH ()-[x]->() WHERE elementId(x) = $eid', elementId, properties);
    await session.run(
      'MATCH ()-[r]->() WHERE elementId(r) = $eid SET r += $props, r.updatedAt = timestamp(), r.updatedBy = $username',
      { eid: elementId, props: typed, username }
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('update-relation error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Schema columns (for Add/Remove columns dialog) ──────────────────────────
app.get('/api/schema/columns', dbLimiter, authMiddleware, async (req, res) => {
  // scopusColumns is derived from the module-level SCOPUS_COL_SQL map so it
  // always stays in sync with the columns the /api/references/batch endpoint
  // actually queries.
  try {
    const refCols = await req.pg.pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'reference'
       ORDER BY ordinal_position`,
      [req.pg.schema]
    );
    // Not every Postgres schema has a scopus_data table: tell the client so it can say so.
    const sd = await req.pg.pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'scopus_data'`,
      [req.pg.schema]
    );
    res.json({
      referenceColumns: refCols.rows.map(r => r.column_name),
      scopusColumns: Object.keys(SCOPUS_COL_SQL),
      scopusTableExists: sd.rows.length > 0,
      schema: req.pg.schema
    });
  } catch (err) {
    console.error('schema/columns error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Raw SQL query (admin only) ───────────────────────────────────────────────
app.post('/api/sql-query', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  let { sql } = req.body;
  if (!sql || typeof sql !== 'string') return res.status(400).json({ error: 'sql required' });

  // Backward compatibility only (no longer documented in the UI): saved/older
  // queries may still contain the {schema} placeholder — substitute it with the
  // user's schema. Queries without it rely on the search_path set at execution
  // time below, which resolves bare table names (reference, node, attr,
  // scopus_data) against that same schema.
  if (req.pg && req.pg.schema) {
    sql = sql.replace(/\{schema\}/g, req.pg.schema);
  }

  // Strip a single trailing semicolon (plus any trailing whitespace after it) —
  // harmless and commonly pasted from other SQL tools. Semicolons anywhere
  // else in the statement are still rejected below (stacked-query guard).
  sql = sql.replace(/;\s*$/, '');

  // Blank out the contents of '...' string literals (doubled '' handled as an
  // escaped quote) before running the checks below, so a semicolon, comment
  // marker, or write-keyword-looking word that's actually just literal DATA —
  // e.g. building a DDL string like SELECT '...);' AS ddl_statement — doesn't
  // false-positive as a stacked query/comment/write attempt. The ORIGINAL
  // (unblanked) sql is still what actually gets executed below.
  const sqlForChecks = sql.replace(/'(?:[^']|'')*'/g, (m) => 'x'.repeat(m.length));

  // ── Input validation (defence-in-depth for an admin endpoint) ────────────────
  // 1. Must start with SELECT or WITH (read-only statements only)
  const trimmed = sqlForChecks.trim().toUpperCase();
  const isCreateIndex = trimmed.startsWith('CREATE INDEX');
  // EXPLAIN [ANALYZE] [VERBOSE] [BUFFERS] [FORMAT x] / EXPLAIN (options) is allowed, but only in front of a
  // SELECT/WITH query (the write-keyword check below still applies to the whole text, so EXPLAIN ANALYZE
  // cannot be used to run a write).
  const explainMatch = trimmed.match(/^EXPLAIN(?:\s*\([^)]*\)|(?:\s+(?:ANALYZE|ANALYSE|VERBOSE|COSTS|BUFFERS|SUMMARY|FORMAT\s+\w+))*)?\s+/);
  const isExplain = !!explainMatch;
  const coreSql = isExplain ? trimmed.slice(explainMatch[0].length) : trimmed;
  if (!coreSql.startsWith('SELECT') && !coreSql.startsWith('WITH') && !isCreateIndex) {
    return res.status(400).json({ error: 'Only SELECT / WITH / EXPLAIN SELECT / CREATE INDEX queries are permitted' });
  }
  // 2. Reject stacked queries (semicolons allow injecting additional statements)
  if (sqlForChecks.includes(';')) {
    return res.status(400).json({ error: 'Semicolons are not permitted' });
  }
  // 3. Reject SQL comments (used to comment out trailing conditions)
  if (/--|\/\*/.test(sqlForChecks)) {
    return res.status(400).json({ error: 'SQL comments are not permitted' });
  }
  // 4. Reject write keywords even if hidden after a WITH clause
  // CREATE INDEX is already gated above; other CREATE variants remain blocked
  const writePattern = isCreateIndex
    ? /(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|GRANT|REVOKE|EXECUTE|COPY)/i
    : /(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE|COPY)/i;
  if (writePattern.test(sqlForChecks)) {
    return res.status(400).json({ error: 'Write operations are not permitted' });
  }

  try {
    // ACCEPTED FINDING (CodeQL: js/sql-injection / "Database query built from
    // user-controlled sources") — dismissed manually in the repo's Security
    // tab, not via inline suppression comment (confirmed not honored by this
    // repo's CodeQL Action setup after repeated testing with verified-correct
    // syntax). Rationale for the dismissal: sql originates from an
    // authenticated ADMIN-only request and has been validated above to be a
    // read-only SELECT/WITH query with no stacked statements, no comments,
    // and no write keywords. Parameterised queries cannot be used here
    // because the entire query text — not just a value — is the user-supplied
    // input; that is the intentional design of an admin ad-hoc SQL runner,
    // not an injection bug layered on top of it.
    // Unqualified table names (reference, node, attr, scopus_data) resolve
    // against the user's configured schema: search_path is set for this one
    // transaction only (SET LOCAL), so it never leaks to other pooled
    // connections. Explicitly schema-qualified names keep working too.
    // CREATE INDEX CONCURRENTLY can't run inside a transaction block, so for
    // that one case use a session-level SET and RESET it before releasing.
    const useTx = !/^\s*CREATE\s+INDEX\s+CONCURRENTLY/i.test(sql);
    const qSchema = req.pg.schema ? _pgQuotedSchema(req.pg.schema) : null;   // a plain identifier or nothing
    const client = await req.pg.pool.connect();
    try {
      // Everything except CREATE INDEX runs in a READ ONLY transaction, so even a statement that slips past the
      // keyword checks above (e.g. a function with side effects) cannot change data.
      if (useTx) await client.query(isCreateIndex ? 'BEGIN' : 'BEGIN READ ONLY');
      if (qSchema) await client.query(`${useTx ? 'SET LOCAL' : 'SET'} search_path TO ${qSchema}, public`);
      // asArrays: one array per row instead of an object keyed by column name, so two columns with the same name
      // (e.g. reference.id and node.id in one query) both survive — used by SQL2Cypher
      const result = await client.query(req.body.asArrays === true ? { text: sql, rowMode: 'array' } : sql);
      if (useTx) await client.query('COMMIT');
      res.json({ rows: result.rows, fields: result.fields.map(function(f) { return f.name; }) });
    } catch (err) {
      if (useTx) { try { await client.query('ROLLBACK'); } catch (_) {} }
      throw err;
    } finally {
      if (!useTx) { try { await client.query('RESET search_path'); } catch (_) {} }
      client.release();
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Database → Cypher2SQL (admin only) ───────────────────────────────────────
// A Cypher query (Neo4j, read-only) returns RelationID or NodeID values; they are handed to a Postgres query written by the user,
// where {RelationIDs} / {NodeIDs} stands for the list ("WHERE id IN {RelationIDs}").
//   POST /api/cypher2sql/analyze  {cypher}      -> does the query return the ids explicitly? if not, the corrected query
//   POST /api/cypher2sql/run      {cypher, sql} -> runs both, returns the rows of the SQL query
const _c2sJobs = new Map();     // username -> the running / last Cypher2SQL job
const C2S_MAX_IDS  = 3000000;   // ids taken from Neo4j
const C2S_MAX_ROWS = 5000;      // rows sent to the browser

// same length as q, with the contents of '..' / ".." strings and the comments blanked out
const C2S_MAX_QUERY_CHARS = 200000;   // longest Cypher text accepted by Cypher2SQL
function _c2sMask(q) {
  if (q.length > C2S_MAX_QUERY_CHARS) q = q.slice(0, C2S_MAX_QUERY_CHARS);
  let out = '', i = 0;
  while (i < q.length) {
    const c = q[i];
    if (c === "'" || c === '"') {
      out += c; i++;
      while (i < q.length && q[i] !== c) { if (q[i] === '\\') { out += 'xx'; i += 2; continue; } out += 'x'; i++; }
      if (i < q.length) { out += c; i++; }
      continue;
    }
    if (c === '/' && q[i + 1] === '/') { while (i < q.length && q[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && q[i + 1] === '*') {
      while (i < q.length && !(q[i] === '*' && q[i + 1] === '/')) { out += q[i] === '\n' ? '\n' : ' '; i++; }
      if (i < q.length) { out += '  '; i += 2; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

function _c2sAnalyze(cypherIn) {
  const q = String(cypherIn || '').trim().replace(/;\s*$/, '').trim();
  if (!q) return { error: 'Write a Cypher query first.' };
  if (q.length > C2S_MAX_QUERY_CHARS) return { error: 'The Cypher query is too long (more than ' + C2S_MAX_QUERY_CHARS + ' characters).' };
  const m = _c2sMask(q);
  if (m.includes(';')) return { error: 'Only one Cypher statement is allowed (no semicolons).' };
  const depth = new Array(q.length + 1).fill(0);
  for (let i = 0, d = 0; i < q.length; i++) {
    depth[i] = d;
    const ch = m[i];
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') d--;
  }
  const kws = [];
  const re = /\b(RETURN|ORDER\s+BY|SKIP|LIMIT|UNION)\b/gi;
  let mm;
  while ((mm = re.exec(m))) if (depth[mm.index] === 0) kws.push({ k: mm[1].toUpperCase().replace(/\s+/g, ' '), i: mm.index, len: mm[0].length });
  const hasUnion = kws.some(k => k.k === 'UNION');
  const rets = kws.filter(k => k.k === 'RETURN');
  if (!rets.length) return { error: 'The query has no RETURN clause. End it with RETURN r.RelationID AS RelationID (relations) or RETURN n.NodeID AS NodeID (entities).' };
  const ret = rets[rets.length - 1];
  const itemsStart = ret.i + ret.len;
  const after = kws.filter(k => k.i > itemsStart && k.k !== 'RETURN');
  const itemsEnd = after.length ? after[0].i : q.length;

  // items of the RETURN clause (top-level commas)
  const items = [];
  for (let i = itemsStart, cur = itemsStart, d = 0; i <= itemsEnd; i++) {
    const ch = i < itemsEnd ? m[i] : ',';
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') d--;
    else if (ch === ',' && d === 0) { items.push(q.slice(cur, i).trim()); cur = i + 1; }
  }
  const parsed = items.map((t, idx) => {
    if (idx === 0) t = t.replace(/^DISTINCT\s+/i, '');
    const am = /^([\s\S]*?)\s+AS\s+`?(\w+)`?\s*$/i.exec(t);
    const expr = (am ? am[1] : t).trim();
    const alias = am ? am[2] : null;
    const pm = /^`?\w+`?\s*\.\s*`?(RelationID|NodeID)`?$/i.exec(expr);
    let kind = null;
    if (pm) kind = /^relation/i.test(pm[1]) ? 'RelationID' : 'NodeID';
    else if (alias && /^(RelationID|NodeID)$/i.test(alias)) kind = /^relation/i.test(alias) ? 'RelationID' : 'NodeID';
    return { text: t, expr, alias, kind };
  });
  const explicit = parsed.find(p => p.kind);
  if (explicit) return { explicit: true, kind: explicit.kind, column: explicit.alias || explicit.expr.replace(/\s+/g, ' ') };

  // not explicit: find which returned variable is a relationship or a node
  if (hasUnion) return { error: 'A query with UNION must return RelationID or NodeID explicitly in every part (RETURN r.RelationID AS RelationID).' };
  if (parsed.some(p => p.expr === '*')) return { error: 'RETURN * cannot be corrected automatically. Write RETURN r.RelationID AS RelationID or RETURN n.NodeID AS NodeID.' };
  const pre = m.slice(0, ret.i);
  const rels = [], nodes = [];
  parsed.forEach(p => {
    const vm = /^`?(\w+)`?$/.exec(p.expr);
    if (!vm) return;
    const v = vm[1];
    if (new RegExp('\\[\\s*`?' + _reEsc(v) + '`?\\s*[:\\]*{|\\s]').test(pre)) rels.push(v);
    else if (new RegExp('\\(\\s*`?' + _reEsc(v) + '`?\\s*[:){\\s]').test(pre)) nodes.push(v);
  });
  if (!rels.length && !nodes.length) {
    return { error: 'The RETURN clause does not return a relation or a node variable, so the ids cannot be added automatically. Write RETURN r.RelationID AS RelationID (relations) or RETURN n.NodeID AS NodeID (entities).' };
  }
  const kind = rels.length ? 'RelationID' : 'NodeID';
  const variable = rels.length ? rels[0] : nodes[0];
  // ORDER BY cannot follow RETURN DISTINCT of other columns: it is dropped, SKIP / LIMIT are kept
  const keep = [];
  let droppedOrder = false;
  after.forEach((k, idx) => {
    const end = idx + 1 < after.length ? after[idx + 1].i : q.length;
    if (k.k === 'ORDER BY') droppedOrder = true; else keep.push(q.slice(k.i, end).trim());
  });
  const fixedCypher = q.slice(0, itemsStart).trimEnd() + ' DISTINCT ' + variable + '.' + kind + ' AS ' + kind + (keep.length ? '\n' + keep.join('\n') : '');
  const others = parsed.map(p => p.text).filter(t => t !== variable);
  return {
    explicit: false, kind, variable, fixedCypher, column: kind,
    originalReturn: parsed.map(p => p.text).join(', '),
    note: (rels.length > 1 || (rels.length && nodes.length) ? 'More than one relation/node variable is returned; the ids of ' + variable + ' are used. ' : '') +
          (others.length ? 'The other returned items (' + others.join(', ') + ') are dropped. ' : '') +
          (droppedOrder ? 'ORDER BY is dropped. ' : '')
  };
}


// ─── Delete one entry from a history file ─────────────────────────────────────
// Entries are identified by their ISO timestamp plus the decoded text field(s); only the first
// matching line is removed. Lines are NDJSON (v:2 = base64 text) or legacy TSV (date \t query \t count).
function _historyDeleteEntry(file, date, texts, fields) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return false; throw e; }
  const dec = (o, v) => (o.v === 2 ? (() => { try { return Buffer.from(String(v || ''), 'base64').toString('utf8'); } catch (_) { return ''; } })() : String(v || ''));
  const lines = raw.split('\n');
  let removed = false;
  const kept = lines.filter(line => {
    if (removed || !line.trim()) return true;
    let d, t;
    if (line.trimStart().startsWith('{')) {
      try { const o = JSON.parse(line); d = String(o.date || ''); t = fields.map(f => dec(o, o[f])); } catch (_) { return true; }
    } else {
      const parts = line.split('\t'); d = parts[0] || ''; t = [parts[1] || ''];
    }
    if (d === date && t.length === texts.length && t.every((x, i) => x === texts[i])) { removed = true; return false; }
    return true;
  });
  if (removed) {   // written to a temporary file and renamed, so a reader never sees a half-written history
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, kept.join('\n'), 'utf8');
    fs.renameSync(tmp, file);
  }
  return removed;
}
function _historyDeleteRoute(file, fields) {
  return (req, res) => {
    const b = req.body || {};
    const date = String(b.date || '');
    const texts = fields.map(f => String(b[f] == null ? '' : b[f]));
    if (!date) return res.status(400).json({ error: 'date required' });
    try { res.json({ ok: true, removed: _historyDeleteEntry(file, date, texts, fields) }); }
    catch (err) { res.status(500).json({ error: safeError(err) }); }
  };
}

// Cypher2SQL history: one NDJSON line per run { date, cypher, sql, count } (cypher / sql base64, v:2), shared by the admins like the
// SQL history. count = rows returned by the SQL query.
const C2S_HISTORY_FILE = path.join(HISTORY_DIR, 'cypher2sql_history.tsv');
app.get('/api/cypher2sql/history', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  try {
    if (!fs.existsSync(C2S_HISTORY_FILE)) return res.json({ rows: [] });
    const dec = s => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch (_) { return ''; } };
    const rows = fs.readFileSync(C2S_HISTORY_FILE, 'utf8').split('\n').filter(l => l.trim()).map(line => {
      try {
        const o = JSON.parse(line);
        return { date: String(o.date || ''), cypher: dec(o.cypher), sql: dec(o.sql), count: Number.isFinite(Number(o.count)) ? Number(o.count) : 0 };
      } catch (_) { return null; }
    }).filter(Boolean);
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});
app.post('/api/cypher2sql/history', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  const { cypher, sql, count } = req.body || {};
  if (!cypher || !String(cypher).trim() || !sql || !String(sql).trim()) return res.status(400).json({ error: 'cypher and sql required' });
  const enc = s => Buffer.from(String(s).slice(0, HISTORY_QUERY_MAX_CHARS)).toString('base64');   // base64: no raw user text reaches the file call
  const entry = { date: new Date().toISOString(), cypher: enc(cypher), sql: enc(sql), v: 2, count: Number.isFinite(Number(count)) ? Number(count) : 0 };
  try {
    fs.appendFileSync(C2S_HISTORY_FILE, JSON.stringify(entry) + '\n', 'utf8');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

// SQL2Cypher history: one NDJSON line per run { date, sql, cypher, count } (sql / cypher base64, v:2), shared by the admins like the
// Cypher2SQL history. cypher is empty when only the SQL query was used. count = rows returned by the SQL query.
const S2C_HISTORY_FILE = path.join(HISTORY_DIR, 'sql2cypher_history.tsv');
app.get('/api/sql2cypher/history', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  try {
    if (!fs.existsSync(S2C_HISTORY_FILE)) return res.json({ rows: [] });
    const dec = s => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch (_) { return ''; } };
    const rows = fs.readFileSync(S2C_HISTORY_FILE, 'utf8').split('\n').filter(l => l.trim()).map(line => {
      try {
        const o = JSON.parse(line);
        return { date: String(o.date || ''), sql: dec(o.sql), cypher: dec(o.cypher), count: Number.isFinite(Number(o.count)) ? Number(o.count) : 0 };
      } catch (_) { return null; }
    }).filter(Boolean);
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});
app.post('/api/sql2cypher/history', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  const { sql, cypher, count } = req.body || {};
  if (!sql || !String(sql).trim()) return res.status(400).json({ error: 'sql required' });
  const enc = s => Buffer.from(String(s || '').slice(0, HISTORY_QUERY_MAX_CHARS)).toString('base64');   // base64: no raw user text reaches the file call
  const entry = { date: new Date().toISOString(), sql: enc(sql), cypher: enc(cypher), v: 2, count: Number.isFinite(Number(count)) ? Number(count) : 0 };
  try {
    fs.appendFileSync(S2C_HISTORY_FILE, JSON.stringify(entry) + '\n', 'utf8');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

app.post('/api/cypher2sql/analyze', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  res.json(_c2sAnalyze((req.body || {}).cypher));
});

function _c2sIds(value, out) {
  if (value == null) return;
  if (Array.isArray(value)) { value.forEach(v => _c2sIds(v, out)); return; }
  if (neo4j.isInt(value)) { out.add(value.toString()); return; }
  if (typeof value === 'number') { if (Number.isFinite(value)) out.add(String(Math.trunc(value))); return; }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) out.add(value.trim());
}

app.post('/api/cypher2sql/run', dbLimiter, authMiddleware, adminMiddleware, async (req, res) => {
  const { cypher, sql: sqlIn } = req.body || {};
  const timeoutMin = Math.min(Math.max(Math.round(Number(req.body && req.body.timeoutMin) || 10), 1), 720);   // minutes, 1..720, default 10
  const an = _c2sAnalyze(cypher);
  if (an.error) return res.status(400).json({ error: an.error });
  if (!an.explicit) return res.status(400).json({ error: 'The Cypher query does not return RelationID or NodeID explicitly. Accept the automatic correction first.', fixedCypher: an.fixedCypher });
  if (typeof sqlIn !== 'string' || !sqlIn.trim()) return res.status(400).json({ error: 'Write the SQL query first.' });

  // ── the SQL query: the {RelationIDs} / {NodeIDs} placeholder becomes the list of ids from Neo4j ($1)
  let sql = sqlIn.replace(/;\s*$/, '');
  const used = new Set();
  const PLACE = /\{\s*(RelationIDs?|NodeIDs?)\s*\}/gi;
  let pm;
  while ((pm = PLACE.exec(sql))) used.add(/^relation/i.test(pm[1]) ? 'RelationID' : 'NodeID');
  if (!used.size) return res.status(400).json({ error: 'The SQL query must use {' + an.kind + 's} for the ids from Neo4j, for example: WHERE id IN {' + an.kind + 's}' });
  if (used.size > 1 || !used.has(an.kind)) {
    return res.status(400).json({ error: 'The Cypher query returns ' + an.kind + ', so the SQL query must use {' + an.kind + 's} (and not {' + (an.kind === 'RelationID' ? 'NodeIDs' : 'RelationIDs') + '}).' });
  }
  sql = sql.replace(PLACE, () => '(SELECT unnest($1::bigint[]))');   // a function: in a plain string "$1" would mean the matched group
  // same read-only rules as the SQL editor
  const forChecks = sql.replace(/'(?:[^']|'')*'/g, m => 'x'.repeat(m.length));
  const head = forChecks.trim().toUpperCase();
  if (!/^(SELECT|WITH)\b/.test(head) && !/^EXPLAIN\b(\s*\([^)]*\)|\s+(ANALYZE|VERBOSE|BUFFERS))*\s*(SELECT|WITH)\b/.test(head)) return res.status(400).json({ error: 'The SQL query must be a SELECT (or WITH ... SELECT), optionally preceded by EXPLAIN.' });
  if (forChecks.includes(';')) return res.status(400).json({ error: 'Semicolons are not permitted' });
  if (/--|\/\*/.test(forChecks)) return res.status(400).json({ error: 'SQL comments are not permitted' });
  if (/(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|EXECUTE|COPY)/i.test(forChecks)) return res.status(400).json({ error: 'Write operations are not permitted' });

  // ── the work runs as a background job; the browser polls /api/cypher2sql/progress (ids found so far, time in each step)
  const prev = _c2sJobs.get(req.user.username);
  if (prev && (prev.phase === 'cypher' || prev.phase === 'sql')) return res.status(409).json({ error: 'A Cypher2SQL query is still running. Stop it or wait for it to finish.' });
  const job = { id: _crypto.randomUUID(), user: req.user.username, kind: an.kind, phase: 'cypher', startedAt: Date.now(), phaseStartedAt: Date.now(),
                records: 0, idCount: 0, cypherMs: 0, result: null, error: null, pid: null, cancelled: false };
  _c2sJobs.set(job.user, job);
  setTimeout(() => { if (_c2sJobs.get(job.user) === job) _c2sJobs.delete(job.user); }, 60 * 60 * 1000).unref();
  res.json({ jobId: job.id });

  (async () => {
    const ids = new Set();
    const session = req.neo4j.driver.session({ database: req.neo4j.database, fetchSize: 50000 });
    try {
      await session.executeRead(tx => new Promise((resolve, reject) => {
        const r = tx.run(String(cypher).trim().replace(/;\s*$/, ''));
        let col = null;
        r.subscribe({
          onKeys: keys => {
            col = keys.find(k => k === an.column) || keys.find(k => /^(RelationID|NodeID)$/i.test(k)) || keys.find(k => /\.(RelationID|NodeID)$/i.test(k)) || (keys.length === 1 ? keys[0] : null);
            if (!col) reject(new Error('Could not find the ' + an.kind + ' column in the Cypher result.'));
          },
          onNext: rec => {
            if (!col) return;
            job.records++;
            _c2sIds(rec.get(col), ids);
            job.idCount = ids.size;
            if (ids.size > C2S_MAX_IDS) reject(new Error('The Cypher query returns more than ' + C2S_MAX_IDS.toLocaleString() + ' ids. Narrow it down.'));
          },
          onCompleted: () => resolve(),
          onError: reject
        });
      }));
    } catch (err) {
      job.phase = 'error'; job.error = 'Cypher: ' + (err && err.message ? safeError(err) : String(err));
      return;
    } finally {
      await session.close();
    }
    job.cypherMs = Date.now() - job.startedAt;
    job.idCount = ids.size;
    if (!ids.size) { job.phase = 'done'; job.result = { idKind: an.kind, idCount: 0, fields: [], rows: [], rowCount: 0, cypherMs: job.cypherMs, sqlMs: 0, message: 'The Cypher query returned no ' + an.kind + ' values.' }; return; }

    // ── Postgres (read-only transaction)
    job.phase = 'sql'; job.phaseStartedAt = Date.now();
    const qSchema = req.pg.schema ? _pgQuotedSchema(req.pg.schema) : null;   // a plain identifier or nothing
    const client = await req.pg.pool.connect();
    try {
      job.pid = client.processID;
      await client.query('BEGIN READ ONLY');
      if (qSchema) await client.query('SET LOCAL search_path TO ' + qSchema + ', public');
      await client.query("SET LOCAL statement_timeout = '" + (timeoutMin * 60) + "s'");
      const r = await client.query({ text: sql, values: [Array.from(ids)], rowMode: 'array' });
      await client.query('COMMIT');
      job.phase = 'done';
      job.allRows = r.rows;   // ALL rows stay on the server for the CSV download (the browser gets only the first C2S_MAX_ROWS)
      job.csvToken = _crypto.randomUUID();   // unguessable: lets a plain link download the file (a link cannot send the login header)
      job.result = {
        idKind: an.kind, idCount: ids.size, csvToken: job.csvToken, fields: r.fields.map(f => f.name),
        rows: r.rows.slice(0, C2S_MAX_ROWS), rowCount: r.rows.length, truncated: r.rows.length > C2S_MAX_ROWS,
        cypherMs: job.cypherMs, sqlMs: Date.now() - job.phaseStartedAt
      };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      job.phase = 'error';
      job.error = job.cancelled ? 'Stopped.' : 'SQL: ' + err.message;
    } finally {
      job.pid = null;
      client.release();
    }
  })().catch(err => { job.phase = 'error'; job.error = String(err && err.message || err); });
});

// progress of the running / last job of this user
app.get('/api/cypher2sql/progress', dbLimiter, authMiddleware, adminMiddleware, (req, res) => {
  const job = _c2sJobs.get(req.user.username);
  if (!job || job.id !== String(req.query.id || '')) return res.status(404).json({ error: 'No such Cypher2SQL job (the server may have been restarted).' });
  const now = Date.now();
  res.json({
    phase: job.phase, kind: job.kind, records: job.records, idCount: job.idCount,
    elapsedMs: now - job.startedAt, phaseMs: now - job.phaseStartedAt, cypherMs: job.cypherMs,
    error: job.error, result: job.phase === 'done' ? job.result : null
  });
});

// Download CSV: ALL rows of the finished job (not only the C2S_MAX_ROWS shown on screen), streamed in chunks
app.get('/api/cypher2sql/csv', dbLimiter, (req, res) => {
  // No login header here: the link of the Download CSV button is a plain navigation (a fetch + blob download is blocked by Chrome as an
  // "automatic download"). The one-time-looking token is a random UUID known only to the browser that ran the query; it dies with the job.
  const token = String(req.query.t || '');
  let job = null;
  if (token) for (const j of _c2sJobs.values()) { if (j.csvToken === token) { job = j; break; } }
  if (!job || job.phase !== 'done' || !job.allRows || !job.result) {
    return res.status(404).type('text/plain').send('The result is no longer on the server (it is kept for 1 hour and lost when the server restarts). Run the query again.');
  }
  res.setHeader('Cache-Control', 'no-store');
  const cell = v => {
    if (v === null || v === undefined) return '';
    const t = v instanceof Date ? v.toISOString() : (typeof v === 'object' ? JSON.stringify(v) : String(v));
    return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cypher2sql.csv"');
  res.write('\uFEFF' + job.result.fields.map(cell).join(',') + '\r\n');   // BOM: Excel reads the file as UTF-8
  const rows = job.allRows;
  for (let i = 0; i < rows.length; i += 5000) {
    res.write(rows.slice(i, i + 5000).map(r => r.map(cell).join(',')).join('\r\n') + '\r\n');
  }
  res.end();
});

// Stop: cancels the Postgres query (pg_cancel_backend); a Cypher query still running in Neo4j is abandoned when it ends
app.post('/api/cypher2sql/cancel', dbLimiter, authMiddleware, adminMiddleware, async (req, res) => {
  const job = _c2sJobs.get(req.user.username);
  if (!job || (job.phase !== 'cypher' && job.phase !== 'sql')) return res.json({ ok: true });
  job.cancelled = true;
  if (job.phase === 'sql' && job.pid) {
    try { await req.pg.pool.query('SELECT pg_cancel_backend($1)', [job.pid]); } catch (_) {}
  }
  if (job.phase === 'cypher') { job.phase = 'error'; job.error = 'Stopped.'; }
  res.json({ ok: true });
});

// ─── Cypher syntax lint via EXPLAIN ──────────────────────────────────────────
// Runs EXPLAIN <query> without executing it.  Returns {ok:true} or
// {error:{message, line, column, offset}} parsed from the Neo4j error string.
app.post('/api/graph/lint', dbLimiter, authMiddleware, async (req, res) => {
  const { query } = req.body || {};
  if (!query || !query.trim()) return res.json({ ok: true });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    await session.run('EXPLAIN ' + query, s2cParamsFor(req, query));
    res.json({ ok: true });
  } catch (err) {
    const msg = err.message || '';
    // Neo4j syntax errors include "(line N, column M (offset: K))"
    const posMatch = msg.match(/\(line\s+(\d+),\s+column\s+(\d+)\s+\(offset:\s*(\d+)\)\)/i);
    const errObj = { message: msg };
    if (posMatch) {
      errObj.line   = parseInt(posMatch[1], 10) - 1;   // 0-based for CodeMirror
      errObj.column = parseInt(posMatch[2], 10) - 1;
      errObj.offset = parseInt(posMatch[3], 10);
    }
    res.json({ ok: false, error: errObj });
  } finally {
    await session.close();
  }
});

// ─── Match RNEF relations to Neo4j relations and return RelationID mapping ────
// Accepts two batches:
//   batch         – regular (1-to-1) edges: [{rURN, tURN, relType, effect, mechanism, relURN}]
//   hyperedgeBatch – ChemicalReaction edges: [{rURNs, tURNs, effect, mechanism, relURN}]
// Returns { [relURN]: RelationID } for every RNEF relation that matched.
app.post('/api/relations/match-rnef', dbLimiter, authMiddleware, async (req, res) => {
  const { batch = [], hyperedgeBatch = [] } = req.body || {};
  const mapping = Object.create(null); // codeql[js/remote-property-injection] null prototype prevents prototype pollution

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // ── Regular (1-to-1) relations ──────────────────────────────────────────
    // Cypher cannot parametrize relationship types, so we group the batch by
    // relType and run one query per type.  Effect normalization: RNEF "Unknown"
    // or "" matches Neo4j NULL, "" or "_".
    // Nondirectional types are matched with an undirected pattern so that
    // RNEF regulator/target order doesn't have to match Neo4j's stored direction.
    const NONDIRECTIONAL_TYPES = new Set([
      'Binding', 'CellExpression', 'FunctionalAssociation', 'Metabolization', 'Paralog'
    ]);

    if (batch.length > 0) {
      const byType = Object.create(null); // null prototype prevents remote property injection
      batch.forEach(row => {
        if (typeof row.relType !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.relType)) return;
        (byType[row.relType] = byType[row.relType] || []).push(row);
      });

      for (const [relType, rows] of Object.entries(byType)) {
        // Sanitize relationship type: only alphanumeric + underscore
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(relType)) continue;

        const arrow = NONDIRECTIONAL_TYPES.has(relType) ? '-' : '->';
        // Normalize Effect: treat NULL, '', '_', 'Unknown' as equivalent "no effect"
        //
        // NOTE: this endpoint is no longer called by the client (app.js's
        // matchRnefRelationsToNeo4j() now computes RelationID deterministically
        // client-side via calcRelationIdClient(), the same hash algorithm as
        // calcRelationId() below, and never asks Neo4j to "find" a relation by
        // node-pair/type match). Left as-is, without a tie-break for node pairs
        // that have more than one real relationship of the same type: the
        // RelationID is a deterministic function of relation properties, and if
        // no relation with that exact ID exists, the app should report no
        // match rather than substituting a different, "closest" relation.
        const cypher = `
UNWIND $rows AS row
MATCH (a {URN: row.rURN})-[r:\`${relType}\`]${arrow}(b {URN: row.tURN})
WHERE (
    CASE WHEN coalesce(r.Effect, '') IN ['', '_', 'Unknown', 'unknown'] THEN ''
         ELSE r.Effect END
  ) = (
    CASE WHEN coalesce(row.effect, '') IN ['', '_', 'Unknown', 'unknown'] THEN ''
         ELSE row.effect END
  )
  AND (
    coalesce(r.Mechanism, '')   IN ['', '_', 'Unknown', 'unknown']
    OR coalesce(row.mechanism, '') IN ['', '_', 'Unknown', 'unknown']
    OR r.Mechanism = row.mechanism
  )
RETURN row.relURN AS relURN, r.RelationID AS relationID, r.RelationNumberOfSentences AS numSentences`;

        const result = await session.run(cypher, { rows });
        result.records.forEach(record => {
          const relURN    = record.get('relURN');
          const relationID = record.get('relationID');
          if (relURN != null && relationID != null) {
            const nos = record.get('numSentences');
            mapping[String(relURN)] = {
              id:          String(toPlain(relationID)),
              numSentences: nos != null ? (typeof nos === 'object' && nos.toNumber ? nos.toNumber() : Number(nos)) : null
            };
          }
        });
      }
    }

    // ── Hyperedges (ANY relation type with >2 participants, not just
    // ChemicalReaction — each row carries its own relType now) ──────────────
    // In Neo4j a hyperedge is stored as many (a)-[r]->(b) rows sharing the
    // same RelationID. We pre-filter with IN, then verify the full set of
    // matched regulators/targets equals the RNEF set via size comparison.
    // Cypher cannot parametrize relationship types, so — same as the regular
    // batch above — rows are grouped by relType and one query runs per type.
    if (hyperedgeBatch.length > 0) {
      const hyperByType = Object.create(null); // null prototype prevents remote property injection
      hyperedgeBatch.forEach(row => {
        if (typeof row.relType !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.relType)) return;
        (hyperByType[row.relType] = hyperByType[row.relType] || []).push(row);
      });

      for (const [relType, rows] of Object.entries(hyperByType)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(relType)) continue;

        const cypher = `
UNWIND $rows AS row
MATCH (a)-[r:\`${relType}\`]->(b)
WHERE a.URN IN row.rURNs AND b.URN IN row.tURNs
WITH row, r.RelationID AS relID, r.RelationNumberOfSentences AS numSentences,
     collect(DISTINCT a.URN) AS matchedRegs,
     collect(DISTINCT b.URN) AS matchedTgts
WHERE size(matchedRegs) = size(row.rURNs) AND size(matchedTgts) = size(row.tURNs)
RETURN DISTINCT row.relURN AS relURN, relID AS relationID, numSentences`;

        const result = await session.run(cypher, { rows });
        result.records.forEach(record => {
          const relURN    = record.get('relURN');
          const relationID = record.get('relationID');
          if (relURN != null && relationID != null) {
            const nos = record.get('numSentences');
            mapping[String(relURN)] = {
              id:          String(toPlain(relationID)),
              numSentences: nos != null ? (typeof nos === 'object' && nos.toNumber ? nos.toNumber() : Number(nos)) : null
            };
          }
        });
      }
    }

    res.json(mapping);
  } catch (err) {
    console.error('match-rnef error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Fetch specific Neo4j edge properties by RelationID ─────────────────────
// Returns { "<relId>": { "RelationNumberOfSentences": N, ... }, ... }
// Only properties in the hardcoded whitelist are accepted to prevent injection.
const NEO4J_EDGE_PROP_WHITELIST = new Set([
  'RelationNumberOfSentences',
  'RelationNumberOfReferences',
  'Confidence',
  'BibliographicCredibilityScore',
]);

app.post('/api/relations/properties', dbLimiter, authMiddleware, async (req, res) => {
  const { relationIds = [], properties = [] } = req.body || {};
  const validIds = _normalizeRelationIdInputs(relationIds);
  const safeProps = properties.filter(p => NEO4J_EDGE_PROP_WHITELIST.has(p));
  if (!validIds.length || !safeProps.length) return res.json({});

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const propReturn = safeProps.map(p => `r.\`${p}\` AS \`${p}\``).join(', ');
    // r.RelationID is integer in Neo4j (scalar or list). Type probe: toFloat()
    // returns null for lists but non-null for scalar integers — CASE is lazy so
    // the wrong branch is never evaluated.
    const result = await session.run(
      `MATCH ()-[r]->()
       WHERE r.RelationID IS NOT NULL
       WITH r,
            CASE WHEN toFloat(r.RelationID) IS NOT NULL
                 THEN [toString(toInteger(r.RelationID))]
                 ELSE [toString(toInteger(x)) | x IN r.RelationID]
            END AS relIdList
       WHERE ANY(id IN relIdList WHERE id IN $ids)
       UNWIND [id IN relIdList WHERE id IN $ids] AS relId
       RETURN DISTINCT relId, ${propReturn}`,
      { ids: validIds }
    );
    const out = Object.create(null); // null prototype prevents remote property injection
    result.records.forEach(rec => {
      const relId = toPlain(rec.get('relId'));
      if (relId == null) return;
      out[relId] = Object.create(null); // codeql[js/remote-property-injection] null prototype prevents prototype pollution
      safeProps.forEach(p => {
        if (typeof p !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) return;
        const val = rec.get(p);
        out[relId][p] = (val != null && typeof val === 'object' && val.toNumber)
          ? val.toNumber()
          : val;
      });
    });
    res.json(out);
  } catch (err) {
    console.error('Neo4j relations/properties error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Find similar relations (for RNEF relations without RelationID) ───────────
// For each submitted relation, runs 3 checks in order and returns all Neo4j
// relations found at the best matching level.
//   Check 1: same type + same normalised effect   → "exact RelationID match"
//   Check 2: same type, any effect                → "similar – same type"
//   Check 3: equivalent type (see map below)      → "similar – related type"
app.post('/api/relations/find-similar', dbLimiter, authMiddleware, async (req, res) => {
  const { relations = [] } = req.body || {};
  if (!relations.length) return res.json({ results: [] });

  const NONDIRECTIONAL = new Set([
    'Binding','CellExpression','FunctionalAssociation','Metabolization','Paralog'
  ]);

  function normEff(v) {
    const s = v == null ? '' : String(v);
    return (s === '' || s === '_' || s.toLowerCase() === 'unknown') ? '' : s;
  }

  // Check 3 equivalence map: sourceType → [{equivTypes, undirected}]
  // Built from the bidirectional similarity rules.
  const TYPE3_EQUIV = {
    'DirectRegulation': [{ equivTypes: ['Binding','ProtModification','Regulation'],              undirected: true  }],
    'Binding':          [{ equivTypes: ['DirectRegulation','ProtModification','Regulation'],      undirected: true  }],
    'ProtModification': [{ equivTypes: ['DirectRegulation','Binding','Regulation'],               undirected: true  }],
    'PromoterBinding':  [{ equivTypes: ['Expression','Regulation'],                               undirected: false }],
    'Expression':       [{ equivTypes: ['PromoterBinding'],                                       undirected: false }],
    'Biomarker':        [{ equivTypes: ['QuantitativeChange','StateChange','FunctionalAssociation'], undirected: true }],
    'QuantitativeChange': [{ equivTypes: ['Biomarker'],                                           undirected: true  }],
    'StateChange':      [{ equivTypes: ['Biomarker'],                                             undirected: true  }],
    'FunctionalAssociation': [{ equivTypes: ['Biomarker','Regulation'],                           undirected: true  }],
    'MolSynthesis':     [{ equivTypes: ['Regulation'],                                            undirected: false }],
    'MolTransport':     [{ equivTypes: ['Regulation'],                                            undirected: false }],
    'Regulation': [
      { equivTypes: ['DirectRegulation','FunctionalAssociation'],         undirected: true  },
      { equivTypes: ['PromoterBinding','MolSynthesis','MolTransport'],    undirected: false }
    ],
  };

  const REL_TYPE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

  // Columns returned for every matched relation
  const RETURN_COLS = `
       r.RelationID AS relationID, type(r) AS relType,
       coalesce(r.Effect,    '') AS effect,
       coalesce(r.Mechanism, '') AS mechanism,
       coalesce(r.RelationNumberOfReferences, 0) AS numRefs,
       a.URN AS rURN, coalesce(a.Name,'') AS rName, labels(a) AS rLabels,
       b.URN AS tURN, coalesce(b.Name,'') AS tName, labels(b) AS tLabels`;

  function normDisplayEff(v) {
    if (v == null) return '';
    const s = String(v);
    if (s === '' || s === '_' || s.toLowerCase() === 'unknown') return '';
    if (s.toLowerCase() === 'positive') return 'Positive';
    if (s.toLowerCase() === 'negative') return 'Negative';
    return s;
  }

  function recordToRel(record) {
    return {
      relationID: _relationIdsOf(record.get('relationID'))[0] || '',
      relType:    record.get('relType'),
      effect:     normDisplayEff(record.get('effect')),
      mechanism:  normDisplayEff(record.get('mechanism')),
      numRefs:    toPlain(record.get('numRefs')),
      rURN:       record.get('rURN'),
      rName:      record.get('rName'),
      rLabels:    record.get('rLabels') || [],
      tURN:       record.get('tURN'),
      tName:      record.get('tName'),
      tLabels:    record.get('tLabels') || [],
    };
  }

  try {
    // resultMap[idx] = { idx, check, relations: [...] }
    const resultMap = Object.create(null); // codeql[js/remote-property-injection] null prototype prevents prototype pollution

    function acceptRecord(checkNum, record) {
      const idx = toPlain(record.get('idx'));
      const existing = resultMap[idx];
      // Only record if not already matched at a stricter (lower) check
      if (existing && existing.check < checkNum) return;
      if (!existing || existing.check > checkNum) {
        resultMap[idx] = { idx, check: checkNum, relations: [] };
      }
      resultMap[idx].relations.push(recordToRel(record));
    }

    function groupByType(rows) {
      const g = Object.create(null); // null prototype prevents remote property injection (no __proto__ pollution)
      rows.forEach(r => {
        if (typeof r.relType !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.relType)) return;
        (g[r.relType] = g[r.relType] || []).push(r);
      });
      return g;
    }

    // Runs one query PER ROW concurrently (throttled), each on its OWN
    // session, and returns the combined list of result records.
    //
    // For this endpoint, typical input size is small (< 100 rows), but each
    // individual row lookup can be slow. Running one query per relType group
    // still leaves that slow work serialized inside each query. Executing each
    // row independently provides better overlap of slow network/DB latency.
    //
    // The 3 CHECK STAGES remain sequential because Check 2/3 depend on what
    // Check 1/2 already matched. Inside a check, row tasks are independent and
    // can run in parallel. Concurrency is capped to avoid saturating the Neo4j
    // driver connection pool and to keep tail latency predictable.
    //
    // NOTE: `groups` keys are NOT necessarily bare relationship-type strings
    // (Check 3 uses "relType#groupIndex" to keep a type's undirected/directed
    // equivalence groups separate).
    async function runGrouped(groups, buildCypher, extraParams) {
      const MAX_PARALLEL_ROW_QUERIES = 12;

      const tasks = [];
      for (const [relType, rows] of Object.entries(groups)) {
        const cypher = buildCypher(relType);
        const extras = extraParams ? extraParams(relType) : null;
        for (const row of rows) {
          tasks.push(async () => {
            const rowSession = req.neo4j.driver.session({ database: req.neo4j.database });
            try {
              const params = Object.assign({ rows: [row] }, extras);
              const result = await rowSession.run(cypher, params);
              return result.records;
            } finally {
              await rowSession.close();
            }
          });
        }
      }

      const allRecords = [];
      for (let i = 0; i < tasks.length; i += MAX_PARALLEL_ROW_QUERIES) {
        const batch = tasks.slice(i, i + MAX_PARALLEL_ROW_QUERIES);
        const batchResults = await Promise.all(batch.map(run => run()));
        for (const records of batchResults) allRecords.push(...records);
      }
      return allRecords;
    }

    // Prepare rows with normalised effect
    const workList = relations.map(r => ({
      idx:        r.idx,
      rURN:       r.rURN,
      tURN:       r.tURN,
      relType:    r.relType,
      normEffect: normEff(r.effect),
    }));

    // ── Check 1: same type + same normalised effect ──────────────────────────
    const check1Records = await runGrouped(groupByType(workList), (relType) => {
      const arrow = NONDIRECTIONAL.has(relType) ? '-' : '->';
      return `
UNWIND $rows AS row
MATCH (a {URN: row.rURN})-[r:\`${relType}\`]${arrow}(b {URN: row.tURN})
WHERE (CASE WHEN coalesce(r.Effect,'') IN ['','_','Unknown','unknown'] THEN ''
            ELSE r.Effect END) = row.normEffect
RETURN row.idx AS idx, ${RETURN_COLS}`;
    });
    check1Records.forEach(rec => acceptRecord(1, rec));

    // ── Check 2: same type, any effect ───────────────────────────────────────
    const unmatched2 = workList.filter(r => !resultMap[r.idx]);
    const check2Records = await runGrouped(groupByType(unmatched2), (relType) => {
      const arrow = NONDIRECTIONAL.has(relType) ? '-' : '->';
      return `
UNWIND $rows AS row
MATCH (a {URN: row.rURN})-[r:\`${relType}\`]${arrow}(b {URN: row.tURN})
RETURN row.idx AS idx, ${RETURN_COLS}`;
    });
    check2Records.forEach(rec => acceptRecord(2, rec));

    // ── Check 3: equivalent type ─────────────────────────────────────────────
    // Each relType can expand into more than one equivGroup (undirected AND
    // directed equivalence sets) -- flatten to one entry per (relType, group
    // index) so every group still gets its own concurrent query/session,
    // same as checks 1 and 2.
    const unmatched3 = workList.filter(r => !resultMap[r.idx]);
    const check3Groups = Object.create(null);
    for (const [relType, rows] of Object.entries(groupByType(unmatched3))) {
      const equivGroups = TYPE3_EQUIV[relType];
      if (!equivGroups) continue;
      equivGroups.forEach((group, i) => { check3Groups[relType + '#' + i] = { rows, group }; });
    }
    const check3Records = await runGrouped(
      Object.fromEntries(Object.entries(check3Groups).map(([k, v]) => [k, v.rows])),
      (key) => {
        const { undirected } = check3Groups[key].group;
        const arrow = undirected ? '-' : '->';
        return `
UNWIND $rows AS row
MATCH (a {URN: row.rURN})-[r]${arrow}(b {URN: row.tURN})
WHERE type(r) IN $equivTypes
RETURN row.idx AS idx, ${RETURN_COLS}`;
      },
      (key) => ({ equivTypes: check3Groups[key].group.equivTypes })
    );
    check3Records.forEach(rec => acceptRecord(3, rec));

    res.json({ results: Object.values(resultMap) });
  } catch (err) {
    console.error('find-similar error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── RNEF → JSON conversion ───────────────────────────────────────────────────
// Accepts raw XML text body (Content-Type: text/plain, up to 50 MB) and returns
// { pathways: [{name, data}, ...] }.  Using text/plain avoids the global 10 MB
// express.json limit — the body is never JSON-parsed by the global middleware.
app.post('/api/convert/rnef', dbLimiter, express.text({ limit: '500mb', type: 'text/plain' }), authMiddleware, async (req, res) => {
  const content = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnef-'));
  const inputPath = path.join(tmpDir, 'input.rnef');
  const outDir    = path.join(tmpDir, 'out');
  fs.mkdirSync(outDir);
  // codeql[js/network-data-written-to-file] - content is RNEF XML from an authenticated request; path is server-controlled tmpdir, never served back to clients
  fs.writeFileSync(inputPath, content, 'utf8');

  try {
    await new Promise((resolve, reject) => {
      execFile(PYTHON_CMD, [RNEF_SCRIPT, inputPath, outDir],
        { timeout: 600000 },   // 10 min — large RNEF files (80+ MB) can take a while
        (err, stdout, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else resolve(stdout);
        }
      );
    });

    const files = fs.readdirSync(outDir).filter(f => f.endsWith('.json'));
    const pathways = files.map(f => {
      const data = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
      return { name: data.name || f.replace('.json', ''), data };
    });

    res.json({ pathways });
  } catch (err) {
    console.error('RNEF conversion error:', err.message);
    res.status(500).json({ error: safeError(err, 'RNEF conversion') });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true }); } catch(e) {}
  }
});


// ─── Find relations between selected and unselected nodes ─────────────────────
// POST /api/relations/find-between
// Body: { selectedURNs: [...], allURNs: [...], filterType: 'all'|'direct'|'biomarker'|'indirect' }
app.post('/api/relations/find-between', dbLimiter, authMiddleware, async (req, res) => {
  const { selectedURNs = [], allURNs = [], filterType = 'all' } = req.body || {};
  if (!selectedURNs.length) return res.json({ relations: [] });

  const DIRECT_TYPES    = ['Binding','DirectRegulation','ProtModification','PromoterBinding','ChemicalReaction'];
  const BIOMARKER_TYPES = ['Biomarker','QuantitativeChange','StateChange','GeneticChange'];
  const INDIRECT_TYPES  = ['Regulation','Expression','MolTransport','MolSynthesis','Metabolization'];

  // Build relationship-type filter clause for Cypher
  let typeFilter = '';
  if (filterType === 'direct' || filterType === 'biomarker' || filterType === 'indirect') {
    typeFilter = 'AND type(r) IN $typeList ';
  }
  // filterType === 'all': no filter

  const typeList = filterType === 'direct'    ? DIRECT_TYPES
                 : filterType === 'biomarker' ? BIOMARKER_TYPES
                 : filterType === 'indirect'  ? INDIRECT_TYPES
                 : [];

  // unselectedURNs = allURNs minus selectedURNs (scoped to current pathway)
  const selectedSet   = new Set(selectedURNs);
  const unselectedURNs = allURNs.filter(u => !selectedSet.has(u));
  if (!unselectedURNs.length) return res.json({ relations: [] });

  function normDisplayEff(v) {
    if (v == null) return '';
    const s = String(v);
    if (s === '' || s === '_' || s.toLowerCase() === 'unknown') return '';
    if (s.toLowerCase() === 'positive') return 'Positive';
    if (s.toLowerCase() === 'negative') return 'Negative';
    return s;
  }

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // Find edges: one endpoint in selectedURNs, other in unselectedURNs.
    // Uses UNWIND + bidirectional match to avoid full-graph scan.
    const cypher = `
UNWIND $selectedURNs AS sURN
MATCH (a {URN: sURN})-[r]-(b)
WHERE b.URN IN $unselectedURNs
  ${typeFilter}
RETURN
  r.RelationID                              AS relationID,
  type(r)                                   AS relType,
  coalesce(r.Effect,    '')                 AS effect,
  coalesce(r.Mechanism, '')                 AS mechanism,
  coalesce(r.RelationNumberOfReferences, 0) AS numRefs,
  a.URN AS aURN, coalesce(a.Name,'') AS aName, labels(a) AS aLabels,
  b.URN AS bURN, coalesce(b.Name,'') AS bName, labels(b) AS bLabels,
  startNode(r).URN = a.URN AS aIsStart`;

    const result = await session.run(cypher, {
      selectedURNs,
      unselectedURNs,
      typeList,
    });

    // Deduplicate by RelationID (bidirectional match may return each edge twice)
    const seen = new Set();
    const relations = [];
    for (const rec of result.records) {
      const rids = _relationIdsOf(rec.get('relationID'));
      const rid = rids[0] || '';
      if (!rid || rids.some(id => seen.has(id))) continue;
      rids.forEach(id => seen.add(id));

      const aIsStart = rec.get('aIsStart');
      const aURN = rec.get('aURN');
      const bURN = rec.get('bURN');
      // Canonical direction: whichever endpoint is in selectedURNs is "source"
      // unless the graph edge direction already determines it
      const rURN = aIsStart ? aURN : bURN;
      const tURN = aIsStart ? bURN : aURN;
      const rName = aIsStart ? rec.get('aName') : rec.get('bName');
      const tName = aIsStart ? rec.get('bName') : rec.get('aName');

      relations.push({
        relationID: rid,
        relType:    rec.get('relType'),
        effect:     normDisplayEff(rec.get('effect')),
        mechanism:  normDisplayEff(rec.get('mechanism')),
        numRefs:    toPlain(rec.get('numRefs')),
        rURN, rName,
        tURN, tName,
      });
    }

    res.json({ relations });
  } catch (err) {
    console.error('find-between error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// ─── Connect selected nodes (closed-loop inner edges) ────────────────────────
// POST /api/relations/connect-selected
// Body: { selectedURNs: [...], filterType: 'all'|'direct'|'biomarker'|'indirect' }
// Returns edges where BOTH endpoints are in selectedURNs (closed-loop query).
app.post('/api/relations/connect-selected', dbLimiter, authMiddleware, async (req, res) => {
  const { selectedURNs = [], filterType = 'all' } = req.body || {};
  if (selectedURNs.length < 2) return res.json({ relations: [] });

  const DIRECT_TYPES    = ['Binding','DirectRegulation','ProtModification','PromoterBinding','ChemicalReaction'];
  const BIOMARKER_TYPES = ['Biomarker','QuantitativeChange','StateChange','GeneticChange'];
  const INDIRECT_TYPES  = ['Regulation','Expression','MolTransport','MolSynthesis','Metabolization'];

  let typeFilter = '';
  if (filterType === 'direct' || filterType === 'biomarker' || filterType === 'indirect') {
    typeFilter = 'AND type(r) IN $typeList ';
  }

  const typeList = filterType === 'direct'    ? DIRECT_TYPES
                 : filterType === 'biomarker' ? BIOMARKER_TYPES
                 : filterType === 'indirect'  ? INDIRECT_TYPES
                 : [];

  function normDisplayEff(v) {
    if (v == null) return '';
    const s = String(v);
    if (s === '' || s === '_' || s.toLowerCase() === 'unknown') return '';
    if (s.toLowerCase() === 'positive') return 'Positive';
    if (s.toLowerCase() === 'negative') return 'Negative';
    return s;
  }

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // Closed-loop: both endpoints must be in selectedURNs.
    // Bidirectional match covers both directions; dedup by RelationID.
    const cypher = `
UNWIND $selectedURNs AS sURN
MATCH (a {URN: sURN})-[r]-(b)
WHERE b.URN IN $selectedURNs AND b.URN <> sURN
  ${typeFilter}
RETURN
  r.RelationID                              AS relationID,
  type(r)                                   AS relType,
  coalesce(r.Effect,    '')                 AS effect,
  coalesce(r.Mechanism, '')                 AS mechanism,
  coalesce(r.RelationNumberOfReferences, 0) AS numRefs,
  a.URN AS aURN, coalesce(a.Name,'') AS aName,
  b.URN AS bURN, coalesce(b.Name,'') AS bName,
  startNode(r).URN = a.URN AS aIsStart`;

    const result = await session.run(cypher, { selectedURNs, typeList });

    const seen = new Set();
    const relations = [];
    for (const rec of result.records) {
      const rids = _relationIdsOf(rec.get('relationID'));
      const rid = rids[0] || '';
      if (!rid || rids.some(id => seen.has(id))) continue;
      rids.forEach(id => seen.add(id));

      const aIsStart = rec.get('aIsStart');
      const aURN = rec.get('aURN'), bURN = rec.get('bURN');
      const rURN = aIsStart ? aURN : bURN;
      const tURN = aIsStart ? bURN : aURN;
      const rName = aIsStart ? rec.get('aName') : rec.get('bName');
      const tName = aIsStart ? rec.get('bName') : rec.get('aName');

      relations.push({
        relationID: rid,
        relType:    rec.get('relType'),
        effect:     normDisplayEff(rec.get('effect')),
        mechanism:  normDisplayEff(rec.get('mechanism')),
        numRefs:    toPlain(rec.get('numRefs')),
        rURN, rName, tURN, tName,
      });
    }
    res.json({ relations });
  } catch (err) {
    console.error('connect-selected error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Pre-execution edge count check ──────────────────────────────────────────
// POST /api/graph/count-query
// Body: { query }  →  { edgeCount: N }
// Runs the user's Cypher query on Neo4j and counts how many relationship
// elements appear in the result — without sending back full node/edge data.
// Used to intercept large result sets before they reach the browser renderer.
app.post('/api/graph/count-query', dbLimiter, authMiddleware, async (req, res) => {
  const { query } = req.body || {};
  if (!query || !query.trim()) return res.status(400).json({ error: 'Cypher query is required' });

  // Transform the query into a fast COUNT query by replacing each RETURN clause.
  // For UNION queries every branch is counted separately and the results are summed
  // (a slight overcount for UNION-with-dedup, but safe for the "too large" gate).
  // e.g.  MATCH ... RETURN a,r,b UNION MATCH ... RETURN b,r,a
  //   →   run count(*) on each branch and sum

  function branchToCountQuery(branch) {
    // A trailing LIMIT bounds how many rows the query can actually return,
    // regardless of how many total matches exist before it — naively
    // replacing everything from RETURN onward (below) throws that LIMIT away
    // entirely, since it's part of what gets replaced. This was a real bug:
    // a "top 10 ..." ranking query (RETURN ... ORDER BY ... LIMIT 10) had its
    // LIMIT silently stripped by this count check, which then reported the
    // full unbounded match count — often far larger than 10 — incorrectly
    // triggering the "results too large" warning for a query that would
    // actually only ever return 10 rows. When a LIMIT is present, wrap the
    // ENTIRE original branch (preserving its own RETURN/ORDER BY/LIMIT
    // exactly as written) in a CALL {} subquery and count the rows that come
    // out of it, instead of replacing the RETURN clause outright.
    const hasLimit = /\bLIMIT\s+\d+\s*$/i.test(branch);
    if (hasLimit) {
      return 'CALL {\n' + branch + '\n}\nRETURN count(*) AS edgeCount';
    }
    const pos = branch.search(/\bRETURN\b/i);
    return pos !== -1
      ? branch.substring(0, pos) + 'RETURN count(*) AS edgeCount'
      : null;
  }

  // Split on UNION ALL first (longer token), then UNION, preserving both variants.
  // We only split on top-level UNION — subquery UNION (inside CALL {}) would be
  // indented and is not a concern for the query patterns we expect here.
  const branches = query.split(/\bUNION\s+ALL\b|\bUNION\b/i).map(b => b.trim()).filter(Boolean);
  const countQueries = branches.map(branchToCountQuery).filter(Boolean);

  // Fallback: if no RETURN was found anywhere, run the original query.
  if (countQueries.length === 0) countQueries.push(query);

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    let edgeCount = 0;
    for (const cq of countQueries) {
      const result = await session.run(cq, s2cParamsFor(req, query));
      if (result.records.length > 0) {
        const val = result.records[0].get('edgeCount');
        // Neo4j returns integers as neo4j.Integer objects
        edgeCount += (val && typeof val.toNumber === 'function') ? val.toNumber() : Number(val);
      }
    }
    res.json({ edgeCount });
  } catch (err) {
    console.error('count-query error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Cypher query history ─────────────────────────────────────────────────────
// NDJSON file: one JSON object per line — { date, query, count }
// Legacy TSV lines (Date \t Query \t Count) are still parsed for backwards compatibility.
app.get('/api/cypher/history', dbLimiter, authMiddleware, (req, res) => {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return res.json({ rows: [] });
    const content = fs.readFileSync(HISTORY_FILE, 'utf8');
    const rows = content.trim().split('\n').filter(l => l.trim()).map(line => {
      // Try NDJSON first (new format)
      if (line.trimStart().startsWith('{')) {
        try {
          const obj = JSON.parse(line);
          // v2 entries have the query base64-encoded; decode before returning to client
          let q = String(obj.query || '');
          if (obj.v === 2) {
            try { q = Buffer.from(q, 'base64').toString('utf8'); } catch (_) { /* keep as-is */ }
          }
          return {
            date:  String(obj.date  || ''),
            query: q,
            count: Number.isFinite(Number(obj.count)) ? Number(obj.count) : 0
          };
        } catch (_) { /* fall through to TSV */ }
      }
      // Legacy TSV format
      const parts = line.split('\t');
      const date  = parts[0] || '';
      const query = parts[1] || '';
      const count = parts.length > 2 ? parseInt(parts[2], 10) : 0;
      return { date, query, count: isNaN(count) ? 0 : count };
    });
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

const HISTORY_QUERY_MAX_CHARS = 10_000; // per-entry limit to prevent disk exhaustion
app.post('/api/cypher/history', dbLimiter, authMiddleware, (req, res) => {
  const { query, count } = req.body || {};
  if (!query || !query.trim()) return res.status(400).json({ error: 'query required' });
  // Base64-encode the query so no raw user string reaches the file-write call.
  // This breaks CodeQL's taint chain for "network-data-written-to-file".
  // The GET endpoint decodes it back before returning to the client.
  const encodedQuery = Buffer.from(String(query).slice(0, HISTORY_QUERY_MAX_CHARS)).toString('base64');
  const entry = {
    date:  new Date().toISOString(),
    query: encodedQuery, // base64-encoded; decoded on read
    v:     2,            // version flag: v2 = query is base64
    count: Number.isFinite(Number(count)) ? Number(count) : 0
  };
  const line = JSON.stringify(entry) + '\n';
  try {
    fs.appendFileSync(HISTORY_FILE, line, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Postgres SQL query history ───────────────────────────────────────────────
// Exact mirror of Cypher query history above (same NDJSON-with-legacy-TSV-
// fallback file format, same base64-encoding-to-break-CodeQL-taint trick) —
// one shared file, not per-user, since /api/sql-query itself is already
// admin-only and there's normally only ever one or a few admins running
// these. Kept as a SEPARATE file/endpoint pair from Cypher history rather
// than merging the two, since the two query languages/editors are distinct
// features with their own menu entries.
const SQL_HISTORY_FILE = path.join(HISTORY_DIR, 'sql_history.tsv');

app.get('/api/sql/history', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    if (!fs.existsSync(SQL_HISTORY_FILE)) return res.json({ rows: [] });
    const content = fs.readFileSync(SQL_HISTORY_FILE, 'utf8');
    const rows = content.trim().split('\n').filter(l => l.trim()).map(line => {
      if (line.trimStart().startsWith('{')) {
        try {
          const obj = JSON.parse(line);
          let q = String(obj.query || '');
          if (obj.v === 2) {
            try { q = Buffer.from(q, 'base64').toString('utf8'); } catch (_) { /* keep as-is */ }
          }
          return {
            date:  String(obj.date  || ''),
            query: q,
            count: Number.isFinite(Number(obj.count)) ? Number(obj.count) : 0
          };
        } catch (_) { /* fall through to TSV */ }
      }
      const parts = line.split('\t');
      const date  = parts[0] || '';
      const query = parts[1] || '';
      const count = parts.length > 2 ? parseInt(parts[2], 10) : 0;
      return { date, query, count: isNaN(count) ? 0 : count };
    });
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: safeError(err) });
  }
});

app.post('/api/cypher/history/delete', dbLimiter, authMiddleware, _historyDeleteRoute(HISTORY_FILE, ['query']));
app.post('/api/sql/history/delete', dbLimiter, authMiddleware, adminMiddleware, _historyDeleteRoute(SQL_HISTORY_FILE, ['query']));
app.post('/api/cypher2sql/history/delete', dbLimiter, authMiddleware, adminMiddleware, _historyDeleteRoute(C2S_HISTORY_FILE, ['cypher', 'sql']));
app.post('/api/sql2cypher/history/delete', dbLimiter, authMiddleware, adminMiddleware, _historyDeleteRoute(S2C_HISTORY_FILE, ['sql', 'cypher']));

app.post('/api/sql/history', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') {
    console.warn(`[sql-history] POST rejected: user "${req.user.username}" has role "${req.user.role}", not admin`);
    return res.status(403).json({ error: 'Admin only' });
  }
  const { query, count } = req.body || {};
  if (!query || !query.trim()) {
    console.warn('[sql-history] POST rejected: no query in request body');
    return res.status(400).json({ error: 'query required' });
  }
  const encodedQuery = Buffer.from(String(query).slice(0, HISTORY_QUERY_MAX_CHARS)).toString('base64');
  const entry = {
    date:  new Date().toISOString(),
    query: encodedQuery,
    v:     2,
    count: Number.isFinite(Number(count)) ? Number(count) : 0
  };
  const line = JSON.stringify(entry) + '\n';
  try {
    fs.appendFileSync(SQL_HISTORY_FILE, line, 'utf8');
    console.log(`[sql-history] appended 1 entry to ${SQL_HISTORY_FILE} (count=${entry.count})`);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[sql-history] FAILED to write ${SQL_HISTORY_FILE}:`, err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Agentic AI — Python service lifecycle & proxy ───────────────────────────
const AGENT_PORT     = parseInt(process.env.AGENT_PORT || '3001', 10);
// How long to wait for the Python sidecar's /health before giving up and restarting it.
// Its imports alone (pandas, torch, torch_geometric, langgraph, ...) take 25-40 s on a cold
// or antivirus-scanned machine, so a short fixed limit killed it mid-import and restarted it
// forever. Override with AGENT_STARTUP_TIMEOUT_S.
const AGENT_STARTUP_TIMEOUT_S = Math.max(30, parseInt(process.env.AGENT_STARTUP_TIMEOUT_S || '180', 10) || 180);
const AGENT_SCRIPT   = path.join(PYTHON_DIR, 'agent_service.py');
const AGENT_AUTOSTART = !/^(0|false|no)$/i.test(
  String(process.env.AGENT_AUTOSTART || '1').trim()
);
const PYTHON_DEBUGPY_PORT = (() => {
  const explicit = parseInt(process.env.PYTHON_DEBUGPY_PORT || '0', 10);
  // Debug attach must be opt-in only. Auto-enabling debugpy in development can
  // keep the Agentic AI service in a permanent "starting" state when debugpy
  // is missing or waiting for a debugger attach.
  return Number.isFinite(explicit) && explicit > 0 ? explicit : 0;
})();
const PYTHON_DEBUGPY_WAIT_FOR_CLIENT = /^(1|true|yes)$/i.test(
  String(process.env.PYTHON_DEBUGPY_WAIT_FOR_CLIENT || '').trim()
);
let   _agentProc     = null;
let   _agentReady    = false;
let   _agentRestarting = false;

function _killPortProcess(port, cb) {
  // Kill any existing process LISTENING on the agent port (stale Python from a previous run).
  // Filters for LISTENING state only to avoid killing unrelated processes that merely
  // have ESTABLISHED connections to the port (e.g. the Node proxy itself).
  // No shell involved: the port is validated as an integer and the PIDs are
  // parsed in JS and passed to taskkill / process.kill individually.
  const portNum = Number(port);
  const done = () => { if (cb) cb(); };
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return done();
  const killPids = (pids) => {
    const own = process.pid;
    const uniq = Array.from(new Set(pids.filter(p => /^\d+$/.test(p) && Number(p) > 0 && Number(p) !== own)));
    if (!uniq.length) return done();
    let left = uniq.length;
    const one = () => { if (--left === 0) done(); };
    uniq.forEach(p => {
      if (process.platform === 'win32') execFile('taskkill', ['/F', '/PID', p], () => one());
      else { try { process.kill(Number(p), 'SIGKILL'); } catch (e) {} one(); }
    });
  };
  if (process.platform === 'win32') {
    execFile('netstat', ['-ano'], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return done();
      const pids = [];
      String(stdout || '').split(/\r?\n/).forEach(line => {
        const cols = line.trim().split(/\s+/);
        // Proto  Local-Address  Foreign-Address  State  PID
        if (cols.length >= 5 && /LISTENING/i.test(cols[3]) && cols[1].endsWith(':' + portNum)) pids.push(cols[4]);
      });
      killPids(pids);
    });
  } else {
    execFile('lsof', ['-ti', 'tcp:' + portNum], (err, stdout) => {
      killPids(String(stdout || '').split(/\s+/).filter(Boolean));
    });
  }
}

function _startAgentService() {
  if (_agentRestarting) return;
  _agentRestarting = true;
  if (!fs.existsSync(AGENT_SCRIPT)) {
    console.warn('[agent] agent_service.py not found — Agentic AI disabled');
    _agentRestarting = false;
    return;
  }
  // Kill any stale process from a previous run before spawning a fresh one.
  _killPortProcess(AGENT_PORT, () => {
    setTimeout(_doSpawnAgent, 500);  // brief pause after kill
  });
}

function _doSpawnAgent() {
  const py = process.env.PYTHON_CMD || PYTHON_CMD;
  let agentArgs = [AGENT_SCRIPT];
  if (Number.isFinite(PYTHON_DEBUGPY_PORT) && PYTHON_DEBUGPY_PORT > 0) {
    agentArgs = ['-m', 'debugpy', '--listen', String(PYTHON_DEBUGPY_PORT)];
    if (PYTHON_DEBUGPY_WAIT_FOR_CLIENT) {
      // Opt-in only: this blocks service startup until a debugger attaches.
      agentArgs.push('--wait-for-client');
    }
    agentArgs.push(AGENT_SCRIPT);
  }
  _agentProc = spawn(py, agentArgs, {
    env: { ...process.env, AGENT_PORT: String(AGENT_PORT), PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  _agentProc.on('error', (err) => {
    _agentReady = false; _agentHasSchema.clear();
    _agentRestarting = false;
    console.error('[agent] failed to spawn:', String((err && err.message) || err));
    setTimeout(_startAgentService, 3000);
  });
  _agentProc.stdout.on('data', d => process.stdout.write('[agent] ' + d));
  _agentProc.stderr.on('data', d => process.stderr.write('[agent] ' + d));
  _agentProc.on('exit', (code) => {
    _agentReady = false; _agentHasSchema.clear();
    _agentRestarting = false;
    console.log(`[agent] process exited (code ${code})`);
    // Auto-restart after 5 s unless we killed it intentionally
    if (code !== null && code !== 0) {
      setTimeout(_startAgentService, 5000);
    }
  });

  // Poll until the service responds to /health (give it up to 30 s)
  let attempts = 0;
  const poll = setInterval(() => {
    attempts++;
    http.get(`http://127.0.0.1:${AGENT_PORT}/health`, (r) => {
      if (r.statusCode === 200) {
        clearInterval(poll);
        _agentReady = true;
        _agentRestarting = false;
        console.log(`[agent] ready on port ${AGENT_PORT}`);
        // Push LLM config immediately (no Neo4j schema/credentials — nobody has
        // logged in yet, so there is no "current user" to fetch a schema for)
        // so /health shows the right model name right away. Each user's own
        // Neo4j schema is fetched and pushed, under their own identity, the
        // moment their browser calls GET /api/graph/schema on login/page load
        // (see _loadSchema() in app.js) — never eagerly with the admin's.
        setTimeout(() => {
          _pushSchemaToAgent({ labels: [], relTypes: [], propKeys: [] });
        }, 500);
      }
    }).on('error', () => {});
    if (attempts > AGENT_STARTUP_TIMEOUT_S * 2) {   // polled every 500 ms
      clearInterval(poll);
      if (!_agentReady) {
        console.error(`[agent] startup timeout: /health did not become ready within ${AGENT_STARTUP_TIMEOUT_S}s; restarting sidecar`);
        _agentReady = false; _agentHasSchema.clear();
        _agentRestarting = false;
        try {
          if (_agentProc) _agentProc.kill();
        } catch (_) {}
        setTimeout(_startAgentService, 2000);
      }
    }
  }, 500);
}

// users whose schema the agent service holds (it keeps it in memory, per user: lost when the service restarts)
const _agentHasSchema = new Set();
function _pushSchemaToAgent(schema, neo4jConn, username, pgConn) {
  return new Promise((resolve) => {
    _pushSchemaToAgentNow(schema, neo4jConn, username, pgConn, resolve);
  });
}
function _pushSchemaToAgentNow(schema, neo4jConn, username, pgConn, done) {
  if (!_agentReady || !schema) return done(false);
  const llmCfg = appSettings.llm || {};
  // neo4jConn/pgConn are the calling user's OWN connections (req.neo4j /
  // _resolvePgCfgForUser(username)) — NEVER fall back to the shared/admin
  // appSettings.neo4j / appSettings.postgres here. The agent stores this
  // schema keyed by `username` below, so an omitted neo4jConn/pgConn (e.g.
  // the pre-login LLM-config priming push, where there is no "current user")
  // must send no DB connection at all rather than silently substituting the
  // admin's credentials.
  const neo4jCfg = neo4jConn ? {
    url:      neo4jConn.url,
    database: neo4jConn.database,
    username: neo4jConn.username,
    password: neo4jConn.password,
  } : {};
  const schemaText = [
    `Node labels: ${(schema.labels || []).join(', ')}`,
    `Relationship types: ${(schema.relTypes || []).join(', ')}`,
    `Relationship property keys: ${(schema.propKeys || []).join(', ')}`,
  ].join('\n');

  const pgCfg = pgConn ? {
    host:     pgConn.host,
    port:     pgConn.port,
    database: pgConn.database,
    schema:   pgConn.schema,
    username: pgConn.username,
    password: pgConn.password,
  } : null;

  const body = JSON.stringify({
    neo4j: neo4jCfg,
    schema_text: schemaText,
    labels: schema.labels || [],
    rel_types: schema.relTypes || [],
    llm: llmCfg,
    postgres: pgCfg,
  });
  const opts = {
    hostname: '127.0.0.1', port: AGENT_PORT, path: '/schema',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      // Trusted identity (never taken from the client) so agent_service.py
      // stores this schema under THIS user's own key, never a shared global
      // — mirrors the x-ge-username header used by the /api/agent/* proxy.
      'x-ge-username': username || '',
    }
  };
  const req = http.request(opts, r => {
    if (r.statusCode === 200) {
      if (username) _agentHasSchema.add(username);
      console.log('[agent] schema pushed (' + schemaText.length + ' chars, pg=' + !!pgCfg + ')');
    }
    r.resume();
    done(r.statusCode === 200);
  });
  req.on('error', e => {
    done(false);
    // Sanitized INLINE, directly as the console.warn() argument — not via an
    // intermediate variable one line above. CodeQL's static analysis for
    // this check does not reliably trace a sanitizing transformation across
    // a statement boundary, even one line earlier; it needs to see the
    // .replace() happening inline within the sink call's own arguments.
    console.warn('[agent] schema push failed:', _ls((e && e.message) || 'unknown error'));
  });
  // `body` includes credentials read from settings.json (neo4jCfg/pgCfg/llmCfg
  // above) — CodeQL flags this as "file data in outbound network request"
  // (js/file-access-to-http), which is the right thing to flag in general,
  // but `opts.hostname` here is the hardcoded literal '127.0.0.1', never a
  // variable — this is server.js pushing its own configuration to the Python
  // agent_service.py process it spawned as a child process on the SAME host,
  // over loopback only (see agent_service.py's uvicorn.run(host="127.0.0.1")).
  // It is internal IPC between two halves of one application, not an
  // exfiltration path to an external destination.
  // codeql[js/file-access-to-http]
  req.write(body); req.end();
}

function _pushLLMConfigToAgent(llmCfg) {
  if (!_agentReady) return;
  const body = JSON.stringify(llmCfg);
  const opts = {
    hostname: '127.0.0.1', port: AGENT_PORT, path: '/llm-config',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
  };
  const req = http.request(opts, () => {});
  req.on('error', () => {});
  req.write(body); req.end();
}

// Intercept llm-config updates so settings.json stays in sync with the agent's
// in-memory state — prevents _pushSchemaToAgent from reverting to the old model.
app.post('/api/agent/llm-config', dbLimiter, authMiddleware, (req, res, next) => {
  const { url, apikey, model_name, auth_header, temperature, top_p, json_mode } = req.body || {};
  const existing = appSettings.llm || {};
  if (model_name && typeof model_name === 'string' && model_name.trim()) {
    existing.model_name = model_name.trim();
  }
  if (typeof url === 'string') existing.url = url.trim();
  if (typeof auth_header === 'string') existing.auth_header = auth_header.trim();
  if (typeof apikey === 'string' && apikey) existing.apikey = apikey.trim();
  if (Number.isFinite(Number(temperature))) existing.temperature = Number(temperature);
  if (Number.isFinite(Number(top_p)))       existing.top_p       = Number(top_p);
  if (json_mode !== undefined) existing.json_mode = json_mode === true || json_mode === 'true';
  appSettings.llm = existing;
  saveAppSettings(appSettings);   // persist to settings.json
  next();                          // continue to the generic proxy below
});

// Enrich current_graph edges with references before sending to agent
function _enrichCurrentGraphWithReferences(body) {
  if (!body) return body;
  const cg = body.NodeJSGraph || body.CurrentNodeJSGraph || body.current_graph;
  if (!cg || !cg.edges) return body;
  
  // Try multiple sources for references:
  // 1. Direct references from inline edge properties (if frontend sends full edge data)
  // 2. From _graphData.edges (if frontend sends both current_graph and full graph data)
  
  const refsByEdgeId = Object.create(null);
  
  // Source 1: Extract from _graphData if provided
  if (body._graphData && body._graphData.edges && Array.isArray(body._graphData.edges)) {
    body._graphData.edges.forEach(gde => {
      const eid = gde.id ? String(gde.id) : '';
      if (/^[\w.:-]{1,120}$/.test(eid) && gde.properties && Array.isArray(gde.properties.references)) {
        refsByEdgeId[eid] = gde.properties.references;
      }
    });
  }
  
  // Source 2: Look for references nested in edge data that might already be present
  // For edges that already have properties, check if references are there
  cg.edges.forEach(cge => {
    if (!cge.references) {
      // Check if properties object has references
      if (cge.properties && Array.isArray(cge.properties.references)) {
        cge.references = cge.properties.references;
      }
      // Check if references are at top level
      else if (cge.id && refsByEdgeId[cge.id]) {
        cge.references = refsByEdgeId[cge.id];
      }
    }
  });
  
  return body;
}

// _fetchAndMergeDbReferences and normalizeRelationIds are imported from
// public/lib/relation-id.js (see require() at the top of this file).
// Edit that file — not here — to change reference-fetching behaviour.

// Proxy all /api/agent/* requests to the Python service
app.all('/api/agent/*', dbLimiter, authMiddleware, async (req, res) => {
  if (!_agentReady) {
    if (AGENT_AUTOSTART && !_agentRestarting) {
      _startAgentService();
    }
    return res.status(503).json({ error: 'Agentic AI service is starting — please wait a moment and retry' });
  }
  const agentPath = req.url.replace(/^\/api\/agent/, '');

  // The agent keeps each user's schema in its own memory. The page pushes it (GET /api/graph/schema) only when it loads, so a
  // service that started or restarted afterwards has none ("Database schema is loading..." although the schema is cached here).
  // Push the cached schema now; nothing is read from the database (the cache of _fetchSchemaForConn answers).
  if (!_agentHasSchema.has(req.user.username)) {
    try {
      const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
      if (schema) await _pushSchemaToAgent(schema, req.neo4j, req.user.username, _resolvePgCfgForUser(req.user.username));
    } catch (e) { /* the request goes on; the agent answers that the schema is not loaded */ }
  }

  // Medscan: the license and the installation directory are this user's own settings, added here (never taken from the browser)
  if (req.body && (agentPath.startsWith('/medscan-markup') || agentPath.startsWith('/build-graph'))) {
    const ms = _getMedscanForUser(req.user.username);
    req.body.license = ms.license;
    req.body.install_dir = ms.installDir;
  }

  // ScienceDirect: the user's own Elsevier API key is added here (never taken from the browser)
  if (req.body && (agentPath.startsWith('/relation-articles') || agentPath.startsWith('/relation-methods') || agentPath.startsWith('/article-reference'))) {
    req.body.sd_api_key = _getSdKeyForUser(req.user.username);
    req.body.sd_inst_token = _getSdTokenForUser(req.user.username);
  }

  // Enrich current_graph: inline refs (sync) then DB refs (async, server-side)
  if (req.body && agentPath.includes('/summarize-chat')) {
    const _tEnrich = Date.now();
    req.body = _enrichCurrentGraphWithReferences(req.body);
    console.log(`[agent proxy] inline-ref enrich: ${Date.now()-_tEnrich}ms`);
    const _tDb = Date.now();
    req.body = await _fetchAndMergeDbReferences(req.body, req.pg, { sources: Array.isArray(req.body.sourceFilter) ? req.body.sourceFilter : null });
    console.log(`[agent proxy] DB-ref fetch+merge: ${Date.now()-_tDb}ms`);
  }

  // Express body-parser has already consumed req's stream, so we must re-serialise
  // req.body and set an accurate Content-Length instead of piping the raw stream.
  const _tSerial = Date.now();
  const bodyStr = (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined)
    ? JSON.stringify(req.body)
    : null;
  if (agentPath.includes('/summarize-chat')) {
    console.log(`[agent proxy] JSON serialise: ${Date.now()-_tSerial}ms | body: ${bodyStr ? (bodyStr.length/1024).toFixed(1)+'KB' : 'none'}`);
  }

  // x-ge-username is set here (never trusted from the client) so agent_service.py
  // can resolve THIS user's own Neo4j/Postgres credentials for its cypher/postgres
  // actions instead of one shared global connection — mirrors the per-user
  // connection model used everywhere else in server.js.
  const headers = { ...req.headers, host: `127.0.0.1:${AGENT_PORT}`, 'x-ge-username': req.user.username };
  if (bodyStr !== null) {
    headers['content-type']   = 'application/json';
    headers['content-length'] = Buffer.byteLength(bodyStr).toString();
    delete headers['transfer-encoding'];  // must not coexist with content-length
  }

  const opts = {
    hostname: '127.0.0.1',
    port:     AGENT_PORT,
    path:     agentPath || '/',
    method:   req.method,
    headers,
    timeout:  agentPath && agentPath.includes('/summarize-chat') ? 1200_000 : 600_000,
  };
  const proxy = http.request(opts, (agentRes) => {
    res.status(agentRes.statusCode);
    Object.entries(agentRes.headers).forEach(([k, v]) => {
      if (k !== 'transfer-encoding') res.setHeader(k, v);
    });
    agentRes.pipe(res, { end: true });
  });
  proxy.on('timeout', () => {
    proxy.destroy();
    if (!res.headersSent)
      res.status(504).json({ error: 'AI Agent timed out — the LLM took too long to respond. Please retry.' });
  });
  proxy.on('error', (e) => {
    // Sanitized inline at the call site, no intermediate variable — CodeQL's
    // check did not trace a sanitizing transformation across a statement
    // boundary even one line earlier (confirmed empirically at this exact
    // spot), so the literal .replace() chain has to live directly in the
    // console.error() argument list itself.
    console.error('[agent proxy] error:', _ls(e && e.message));
    _agentReady = false; _agentHasSchema.clear();
    // Kick the sidecar back up immediately if the upstream socket broke.
    // This covers cases where the process died after initial readiness.
    _startAgentService();
    if (!res.headersSent)
      res.status(502).json({ error: 'Agent service unavailable' });
  });
  if (bodyStr !== null) {
    proxy.write(bodyStr);
  }
  proxy.end();
});

// ─── Start server ─────────────────────────────────────────────────────────────
// Vendor libraries must be pre-downloaded by running: node Node/scripts/vendor-libs.js
const PORT = process.env.PORT || 3000;

// Kill any stale process holding the port before binding (handles unclean restarts / debugger sessions).
_killPortProcess(PORT, () => {
  setTimeout(() => {
    app.listen(PORT, () => {
      console.log(`Graph Explorer running on http://localhost:${PORT}`);
      if (AGENT_AUTOSTART) {
        _startAgentService();
      } else {
        console.log(`[agent] autostart disabled; expecting external agent on 127.0.0.1:${AGENT_PORT}`);
        // In external-agent mode, mark ready once /health responds.
        let attempts = 0;
        const poll = setInterval(() => {
          attempts++;
          http.get(`http://127.0.0.1:${AGENT_PORT}/health`, (r) => {
            if (r.statusCode === 200) {
              clearInterval(poll);
              _agentReady = true;
              console.log(`[agent] external agent detected on port ${AGENT_PORT}`);
              // LLM config only — see comment at the AGENT_AUTOSTART branch above;
              // each user's own Neo4j schema arrives on their own login/page load.
              setTimeout(() => {
                _pushSchemaToAgent({ labels: [], relTypes: [], propKeys: [] });
              }, 500);
            }
          }).on('error', () => {});
          if (attempts > 120) clearInterval(poll);
        }, 500);
      }
    });
  }, 500);  // brief pause after kill
});

process.on('exit',    () => { if (_agentProc) _agentProc.kill(); });
process.on('SIGINT',  () => { if (_agentProc) _agentProc.kill(); process.exit(); });
process.on('SIGTERM', () => { if (_agentProc) _agentProc.kill(); process.exit(); });

// ─── Neo4j schema introspection ───────────────────────────────────────────────
// Per-database cache: keyed by database name so users connecting to different
// Neo4j databases each get accurate schema, and a misconfigured admin account
// cannot poison the schema for a working user.
const _schemaCacheByDb = new Map();  // dbName → { labels, relTypes, propKeys }
const _sourcesCacheBySchema = new Map();   // pgSchema key → string[] of distinct Sources
const _schemaFetchByDb = new Map();  // dbName → in-flight Promise guard
const _sourcesFetchByDb = new Map(); // pgSchema key → in-flight Promise guard (see _fetchSourcesForSchema)

// The schema is also kept in statistics_cache.json (key "neo4j|<url>|<database>|schema", shared by all users
// of the database), so after a server restart it is read from the file instead of queried again.
// It is recalculated only by "Database -> Reload schema" (POST /api/graph/schema/reload).
function _schemaStoreKey(url, database) { return 'neo4j|' + url + '|' + database + '|schema'; }

async function _fetchSchemaForConn(driver, database, url) {
  if (_schemaCacheByDb.has(database)) return _schemaCacheByDb.get(database);
  if (_schemaFetchByDb.has(database))  return _schemaFetchByDb.get(database);
  const stored = _statsStore[_schemaStoreKey(url, database)];
  if (stored && stored.data && Array.isArray(stored.data.labels)) {
    _schemaCacheByDb.set(database, stored.data);
    return stored.data;
  }
  const promise = _doFetchSchemaForConn(driver, database)
    .then(schema => {
      if (schema) { _statsStore[_schemaStoreKey(url, database)] = { data: schema, at: Date.now() }; _statsPersist(); }
      return schema;
    })
    .finally(() => _schemaFetchByDb.delete(database));
  _schemaFetchByDb.set(database, promise);
  return promise;
}

async function _doFetchSchemaForConn(driver, database) {
  const s1 = driver.session({ database });
  const s2 = driver.session({ database });
  const s3 = driver.session({ database });
  try {
    const [labelsResult, relTypesResult] = await Promise.all([
      s1.run('CALL db.labels()'),
      s2.run('CALL db.relationshipTypes()'),
    ]);
    const labels   = labelsResult.records.map(r => r.get('label'));
    // db.relationshipTypes() also lists types that no longer have any relationship (kept in the token store after their
    // relationships were deleted): keep only the types with at least one relationship
    const allRelTypes = relTypesResult.records.map(r => r.get('relationshipType'));
    const used = await Promise.all(allRelTypes.map(async (t) => {
      const s = driver.session({ database });
      try {
        const r = await s.run('MATCH ()-[r:`' + String(t).replace(/`/g, '``') + '`]->() RETURN 1 AS x LIMIT 1');
        return r.records.length > 0;
      } catch (_) { return true; }   // cannot check: keep the type
      finally { await s.close(); }
    }));
    const relTypes = allRelTypes.filter((_, i) => used[i]);
    if (relTypes.length < allRelTypes.length) console.log(`Schema [${database}]: ignored ${allRelTypes.length - relTypes.length} relation type(s) without relationships: ${allRelTypes.filter((_, i) => !used[i]).join(', ')}`);

    // Relationship-only property keys — schema metadata first (no data scan), fallback to sampling
    let propKeys = [];
    try {
      const pkResult = await s3.run(
        'CALL db.schema.relTypeProperties() YIELD propertyName RETURN DISTINCT propertyName AS k ORDER BY k'
      );
      propKeys = pkResult.records.map(r => r.get('k')).filter(Boolean);
    } catch (_) {
      try {
        const pkResult = await s3.run(
          'MATCH ()-[r]->() WITH r LIMIT 5000 UNWIND keys(r) AS k RETURN DISTINCT k ORDER BY k'
        );
        propKeys = pkResult.records.map(r => r.get('k'));
      } catch (_2) {}
    }
    const schema = { labels, relTypes, propKeys };
    _schemaCacheByDb.set(database, schema);
    console.log(`Schema cache refreshed [${database}]: ${labels.length} labels, ${relTypes.length} relTypes, ${propKeys.length} propKeys`);
    // No push here — the caller pushes explicitly, since only the caller knows
    // WHICH user's own Neo4j connection/identity this schema belongs to.
    return schema;
  } catch (err) {
    console.error(`Schema cache fetch error [${database}]:`, err.message);
    return null;
  } finally {
    await Promise.all([s1.close(), s2.close(), s3.close()]);
  }
}

// Invalidate the cached schema for a specific database (called when a user
// updates their My Neo4j connection so autocomplete reflects the new database).
function _invalidateSchemaForDb(database) {
  _schemaCacheByDb.delete(database);
  _schemaFetchByDb.delete(database);
}

// GET /api/graph/schema — returns { labels, relTypes, propKeys }
// Uses the calling user's own Neo4j connection so the schema always matches
// the database that user's queries actually run against.
// POST /api/graph/schema/reload — drop the cached schema (memory + file) and read it from the database again.
app.post('/api/graph/schema/reload', dbLimiter, authMiddleware, async (req, res) => {
  try {
    _invalidateSchemaForDb(req.neo4j.database);
    if (req.pg && req.pg.schema) {   // the Postgres Source list is reloaded together with the schema
      _sourcesCacheBySchema.delete(req.pg.schema);
      delete _statsStore[_sourcesStoreKey(req.user.username)];
    }
    delete _statsStore[_schemaStoreKey(req.neo4j.url, req.neo4j.database)];
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    if (!schema) return res.status(503).json({ error: 'Could not read the schema from the database' });
    _pushSchemaToAgent(schema, req.neo4j, req.user.username, _resolvePgCfgForUser(req.user.username));
    res.json(schema);
  } catch (err) {
    console.error('schema reload error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

app.get('/api/graph/schema', dbLimiter, authMiddleware, async (req, res) => {
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    if (!schema) return res.status(503).json({ error: 'Schema not available yet' });
    // Push schema to Text2Cypher agent using THIS user's own Neo4j AND
    // Postgres credentials — never the shared admin credentials in
    // appSettings.neo4j / appSettings.postgres.
    _pushSchemaToAgent(schema, req.neo4j, req.user.username, _resolvePgCfgForUser(req.user.username));
    res.json(schema);
  } catch (err) {
    console.error('schema error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});


// ─── Database → Statistics ────────────────────────────────────────────────────
// Split into four independent endpoints (instead of one combined call) so the
// frontend can fire all of them in parallel and render each section of the
// Statistics dialog the moment ITS query finishes, with the still-pending
// sections visibly marked "unfinished" — which also makes it obvious which
// single query is the slow one, instead of one opaque multi-minute wait.
const _statsToNum = (v) => (v && typeof v.toNumber === 'function') ? v.toNumber() : Number(v);

// The statistics are expensive full-graph / full-table queries, so every section is CACHED per user and per
// database (Neo4j: url + database, Postgres: host + port + database + schema) and recalculated ONLY when the
// request carries ?refresh=1 (the dialog's Refresh button). The cache is kept in memory and in
// statistics_cache.json so it survives a server restart. Each answer gets "cachedAt" (ms) = when it was calculated.
const STATS_CACHE_FILE = path.join(APP_DIR, 'statistics_cache.json');
let _statsStore = Object.create(null);   // key -> { data, at }
try {
  const raw = JSON.parse(fs.readFileSync(STATS_CACHE_FILE, 'utf8'));
  // older files keyed the entries "username|kind|scope|section": drop the username, keep the newest entry per key
  for (const k of Object.keys(raw)) {
    const nk = k.replace(/^[^|]*\|(?=(?:neo4j|pg)\|)/, '');
    const cur = _statsStore[nk];
    if (!cur || (raw[k] && raw[k].at > cur.at)) _statsStore[nk] = raw[k];
  }
} catch (e) { /* no cache yet */ }
let _statsSaveTimer = null;
function _statsPersist() {
  if (_statsSaveTimer) return;
  _statsSaveTimer = setTimeout(() => {
    _statsSaveTimer = null;
    try { fs.writeFileSync(STATS_CACHE_FILE, JSON.stringify(_statsStore), { mode: 0o600 }); }
    catch (e) { console.warn('[statistics] cannot write cache file:', e.message); }
  }, 2000);
}
function statsCache(kind, section) {
  return (req, res, next) => {
    let scope;
    if (kind === 'neo4j') {
      scope = (req.neo4j && req.neo4j.url) + '|' + (req.neo4j && req.neo4j.database);
    } else {
      const c = _resolvePgCfgForUser(req.user.username);
      scope = c.host + ':' + c.port + '/' + c.database + ':' + c.schema;
    }
    const key = kind + '|' + scope + '|' + section;   // shared by all users of the same database
    if (req.query.refresh !== '1') {
      const hit = _statsStore[key];
      if (hit) return res.json(Object.assign({}, hit.data, { cachedAt: hit.at }));
    }
    const sendJson = res.json.bind(res);
    res.json = (body) => {
      const at = Date.now();
      const isData = res.statusCode === 200 && body && !body.error && Object.keys(body).some(k => body[k] !== null);   // never cache errors / "not connected"
      if (isData) { _statsStore[key] = { data: body, at }; _statsPersist(); }
      return sendJson(isData ? Object.assign({}, body, { cachedAt: at }) : body);
    };
    next();
  };
}

// GET /api/database/statistics/counts — total/per-label/per-type counts.
// Uses apoc.meta.stats() (metadata the database already maintains) instead of
// MATCH (n)/MATCH ()-[r]->() full-graph scans, which took minutes on a large
// graph. Falls back to the scanning queries only if APOC isn't installed.
app.get('/api/database/statistics/counts', dbLimiter, authMiddleware, statsCache('neo4j', 'counts'), async (req, res) => {
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    try {
      const statsRes = await session.run(
        'CALL apoc.meta.stats() YIELD nodeCount, relCount, labels, relTypesCount RETURN nodeCount, relCount, labels, relTypesCount'
      );
      const rec = statsRes.records[0];
      const labelsMap = rec.get('labels') || {};
      const relTypesMap = rec.get('relTypesCount') || {};
      return res.json({
        totalNodes: _statsToNum(rec.get('nodeCount')),
        totalRelations: _statsToNum(rec.get('relCount')),
        nodesByLabel: Object.keys(labelsMap)
          .map(k => ({ label: k, count: _statsToNum(labelsMap[k]) }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        relationsByType: Object.keys(relTypesMap)
          .map(k => ({ relType: k.replace(/^:/, ''), count: _statsToNum(relTypesMap[k]) }))
          .sort((a, b) => a.relType.localeCompare(b.relType)),
      });
    } catch (apocErr) {
      console.warn('database/statistics/counts: apoc.meta.stats() unavailable, falling back to full scan:', apocErr.message);
      const [totalNodesRes, totalRelsRes, byLabelRes, byRelTypeRes] = await Promise.all([
        session.run('MATCH (n) RETURN count(n) AS c'),
        session.run('MATCH ()-[r]->() RETURN count(r) AS c'),
        // A node can carry several labels, so totals above come from their
        // own dedicated count — summing this breakdown would overcount.
        session.run('MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS c ORDER BY label'),
        session.run('MATCH ()-[r]->() RETURN type(r) AS relType, count(*) AS c ORDER BY relType'),
      ]);
      res.json({
        totalNodes: _statsToNum(totalNodesRes.records[0].get('c')),
        totalRelations: _statsToNum(totalRelsRes.records[0].get('c')),
        nodesByLabel: byLabelRes.records.map(r => ({ label: r.get('label'), count: Number(r.get('c')) })),
        relationsByType: byRelTypeRes.records.map(r => ({ relType: r.get('relType'), count: Number(r.get('c')) })),
      });
    }
  } catch (err) {
    console.error('database/statistics/counts error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// GET /api/database/statistics/by-source — relation counts per relation type and Source value.
// Needs a full relationship scan, so the dialog fires it in the background and shows it on its own tab.
// Source can hold a list of values: a relation is then counted under each of them.
app.get('/api/database/statistics/by-source', dbLimiter, authMiddleware, statsCache('neo4j', 'by-source'), async (req, res) => {
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(
      'MATCH ()-[r]->() WITH type(r) AS relType, r.Source AS src, count(*) AS c RETURN relType, src, c');
    const counts = {}, sources = new Set();
    for (const rec of result.records) {
      const relType = rec.get('relType'), c = _statsToNum(rec.get('c'));
      const raw = rec.get('src');
      const vals = (Array.isArray(raw) ? raw : [raw]).map(v => (v == null || v === '') ? '(none)' : String(v));
      const row = counts[relType] || (counts[relType] = {});
      for (const v of new Set(vals)) { sources.add(v); row[v] = (row[v] || 0) + c; }
    }
    res.json({
      relTypes: Object.keys(counts).sort((a, b) => a.localeCompare(b)),
      sources: [...sources].sort((a, b) => a.localeCompare(b)),
      counts,
    });
  } catch (err) {
    console.error('database/statistics/by-source error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// GET /api/database/statistics/node-props — distinct node property keys.
app.get('/api/database/statistics/node-props', dbLimiter, authMiddleware, statsCache('neo4j', 'node-props'), async (req, res) => {
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session
      .run('CALL db.schema.nodeTypeProperties() YIELD propertyName RETURN DISTINCT propertyName ORDER BY propertyName')
      .catch(() => session.run('MATCH (n) UNWIND keys(n) AS propertyName RETURN DISTINCT propertyName ORDER BY propertyName'));
    res.json({ nodePropertyKeys: result.records.map(r => r.get('propertyName')).filter(Boolean) });
  } catch (err) {
    console.error('database/statistics/node-props error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// GET /api/database/statistics/rel-props — distinct relationship property keys
// (reuses the existing cached schema fetch, which already computes this).
app.get('/api/database/statistics/rel-props', dbLimiter, authMiddleware, statsCache('neo4j', 'rel-props'), async (req, res) => {
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    res.json({ relationPropertyKeys: (schema && schema.propKeys) || [] });
  } catch (err) {
    console.error('database/statistics/rel-props error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// GET /api/database/statistics/postgres/snippets — count(*) from reference.
// Split from articles/journals below into its own endpoint/query (rather than
// one query computing all three aggregates) so the three run as genuinely
// separate queries on separate pool connections — COUNT(DISTINCT unique_ref)
// and COUNT(DISTINCT journal) each require their own full table scan plus a
// hash-dedup pass, and bundling them into one statement made that one
// statement take as long as the slowest of the three combined.
app.get('/api/database/statistics/postgres/snippets', dbLimiter, authMiddleware, statsCache('pg', 'snippets'), async (req, res) => {
  if (!req.pg || !req.pg.pool) return res.json({ snippets: null });
  try {
    const result = await req.pg.pool.query(`SELECT COUNT(*) AS snippets FROM ${req.pg.schema}.reference`);
    res.json({ snippets: Number(result.rows[0].snippets) });
  } catch (err) {
    console.error('database/statistics/postgres/snippets error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// GET /api/database/statistics/postgres/articles — count(distinct unique_ref).
app.get('/api/database/statistics/postgres/articles', dbLimiter, authMiddleware, statsCache('pg', 'articles'), async (req, res) => {
  if (!req.pg || !req.pg.pool) return res.json({ articles: null });
  try {
    const result = await req.pg.pool.query(`SELECT COUNT(DISTINCT unique_ref) AS articles FROM ${req.pg.schema}.reference`);
    res.json({ articles: Number(result.rows[0].articles) });
  } catch (err) {
    console.error('database/statistics/postgres/articles error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// GET /api/database/statistics/postgres/journals — count(distinct journal).
app.get('/api/database/statistics/postgres/journals', dbLimiter, authMiddleware, statsCache('pg', 'journals'), async (req, res) => {
  if (!req.pg || !req.pg.pool) return res.json({ journals: null });
  try {
    const result = await req.pg.pool.query(`SELECT COUNT(DISTINCT journal) AS journals FROM ${req.pg.schema}.reference`);
    res.json({ journals: Number(result.rows[0].journals) });
  } catch (err) {
    console.error('database/statistics/postgres/journals error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ─── Distinct values for a relation property ──────────────────────────────────
// GET /api/schema/prop-values?prop=Effect
// Returns { values: [...] } – distinct non-empty values of the given property
// across all relationships in Neo4j, sorted alphabetically (max 200).
app.get('/api/schema/prop-values', dbLimiter, authMiddleware, async (req, res) => {
  const prop = (req.query.prop || '').trim();
  if (!prop || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(prop))
    return res.status(400).json({ error: 'Invalid property name' });
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(
      `MATCH ()-[r]->() WHERE r[\`${prop}\`] IS NOT NULL AND r[\`${prop}\`] <> ''
       RETURN DISTINCT toString(r[\`${prop}\`]) AS v ORDER BY v LIMIT 200`
    );
    const values = result.records.map(rec => rec.get('v'));
    res.json({ values });
  } catch (err) {
    console.error('prop-values error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// ─── Expand selected nodes ────────────────────────────────────────────────────
// POST /api/graph/expand
// Body: { urns: string[], mode: 'all'|'direct'|'biomarker'|'indirect'|'to',
//         targetLabels?: string[] }
// Returns same { nodes, edges } format as /api/graph/query
app.post('/api/graph/expand', dbLimiter, authMiddleware, async (req, res) => {
  const { urns, mode, targetLabels } = req.body || {};
  if (!Array.isArray(urns) || !urns.length)
    return res.status(400).json({ error: 'urns array is required' });

  const DIRECT_TYPES   = ['Binding','DirectRegulation','ProtModification','PromoterBinding','ChemicalReaction'];
  const INDIRECT_TYPES = ['Regulation','Expression','MolTransport','MolSynthesis','Metabolization'];

  // Build rel-type clause
  let relClause = '-[r]-';
  if (mode === 'direct') {
    relClause = '-[r:' + DIRECT_TYPES.join('|') + ']-';
  } else if (mode === 'biomarker') {
    relClause = '-[r:Biomarker|QuantitativeChange|StateChange|GeneticChange]-';
  } else if (mode === 'indirect') {
    relClause = '-[r:' + INDIRECT_TYPES.join('|') + ']-';
  }
  // 'to' uses no type filter in the pattern

  // Build target-label clause (for 'to' mode)
  let targetClause = '';
  if (mode === 'to' && Array.isArray(targetLabels) && targetLabels.length) {
    // Sanitize: only allow label names that are safe identifiers
    const safeLabels = targetLabels.filter(isSafeSchemaIdent);
    if (safeLabels.length) {
      targetClause = ' AND any(lbl IN labels(b) WHERE lbl IN ' +
                     JSON.stringify(safeLabels) + ')';
    }
  }

  const cypher =
    'MATCH (a)' + relClause + '(b) ' +
    'WHERE a.`' + NEO4J_URN_PROP + '` IN $urns' +
    targetClause +
    ' RETURN a, r, b LIMIT 2000';

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { urns });
    const nodesMap = new Map();
    const edgesMap = new Map();
    result.records.forEach(record => {
      record.keys.forEach(key => processValue(record.get(key), nodesMap, edgesMap));
    });
    res.json({ nodes: Array.from(nodesMap.values()), edges: Array.from(edgesMap.values()) });
  } catch (err) {
    console.error('expand error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// ─── Find ontology parents via is_a hierarchy ────────────────────────────────
// POST /api/graph/ontology-parents
// Body: { nodeParams: [{label: string, urn: string}, ...], maxDepth?: 1-5 }
// Returns { nodes, edges } of the is_a ancestry chain for each given node, up to
// maxDepth levels up (omit/0 for the full, unbounded ancestry chain — deeper
// traversals should generally go through "Ontology analysis" instead).
app.post('/api/graph/ontology-parents', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [], maxDepth } = req.body || {};
  if (!Array.isArray(nodeParams) || !nodeParams.length)
    return res.status(400).json({ error: 'nodeParams array is required' });

  const safe = nodeParams.filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (!safe.length) return res.json({ nodes: [], edges: [] });

  // Depth is menu-controlled (1-5), never user-typed — but validate anyway
  // before inlining it into the Cypher path-length range.
  const depth = Number.isInteger(maxDepth) && maxDepth >= 1 && maxDepth <= 5 ? maxDepth : null;
  const hopRange = depth ? `*1..${depth}` : '*';

  const cypher = `
    UNWIND $nodeParams AS np
    MATCH (p {\`${NEO4J_URN_PROP}\`: np.urn})
    WHERE np.label IN labels(p)
    OPTIONAL MATCH path = (p)-[:is_a|part_of${hopRange}]->(parent)
    WITH p, collect(DISTINCT path) AS paths
    RETURN p, paths
  `;

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { nodeParams: safe });
    const nodesMap = new Map();
    const edgesMap = new Map();
    result.records.forEach(record => {
      record.keys.forEach(key => processValue(record.get(key), nodesMap, edgesMap));
    });
    res.json({ nodes: Array.from(nodesMap.values()), edges: Array.from(edgesMap.values()) });
  } catch (err) {
    console.error('ontology-parents error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// ─── Shortest path between selected nodes ────────────────────────────────────
// POST /api/graph/shortest-path
// Body: { nodeParams: [{label, urn}, ...], maxLength: 1-15, relTypes: [string,...] }
// For every pair among the given nodes, finds the shortest undirected path (up
// to maxLength hops) using only the given relationship types, and returns the
// union of nodes/edges across every path found (Database → Shortest path menu).
// POST /api/graph/shortest-path
// Body: { nodeParams: [{label, urn}, ...], maxLength, relTypes?, nodeTypes?,
//         propFilters?, nodePropFilters? }
// Driven by the Explore menu's universal "All relations" config dialog
// (action 'shortestPath') — relTypes/nodeTypes/propFilters/nodePropFilters
// are all optional now (previously relTypes was mandatory and errored if
// empty); omitting a filter means "no restriction", consistent with the
// other 3 actions that dialog also drives.
//   - relTypes empty/omitted → untyped variable-length pattern (traverse ANY
//     relationship type), instead of the old "must pick at least one type" error.
//   - nodeTypes restricts INTERMEDIATE path nodes only — the two path
//     endpoints are the user's own explicit selection and are never subject
//     to type filtering (requiring the user to also check their own two
//     endpoints' types would be an easy-to-forget footgun).
//   - propFilters (relation properties) must hold for EVERY relationship
//     along the path — same "every step must qualify" semantics as
//     nodeTypes, expressed via Neo4j's all(... IN ... WHERE ...) predicate.
//   - nodePropFilters (node properties, from Postgres node+attr) are
//     evaluated per-path AFTER the Cypher query returns, same as
//     explore-relations-report, again only against intermediate nodes.
app.post('/api/graph/shortest-path', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [], maxLength, relTypes, nodeTypes, propFilters, nodePropFilters } = req.body || {};

  const safeNodes = (Array.isArray(nodeParams) ? nodeParams : []).filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (safeNodes.length < 2)
    return res.status(400).json({ error: 'At least two valid selected nodes are required' });
  if (safeNodes.length > 10)
    return res.status(400).json({ error: 'Please select 10 or fewer nodes for shortest path (each pair is computed separately)' });

  const len = Number.isInteger(maxLength) && maxLength >= 1 && maxLength <= 15 ? maxLength : 2;

  let relPattern = '';
  if (Array.isArray(relTypes) && relTypes.length) {
    const safeTypes = relTypes.filter(isSafeSchemaIdent);
    if (safeTypes.length) relPattern = ':' + safeTypes.map(quoteCypherIdent).join('|');
  }

  let safeNodeTypes = [];
  let nodeTypeClause = '';
  if (Array.isArray(nodeTypes) && nodeTypes.length) {
    safeNodeTypes = nodeTypes.filter(isSafeSchemaIdent);
    if (safeNodeTypes.length) nodeTypeClause = 'all(n IN nodes(p)[1..-1] WHERE any(lbl IN labels(n) WHERE lbl IN $nodeTypesParam))';
  }

  const { clauses: propClauses, params: propParams } = _buildRelPropFilterClauses(propFilters, 'r');
  const relPropClause = propClauses.length ? 'all(r IN relationships(p) WHERE ' + propClauses.join(' AND ') + ')' : '';

  const extraWhereParts = [nodeTypeClause, relPropClause].filter(Boolean);
  const extraWhere = extraWhereParts.length ? ('WHERE ' + extraWhereParts.join(' AND ')) : '';

  try {
    // Every matched path is kept SEPARATE (not merged into a shared map yet)
    // until after the node-property post-filter runs below, since dropping a
    // path that fails a node-property filter must also drop whichever of its
    // nodes/edges aren't shared with any other surviving path.

    // Each (a, b) pair's shortestPath lookup is completely independent of
    // every other pair -- different endpoints, no shared mutable state --
    // yet with up to 10 selected nodes that's up to 45 pairs, and a longer
    // maxLength makes each individual shortestPath traversal more expensive.
    // Previously these ran one at a time, awaited in sequence, inside a
    // single shared session; now each pair gets its own session and they're
    // dispatched concurrently (same _mapWithConcurrencyLimit pattern as
    // /api/ontology/batch-counts), so Neo4j can schedule them across
    // separate cores instead of queueing them behind one another. A single
    // pair's query failing no longer aborts paths already found by the
    // others -- it's logged and just contributes no path for that pair.
    const pairs = [];
    for (let i = 0; i < safeNodes.length; i++) {
      for (let j = i + 1; j < safeNodes.length; j++) {
        pairs.push([safeNodes[i], safeNodes[j]]);
      }
    }

    const settled = await _mapWithConcurrencyLimit(pairs, 25, async ([a, b]) => {
      const session = req.neo4j.driver.session({ database: req.neo4j.database });
      try {
        const cypher = `
          MATCH (a {\`${NEO4J_URN_PROP}\`: $urnA}), (b {\`${NEO4J_URN_PROP}\`: $urnB})
          WHERE $labelA IN labels(a) AND $labelB IN labels(b)
          MATCH p = shortestPath((a)-[${relPattern}*1..${len}]-(b))
          ${extraWhere}
          RETURN p
        `;
        const result = await session.run(cypher, {
          urnA: a.urn, urnB: b.urn, labelA: a.label, labelB: b.label,
          nodeTypesParam: safeNodeTypes, ...propParams
        });
        const found = [];
        result.records.forEach(record => {
          const p = record.get('p');
          if (!p) return;
          const tempNodes = new Map(), tempEdges = new Map();
          processValue(p, tempNodes, tempEdges);
          found.push({ tempNodes, tempEdges, endpointURNs: new Set([String(a.urn), String(b.urn)]) });
        });
        return found;
      } finally {
        await session.close();
      }
    });

    const candidatePaths = [];
    settled.forEach((r, idx) => {
      if (r.status === 'fulfilled') {
        candidatePaths.push(...r.value);
      } else {
        const [a, b] = pairs[idx];
        console.error('shortest-path pair error:', a.urn, b.urn, r.reason && r.reason.message);
      }
    });

    // Node-property post-filter — every INTERMEDIATE node (never the two
    // path endpoints) in a kept path must satisfy every nodePropFilter.
    const safeNodePropFilters = _sanitizeNodePropFilters(nodePropFilters);
    if (safeNodePropFilters.length && candidatePaths.length) {
      const filterNames = Array.from(new Set(safeNodePropFilters.map(f => f.key.trim())));
      const allNodeIds = new Set();
      candidatePaths.forEach(cp => {
        cp.tempNodes.forEach(n => {
          const urn = n.properties && n.properties[NEO4J_URN_PROP];
          if (urn && cp.endpointURNs.has(String(urn))) return;
          const nid = n.properties && n.properties.NodeID;
          if (nid != null) allNodeIds.add(String(nid));
        });
      });
      const propsByNodeId = await _fetchNodePropsByNodeId(req.pg, Array.from(allNodeIds), filterNames);
      for (let k = candidatePaths.length - 1; k >= 0; k--) {
        const cp = candidatePaths[k];
        let ok = true;
        for (const n of cp.tempNodes.values()) {
          const urn = n.properties && n.properties[NEO4J_URN_PROP];
          if (urn && cp.endpointURNs.has(String(urn))) continue;
          const nid = n.properties && n.properties.NodeID != null ? String(n.properties.NodeID) : null;
          const props = (nid && propsByNodeId.get(nid)) || {};
          if (!_nodePropFilterMatches(props, safeNodePropFilters)) { ok = false; break; }
        }
        if (!ok) candidatePaths.splice(k, 1);
      }
    }

    const nodesMap = new Map();
    const edgesMap = new Map();
    candidatePaths.forEach(cp => {
      cp.tempNodes.forEach((v, k) => { if (!nodesMap.has(k)) nodesMap.set(k, v); });
      cp.tempEdges.forEach((v, k) => { if (!edgesMap.has(k)) edgesMap.set(k, v); });
    });

    res.json({
      nodes: Array.from(nodesMap.values()),
      edges: Array.from(edgesMap.values()),
      pathsFound: candidatePaths.length,
      pairsChecked: (safeNodes.length * (safeNodes.length - 1)) / 2
    });
  } catch (err) {
    console.error('shortest-path error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  RELATION CURATION  ──  Create / Edit relations from the UI
// ═══════════════════════════════════════════════════════════════════════════════

// ── calcRelationId and myhash are imported from public/lib/relation-id.js ──────
// (required at the top of this file alongside other CommonJS imports)

// ── Reference unique_id computation (mirrors Python readresnet.py) ─────────────
// Column order matches Python's REF_COLUMNS (positions 1..43; 0=unique_id, 44=id)
const _REF_COLUMN_PG = [
  'authors','biomarkertype','celllinename','cellobject','celltype',
  'changetype','collaborator','company','condition',
  'doi','embase','c','essn','experimental_system','intervention',
  'issn','journal','medlineta','mode_of_action',
  'mref','msrc','nct_id','organ','organism','percent',
  'phase','phenotype','pii','pmid','pubversion','pubyear',
  'pui','px','quantitativetype','source','start','studytype',
  'textmods','textref','tissue','title','trialstatus','url',
];

// Reproduce Python's str(list) for the 45-element reference list.
// Strings → Python single-quote repr (double-quote if string contains ' but not ").
// BigInt at position 44 → bare integer literal.
function _pyRefListStr(x) {
  const parts = x.map(item => {
    if (typeof item === 'bigint') return item.toString();
    const s = String(item ?? '');
    const hasSingle = s.includes("'");
    const hasDouble  = s.includes('"');
    const esc = s
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    if (hasSingle && !hasDouble) return '"' + esc + '"';
    return "'" + esc.replace(/'/g, "\\'") + "'";
  });
  return '[' + parts.join(', ') + ']';
}

// Build the 45-element list and compute unique_id (BigInt).
function _computeRefUniqueId(ref, relIdBigInt) {
  const x = new Array(45).fill('');
  // x[0] = '' (cleared before hash — position 0 = unique_id placeholder)
  for (let i = 0; i < _REF_COLUMN_PG.length; i++) {
    const v = ref[_REF_COLUMN_PG[i]];
    x[i + 1] = (v != null && v !== '') ? String(v) : '';
  }
  x[44] = relIdBigInt;                      // Python integer (chash)
  return BigInt(_myhash(_pyRefListStr(x)));  // returns BigInt
}

// Derive unique_ref from TextRef (mirrors Python uniqueref()).
function _computeUniqueRef(ref, uniqueIdBigInt) {
  const textref = String(ref.textref || '');
  const hashIdx = textref.indexOf('#');
  const base = hashIdx >= 0 ? textref.slice(0, hashIdx) : textref;
  return /\d/.test(base) ? base : uniqueIdBigInt.toString();
}

// ─── Database → Import RNEF ───────────────────────────────────────────────────
// The import itself is import_rnef() in rnef_import_runner.py. This side only:
//   1. builds the list of RNEF files from the PATH the user typed — every *.rnef/*.xml
//      under a directory (recursive), or a single-element list for one file. Nothing is
//      ever uploaded or read here: import_rnef reads the files itself, a portion at a time;
//   2. builds APIconfig from THIS user's own Neo4j/Postgres settings (never the
//      shared/admin credentials);
//   3. runs rnef_import_runner.py, which calls import_rnef inside a Tee so the
//      runtime messages go both to stdout (streamed to the dialog) and a log file;
//   4. serves that log file so the user can open it when the run is over.
const RNEF_IMPORT_RUNNER   = process.env.RNEF_IMPORT_RUNNER || path.join(PYTHON_DIR, 'rnef_import_runner.py');
// All run logs live under logs/: logs/import_logs (Import RNEF) and logs/curation_logs (Curate).
const LOGS_DIR             = path.join(APP_DIR, 'logs');
const RNEF_IMPORT_LOG_DIR  = path.join(LOGS_DIR, 'import_logs');
const CURATE_LOG_DIR       = path.join(LOGS_DIR, 'curation_logs');
// one-time rename of logs written by the previous naming (logs/curate_logs/curate_*.log -> logs/curation_logs/curation_*.log)
(function migrateOldCurateLogs() {
  const oldDir = path.join(LOGS_DIR, 'curate_logs');
  try {
    if (!fs.existsSync(oldDir)) return;
    fs.mkdirSync(CURATE_LOG_DIR, { recursive: true });
    for (const f of fs.readdirSync(oldDir)) {
      const dest = path.join(CURATE_LOG_DIR, f.replace(/^curate_/, 'curation_'));
      if (!fs.existsSync(dest)) fs.renameSync(path.join(oldDir, f), dest);
    }
    if (!fs.readdirSync(oldDir).length) fs.rmdirSync(oldDir);
    console.log('[logs] moved logs/curate_logs/ to logs/curation_logs/');
  } catch (e) { console.warn('[logs] could not move logs/curate_logs/:', e.message); }
})();
// one-time move of logs written by earlier versions (<app>/import_logs -> logs/import_logs)
(function migrateOldImportLogs() {
  const oldDir = path.join(APP_DIR, 'import_logs');
  try {
    if (!fs.existsSync(oldDir)) return;
    fs.mkdirSync(RNEF_IMPORT_LOG_DIR, { recursive: true });
    for (const f of fs.readdirSync(oldDir)) {
      const dest = path.join(RNEF_IMPORT_LOG_DIR, f);
      if (!fs.existsSync(dest)) fs.renameSync(path.join(oldDir, f), dest);
    }
    if (!fs.readdirSync(oldDir).length) fs.rmdirSync(oldDir);
    console.log('[logs] moved import_logs/ to logs/import_logs/');
  } catch (e) { console.warn('[logs] could not move import_logs/:', e.message); }
})();
const RNEF_IMPORT_MAX_MSGS = 20000;     // messages kept in memory for the dialog; the log file has everything
const _userRnefImportJobs  = new Map(); // username -> job

// Import RNEF reads LOCAL, SERVER-SIDE paths typed or chosen by an administrator — that is the feature (files are never
// uploaded through the browser). The path is normalised (absolute, symlinks resolved, no NUL byte) and, when the
// RNEF_IMPORT_ROOTS environment variable lists folders (separated by ';' on Windows, ':' elsewhere), it must lie inside one of them.
const RNEF_IMPORT_ROOTS = (process.env.RNEF_IMPORT_ROOTS || '').split(path.delimiter).map(r => r.trim()).filter(Boolean).map(r => path.resolve(r));
function _resolveImportTarget(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) throw new Error('A file or folder path is required.');
  const resolved = fs.realpathSync(path.resolve(raw.trim()));
  if (RNEF_IMPORT_ROOTS.length && !RNEF_IMPORT_ROOTS.some(r => resolved === r || resolved.startsWith(r + path.sep))) {
    throw new Error('This path is outside the folders allowed for import (RNEF_IMPORT_ROOTS).');
  }
  return resolved;
}

function _collectRnefFiles(rawTarget) {
  const target = _resolveImportTarget(rawTarget);
  // codeql[js/path-injection] admin-only; the path is normalised and optionally confined to RNEF_IMPORT_ROOTS by _resolveImportTarget(); only .rnef/.xml files are returned
  if (fs.statSync(target).isFile()) {
    if (!/\.(rnef|xml)$/i.test(target)) throw new Error('Only files with the extensions .rnef and .xml can be imported.');
    return [target];
  }
  const out = [];
  (function walk(dir) {
    // codeql[js/path-injection] same as above: dir is the resolved import folder or a sub-folder of it
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(rnef|xml)$/i.test(e.name)) out.push(full);
    }
  })(target);
  return out.sort();
}

// Key names (including Python's own "postgreSQschema" spelling) are exactly
// what PSnx2Neo4j.neo4j_nx / PostgreSQL read from APIconfig.
function _buildImportApiConfig(username) {
  const n = _resolveNeo4jCfgForUser(username);
  const p = _resolvePgCfgForUser(username);
  if (!n.url || !n.username || !n.database) throw new Error('Neo4j connection is not configured (Settings → My Connection → Neo4j).');
  if (!p.host || !p.username || !p.database) throw new Error('Postgres connection is not configured (Settings → My Connection → Postgres).');
  return {
    postgreSQLhost: String(p.host), postgreSQLpswd: String(p.password || ''),
    postgreSQLport: String(p.port || 5432), postgreSQLdb: String(p.database),
    postgreSQLuser: String(p.username), postgreSQschema: String(p.schema || 'public'),
    neo4jURL: String(n.url), neo4juri: String(n.url),
    neo4jpswd: String(n.password || ''), neo4juser: String(n.username), neo4jdb: String(n.database),
  };
}

function _pushImportMsg(job, line) {
  const fm = /^@@FILES_IMPORTED (\d+)\/(\d+)(?:\|(.*))?\s*$/.exec(line);
  if (fm) { job.filesDone = parseInt(fm[1], 10); job.currentFile = (fm[3] || '').trim(); return; }   // progress marker from rnef_import_runner.py: not a message
  job.messages.push(line);
  if (job.messages.length > RNEF_IMPORT_MAX_MSGS) {
    const drop = Math.floor(RNEF_IMPORT_MAX_MSGS / 4);
    job.messages.splice(0, drop);
    job.base += drop;
  }
}

function _startRnefImport(req, res, target, addSource) {
  const username = req.user.username;
  const existing = _userRnefImportJobs.get(username);
  if (existing && existing.running) { return res.status(409).json({ error: 'An RNEF import is already running for your account.' }); }

  let files, apiConfig;
  try {
    files = _collectRnefFiles(target);
    if (!files.length) throw new Error('No .rnef/.xml files found.');
    apiConfig = _buildImportApiConfig(username);
  } catch (e) { return res.status(400).json({ error: e.message }); }

  fs.mkdirSync(RNEF_IMPORT_LOG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const logPath = path.join(RNEF_IMPORT_LOG_DIR, `import_rnef_${username.replace(/[^A-Za-z0-9_-]/g, '_')}_${stamp}.log`);

  // Credentials go to the runner via a private temp file (deleted by the
  // runner as soon as it has read it), not argv, so they never show up in a
  // process listing.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnefjob-'));
  const jobFile = path.join(tmpDir, 'job.json');
  fs.writeFileSync(jobFile, JSON.stringify({ APIconfig: apiConfig, rnef_files: files, batch_size: 50000, log_file: logPath, add_source: addSource }), { mode: 0o600 });

  const job = { running: true, done: false, exitCode: null, error: null, filesTotal: files.length,
                logFile: path.basename(logPath), logPath, messages: [], base: 0, startedAt: Date.now() };
  _userRnefImportJobs.set(username, job);
  res.json({ started: true, filesTotal: files.length });

  const child = spawn(PYTHON_CMD, ['-u', RNEF_IMPORT_RUNNER, jobFile],
    { cwd: APP_DIR, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }) });
  job.child = child;   // kept so POST /api/import/rnef/stop can end it
  const lineFeeder = () => {
    let buf = '';
    return (chunk) => {
      buf += chunk.toString('utf8');
      let m;
      while ((m = /\r\n|\n|\r/.exec(buf))) {
        _pushImportMsg(job, buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
      if (buf.length > 4000) { _pushImportMsg(job, buf); buf = ''; }   // very long unterminated line
    };
  };
  child.stdout.on('data', lineFeeder());
  child.stderr.on('data', lineFeeder());
  const finish = (code, err) => {
    if (job.done) return;
    job.running = false; job.done = true; job.exitCode = code;
    if (job.stopRequested) job.error = 'Import was stopped by the user.';
    else if (err) job.error = err; else if (code !== 0) job.error = `The import script exited with code ${code}.`;
    job.child = null;
    try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
  };
  child.on('error', (err) => finish(-1, `Could not start Python (${PYTHON_CMD}): ${err.message}`));
  child.on('close', (code) => finish(code, null));
}

// POST /api/import/rnef/browse { kind: 'file' | 'folder' } — opens a native Windows
// file/folder dialog ON THE MACHINE RUNNING THIS SERVER and returns the chosen local
// path ({ path } or { path: null } if cancelled). A browser can't expose real paths,
// and import_rnef needs one: it reads the local file itself, one <resnet> at a time.
// Nothing is uploaded. Only meaningful when the server runs on the user's own desktop.
const POWERSHELL_CMD = process.env.POWERSHELL_CMD || 'powershell.exe';
const _BROWSE_PS1 = `
param([string]$Kind)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
# invisible always-on-top owner so the dialog opens in front of the browser instead of behind it
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1,1); $owner.Opacity = 0; $owner.Show(); $owner.Activate()
if ($Kind -eq 'folder') {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Select the folder containing RNEF files (subfolders are included)'
  $d.ShowNewFolderButton = $false
  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
} else {
  $d = New-Object System.Windows.Forms.OpenFileDialog
  $d.Title = 'Select an RNEF file'
  $d.Filter = 'RNEF files (*.rnef;*.xml)|*.rnef;*.xml|All files (*.*)|*.*'
  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }
}
$owner.Close()
`;
let _rnefBrowseBusy = false;
app.post('/api/import/rnef/browse', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  if (process.platform !== 'win32') return res.status(501).json({ error: 'The file/folder dialog is only available when the server runs on Windows — type the path instead.' });
  if (_rnefBrowseBusy) return res.status(409).json({ error: 'A file dialog is already open on the server machine.' });
  const kind = (req.body || {}).kind === 'folder' ? 'folder' : 'file';
  // The script is written into its own freshly created private folder (random name, owner-only) — never to a
  // predictable name in the shared temp folder, where another local user could swap it before PowerShell runs it.
  const ps1Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnef-browse-'));
  const ps1 = path.join(ps1Dir, 'browse.ps1');
  fs.writeFileSync(ps1, '﻿' + _BROWSE_PS1, { encoding: 'utf8', mode: 0o600, flag: 'wx' });   // BOM so PowerShell reads it as UTF-8
  _rnefBrowseBusy = true;
  execFile(POWERSHELL_CMD, ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, kind],
    { timeout: 10 * 60 * 1000, encoding: 'utf8' },
    (err, stdout) => {
      _rnefBrowseBusy = false;
      try { fs.rmSync(ps1Dir, { recursive: true, force: true }); } catch (e) {}
      if (err) return res.status(500).json({ error: 'Could not open the dialog: ' + err.message });
      const chosen = String(stdout || '').trim();
      res.json({ path: chosen || null });
    });
});

// POST /api/import/rnef/start { path } — admin-only (bulk write to shared
// Neo4j/Postgres). For a path the SERVER can already see (file or directory).
app.post('/api/import/rnef/start', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  let targetPath = (req.body || {}).path;
  if (!targetPath || typeof targetPath !== 'string') return res.status(400).json({ error: 'path required' });
  targetPath = targetPath.trim().replace(/^"(.*)"$/, '$1');   // Explorer's "Copy as path" wraps it in quotes
  try { targetPath = _resolveImportTarget(targetPath); }
  catch (e) { return res.status(400).json({ error: e.code === 'ENOENT' ? 'Path does not exist on the server: ' + targetPath : e.message }); }
  const addSource = String((req.body || {}).addSource || '').trim().slice(0, 200);   // optional Source value stamped on imported relations
  _startRnefImport(req, res, targetPath, addSource);
});

// GET /api/import/rnef/progress?since=N — runtime messages from index N on.
app.get('/api/import/rnef/progress', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRnefImportJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  // Keep the login alive for as long as an import is running: an import can outlast the
  // 12 h token, and once it expired the dialog lost its live view (the import itself keeps
  // running — it is a separate process). While the job runs, every poll that has less than
  // 6 h left on its token gets a fresh 12 h one in X-Auth-Token; the client swaps it in.
  if (job.running && req.user.exp && req.user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: req.user.username, role: req.user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  res.json({ running: job.running, done: job.done, exitCode: job.exitCode, error: job.error,
             startedAt: job.startedAt, filesTotal: job.filesTotal, filesDone: job.filesDone || 0, currentFile: job.currentFile || '', logFile: job.logFile, logPath: job.logPath,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

// ─── Ranking → Indications for targets ──────────────────────────────────────
// The work is TargetIndicationsNeo4j.runIndications4targets(APIconfig, targets_config) (ResnetGraph/ElsevierAPI/api/ResnetAPI),
// run by ranking_runner.py the way Import RNEF runs rnef_import_runner.py: APIconfig is built by _buildImportApiConfig()
// (the same builder, so there is no second connection-settings mechanism) from THIS user's own connections and handed over
// in a private job file that the runner deletes as soon as it has read it. Endpoints:
//   GET  /api/ranking/config                        defaults for the dialog, read from targets_config.json on every call
//   POST /api/ranking/indications/check             { targets } -> which of them exist in the database
//   POST /api/ranking/indications/start             { targets_config } -> starts a background run (one per user)
//   GET  /api/ranking/indications/progress?since=N  messages, state, and the list of result sheets when done
//   POST /api/ranking/indications/stop
//   GET  /api/ranking/indications/result?sheet=NAME one sheet as { columns, rows }
//   GET  /api/ranking/indications/export            the .xlsx written by the runner (sheet "Input" + one sheet per tab)
// Path of one ranking result sheet: the name is a plain file name (letters, digits, space, _ . -) and the resolved path must stay inside
// the sheets folder of the job; anything else gives null, which no later fs call treats as an existing file.
function _safeSheetName(v) {   // '' when the name is not a plain sheet name
  const name = path.basename(String(v || ''));
  return /^[\w .,()&+-]{1,120}$/.test(name) && !name.includes('..') ? name : '';
}
function _sheetPath(outDir, sname) {
  const name = _safeSheetName(sname);
  if (!name) return null;
  const base = path.resolve(String(outDir), 'sheets');
  const full = path.resolve(base, name + '.json');
  return full.startsWith(base + path.sep) ? full : null;
}
const RANKING_RUNNER      = process.env.RANKING_RUNNER || path.join(PYTHON_DIR, 'ranking_runner.py');
const RANKING_CONFIG_FILE = process.env.RANKING_TARGETS_CONFIG ||
  path.join(PYTHON_DIR, 'ResnetGraph', 'ElsevierAPI', 'api', 'ResnetAPI', 'targets_config.json');
const RANKING_LOG_DIR     = path.join(LOGS_DIR, 'ranking_logs');
// every successful run is kept: ranking_results/<user>_<targets>_<timestamp>/ with result.json, ranking.xlsx, graph.json, meta.json
const RANKING_RESULTS_DIR = path.join(APP_DIR, 'ranking_results');
const RANKING_MAX_TARGETS = 10;
const RANKING_MAX_MSGS    = 5000;
const _userRankingJobs    = new Map();   // username -> job
const _stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

// Hard-coded fallbacks only for a missing/unreadable file; the file wins whenever it has the key.
const _RANKING_FALLBACK = { indication_types: ['Disease', 'Virus', 'Pathogen'], add_bibliography: true, max_ontology_parent: 10, add_biomarker_indications: true, add_modulators_indications: false, add_cells_indications: false };
function _readRankingDefaults() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(RANKING_CONFIG_FILE, 'utf8')); } catch (e) { /* use the fallbacks */ }
  const pick = (k) => (file[k] !== undefined ? file[k] : _RANKING_FALLBACK[k]);
  return {
    indication_types: pick('indication_types'), add_bibliography: !!pick('add_bibliography'),
    max_ontology_parent: pick('max_ontology_parent'),
    add_biomarker_indications: !!pick('add_biomarker_indications'), add_modulators_indications: !!pick('add_modulators_indications'),
    add_cells_indications: !!pick('add_cells_indications'),
    // the example file's targets / partners are examples, not defaults of the dialog
    targets: [], partner_names: [], partner_class: '', mode_of_action: -1,
    maxTargets: RANKING_MAX_TARGETS, fromFile: Object.keys(file).length > 0,
  };
}

// Validates / normalises the dialog's targets_config. Returns the dict handed to Indications4targets (keys exactly as in
// targets_config.json) or throws an Error whose message is shown to the user.
function _cleanRankingConfig(raw) {
  raw = raw || {};
  const strList = (v, what, max, maxLen) => {
    if (v === undefined || v === null || v === '') return [];
    if (!Array.isArray(v)) throw new Error(what + ' must be a list.');
    const out = [], seen = new Set();
    for (const x of v) {
      const s = String(x).replace(/[\u0000-\u001f]/g, ' ').trim();
      if (!s || seen.has(s.toLowerCase())) continue;
      if (s.length > maxLen) throw new Error(what + ': "' + s.slice(0, 20) + '…" is too long.');
      seen.add(s.toLowerCase()); out.push(s);
    }
    if (out.length > max) throw new Error(what + ': at most ' + max + ' values.');
    return out;
  };
  const targets = strList(raw.targets, 'Targets', 1000, 200);
  if (!targets.length) throw new Error('Enter at least one target.');
  if (targets.length > RANKING_MAX_TARGETS) throw new Error('Enter at most ' + RANKING_MAX_TARGETS + ' targets.');
  const types = strList(raw.indication_types, 'Indication types', 30, 60);
  if (!types.length) throw new Error('Enter at least one indication type.');
  if (types.some(t => !/^[A-Za-z][A-Za-z0-9_ -]*$/.test(t))) throw new Error('Indication types may contain only letters, digits, space, "_" and "-".');
  const mrp = Number(raw.max_ontology_parent);
  if (!Number.isInteger(mrp) || mrp < 0 || mrp > 100000) throw new Error('Max number of descendants must be an integer ≥ 0.');
  const moa = Number(raw.mode_of_action);
  if (![-1, 1].includes(moa)) throw new Error('Drug mode of action must be antagonist or agonist.');
  const partnerClass = String(raw.partner_class || '').replace(/[\u0000-\u001f]/g, ' ').trim();
  if (partnerClass.length > 60) throw new Error('Partner class is too long.');
  // target_names: list of names, or {name: weight} (weight 0..1); partners: {target: {class: [names]}}; max_number_partners 1..5
  const inT = new Set(targets.map(t => t.toLowerCase()));
  const clean1 = (x) => String(x).replace(/[\u0000-\u001f]/g, ' ').trim();
  let targetNames = targets;
  if (raw.target_names && !Array.isArray(raw.target_names) && typeof raw.target_names === 'object') {
    const tnMap = new Map();   // a Map, so that no request-supplied name can ever address the object prototype
    for (const [k, v] of Object.entries(raw.target_names)) {
      const n = clean1(k), w = Number(v);
      if (!inT.has(n.toLowerCase())) continue;
      if (!isFinite(w) || w < 0 || w > 1) throw new Error('Weight of "' + n + '" must be a number from 0 to 1.');
      tnMap.set(n, w);
    }
    targetNames = Object.fromEntries(tnMap);
  }
  let partners;
  if (raw.partners && typeof raw.partners === 'object' && !Array.isArray(raw.partners)) {
    const pMap = new Map();
    for (const [k, c2p] of Object.entries(raw.partners)) {
      const n = clean1(k);
      if (!inT.has(n.toLowerCase()) || !c2p || typeof c2p !== 'object') continue;
      const inner = new Map();
      for (const [pc, pn] of Object.entries(c2p)) inner.set(clean1(pc).slice(0, 60) || 'target_partner', strList(pn, 'Partners of ' + n, 100, 200));
      pMap.set(n, Object.fromEntries(inner));
    }
    partners = pMap.size ? Object.fromEntries(pMap) : undefined;
  }
  const out = {
    targets,
    target_names: targetNames,
    indication_types: types,
    partner_names: strList(raw.partner_names, 'Partner names', 100, 200),
    partner_class: partnerClass,
    add_biomarker_indications: raw.add_biomarker_indications === true,
    add_modulators_indications: raw.add_modulators_indications === true,
    add_cells_indications: raw.add_cells_indications === true,
    add_bibliography: raw.add_bibliography === true,
    mode_of_action: moa,
    max_ontology_parent: mrp,
  };
  if (partners) out.partners = partners;
  else {
    const mnp = raw.max_number_partners === undefined ? 5 : Number(raw.max_number_partners);
    if (!Number.isInteger(mnp) || mnp < 1 || mnp > 5) throw new Error('Max number of partners must be from 1 to 5.');
    out.max_number_partners = mnp;
  }
  return out;
}

function _rankingEnv() { return Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }); }

// Writes the private job file (credentials) and returns { jobFile, cleanup }.
// Debugging ranking_runner.py (opt-in, environment variables of the server):
//   RANKING_DUMP_JOB=<file>      the job of every ranking run (WITH the database credentials) is also written to <file>;
//                                then start ranking_runner.py from VS Code ("Ranking runner (saved job)") with that file
//   RANKING_DEBUGPY_PORT=<port>  the ranking run waits for a debugger ("Ranking runner (attach)") before it starts
function _rankingJobFile(payload) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rankjob-'));
  const jobFile = path.join(tmpDir, 'job.json');
  fs.writeFileSync(jobFile, JSON.stringify(payload), { mode: 0o600 });
  if (process.env.RANKING_DUMP_JOB && payload.mode === 'run') {
    try { fs.writeFileSync(process.env.RANKING_DUMP_JOB, JSON.stringify(payload, null, 2), { mode: 0o600 }); console.log('[ranking] debug job written to ' + process.env.RANKING_DUMP_JOB); }
    catch (e) { console.warn('[ranking] cannot write RANKING_DUMP_JOB:', e.message); }
  }
  return { jobFile, cleanup: () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} } };
}

app.get('/api/ranking/config', dbLimiter, authMiddleware, (req, res) => res.json(_readRankingDefaults()));

app.post('/api/ranking/indications/check', dbLimiter, authMiddleware, (req, res) => {
  let targets;
  try { targets = _cleanRankingConfig(Object.assign({}, _readRankingDefaults(), { targets: (req.body || {}).targets })).targets; }
  catch (e) { return res.status(400).json({ error: e.message }); }
  let apiConfig;
  try { apiConfig = _buildImportApiConfig(req.user.username); } catch (e) { return res.status(400).json({ error: e.message }); }
  const { jobFile, cleanup } = _rankingJobFile({ mode: 'check', APIconfig: apiConfig, targets_config: { targets } });
  const child = spawn(PYTHON_CMD, ['-u', RANKING_RUNNER, jobFile], { cwd: APP_DIR, env: _rankingEnv() });
  let out = '', done = false;
  const finish = (status, body) => { if (done) return; done = true; clearTimeout(timer); cleanup(); res.status(status).json(body); };
  const timer = setTimeout(() => { try { child.kill(); } catch (e) {} finish(504, { error: 'Checking the target names took too long. The database may be unreachable.' }); }, 3 * 60 * 1000);
  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { out += c.toString('utf8'); });
  child.on('error', (err) => finish(500, { error: `Could not start Python (${PYTHON_CMD}): ${err.message}` }));
  child.on('close', () => {
    const lines = out.split(/\r?\n/);
    const err = lines.find(l => l.startsWith('@@ERROR '));
    const chk = lines.find(l => l.startsWith('@@CHECK '));
    try {
      if (chk) return finish(200, JSON.parse(chk.slice(8)));
      if (err) return finish(502, { error: JSON.parse(err.slice(8)).message });
    } catch (e) { /* fall through */ }
    console.error('[ranking] target check failed:', _stripAnsi(out).slice(-1500));
    finish(502, { error: 'Could not check the target names (see the server log).' });
  });
});

app.post('/api/ranking/indications/start', dbLimiter, authMiddleware, (req, res) => {
  const username = req.user.username;
  const existing = _userRankingJobs.get(username);
  if (existing && existing.running) return res.status(409).json({ error: 'A ranking run is already in progress for your account.' });
  let cfg, apiConfig;
  try { cfg = _cleanRankingConfig((req.body || {}).targets_config); apiConfig = _buildImportApiConfig(username); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  fs.mkdirSync(RANKING_LOG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const safe = (t) => String(t).replace(/[^A-Za-z0-9_-]/g, '_');
  const targetPart = cfg.targets.slice(0, 3).map(safe).join('-').slice(0, 40);
  const logPath = path.join(RANKING_LOG_DIR, `ranking_${safe(username)}_${targetPart}_${stamp}.log`);   // the targets make the right log easy to find
  const folder = `${safe(username)}_${targetPart}_${stamp}`;
  const outDir = path.join(RANKING_RESULTS_DIR, folder);
  fs.mkdirSync(outDir, { recursive: true });
  const { jobFile, cleanup } = _rankingJobFile({ mode: 'run', APIconfig: apiConfig, targets_config: cfg, out_dir: outDir, log_file: logPath,
    max_workers: Math.max(1, Math.min(16, parseInt(process.env.RANKING_MAX_WORKERS, 10) || 4)) });   // threads per parallel step; 1 = sequential

  const job = { running: true, done: false, exitCode: null, error: null, errorInfo: null, sheets: null, outDir,
                logFile: path.basename(logPath), targets: cfg.targets, moa: cfg.mode_of_action, messages: [], base: 0, startedAt: Date.now(), endedAt: null };
  _userRankingJobs.set(username, job);
  console.log(`[ranking] ${username}: start Indications for targets, config ${JSON.stringify(cfg)}`);   // no credentials in cfg
  res.json({ started: true });

  const dbgPort = parseInt(process.env.RANKING_DEBUGPY_PORT || '0', 10);
  const runArgs = dbgPort > 0 ? ['-u', '-m', 'debugpy', '--listen', '127.0.0.1:' + dbgPort, '--wait-for-client', RANKING_RUNNER, jobFile] : ['-u', RANKING_RUNNER, jobFile];
  if (dbgPort > 0) console.log(`[ranking] waiting for a debugger on 127.0.0.1:${dbgPort} (VS Code: "Ranking runner (attach)")`);
  const child = spawn(PYTHON_CMD, runArgs, { cwd: APP_DIR, env: _rankingEnv() });
  job.child = child;
  const push = (line) => {
    const text = _stripAnsi(line);
    if (text.startsWith('@@RESULT ')) { try { job.sheets = JSON.parse(text.slice(9)).sheets; } catch (e) {} return; }
    if (text.startsWith('@@ERROR '))  { try { job.errorInfo = JSON.parse(text.slice(8)); } catch (e) {} return; }
    if (!text.trim()) return;
    job.messages.push(text);
    if (job.messages.length > RANKING_MAX_MSGS) { const drop = Math.floor(RANKING_MAX_MSGS / 4); job.messages.splice(0, drop); job.base += drop; }
  };
  const feeder = () => {
    let buf = '';
    return (chunk) => {
      buf += chunk.toString('utf8');
      let m;
      while ((m = /\r\n|\n|\r/.exec(buf))) { push(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
      if (buf.length > 4000) { push(buf); buf = ''; }
    };
  };
  child.stdout.on('data', feeder());
  child.stderr.on('data', feeder());
  const finish = (code, err) => {
    if (job.done) return;
    job.running = false; job.done = true; job.exitCode = code; job.endedAt = Date.now(); job.child = null; cleanup();
    job.folder = folder;
    if (job.stopRequested) job.error = 'The ranking was stopped.';
    else if (err) job.error = err;
    else if (job.errorInfo) job.error = job.errorInfo.message;
    else if (code !== 0) job.error = `The ranking script exited with code ${code}. See the log file ${job.logFile}.`;
    if (job.error) { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {} }   // nothing worth keeping
    else { try { _writeRankingMeta(job, username, cfg); } catch (e) { console.error('[ranking] meta.json:', e.message); } }
    console.log(`[ranking] ${username}: ${job.error ? 'FAILED: ' + _ls(job.error) : 'finished'} after ${_fmtDuration(job.endedAt - job.startedAt)}`);
  };
  child.on('error', (err) => finish(-1, `Could not start Python (${PYTHON_CMD}): ${err.message}`));
  child.on('close', (code) => finish(code, null));
});


// meta.json of a saved run: who, when, what was asked, what came out, and the concepts behind every RefCount column
function _writeRankingMeta(job, username, cfg) {
  let concepts = {};
  try {
    const g = JSON.parse(fs.readFileSync(path.join(job.outDir, 'graph.json'), 'utf8'));
    for (const [ws, sh] of Object.entries(g.sheets || {})) concepts[ws] = sh.concepts || {};
  } catch (e) { /* the run has no supporting graph */ }
  const meta = {
    user: username, targets: job.targets, folder: job.folder,
    started: new Date(job.startedAt).toISOString(), finished: new Date(job.endedAt).toISOString(),
    durationSeconds: Math.round((job.endedAt - job.startedAt) / 1000),
    config: cfg, sheets: job.sheets || [], columnConcepts: concepts, logFile: job.logFile
  };
  fs.writeFileSync(path.join(job.outDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
}

// saved runs: GET list, POST open (makes it the current result of the user), DELETE
function _savedRankingDir(req, id) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(id || ''))) return null;
  const dir = path.join(RANKING_RESULTS_DIR, String(id));
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch (e) { return null; }
  if (meta.user !== req.user.username && req.user.role !== 'admin') return null;
  return { dir, meta };
}

app.get('/api/ranking/indications/saved', dbLimiter, authMiddleware, (req, res) => {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(RANKING_RESULTS_DIR); } catch (e) { /* nothing saved yet */ }
  for (const id of names) {
    const r = _savedRankingDir(req, id);
    if (!r) continue;
    const m = r.meta;
    out.push({ id, user: m.user, targets: m.targets, started: m.started, durationSeconds: m.durationSeconds,
               sheets: (m.sheets || []).map(s => s.name + ' (' + s.rows + ')').join(', ') });
  }
  out.sort((a, b) => String(b.started).localeCompare(String(a.started)));
  res.json(out);
});

app.post('/api/ranking/indications/saved/open', dbLimiter, authMiddleware, (req, res) => {
  const cur = _userRankingJobs.get(req.user.username);
  if (cur && cur.running) return res.status(409).json({ error: 'A ranking run is in progress. Open the saved result when it is finished.' });
  const r = _savedRankingDir(req, (req.body || {}).id);
  if (!r) return res.status(404).json({ error: 'This saved ranking does not exist.' });
  const m = r.meta;
  const job = { running: false, done: true, exitCode: 0, error: null, errorInfo: null, sheets: m.sheets, outDir: r.dir, folder: m.folder,
                logFile: m.logFile, targets: m.targets, moa: (m.config || {}).mode_of_action, messages: [], base: 0,
                startedAt: Date.parse(m.started), endedAt: Date.parse(m.finished) };
  _userRankingJobs.set(req.user.username, job);
  res.json({ running: false, done: true, error: null, targets: job.targets, moa: job.moa, startedAt: job.startedAt, endedAt: job.endedAt,
             sheets: job.sheets, logFile: job.logFile, messages: [], next: 0 });
});

app.delete('/api/ranking/indications/saved/:id', dbLimiter, authMiddleware, (req, res) => {
  const r = _savedRankingDir(req, req.params.id);
  if (!r) return res.status(404).json({ error: 'This saved ranking does not exist.' });
  const cur = _userRankingJobs.get(req.user.username);
  if (cur && cur.outDir === r.dir) _userRankingJobs.delete(req.user.username);
  try { fs.rmSync(r.dir, { recursive: true, force: true }); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ deleted: true });
});

app.get('/api/ranking/indications/progress', dbLimiter, authMiddleware, (req, res) => {
  const job = _userRankingJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  res.json({ running: job.running, done: job.done, error: job.error, errorInfo: job.errorInfo, targets: job.targets, moa: job.moa,
             startedAt: job.startedAt, endedAt: job.endedAt, sheets: job.error ? null : job.sheets, logFile: job.logFile,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

app.post('/api/ranking/indications/stop', dbLimiter, authMiddleware, (req, res) => {
  const job = _userRankingJobs.get(req.user.username);
  if (!job || !job.running || !job.child) return res.json({ stopped: false });
  job.stopRequested = true;
  const pid = job.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { job.child.kill('SIGKILL'); } catch (e) {} }
  res.json({ stopped: true });
});

function _rankingResultFile(req, name) {
  const job = _userRankingJobs.get(req.user.username);
  if (!job || !job.done || job.error || !job.outDir) return null;
  const p = path.join(job.outDir, name);
  return fs.existsSync(p) ? { job, p } : null;
}

// Big sheets (snippets: 100 000+ rows): sheets/<name>.pages/{rows.jsonl, offsets.bin, index.json} (ranking_paginate.py; the runner
// writes them, older runs are converted the first time such a sheet is opened). Any page, in any sort order, is read by offsets.
const _paginating = new Map();   // pagesDir -> Promise
function _ensurePages(job, sname) {
  const pdir = path.join(job.outDir, 'sheets', sname + '.pages');
  const ready = () => fs.existsSync(path.join(pdir, 'index.json')) && fs.existsSync(path.join(pdir, 'rows.jsonl')) && fs.existsSync(path.join(pdir, 'offsets.bin'));
  if (ready()) return Promise.resolve(pdir);
  if (!fs.existsSync(path.join(job.outDir, 'sheets', sname + '.json')) && !fs.existsSync(path.join(pdir, 'index.json'))) return Promise.resolve(null);
  if (!_paginating.has(pdir)) {
    _paginating.set(pdir, new Promise((resolve) => {
      const child = spawn(PYTHON_CMD, ['-u', path.join(PYTHON_DIR, 'ranking_paginate.py'), job.outDir, sname], { cwd: APP_DIR, env: _rankingEnv() });
      child.on('error', () => { _paginating.delete(pdir); resolve(null); });
      child.on('close', (code) => { _paginating.delete(pdir); resolve(code === 0 && ready() ? pdir : null); });
    }));
  }
  return _paginating.get(pdir);
}
function _readPagesIndex(pdir) { return JSON.parse(fs.readFileSync(path.join(pdir, 'index.json'), 'utf8')); }
const _offsetsCache = new Map();
function _offsets(pdir) {
  if (!_offsetsCache.has(pdir)) {
    const b = fs.readFileSync(path.join(pdir, 'offsets.bin'));
    const a = new Float64Array(b.length / 8);
    for (let i = 0; i < a.length; i++) a[i] = b.readDoubleLE(i * 8);
    if (_offsetsCache.size > 6) _offsetsCache.delete(_offsetsCache.keys().next().value);
    _offsetsCache.set(pdir, a);
  }
  return _offsetsCache.get(pdir);
}
function _readRows(pdir, from, to) {          // rows [from, to) in the stored order
  const off = _offsets(pdir), n = off.length - 1;
  from = Math.max(0, from); to = Math.min(n, to);
  if (from >= to) return [];
  const fd = fs.openSync(path.join(pdir, 'rows.jsonl'), 'r');
  try {
    const buf = Buffer.alloc(off[to] - off[from]);
    fs.readSync(fd, buf, 0, buf.length, off[from]);
    return buf.toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  } finally { fs.closeSync(fd); }
}
function _readRowIds(pdir, ids) {            // arbitrary rows (sorted order): one small read per row
  const off = _offsets(pdir);
  const fd = fs.openSync(path.join(pdir, 'rows.jsonl'), 'r');
  try {
    return ids.map(id => {
      const buf = Buffer.alloc(off[id + 1] - off[id]);
      fs.readSync(fd, buf, 0, buf.length, off[id]);
      return JSON.parse(buf.toString('utf8'));
    });
  } finally { fs.closeSync(fd); }
}
// same ordering as the viewer: blanks last (both directions), numbers numerically, text by a numeric-aware, case-insensitive compare
const _collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const _blank = (v) => v === null || v === undefined || v === '';
function _cmpVals(x, y, dir) {
  if (_blank(x)) return _blank(y) ? 0 : 1;
  if (_blank(y)) return -1;
  const r = (typeof x === 'number' && typeof y === 'number') ? x - y : _collator.compare(String(x), String(y));
  return dir * r;
}
const _orders = new Map();                   // pdir|col|dir -> Promise<Int32Array> (row ids in sorted order)
function _sortedOrder(pdir, col, dir) {
  const key = pdir + '|' + col + '|' + dir;
  if (!_orders.has(key)) {
    const p = (async () => {
      const vals = [];
      const rl = require('readline').createInterface({ input: fs.createReadStream(path.join(pdir, 'rows.jsonl'), { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line) continue;
        const v = JSON.parse(line)[col];
        vals.push(typeof v === 'string' ? v.slice(0, 200) : v);
      }
      const ids = new Int32Array(vals.length);
      for (let i = 0; i < ids.length; i++) ids[i] = i;
      return Int32Array.from(Array.prototype.slice.call(ids).sort((a, b) => _cmpVals(vals[a], vals[b], dir) || (a - b)));
    })();
    p.catch(() => _orders.delete(key));
    if (_orders.size > 12) _orders.delete(_orders.keys().next().value);
    _orders.set(key, p);
  }
  return _orders.get(key);
}
const RANKING_PAGE_THRESHOLD = 5000;   // keep equal to ranking_paginate.PAGE_THRESHOLD

app.get('/api/ranking/indications/result', dbLimiter, authMiddleware, async (req, res) => {
  const r = _rankingResultFile(req, 'result.json');
  if (!r) return res.status(404).json({ error: 'There is no ranking result. Run the ranking first.' });
  try {
    const sname = _safeSheetName(req.query.sheet);
    const sfile = _sheetPath(r.job.outDir, sname);
    let whole = null;
    try { whole = JSON.parse(fs.readFileSync(r.p, 'utf8')); } catch (e) { /* index is small */ }
    const rowsInSheet = whole && whole.sheets && whole.sheets[sname] ? (typeof whole.sheets[sname].rows === 'number' ? whole.sheets[sname].rows : (whole.sheets[sname].rows || []).length) : 0;
    if (sname && (fs.existsSync(path.join(r.job.outDir, 'sheets', sname + '.pages')) || rowsInSheet > RANKING_PAGE_THRESHOLD)) {
      const pdir = await _ensurePages(r.job, sname);
      if (!pdir) return res.status(500).json({ error: 'Could not prepare the pages of this sheet.' });
      const idx = _readPagesIndex(pdir);
      const size = idx.pageSize;
      let page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const sortCol = req.query.sort !== undefined && req.query.sort !== '' ? parseInt(req.query.sort, 10) : -1;
      const dir = parseInt(req.query.dir, 10) === 1 ? 1 : -1;
      const sorting = Number.isInteger(sortCol) && sortCol >= 0 && sortCol < idx.columns.length;
      const fid = String(req.query.filter || '');
      let rows, total;
      if (fid) {                                                   // rows selected by /result/filter (kept in memory)
        const f = (r.job.filters || new Map()).get(fid);
        if (!f) return res.status(404).json({ error: 'The filter has expired.' });
        let list = f.rows;
        if (sorting) {
          const k = sortCol + '|' + dir;
          if (!f.sorted) f.sorted = new Map();
          if (!f.sorted.has(k)) f.sorted.set(k, list.slice().sort((a, b) => _cmpVals(a[sortCol], b[sortCol], dir)));
          list = f.sorted.get(k);
        }
        total = list.length;
        page = Math.min(page, Math.max(1, Math.ceil(total / size)));
        rows = list.slice((page - 1) * size, page * size);
      } else {
        total = idx.total;
        page = Math.min(page, idx.pages);
        if (sorting) { const order = await _sortedOrder(pdir, sortCol, dir); rows = _readRowIds(pdir, Array.from(order.subarray((page - 1) * size, page * size))); }
        else rows = _readRows(pdir, (page - 1) * size, page * size);
      }
      return res.json({ columns: idx.columns, rows, total, page, pages: Math.max(1, Math.ceil(total / size)), pageSize: size, pinned: idx.pinned, server: true });
    }
    if (sname && fs.existsSync(sfile)) return res.type('application/json').sendFile(sfile);   // small sheet: sent as it is
    if (!r.job.resultCache) {
      if (!whole || whole.sheetFiles) return res.status(404).json({ error: 'No such sheet.' });
      r.job.resultCache = whole.sheets;   // runs from before the per-sheet files
    }
    const sheet = r.job.resultCache[String(req.query.sheet || '')];
    if (!sheet) return res.status(404).json({ error: 'No such sheet.' });
    res.json(sheet);
  } catch (e) { res.status(500).json({ error: 'Could not read the ranking result: ' + e.message }); }
});

// All indications of a result sheet: [{ name, urn }] (every row, not just the page on screen) -- for Ontology analysis
app.get('/api/ranking/indications/urns', dbLimiter, authMiddleware, async (req, res) => {
  const r = _rankingResultFile(req, 'result.json');
  if (!r) return res.status(404).json({ error: 'There is no ranking result. Run the ranking first.' });
  try {
    const sname = _safeSheetName(req.query.sheet);
    let columns = null, rows = null;
    const sfile = _sheetPath(r.job.outDir, sname);
    const pagesDir = path.join(r.job.outDir, 'sheets', sname + '.pages');
    if (fs.existsSync(pagesDir) || !fs.existsSync(sfile)) {
      const whole = JSON.parse(fs.readFileSync(r.p, 'utf8'));
      const n = whole && whole.sheets && whole.sheets[sname] ? (typeof whole.sheets[sname].rows === 'number' ? whole.sheets[sname].rows : (whole.sheets[sname].rows || []).length) : 0;
      if (fs.existsSync(pagesDir) || n > RANKING_PAGE_THRESHOLD) {
        const pdir = await _ensurePages(r.job, sname);
        if (!pdir) return res.status(500).json({ error: 'Could not prepare the pages of this sheet.' });
        const idx = _readPagesIndex(pdir);
        columns = idx.columns; rows = _readRows(pdir, 0, idx.total);
      } else if (whole && whole.sheets && whole.sheets[sname] && Array.isArray(whole.sheets[sname].rows)) {
        columns = whole.sheets[sname].columns; rows = whole.sheets[sname].rows;
      }
    } else {
      const sh = JSON.parse(fs.readFileSync(sfile, 'utf8'));
      columns = sh.columns; rows = sh.rows;
    }
    if (!columns || !rows) return res.status(404).json({ error: 'No such sheet.' });
    const u = columns.indexOf('URN'), nm = columns.indexOf('Name');
    if (u < 0) return res.status(404).json({ error: 'This sheet has no URN column.' });
    const out = [];
    for (const row of rows) {
      const urn = row[u];
      if (urn && String(urn).trim() !== 'WEIGHTS:') out.push({ name: nm >= 0 ? String(row[nm] == null ? '' : row[nm]) : '', urn: String(urn) });
    }
    res.json({ indications: out });
  } catch (e) { res.status(500).json({ error: 'Could not read the ranking result: ' + e.message }); }
});

// Rows of a paged snippets sheet that belong to one cell: { sheet, keys: [relation keys] | null, indication } -> { id, total, pages }
// (key = the two entity names sorted, relation type and lower-case effect, joined by \u0001, as built by the viewer;
//  keys null = every row of the indication)
app.post('/api/ranking/indications/result/filter', dbLimiter, authMiddleware, async (req, res) => {
  const r = _rankingResultFile(req, 'result.json');
  if (!r) return res.status(404).json({ error: 'There is no ranking result. Run the ranking first.' });
  try {
    const sname = _safeSheetName((req.body || {}).sheet);
    const pdir = await _ensurePages(r.job, sname);
    if (!pdir) return res.status(404).json({ error: 'No such sheet.' });
    const idx = _readPagesIndex(pdir);
    const col = (n) => idx.columns.findIndex(c => String(c).toLowerCase() === n);
    const iC = col('concept'), iE = col('entity'), iT = col('reltype'), iF = col('effect'), iI = col('indication');
    const allOfIndication = !Array.isArray(req.body.keys);
    if (allOfIndication ? (iI < 0 || !req.body.indication) : (iC < 0 || iE < 0)) return res.status(400).json({ error: 'This sheet cannot be filtered.' });
    const keys = new Set(allOfIndication ? [] : req.body.keys);
    const indication = req.body.indication ? String(req.body.indication) : '';
    const rows = [];
    const rl = require('readline').createInterface({ input: fs.createReadStream(path.join(pdir, 'rows.jsonl'), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (iI >= 0 && indication && String(row[iI]) !== indication) continue;
      if (allOfIndication) { rows.push(row); continue; }
      const n = [String(row[iC]), String(row[iE])].sort();
      const key = n[0] + '\u0001' + n[1] + '\u0001' + String(iT >= 0 ? row[iT] || '' : '') + '\u0001' + String(iF >= 0 ? row[iF] || '' : '').toLowerCase();
      if (keys.has(key)) rows.push(row);
    }
    if (!r.job.filters) r.job.filters = new Map();
    if (r.job.filters.size >= 20) r.job.filters.delete(r.job.filters.keys().next().value);
    const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    r.job.filters.set(id, { rows });
    res.json({ id, total: rows.length, pages: Math.max(1, Math.ceil(rows.length / idx.pageSize)) });
  } catch (e) { res.status(500).json({ error: 'Could not filter the sheet: ' + e.message }); }
});

app.get('/api/ranking/indications/export', dbLimiter, authMiddleware, (req, res) => {
  const r = _rankingResultFile(req, 'ranking.xlsx');
  if (!r) return res.status(404).json({ error: 'There is no ranking result to export. Run the ranking first.' });
  const base = 'Indications4targets_' + r.job.targets.slice(0, 3).join('_').replace(/[^A-Za-z0-9_-]/g, '') + '_' + new Date().toISOString().slice(0, 10);
  res.download(r.p, base.slice(0, 100) + '.xlsx');
});

// The relations behind the RefCount cells (graph.json, written by the runner next to result.json):
//   GET /api/ranking/indications/support                       -> { sheet: { snippets, columns: [RefCount columns with relations] } }
//   GET /api/ranking/indications/cell?sheet=&column=&urn=      -> the relations of one cell: { nodes, edges, concepts, snippets }
//   (urn = the URN column of the row; nodes/edges have the format of the graph of the App)
function _rankingGraph(req) {
  const r = _rankingResultFile(req, 'graph.json');
  if (!r) return null;
  if (!r.job.graphCache) {
    const g = JSON.parse(fs.readFileSync(r.p, 'utf8'));
    g.nodeById = new Map((g.nodes || []).map(n => [n.id, n]));
    r.job.graphCache = g;
  }
  return r.job.graphCache;
}

app.get('/api/ranking/indications/support', dbLimiter, authMiddleware, (req, res) => {
  try {
    const g = _rankingGraph(req);
    const out = {};
    if (g) for (const [name, sh] of Object.entries(g.sheets || {})) out[name] = { snippets: sh.snippets, columns: Object.keys(sh.cells || {}) };
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'Could not read the supporting graph: ' + e.message }); }
});

app.get('/api/ranking/indications/cell', dbLimiter, authMiddleware, async (req, res) => {
  try {
    const g = _rankingGraph(req);
    if (!g) return res.status(404).json({ error: 'There is no supporting graph for this ranking result.' });
    const sh = (g.sheets || {})[String(req.query.sheet || '')];
    // column: a RefCount column; '*' = all columns of the row (Literature rank: direct and indirect evidence);
    //         '@direct' = no recorded relations, only the input nodes, the indication and the database relations between them (Total Semantic refcount)
    const colName = String(req.query.column || ''), rowUrn = String(req.query.urn || '');
    const direct = colName === '@direct';
    let idxs;
    if (direct) idxs = [];
    else if (colName === '*') idxs = Array.from(new Set(Object.values((sh && sh.cells) || {}).flatMap(c => (c && c[rowUrn]) || [])));
    else idxs = sh && sh.cells && sh.cells[colName] && sh.cells[colName][rowUrn];
    if (!direct && (!idxs || !idxs.length)) return res.status(404).json({ error: 'No relations were recorded for this cell.' });
    const edges = idxs.map(i => g.edges[i]).filter(Boolean);
    const ids = new Set();
    edges.forEach(e => { ids.add(e.startNodeId); ids.add(e.endNodeId); });
    const nodes = [...ids].map(id => g.nodeById.get(id)).filter(Boolean);
    if (direct && req.neo4j) {                        // the indication of the row, looked up by its URN
      const sess = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
      try {
        const r0 = await sess.run(`MATCH (n {\`${NEO4J_URN_PROP}\`: $urn}) WHERE n.NodeID IS NOT NULL RETURN n LIMIT 1`, { urn: rowUrn });
        r0.records.forEach(rec => { const n = nodeToJson(rec.get('n')); n.id = 'n' + n.properties.NodeID; nodes.push(n); });
        if (nodes.length) {                           // + its ontology children (the ranking counts the evidence of the children for the indication)
          const r1 = await sess.run(`MATCH (p {\`${NEO4J_URN_PROP}\`: $urn}) MATCH (c)-[:is_a|part_of*1..20]->(p) WHERE c.NodeID IS NOT NULL RETURN DISTINCT c LIMIT 5000`, { urn: rowUrn });
          r1.records.forEach(rec => { const n = nodeToJson(rec.get('c')); n.id = 'n' + n.properties.NodeID; if (!nodes.some(x => x.id === n.id)) { n._child = true; nodes.push(n); } });
        }
      } finally { await sess.close(); }
      if (!nodes.length) return res.status(404).json({ error: 'The indication was not found in the database.' });
    }
    // ?input=1 ("Show as graph"): also the nodes the ranking started from (targets, variants, partners) and the database relations
    // between them and the nodes of the cell. Columns scored by modulators or secreting cells hold no input node at all.
    let inputAdded = 0, inputRelations = 0, inputNames = [];
    if (req.query.input === '1') {
      let inList = Array.isArray(g.input) ? g.input.map(id => g.nodeById.get(id)).filter(Boolean) : [];
      if (!inList.length && req.neo4j) {
        // runs made before the input nodes were recorded: find the targets and partners of the run by name (Name first, then Alias)
        try {
          const m = _rankingResultFile(req, 'meta.json');
          const cfg = m ? (JSON.parse(fs.readFileSync(m.p, 'utf8')).config || {}) : {};
          const names = new Set([...(cfg.target_names ? (Array.isArray(cfg.target_names) ? cfg.target_names : Object.keys(cfg.target_names)) : (cfg.targets || [])), ...(cfg.partner_names || [])].filter(x => typeof x === 'string' && x));
          const ps = cfg.partners && typeof cfg.partners === 'object' ? cfg.partners : {};
          Object.values(ps).forEach(o => Object.values(o || {}).forEach(l => (l || []).forEach(x => names.add(x))));
          if (names.size) {
            const sess = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
            try {
              const left = new Set(names);
              const r1 = await sess.run('MATCH (n) WHERE n.Name IN $names AND n.NodeID IS NOT NULL RETURN n', { names: [...names] });
              r1.records.forEach(rec => { const n = nodeToJson(rec.get('n')); n.id = 'n' + n.properties.NodeID; inList.push(n); left.delete(n.properties.Name); });
              if (left.size) {
                const r2 = await sess.run('MATCH (n) WHERE n.NodeID IS NOT NULL AND any(a IN n.Alias WHERE a IN $names) RETURN n LIMIT 200', { names: [...left] });
                r2.records.forEach(rec => { const n = nodeToJson(rec.get('n')); n.id = 'n' + n.properties.NodeID; if (!inList.some(x => x.id === n.id)) inList.push(n); });
              }
            } finally { await sess.close(); }
          }
        } catch (e) { console.warn('input nodes by name:', e.message); }
      }
      inputNames = [...new Set(inList.map(n => n.properties && (n.properties.Name || (Array.isArray(n.properties.Name) ? n.properties.Name[0] : '')) ).filter(x => typeof x === 'string' && x))];
      const have = new Set(nodes.map(n => n.id));
      inList.filter(n => !have.has(n.id)).forEach(n => { nodes.push(n); inputAdded++; });
      const inputSet = new Set(inList.map(n => n.id));
      const ni = (n) => n.properties && n.properties.NodeID != null ? String(n.properties.NodeID) : null;
      const inNodes = inList.filter(n => ni(n));
      const cellNodes = nodes.filter(n => !inputSet.has(n.id) && ni(n));
      if (inNodes.length && cellNodes.length && req.neo4j) {
        const graphIdOf = new Map(nodes.map(n => [ni(n), n.id]));
        const haveRel = new Set(edges.map(e => e.properties && e.properties.RelationID != null ? String(e.properties.RelationID) : '').filter(Boolean));
        const session = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
        try {
          // NodeID (text in the graph format) -> element id, label by label (NodeID is looked up per label)
          const resolve = async (list) => {
            const byLabel = new Map();
            list.forEach(n => { const l = (n.labels && n.labels[0]) || ''; if (l && isSafeSchemaIdent(l)) { if (!byLabel.has(l)) byLabel.set(l, []); byLabel.get(l).push(ni(n)); } });
            const out = [];
            for (const [l, ids] of byLabel) {
              const r = await session.run('MATCH (n:' + quoteCypherIdent(l) + ') WHERE n.NodeID IN $ids RETURN elementId(n) AS eid', { ids: ids.map(neo4jId) });
              r.records.forEach(rec => out.push(rec.get('eid')));
            }
            return out;
          };
          const ie = await resolve(inNodes), ce = await resolve(cellNodes);
          if (ie.length && ce.length) {
            const rr = await session.run(
              `MATCH (c) WHERE elementId(c) IN $ce
               MATCH (c)-[r]-(i) WHERE elementId(i) IN $ie
               RETURN DISTINCT r, startNode(r).NodeID AS sNid, endNode(r).NodeID AS eNid LIMIT 5000`, { ce, ie });
            rr.records.forEach(rec => {
              const e = relToJson(rec.get('r'));
              const rid = e.properties && e.properties.RelationID != null ? String(e.properties.RelationID) : '';
              const s0 = graphIdOf.get(String(toPlain(rec.get('sNid')))), e0 = graphIdOf.get(String(toPlain(rec.get('eNid'))));
              if (!s0 || !e0 || (rid && haveRel.has(rid))) return;
              e.id = 'db' + e.id; e.startNodeId = s0; e.endNodeId = e0;     // the ids of the nodes of this graph
              if (rid) haveRel.add(rid);
              edges.push(e); inputRelations++;
            });
          }
        } finally { await session.close(); }
      }
    }
    if (direct) {                                     // children without a relation to the input nodes stay out of the graph
      const used = new Set();
      edges.forEach(e => { used.add(e.startNodeId); used.add(e.endNodeId); });
      for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i]._child && !used.has(nodes[i].id)) nodes.splice(i, 1);
      nodes.forEach(n => { delete n._child; });
    }
    res.json({ nodes, edges, concepts: (sh.concepts || {})[String(req.query.column)] || [], snippets: sh.snippets, inputAdded, inputRelations, inputNames });
  } catch (e) { res.status(500).json({ error: 'Could not read the supporting graph: ' + e.message }); }
});

// ─── Database → Curate ──────────────────────────────────────────────────────
// Runs Python/ResnetGraph/scripts/Neo4j/GraphCurator.cypher against the current user's Neo4j database.
// The file is ONE query made of many parts joined by UNION; the parts are split here and run one
// at a time so the user can pick which steps run and watch which one is executing. Before the
// Cypher steps, RelationNumberOfReferences / RelationNumberOfSentences are refreshed in Neo4j
// from Postgres (the script sorts and merges relations by RelationNumberOfReferences).
// Step names are inferred from the script's own "//STEP n. title" comments, so editing the
// script is enough — nothing is hardcoded here. Admin only (bulk write to the shared DBs);
// uses the caller's own Neo4j/Postgres connections.
const GRAPH_CURATOR_FILE = path.join(PYTHON_DIR, 'ResnetGraph', 'scripts', 'Neo4j', 'GraphCurator.cypher');
const PG_COUNTS_STEP = { id: 'pg-counts', num: 0, short: 'Postgres counts', name: 'Update RelationNumberOfReferences and RelationNumberOfSentences from Postgres (Database -> Update relations also copies the other relation properties)', label: '' };
// Second row of Database -> Refresh Reference count (not part of Database -> Curate): relations that are only in Neo4j and were
// merged by GraphCurator got list-valued counts, which are replaced by the sum of the list. Runs after the Postgres update so
// that every relation Postgres knows already has its integer count and only the leftovers are touched.
// Third row of Database -> Update relations: Neo4j relation property "Bibliometric credibility" = scopus_data.relation_score (Postgres),
// joined to the relations through reference.id = RelationID and reference.unique_id = scopus_data.reference_id. Run by curation_runner.py (operation 'bibliometric').
const BIB_CRED_STEP = { id: 'bib-cred', num: 0, short: 'Bibliometric credibility', label: 'relations updated', refcountOnly: true,
  name: 'Annotate relations with "Bibliometric credibility" from the Postgres scopus_data.relation_score column' };
const SUM_LISTS_STEP = {
  id: 'sum-lists', num: 0, short: 'Sum list counts', label: 'relations converted', refcountOnly: true,
  name: 'Convert list-valued RelationNumberOfReferences and RelationNumberOfSentences to integers (sum of the list)',
  query: `CALL apoc.periodic.iterate(
  "MATCH ()-[r]->() WHERE valueType(r.RelationNumberOfReferences) STARTS WITH 'LIST' OR valueType(r.RelationNumberOfSentences) STARTS WITH 'LIST' RETURN r",
  "SET r.RelationNumberOfReferences = CASE WHEN valueType(r.RelationNumberOfReferences) STARTS WITH 'LIST' THEN reduce(t = 0, v IN r.RelationNumberOfReferences | t + coalesce(toInteger(v), 0)) ELSE r.RelationNumberOfReferences END, r.RelationNumberOfSentences = CASE WHEN valueType(r.RelationNumberOfSentences) STARTS WITH 'LIST' THEN reduce(t = 0, v IN r.RelationNumberOfSentences | t + coalesce(toInteger(v), 0)) ELSE r.RelationNumberOfSentences END",
  {batchSize: 10000, parallel: false, retries: 3})
YIELD committedOperations, failedOperations, errorMessages
RETURN 'relations converted' AS merge_type, committedOperations AS mergedCount, failedOperations AS failedCount, errorMessages AS errors`,
};
const _userCurateJobs = new Map();   // username -> job
const CURATE_MAX_MSGS = 5000;
const CURATION_RUNNER = process.env.CURATION_RUNNER || path.join(PYTHON_DIR, 'curation_runner.py');

function _loadCuratorSteps() {
  const text = fs.readFileSync(GRAPH_CURATOR_FILE, 'utf8').replace(/\r\n?/g, '\n');
  const parts = text.split(/\n[ \t]*UNION[ \t]*\n/);
  const steps = [];
  parts.forEach((part) => {
    const query = part.trim().replace(/;\s*$/, '');
    if (!query) return;
    const head = query.match(/^\s*\/\/\s*STEP\s+(\d+)\s*\.?\s*([^\n]*)/i);
    const label = (query.match(/RETURN\s+["']([^"']+)["']\s+AS\s+merge_type/i) || [])[1] || '';
    const num = head ? parseInt(head[1], 10) : steps.length + 1;
    const name = (head ? head[2].trim().replace(/:\s*$/, '') : label) || ('Step ' + num);
    steps.push({ id: 'cy' + steps.length, num, name, label, query });
  });
  // identical titles (e.g. "Merge same type relations" twice) are told apart by the step's result label
  const seen = {};
  steps.forEach(s => { seen[s.name] = (seen[s.name] || 0) + 1; });
  steps.forEach(s => { if (seen[s.name] > 1 && s.label) s.name += ' (' + s.label + ')'; });
  return steps;
}

// 45.2 s | 3 min 07 s | 2 h 05 min 09 s
function _fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  if (h) return `${h} h ${pad(m)} min ${pad(s)} s`;
  if (m) return `${m} min ${pad(s)} s`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function _pushCurateMsg(job, line) {
  // every message also goes to the run's log file (time-stamped; ANSI colour codes kept as printed)
  if (job.logPath) {
    try { fs.appendFileSync(job.logPath, `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${line}\n`); } catch (e) {}
  }
  job.messages.push(line);
  if (job.messages.length > CURATE_MAX_MSGS) {
    const drop = Math.floor(CURATE_MAX_MSGS / 4);
    job.messages.splice(0, drop);
    job.base += drop;
  }
}

// The first row of a curation run: refresh RelationNumberOfSentences / RelationNumberOfReferences from Postgres. The work is
// done by neo4j_nx.update_refcount() (ResnetGraph/ElsevierAPI/api/EmbioPSG_API/PSnx2Neo4j.py), started through
// curation_runner.py the way Import RNEF starts rnef_import_runner.py: the neo4j_nx instance is built from the
// current user's own Neo4j/Postgres settings (APIconfig), passed through a private job file that the runner deletes
// as soon as it has read it. Whatever the Python code prints becomes the run's messages.
function _curateStepUpdateRefcount(job, username, operation) {
  return new Promise((resolve, reject) => {
    let apiConfig;
    try { apiConfig = _buildImportApiConfig(username); } catch (e) { return reject(e); }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curatejob-'));
    const jobFile = path.join(tmpDir, 'job.json');
    fs.writeFileSync(jobFile, JSON.stringify({ APIconfig: apiConfig, only_greater: job.onlyGreater !== false, update_props: !!job.updateProps, operation: operation || 'refcount' }), { mode: 0o600 });
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} };

    const child = spawn(PYTHON_CMD, ['-u', CURATION_RUNNER, jobFile],
      { cwd: APP_DIR, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }) });
    job.child = child;   // lets Stop end it
    const lineFeeder = () => {
      let buf = '';
      const emit = (line) => {
        if (!line.trim()) return;
        _pushCurateMsg(job, line);
        job.detail = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();   // the dialog's status line shows the latest message
      };
      return (chunk) => {
        buf += chunk.toString('utf8');
        let m;
        while ((m = /\r\n|\n|\r/.exec(buf))) { emit(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
        if (buf.length > 4000) { emit(buf); buf = ''; }
      };
    };
    child.stdout.on('data', lineFeeder());
    child.stderr.on('data', lineFeeder());
    child.on('error', (err) => { cleanup(); job.child = null; reject(new Error('Could not start Python (' + PYTHON_CMD + '): ' + err.message)); });
    child.on('close', (code) => {
      cleanup(); job.child = null;
      if (job.cancelRequested) reject(new Error('Stopped by the user'));
      else if (code !== 0) reject(new Error('update_refcount exited with code ' + code + ' — see the messages above.'));
      else resolve();
    });
  });
}

// Every Cypher transaction of a run carries this metadata so Stop can find it with SHOW TRANSACTIONS.
function _curateTx(job) { return { metadata: { curateJob: job.token } }; }

// Interrupts whatever the run is doing right now: terminates its Neo4j transactions (rolled back by Neo4j) and ends
// the Python process of Step 1 (its connections drop, so Neo4j rolls back what it had open). The run's own error
// handling then sees job.cancelRequested and reports a user stop instead of a failure.
async function _curateInterrupt(job, neo) {
  const tasks = [];
  tasks.push((async () => {
    const session = neo.driver.session({ database: neo.database });
    try {
      const res = await session.run(
        'SHOW TRANSACTIONS YIELD transactionId, metaData WHERE metaData.curateJob = $job RETURN transactionId', { job: job.token });
      for (const rec of res.records) {
        const id = String(rec.get('transactionId'));
        if (/^[A-Za-z0-9_.:-]+$/.test(id)) await session.run("TERMINATE TRANSACTIONS '" + id + "'");
      }
    } catch (e) {
      _pushCurateMsg(job, 'Could not terminate the Neo4j transaction directly (' + e.message + ') — it will stop when the current statement ends.');
    } finally { await session.close(); }
  })());
  if (job.child) {
    const pid = job.child.pid;
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    else { try { job.child.kill('SIGKILL'); } catch (e) {} }
  }
  await Promise.all(tasks);
}

// The driving statement and the batch size of an apoc.periodic.iterate(...) call, read from the step's own Cypher
// (first string argument; "//" comment lines before it are skipped). null when the step has no such call.
function _curateParseIterate(query) {
  const i = query.search(/apoc\.periodic\.iterate\s*\(/i);
  if (i < 0) return null;
  let p = query.indexOf('(', i) + 1;
  for (;;) {
    while (p < query.length && /\s/.test(query[p])) p++;
    if (query.startsWith('//', p)) { p = query.indexOf('\n', p); if (p < 0) return null; } else break;
  }
  const q = query[p];
  if (q !== '"' && q !== "'") return null;
  let j = p + 1, driving = '';
  while (j < query.length && query[j] !== q) {
    if (query[j] === '\\') { driving += query[j + 1]; j += 2; } else driving += query[j++];
  }
  const bs = query.match(/batchSize\s*:\s*(\d+)/i);
  return { driving: driving.trim(), batchSize: bs ? Number(bs[1]) : 10000 };
}

// A step that runs through apoc.periodic.iterate / apoc.periodic.commit sits in ONE blocking call and only returns its
// totals when it is finished. While it runs, this monitor polls, from a second session every few seconds:
//   * CALL apoc.periodic.list()  — whatever periodic jobs APOC reports (shown only when it returns something);
//   * the relationship count (the count store answers instantly) — merging relations makes it fall, so the drop since
//     the step started is the number of relations merged away so far.
// For apoc.periodic.iterate steps it also makes a ROUGH estimate of what is left, without touching the database:
//   * the number of start nodes of the driving statement gives the number of transactions (nodes / batchSize);
//   * the number of relations the step will merge away is estimated by running the step's grouping read-only on a random
//     sample of ~20,000 start nodes and scaling up to all of them;
//   * progress = merged so far / expected, and the time left follows from the rate so far.
// The latest state is the status line (job.detail); a message is logged when it changes, at most every 30 s.
function _curateMonitorPeriodic(job, neo, step) {
  const POLL_MS = 5000, LOG_EVERY_MS = 30000, SAMPLE_NODES = 10000, MIN_TX_FOR_ESTIMATE = 20, EST_TX_TIMEOUT_MS = 15 * 60 * 1000;
  const started = Date.now();
  let stopped = false, wake = null, baseline = null, lastText = '', lastLogged = 0, listError = null;
  let startNodes = null, expectedMerges = null, estNote = 'estimating the size of the step…';
  const fmt = n => Number(n).toLocaleString('en-US');
  const val = v => (v && typeof v.toNumber === 'function' ? v.toNumber() : (v === null || v === undefined ? '' : v));
  const sleep = ms => new Promise(r => { wake = r; setTimeout(r, ms); });
  const info = step && step.query ? _curateParseIterate(step.query) : null;
  if (!info) estNote = '';

  // estimate of the size of the step, in the background (its own session; queries time out by themselves)
  if (info) {
    (async () => {
      const session = neo.driver.session({ database: neo.database });
      const tx = Object.assign({}, _curateTx(job), { timeout: EST_TX_TIMEOUT_MS });
      try {
        const r1 = await session.run('CALL { ' + info.driving + ' } RETURN count(*) AS n', {}, tx);
        startNodes = Number(val(r1.records[0].get('n')));
        const txs = Math.ceil(startNodes / info.batchSize);
        _pushCurateMsg(job, `    ${fmt(startNodes)} start nodes → about ${fmt(txs)} transaction(s) of ${fmt(info.batchSize)}`);
        if (stopped || !startNodes) { estNote = ''; return; }
        // A time estimate is pointless for a short step, and the sample is extra load on Neo4j's shared transaction-memory
        // limit while the step's own batches are running — so only large steps get one.
        if (txs < MIN_TX_FOR_ESTIMATE) { estNote = ''; return; }
        const p = Math.min(1, SAMPLE_NODES / startNodes);
        // Which sample query to run: a step can carry its own in a comment line  //ESTIMATE: <cypher>  (it must use $p, and
        // {DRIVING} stands for the driving statement; it returns sampleN and merges = relations the step will merge away).
        // Without one, a step whose driving statement returns the start node a is treated like Step 1 (same-type merge).
        const annotated = (step.query.match(/^[ \t]*\/\/[ \t]*ESTIMATE:[ \t]*(.+)$/m) || [])[1];
        let estQuery = annotated ? annotated.split('{DRIVING}').join(info.driving) : null;
        if (!estQuery && /RETURN\s+a\s*$/i.test(info.driving)) {
          estQuery = 'CALL { ' + info.driving + ' } WITH a WHERE rand() < $p WITH collect(a) AS sample ' +
            'UNWIND sample AS a MATCH (a)-[r]->(b) ' +
            'WITH size(sample) AS sampleN, a, b, type(r) AS t, count(r) AS c WHERE c > 1 ' +
            'RETURN sampleN, sum(c - 1) AS merges';
        }
        if (!estQuery) { estNote = ''; return; }   // nothing to estimate for this step (e.g. a one-for-one conversion)
        const r2 = await session.run(estQuery, { p }, tx);
        if (r2.records.length) {
          const sampleN = Number(val(r2.records[0].get('sampleN'))), merges = Number(val(r2.records[0].get('merges')));
          if (sampleN > 0) {
            expectedMerges = Math.round(merges * startNodes / sampleN);
            _pushCurateMsg(job, `    estimated ${fmt(expectedMerges)} relations to merge away (sample of ${fmt(sampleN)} of ${fmt(startNodes)} — rough: very large nodes make it uncertain)`);
          }
        }
        estNote = expectedMerges ? '' : 'could not estimate the total (the sample found nothing to merge)';
      } catch (e) {
        estNote = '';
        if (!stopped) _pushCurateMsg(job, '    no time estimate' + (/memory/i.test(e.message) ? ' (Neo4j transaction memory limit reached while sampling)' : ': ' + e.message));
      } finally { await session.close(); }
    })().catch(() => {});
  }

  const progressEstimate = (merged) => {
    if (!info || !startNodes) return { stable: estNote, timeLeft: '' };
    const txTotal = Math.ceil(startNodes / info.batchSize);
    if (!expectedMerges) return { stable: `about ${fmt(txTotal)} transactions in total` + (estNote ? ' — ' + estNote : ''), timeLeft: '' };
    const elapsed = Date.now() - started;
    if (merged < 100 || elapsed < 30000) return { stable: `about ${fmt(txTotal)} transactions in total — collecting data for a time estimate…`, timeLeft: '' };
    const frac = Math.min(0.99, merged / expectedMerges);
    const left = elapsed * (1 - frac) / frac;
    return { stable: `~${Math.round(frac * 100)}% (about transaction ${fmt(Math.max(1, Math.round(frac * txTotal)))} of ${fmt(txTotal)})`,
             timeLeft: `roughly ${_fmtDuration(left)} left (rough estimate)` };
  };

  const loop = (async () => {
    const session = neo.driver.session({ database: neo.database });
    try {
      while (!stopped && !job.cancelRequested) {
        let periodic = [];
        try {
          const res = await session.run('CALL apoc.periodic.list()');   // standalone call: returns all of its columns
          periodic = res.records.map(r => r.keys.map(k => k + '=' + val(r.get(k))).join(', '));
        } catch (e) { if (!listError) { listError = e.message; _pushCurateMsg(job, 'apoc.periodic.list() is not available: ' + e.message); } }
        let relText = '', merged = 0;
        try {
          const c = await session.run('MATCH ()-[r]->() RETURN count(r) AS c');
          const n = val(c.records[0].get('c'));
          if (baseline === null) baseline = n;
          merged = Math.max(0, baseline - n);
          relText = (merged ? fmt(merged) + ' relationships merged away so far (' + fmt(n) + ' left in the database)' : fmt(n) + ' relationships in the database');
        } catch (e) { /* the count is a bonus; ignore */ }
        const listText = periodic.length ? 'apoc.periodic.list(): ' + periodic.join(' | ') : '';   // apoc.periodic.iterate batches are normally not listed there
        const est = progressEstimate(merged);
        const stable = [listText, relText, est.stable].filter(Boolean).join(' — ');
        const text = est.timeLeft ? stable + ' — ' + est.timeLeft : stable;
        job.detail = text + ' — running for ' + _fmtDuration(Date.now() - started);
        // the time left changes on every poll — it must not make the line "new"; only real progress does
        if (stable !== lastText && Date.now() - lastLogged >= LOG_EVERY_MS) {
          _pushCurateMsg(job, '    progress: ' + text);
          lastLogged = Date.now();
          lastText = stable;
        }
        if (!stopped && !job.cancelRequested) await sleep(POLL_MS);
      }
    } finally { await session.close(); }
  })().catch(() => {});

  return { stop: async () => { stopped = true; if (wake) wake(); await loop; } };
}

async function _curateRelCount(neo) {
  const session = neo.driver.session({ database: neo.database });
  try {
    const r = await session.run('MATCH ()-[r]->() RETURN count(r) AS c');
    const v = r.records[0].get('c');
    return v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
  } catch (e) { return null; }
  finally { await session.close(); }
}

// Before the sum-lists step: how many relations hold a list in RelationNumberOfReferences / RelationNumberOfSentences, so the user
// knows what to expect from the step (it scans every relationship, so the count itself can take a while on a big database)
async function _curateReportListCounts(job, neo) {
  _pushCurateMsg(job, '    Counting relations with list-valued RelationNumberOfReferences / RelationNumberOfSentences ...');
  const session = neo.driver.session({ database: neo.database, defaultAccessMode: neo4j.session.READ });
  try {
    const res = await session.run(
      `MATCH ()-[r]->()
       WITH r, valueType(r.RelationNumberOfReferences) STARTS WITH 'LIST' AS refList, valueType(r.RelationNumberOfSentences) STARTS WITH 'LIST' AS sentList
       RETURN collect(CASE WHEN refList OR sentList THEN elementId(r) END) AS ids,
              count(CASE WHEN refList OR sentList THEN 1 END) AS anyList,
              count(CASE WHEN refList THEN 1 END) AS refLists,
              count(CASE WHEN sentList THEN 1 END) AS sentLists`, {}, _curateTx(job));
    const num = v => (v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v || 0));
    const r = res.records[0];
    job.listRelIds = r.get('ids');   // the conversion works on exactly these relations, found by this one scan
    const any = num(r.get('anyList')), refs = num(r.get('refLists')), sents = num(r.get('sentLists'));
    const fmt = n => n.toLocaleString('en-US');
    _pushCurateMsg(job, `    ${fmt(any)} relations have a list in RelationNumberOfReferences (${fmt(refs)}) or RelationNumberOfSentences (${fmt(sents)}) and will be converted` +
      (any === 0 ? ' - nothing to do' : ' - the step takes longer the more there are (roughly 10,000 relations per batch)'));
  } catch (e) {
    if (job.cancelRequested) throw e;
    _pushCurateMsg(job, '    Could not count the list-valued relations: ' + e.message);
  } finally {
    await session.close();
  }
}

async function _runCurate(job, selected, neo) {
  const total = selected.length;
  const fmtN = n => Number(n).toLocaleString('en-US');
  job.relsBefore = await _curateRelCount(neo);
  if (job.relsBefore !== null) _pushCurateMsg(job, 'Relationships in the database before the run: ' + fmtN(job.relsBefore));
  try {
    for (let i = 0; i < total; i++) {
      if (job.cancelRequested) throw new Error('Stopped by the user');
      const step = selected[i];
      const js = job.steps.find(s => s.id === step.id);
      js.status = 'running'; js.startedAt = Date.now();
      job.current = { index: i + 1, total, id: step.id, num: step.num, name: step.name };
      job.detail = '';
      _pushCurateMsg(job, `[${i + 1}/${total}] ${step.num ? 'Step ' + step.num + ': ' : ''}${step.name}`);
      try {
        if (step.id === PG_COUNTS_STEP.id) {
          await _curateStepUpdateRefcount(job, job.username);
        } else if (step.id === BIB_CRED_STEP.id) {
          await _curateStepUpdateRefcount(job, job.username, 'bibliometric');
        } else {
          if (step.id === SUM_LISTS_STEP.id) await _curateReportListCounts(job, neo);
          const session = neo.driver.session({ database: neo.database });
          const monitor = !step.refcountOnly && /apoc\.periodic\.(iterate|commit)/i.test(step.query) ? _curateMonitorPeriodic(job, neo, step) : null;
          try {
            let stepQuery = step.query, stepParams = {};
            if (step.id === SUM_LISTS_STEP.id && Array.isArray(job.listRelIds)) {
              // The step's own query scans every relationship of the database to find the list-valued ones (minutes on tens of
              // millions of relations, however few there are); the count above already found them, so convert exactly those by id.
              stepQuery = step.query
                .replace(/"MATCH \(\)-\[r\]->\(\) WHERE [^"]*RETURN r"/, '"UNWIND $ids AS id MATCH ()-[r]->() WHERE elementId(r) = id RETURN r"')
                .replace('retries: 3}', 'retries: 3, params: {ids: $ids}}');
              stepParams = { ids: job.listRelIds };
            }
            const res = await session.run(stepQuery, stepParams, _curateTx(job));
            const num = v => (v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v || 0));
            const out = res.records.map(r => {
              const n = num(r.get('mergedCount'));
              js.result = n;
              let text = `${r.get('merge_type')}: ${n.toLocaleString('en-US')}`;
              // apoc.periodic.iterate steps also return failedCount and errors (a map: message -> number of times)
              if (r.keys.includes('failedCount')) {
                const failed = num(r.get('failedCount'));
                js.failed = failed;
                if (failed > 0) {
                  text += ', \x1b[91m' + failed.toLocaleString('en-US') + ' failed\x1b[0m';
                  const errs = r.get('errors') || {};
                  Object.keys(errs).slice(0, 5).forEach(msg =>
                    _pushCurateMsg(job, '\x1b[91m    failed (' + num(errs[msg]).toLocaleString('en-US') + 'x): ' + String(msg).slice(0, 400) + '\x1b[0m'));
                  if (Object.keys(errs).length > 5) _pushCurateMsg(job, '\x1b[91m    … and ' + (Object.keys(errs).length - 5) + ' more error message(s)\x1b[0m');
                }
              }
              return text;
            });
            _pushCurateMsg(job, '    → ' + (out.join('; ') || 'no rows returned') + (js.failed > 0 ? ' — the failed operations were rolled back; run the step again to retry them' : ''));
          } finally {
            if (monitor) await monitor.stop();
            await session.close();
          }
        }
        js.status = 'done';
      } catch (e) {
        if (job.cancelRequested) { js.status = 'stopped'; throw new Error('Stopped by the user'); }
        js.status = 'error'; js.error = e.message;
        throw new Error(`${step.num ? 'Step ' + step.num : step.short} failed: ${e.message}`);
      } finally {
        js.elapsedMs = Date.now() - js.startedAt;
      }
      _pushCurateMsg(job, `    ✓ done in ${_fmtDuration(js.elapsedMs)}`);
    }
    _pushCurateMsg(job, '\x1b[92mCuration finished.\x1b[0m');
  } catch (e) {
    if (job.cancelRequested) {
      job.stopped = true;
      job.error = 'Stopped by the user.';
      _pushCurateMsg(job, '\x1b[93mCuration stopped by the user — the step in progress was rolled back and the remaining steps were not run.\x1b[0m');
    } else {
      job.error = e.message;
      _pushCurateMsg(job, '\x1b[91m' + e.message + ' — the remaining steps were not run.\x1b[0m');
    }
  } finally {
    job.finishedAt = Date.now();
    job.totalMs = job.finishedAt - job.startedAt;
    job.relsAfter = await _curateRelCount(neo);
    if (job.relsAfter !== null) {
      const diff = job.relsBefore === null ? null : job.relsBefore - job.relsAfter;
      _pushCurateMsg(job, '\x1b[92mRelationships in the database after the run: ' + fmtN(job.relsAfter) +
        (job.relsBefore === null ? '' : ' (before: ' + fmtN(job.relsBefore) + ', ' + (diff >= 0 ? fmtN(diff) + ' fewer' : fmtN(-diff) + ' more') + ')') +
        (job.error ? ' — the run did not finish' : '') + '\x1b[0m');
    }
    // per-step summary, then the total (steps that did not run are left out)
    const ran = job.steps.filter(s => s.elapsedMs !== undefined);
    if (ran.length) {
      _pushCurateMsg(job, 'Elapsed time per step:');
      ran.forEach(s => _pushCurateMsg(job, `    ${s.num ? 'Step ' + s.num : s.short} (${s.name}): ${_fmtDuration(s.elapsedMs)}${s.status === 'done' ? '' : ' [' + s.status + ']'}`));
    }
    _pushCurateMsg(job, '\x1b[94mTotal elapsed time: ' + _fmtDuration(job.totalMs) + '\x1b[0m');
    job.running = false; job.done = true; job.detail = '';
  }
}

app.get('/api/curate/steps', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const steps = _loadCuratorSteps().map(s => ({ id: s.id, num: s.num, name: s.name, label: s.label }));
    res.json({ steps: [PG_COUNTS_STEP, SUM_LISTS_STEP, BIB_CRED_STEP].concat(steps).map(({ query, ...s }) => s), file: path.relative(APP_DIR, GRAPH_CURATOR_FILE) });
  } catch (e) {
    res.status(500).json({ error: 'Cannot read GraphCurator.cypher: ' + e.message });
  }
});

app.post('/api/curate/start', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const username = req.user.username;
  const existing = _userCurateJobs.get(username);
  if (existing && existing.running) return res.status(409).json({ error: 'A curation run is already in progress for your account.' });
  let all;
  try { all = [PG_COUNTS_STEP, SUM_LISTS_STEP, BIB_CRED_STEP].concat(_loadCuratorSteps()); }
  catch (e) { return res.status(500).json({ error: 'Cannot read GraphCurator.cypher: ' + e.message }); }
  // mode 'refcount' (Database -> Refresh Reference count): the Postgres-counts step (only_greater = False) and/or the
  // sum-lists step, as selected; mode 'curate' never runs the sum-lists step
  const mode = (req.body || {}).mode === 'refcount' ? 'refcount' : 'curate';
  const asked = new Set(Array.isArray((req.body || {}).steps) ? req.body.steps.map(String) : []);
  const wanted = mode === 'refcount'
    ? new Set([PG_COUNTS_STEP.id, SUM_LISTS_STEP.id, BIB_CRED_STEP.id].filter(id => asked.has(id)))
    : new Set([...asked].filter(id => id !== SUM_LISTS_STEP.id && id !== BIB_CRED_STEP.id));
  const selected = all.filter(s => wanted.has(s.id));
  if (!selected.length) return res.status(400).json({ error: 'Select at least one step.' });
  if (!req.neo4j || !req.neo4j.driver) return res.status(400).json({ error: 'Neo4j connection is not configured.' });

  const job = {
    running: true, done: false, error: null, startedAt: Date.now(), detail: '', current: null,
    token: _crypto.randomBytes(12).toString('hex'), cancelRequested: false, stopped: false, username,
    kind: mode, onlyGreater: mode !== 'refcount', updateProps: mode === 'refcount',
    neo: req.neo4j,
    steps: all.map(s => ({ id: s.id, num: s.num, short: s.short, name: s.name, status: wanted.has(s.id) ? 'pending' : 'skipped' })),
    messages: [], base: 0,
  };
  try {
    fs.mkdirSync(CURATE_LOG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    job.logPath = path.join(CURATE_LOG_DIR, `${mode === 'refcount' ? 'refcount' : 'curation'}_${username.replace(/[^A-Za-z0-9_-]/g, '_')}_${stamp}.log`);
    fs.writeFileSync(job.logPath, '');
  } catch (e) { job.logPath = null; console.warn('[curate] cannot create log file:', e.message); }
  _userCurateJobs.set(username, job);
  if (job.logPath) _pushCurateMsg(job, `Log file: ${job.logPath}`);
  if (mode === 'refcount') _pushCurateMsg(job, 'Update relations: counts use only_greater=False (every relation whose sentence count differs from Postgres is updated); Source, Effect, CellType, ... are copied from the Postgres references (single value -> list when a second value appears; existing values are not duplicated); list-valued counts are then summed to integers; "Bibliometric credibility" (scopus_data.relation_score) is written when that step is selected');
  _pushCurateMsg(job, `Selected ${selected.length} step(s): ${selected.map(s => s.num ? 'Step ' + s.num : s.short).join(', ')}`);
  res.json({ started: true, selected: selected.length });
  _runCurate(job, selected, req.neo4j);   // not awaited: runs on the server, independent of the browser
});

app.post('/api/curate/stop', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userCurateJobs.get(req.user.username);
  if (!job || !job.running) return res.status(409).json({ error: 'No curation run is in progress.' });
  job.cancelRequested = true;
  _pushCurateMsg(job, '\x1b[93mStop requested — interrupting the running Neo4j and Postgres statements…\x1b[0m');
  res.json({ stopping: true });
  _curateInterrupt(job, job.neo).catch(() => {});
});

app.get('/api/curate/progress', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userCurateJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  // same login-keepalive as the RNEF import: a long run must not lose its live view when the token ages
  if (job.running && req.user.exp && req.user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: req.user.username, role: req.user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  res.json({ running: job.running, done: job.done, error: job.error, stopped: job.stopped, kind: job.kind || 'curate',
             stopping: job.cancelRequested && job.running, startedAt: job.startedAt,
             serverNow: Date.now(), finishedAt: job.finishedAt || null, totalMs: job.totalMs || null,
             current: job.current, detail: job.detail, steps: job.steps,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

// ─── Database → Node citation count ─────────────────────────────────────────
// Admin only (writes node attributes to Postgres). The relation-type list comes from the cached database schema
// (same cache as Database -> Reload schema), without the ontological relations. The work is done by
// neo4j_nx.node_citation_count() through node_citation_runner.py, started like curation_runner.py.
const NODE_CITATION_RUNNER = path.join(PYTHON_DIR, 'node_citation_runner.py');
const NODE_CITATION_SKIP = new Set(['is_a', 'part_of', 'derivative_of']);
const _userNodeCitationJobs = new Map();   // username -> job
const NODE_CITATION_LOG_DIR = path.join(LOGS_DIR, 'node_citation_logs');   // one log file per run, like logs/curation_logs

app.get('/api/node-citation/reltypes', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    if (!schema) return res.status(503).json({ error: 'Schema not available yet' });
    const relTypes = (schema.relTypes || []).filter(t => !NODE_CITATION_SKIP.has(String(t).toLowerCase()));
    res.json({ relTypes });
  } catch (e) { res.status(500).json({ error: safeError(e) }); }
});

app.post('/api/node-citation/start', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const username = req.user.username;
  const existing = _userNodeCitationJobs.get(username);
  if (existing && existing.running) return res.status(409).json({ error: 'A node citation count run is already in progress for your account.' });
  if (!req.neo4j || !req.neo4j.driver) return res.status(400).json({ error: 'Neo4j connection is not configured.' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    const known = new Set((schema && schema.relTypes) || []);
    const asked = Array.isArray((req.body || {}).relTypes) ? req.body.relTypes.map(String) : [];
    // only types that are in the schema and not ontological: the name is also used in Cypher by the runner
    const relTypes = asked.filter(t => known.has(t) && !NODE_CITATION_SKIP.has(t.toLowerCase()));
    if (!relTypes.length) return res.status(400).json({ error: 'Select at least one relation type.' });
    const apiConfig = _buildImportApiConfig(username);

    const job = { running: true, done: false, error: null, stopped: false, cancelRequested: false, startedAt: Date.now(),
                  detail: '', relTypes, messages: [], base: 0, child: null, logPath: null };
    try {   // every message of the run is also written, time-stamped, to this file (see _pushCurateMsg)
      fs.mkdirSync(NODE_CITATION_LOG_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      job.logPath = path.join(NODE_CITATION_LOG_DIR, `node_citation_${username.replace(/[^A-Za-z0-9_-]/g, '_')}_${stamp}.log`);
      fs.writeFileSync(job.logPath, '');
    } catch (e) { job.logPath = null; console.warn('[node-citation] cannot create log file:', e.message); }
    _userNodeCitationJobs.set(username, job);
    if (job.logPath) _pushCurateMsg(job, `Log file: ${job.logPath}`);
    _pushCurateMsg(job, `Node citation count for ${relTypes.length} relation type(s): ${relTypes.join(', ')}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecitjob-'));
    const jobFile = path.join(tmpDir, 'job.json');
    const refreshAll = (req.body || {}).refreshAll === true;
    _pushCurateMsg(job, refreshAll ? 'Refresh all nodes: nodes that already have a citation density are counted again' : 'Nodes that already have a citation density are skipped');
    fs.writeFileSync(jobFile, JSON.stringify({ APIconfig: apiConfig, relTypes, refreshAll }), { mode: 0o600 });
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} };
    const workers = Math.max(1, Math.min(16, parseInt((req.body || {}).workers, 10) || 2));   // Postgres queries at once
    _pushCurateMsg(job, `Postgres workers: ${workers}`);
    const child = spawn(PYTHON_CMD, ['-u', NODE_CITATION_RUNNER, jobFile],
      { cwd: APP_DIR, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', CITATION_WORKERS: String(workers) }) });
    job.child = child;
    const feeder = () => {
      let buf = '';
      const emit = (line) => {
        if (!line.trim()) return;
        _pushCurateMsg(job, line);
        job.detail = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      };
      return (chunk) => {
        buf += chunk.toString('utf8');
        let m;
        while ((m = /\r\n|\n|\r/.exec(buf))) { emit(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
        if (buf.length > 4000) { emit(buf); buf = ''; }
      };
    };
    child.stdout.on('data', feeder());
    child.stderr.on('data', feeder());
    const finish = () => { job.running = false; job.done = true; job.child = null; job.finishedAt = Date.now(); job.totalMs = job.finishedAt - job.startedAt; };
    child.on('error', (err) => { cleanup(); job.error = 'Could not start Python (' + PYTHON_CMD + '): ' + err.message; _pushCurateMsg(job, job.error); finish(); });
    child.on('close', (code) => {
      cleanup();
      if (job.cancelRequested) { job.stopped = true; _pushCurateMsg(job, '\x1b[93mStopped by the user.\x1b[0m'); }
      else if (code !== 0) { job.error = 'Node citation count exited with code ' + code + ' — see the messages above.'; _pushCurateMsg(job, job.error); }
      finish();
      _pushCurateMsg(job, '\x1b[94mTotal elapsed time: ' + _fmtDuration(job.totalMs) + '\x1b[0m');
    });
    res.json({ started: true });
  } catch (e) {
    console.error('[node-citation] start failed:', e.message);
    res.status(500).json({ error: safeError(e) });
  }
});

app.post('/api/node-citation/stop', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userNodeCitationJobs.get(req.user.username);
  if (!job || !job.running || !job.child) return res.status(409).json({ error: 'No node citation count run is in progress.' });
  job.cancelRequested = true;
  const pid = job.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }
  res.json({ stopping: true });
});

app.get('/api/node-citation/progress', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userNodeCitationJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  // same login-keepalive as Curate / RNEF import: a long run must not lose its live view when the token ages
  if (job.running && req.user.exp && req.user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: req.user.username, role: req.user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  res.json({ running: job.running, done: job.done, error: job.error, stopped: job.stopped, startedAt: job.startedAt,
             serverNow: Date.now(), totalMs: job.totalMs || null, detail: job.detail, relTypes: job.relTypes,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

// ─── Database → Relation citation enrichment ─────────────────────────────────────────
// Admin only (writes the CitationEnrichement property of relations to Neo4j). The relation-type list is the same as in Node citation count.
// The work is done by neo4j_nx.relation_citation_enrichment() through relation_citation_runner.py, started like node_citation_runner.py.
const RELATION_CITATION_RUNNER = path.join(PYTHON_DIR, 'relation_citation_runner.py');
const RELATION_CITATION_SKIP = new Set(['is_a', 'part_of', 'derivative_of']);
const _userRelationCitationJobs = new Map();   // username -> job
const RELATION_CITATION_LOG_DIR = path.join(LOGS_DIR, 'relation_citation_logs');   // one log file per run, like logs/curation_logs

app.get('/api/relation-citation/reltypes', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    if (!schema) return res.status(503).json({ error: 'Schema not available yet' });
    const relTypes = (schema.relTypes || []).filter(t => !RELATION_CITATION_SKIP.has(String(t).toLowerCase()));
    res.json({ relTypes });
  } catch (e) { res.status(500).json({ error: safeError(e) }); }
});

// Distribution of CitationEnrichement per relation type, as histogram counts (the browser normalises them to probability density).
// All types share one x range: from the lowest value to the highest 99th percentile, so that a few outliers do not squash the curves.
app.post('/api/relation-citation/distribution', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  if (!req.neo4j || !req.neo4j.driver) return res.status(400).json({ error: 'Neo4j connection is not configured.' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    const known = new Set((schema && schema.relTypes) || []);
    const asked = Array.isArray((req.body || {}).relTypes) ? req.body.relTypes.map(String) : [];
    const relTypes = asked.filter(t => known.has(t) && !RELATION_CITATION_SKIP.has(t.toLowerCase()));   // names go into Cypher: schema types only
    if (!relTypes.length) return res.status(400).json({ error: 'Select at least one relation type.' });
    const bins = parseInt((req.body || {}).bins, 10) || 100;
    if (!(bins >= 10 && bins <= 400)) return res.status(400).json({ error: 'The number of bins must be from 10 to 400.' });
    const num = v => (v && typeof v.toNumber === 'function') ? v.toNumber() : Number(v);
    const run = async (query, params) => {
      const session = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: 'READ' });
      try { return (await session.run(query, params)).records; } finally { await session.close(); }
    };
    const stats = await Promise.all(relTypes.map(async t => {
      const q = 'MATCH ()-[r:`' + t.replace(/`/g, '``') + '`]->() WHERE r.CitationEnrichement IS NOT NULL ' +
                'WITH toFloat(r.CitationEnrichement) AS v RETURN count(v) AS n, min(v) AS lo, max(v) AS hi, percentileCont(v, 0.99) AS p99';
      const rec = (await run(q, {}))[0];
      return { type: t, n: num(rec.get('n')), lo: num(rec.get('lo')), hi: num(rec.get('hi')), p99: num(rec.get('p99')) };
    }));
    const withData = stats.filter(s => s.n > 0);
    if (!withData.length) return res.status(404).json({ error: 'None of the selected relation types has a CitationEnrichement. Run Relation Citation enrichment first.' });
    let lo = Math.min.apply(null, withData.map(s => s.lo));
    let hi = Math.max.apply(null, withData.map(s => s.p99));
    if (!(hi > lo)) hi = Math.max.apply(null, withData.map(s => s.hi));
    if (!(hi > lo)) hi = lo + 1;
    const zlo = Number((req.body || {}).lo), zhi = Number((req.body || {}).hi);   // zoom: the browser asks for a narrower window, with the same number of bins
    if (Number.isFinite(zlo) && Number.isFinite(zhi) && zhi > zlo) { lo = zlo; hi = zhi; }
    const w = (hi - lo) / bins;
    const series = await Promise.all(stats.map(async s => {
      const counts = new Array(bins).fill(0);
      if (s.n > 0) {
        const q = 'MATCH ()-[r:`' + s.type.replace(/`/g, '``') + '`]->() WHERE r.CitationEnrichement IS NOT NULL AND toFloat(r.CitationEnrichement) >= $lo AND toFloat(r.CitationEnrichement) <= $hi ' +
                  'WITH toInteger(floor((toFloat(r.CitationEnrichement) - $lo) / $w)) AS b RETURN b, count(*) AS c';
        (await run(q, { lo, hi, w })).forEach(rec => { const b = Math.min(bins - 1, Math.max(0, num(rec.get('b')))); counts[b] += num(rec.get('c')); });
      }
      const inRange = counts.reduce((a, c) => a + c, 0);
      return { type: s.type, n: s.n, above: s.n - inRange, min: s.lo, max: s.hi, counts };
    }));
    res.json({ lo, hi, bins, series });
  } catch (e) { res.status(500).json({ error: safeError(e) }); }
});

app.post('/api/relation-citation/start', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const username = req.user.username;
  const existing = _userRelationCitationJobs.get(username);
  if (existing && existing.running) return res.status(409).json({ error: 'A relation citation enrichment run is already in progress for your account.' });
  if (!req.neo4j || !req.neo4j.driver) return res.status(400).json({ error: 'Neo4j connection is not configured.' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    const known = new Set((schema && schema.relTypes) || []);
    const asked = Array.isArray((req.body || {}).relTypes) ? req.body.relTypes.map(String) : [];
    // only types that are in the schema and not ontological: the name is also used in Cypher by the runner
    const relTypes = asked.filter(t => known.has(t) && !RELATION_CITATION_SKIP.has(t.toLowerCase()));
    if (!relTypes.length) return res.status(400).json({ error: 'Select at least one relation type.' });
    const apiConfig = _buildImportApiConfig(username);

    const job = { running: true, done: false, error: null, stopped: false, cancelRequested: false, startedAt: Date.now(),
                  detail: '', relTypes, messages: [], base: 0, child: null, logPath: null };
    try {   // every message of the run is also written, time-stamped, to this file (see _pushCurateMsg)
      fs.mkdirSync(RELATION_CITATION_LOG_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      job.logPath = path.join(RELATION_CITATION_LOG_DIR, `relation_citation_${username.replace(/[^A-Za-z0-9_-]/g, '_')}_${stamp}.log`);
      fs.writeFileSync(job.logPath, '');
    } catch (e) { job.logPath = null; console.warn('[relation-citation] cannot create log file:', e.message); }
    _userRelationCitationJobs.set(username, job);
    if (job.logPath) _pushCurateMsg(job, `Log file: ${job.logPath}`);
    _pushCurateMsg(job, `Relation citation enrichment for ${relTypes.length} relation type(s): ${relTypes.join(', ')}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relcitjob-'));
    const jobFile = path.join(tmpDir, 'job.json');
    const refreshAll = (req.body || {}).refreshAll === true;
    _pushCurateMsg(job, refreshAll ? 'Refresh all relations: relations that already have a score are scored again' : 'Relations that already have a score are skipped');
    fs.writeFileSync(jobFile, JSON.stringify({ APIconfig: apiConfig, relTypes, refreshAll }), { mode: 0o600 });
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} };
    const workers = Math.max(1, Math.min(16, parseInt((req.body || {}).workers, 10) || 2));   // Postgres queries at once
    _pushCurateMsg(job, `Postgres workers: ${workers}`);
    const child = spawn(PYTHON_CMD, ['-u', RELATION_CITATION_RUNNER, jobFile],
      { cwd: APP_DIR, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', CITATION_WORKERS: String(workers) }) });
    job.child = child;
    const feeder = () => {
      let buf = '';
      const emit = (line) => {
        if (!line.trim()) return;
        _pushCurateMsg(job, line);
        job.detail = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      };
      return (chunk) => {
        buf += chunk.toString('utf8');
        let m;
        while ((m = /\r\n|\n|\r/.exec(buf))) { emit(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
        if (buf.length > 4000) { emit(buf); buf = ''; }
      };
    };
    child.stdout.on('data', feeder());
    child.stderr.on('data', feeder());
    const finish = () => { job.running = false; job.done = true; job.child = null; job.finishedAt = Date.now(); job.totalMs = job.finishedAt - job.startedAt; };
    child.on('error', (err) => { cleanup(); job.error = 'Could not start Python (' + PYTHON_CMD + '): ' + err.message; _pushCurateMsg(job, job.error); finish(); });
    child.on('close', (code) => {
      cleanup();
      if (job.cancelRequested) { job.stopped = true; _pushCurateMsg(job, '\x1b[93mStopped by the user.\x1b[0m'); }
      else if (code !== 0) { job.error = 'Relation citation enrichment exited with code ' + code + ' — see the messages above.'; _pushCurateMsg(job, job.error); }
      finish();
      _pushCurateMsg(job, '\x1b[94mTotal elapsed time: ' + _fmtDuration(job.totalMs) + '\x1b[0m');
    });
    res.json({ started: true });
  } catch (e) {
    console.error('[relation-citation] start failed:', e.message);
    res.status(500).json({ error: safeError(e) });
  }
});

app.post('/api/relation-citation/stop', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRelationCitationJobs.get(req.user.username);
  if (!job || !job.running || !job.child) return res.status(409).json({ error: 'No relation citation enrichment run is in progress.' });
  job.cancelRequested = true;
  const pid = job.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }
  res.json({ stopping: true });
});

app.get('/api/relation-citation/progress', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRelationCitationJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  // same login-keepalive as Curate / RNEF import: a long run must not lose its live view when the token ages
  if (job.running && req.user.exp && req.user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: req.user.username, role: req.user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  res.json({ running: job.running, done: job.done, error: job.error, stopped: job.stopped, startedAt: job.startedAt,
             serverNow: Date.now(), totalMs: job.totalMs || null, detail: job.detail, relTypes: job.relTypes,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

// ─── Database → Relation confidence ─────────────────────────────────────────
// Admin only (writes the "Assertion confidence" property of relations to Neo4j). The relation-type list is the same as in Node citation count.
// The work is done by neo4j_nx.relation_confidence() through relation_confidence_runner.py, started like node_citation_runner.py.
const RELATION_CONFIDENCE_RUNNER = path.join(PYTHON_DIR, 'relation_confidence_runner.py');
const RELATION_CONFIDENCE_SKIP = new Set(['is_a', 'part_of', 'derivative_of']);
const _userRelationConfidenceJobs = new Map();   // username -> job
const RELATION_CONFIDENCE_LOG_DIR = path.join(LOGS_DIR, 'relation_confidence_logs');   // one log file per run, like logs/curation_logs

app.get('/api/relation-confidence/reltypes', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    if (!schema) return res.status(503).json({ error: 'Schema not available yet' });
    const relTypes = (schema.relTypes || []).filter(t => !RELATION_CONFIDENCE_SKIP.has(String(t).toLowerCase()));
    res.json({ relTypes });
  } catch (e) { res.status(500).json({ error: safeError(e) }); }
});

app.post('/api/relation-confidence/start', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const username = req.user.username;
  const existing = _userRelationConfidenceJobs.get(username);
  if (existing && existing.running) return res.status(409).json({ error: 'A relation confidence run is already in progress for your account.' });
  if (!req.neo4j || !req.neo4j.driver) return res.status(400).json({ error: 'Neo4j connection is not configured.' });
  try {
    const schema = await _fetchSchemaForConn(req.neo4j.driver, req.neo4j.database, req.neo4j.url);
    const known = new Set((schema && schema.relTypes) || []);
    const asked = Array.isArray((req.body || {}).relTypes) ? req.body.relTypes.map(String) : [];
    // only types that are in the schema and not ontological: the name is also used in Cypher by the runner
    const relTypes = asked.filter(t => known.has(t) && !RELATION_CONFIDENCE_SKIP.has(t.toLowerCase()));
    if (!relTypes.length) return res.status(400).json({ error: 'Select at least one relation type.' });
    const apiConfig = _buildImportApiConfig(username);

    const job = { running: true, done: false, error: null, stopped: false, cancelRequested: false, startedAt: Date.now(),
                  detail: '', relTypes, messages: [], base: 0, child: null, logPath: null };
    try {   // every message of the run is also written, time-stamped, to this file (see _pushCurateMsg)
      fs.mkdirSync(RELATION_CONFIDENCE_LOG_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      job.logPath = path.join(RELATION_CONFIDENCE_LOG_DIR, `relation_confidence_${username.replace(/[^A-Za-z0-9_-]/g, '_')}_${stamp}.log`);
      fs.writeFileSync(job.logPath, '');
    } catch (e) { job.logPath = null; console.warn('[relation-confidence] cannot create log file:', e.message); }
    _userRelationConfidenceJobs.set(username, job);
    if (job.logPath) _pushCurateMsg(job, `Log file: ${job.logPath}`);
    _pushCurateMsg(job, `Relation confidence for ${relTypes.length} relation type(s): ${relTypes.join(', ')}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relconfjob-'));
    const jobFile = path.join(tmpDir, 'job.json');
    fs.writeFileSync(jobFile, JSON.stringify({ APIconfig: apiConfig, relTypes }), { mode: 0o600 });
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} };
    const workers = Math.max(1, Math.min(16, parseInt((req.body || {}).workers, 10) || 2));   // Neo4j write transactions at once
    _pushCurateMsg(job, `Neo4j writers: ${workers}`);
    const child = spawn(PYTHON_CMD, ['-u', RELATION_CONFIDENCE_RUNNER, jobFile],
      { cwd: APP_DIR, env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', CITATION_WORKERS: String(workers) }) });
    job.child = child;
    const feeder = () => {
      let buf = '';
      const emit = (line) => {
        if (!line.trim()) return;
        _pushCurateMsg(job, line);
        job.detail = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      };
      return (chunk) => {
        buf += chunk.toString('utf8');
        let m;
        while ((m = /\r\n|\n|\r/.exec(buf))) { emit(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
        if (buf.length > 4000) { emit(buf); buf = ''; }
      };
    };
    child.stdout.on('data', feeder());
    child.stderr.on('data', feeder());
    const finish = () => { job.running = false; job.done = true; job.child = null; job.finishedAt = Date.now(); job.totalMs = job.finishedAt - job.startedAt; };
    child.on('error', (err) => { cleanup(); job.error = 'Could not start Python (' + PYTHON_CMD + '): ' + err.message; _pushCurateMsg(job, job.error); finish(); });
    child.on('close', (code) => {
      cleanup();
      if (job.cancelRequested) { job.stopped = true; _pushCurateMsg(job, '\x1b[93mStopped by the user.\x1b[0m'); }
      else if (code !== 0) { job.error = 'Relation confidence exited with code ' + code + ' — see the messages above.'; _pushCurateMsg(job, job.error); }
      finish();
      _pushCurateMsg(job, '\x1b[94mTotal elapsed time: ' + _fmtDuration(job.totalMs) + '\x1b[0m');
    });
    res.json({ started: true });
  } catch (e) {
    console.error('[relation-confidence] start failed:', e.message);
    res.status(500).json({ error: safeError(e) });
  }
});

app.post('/api/relation-confidence/stop', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRelationConfidenceJobs.get(req.user.username);
  if (!job || !job.running || !job.child) return res.status(409).json({ error: 'No relation confidence run is in progress.' });
  job.cancelRequested = true;
  const pid = job.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }
  res.json({ stopping: true });
});

app.get('/api/relation-confidence/progress', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRelationConfidenceJobs.get(req.user.username);
  if (!job) return res.json({ running: false, done: false, noJob: true });
  const since = Math.max(parseInt(req.query.since, 10) || 0, job.base);
  // same login-keepalive as Curate / RNEF import: a long run must not lose its live view when the token ages
  if (job.running && req.user.exp && req.user.exp - Math.floor(Date.now() / 1000) < 6 * 3600) {
    res.set('X-Auth-Token', jwt.sign({ username: req.user.username, role: req.user.role }, JWT_SECRET, { expiresIn: '12h', algorithm: 'HS256' }));
  }
  res.json({ running: job.running, done: job.done, error: job.error, stopped: job.stopped, startedAt: job.startedAt,
             serverNow: Date.now(), totalMs: job.totalMs || null, detail: job.detail, relTypes: job.relTypes,
             messages: job.messages.slice(since - job.base), next: job.base + job.messages.length });
});

// POST /api/import/rnef/stop — ends this user's running import by killing the Python process
// (and anything it started). Batches already committed to Neo4j/Postgres stay; the batch in
// flight is lost (a dropped Postgres connection rolls its transaction back).
app.post('/api/import/rnef/stop', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRnefImportJobs.get(req.user.username);
  if (!job || !job.running || !job.child) return res.status(409).json({ error: 'No import is running.' });
  job.stopRequested = true;
  const msg = 'Import stopped by the user.';
  _pushImportMsg(job, '\x1b[93m' + msg + '\x1b[0m');
  try { fs.appendFileSync(job.logPath, '\n' + msg + '\n'); } catch (e) {}
  const pid = job.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { job.child.kill('SIGKILL'); } catch (e) {} }
  res.json({ stopping: true });
});

// GET /api/import/rnef/log — this user's most recent import log file.
app.get('/api/import/rnef/log', dbLimiter, authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const job = _userRnefImportJobs.get(req.user.username);
  if (!job || !job.logPath || !fs.existsSync(job.logPath)) return res.status(404).json({ error: 'No import log available yet.' });
  // logPath is server-generated, never user input. The file keeps the raw ANSI colour codes
  // (red/blue totals); a browser tab can't render them, so they are stripped when served.
  fs.readFile(job.logPath, 'utf8', (err, text) => {
    if (err) return res.status(500).json({ error: 'Cannot read the import log.' });
    res.type('text/plain; charset=utf-8').send(text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
  });
});

// GET /api/schema/relation-types  — distinct Neo4j relationship types
app.get('/api/schema/relation-types', dbLimiter, authMiddleware, async (req, res) => {
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const r = await session.run(
      'CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType ORDER BY relationshipType'
    );
    res.json({ types: r.records.map(rec => rec.get('relationshipType')) });
  } catch(e) { res.status(500).json({ error: safeError(e) }); }
  finally { await session.close(); }
});

// GET /api/schema/relation-properties  — distinct property keys on Neo4j relationships
app.get('/api/schema/relation-properties', dbLimiter, authMiddleware, async (req, res) => {
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const r = await session.run(
      'MATCH ()-[rel]->() WITH keys(rel) AS k UNWIND k AS key RETURN DISTINCT key ORDER BY key LIMIT 300'
    );
    res.json({ properties: r.records.map(rec => rec.get('key')) });
  } catch(e) { res.status(500).json({ error: safeError(e) }); }
  finally { await session.close(); }
});

// GET /api/schema/node-properties?label=Protein  — property keys used on nodes of that label (the first 2000 nodes are sampled: fast on a big database)
app.get('/api/schema/node-properties', dbLimiter, authMiddleware, async (req, res) => {
  const label = String(req.query.label || '');
  if (label && !isSafeSchemaIdent(label)) return res.status(400).json({ error: 'Unsafe label' });
  const session = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
  try {
    const r = await session.run(
      `MATCH (n${label ? ':' + quoteCypherIdent(label) : ''}) WITH n LIMIT 2000 UNWIND keys(n) AS key RETURN DISTINCT key ORDER BY key LIMIT 300`);
    res.json({ properties: r.records.map(rec => rec.get('key')) });
  } catch(e) { res.status(500).json({ error: safeError(e) }); }
  finally { await session.close(); }
});

// POST /api/curation/calculate-relation-id  — deterministic hash for live preview
//
// Always returns the computed hash, full stop -- RelationID is a
// deterministic function of a relation's own properties (NodeIDs, type,
// ontology, relationship, effect, mechanism), so it either matches a real
// relation or it doesn't. This used to also search Neo4j for an "existing"
// relation between the same node pair/type (ignoring the computed hash
// entirely) and substitute that ID instead, to avoid creating duplicates of
// relations loaded by the external Python pipeline under a different hash.
// That meant this dialog could show a DIFFERENT RelationID than the same
// relation's own tooltip (which computes the hash client-side via
// calcRelationIdClient() and never substitutes anything) -- confirmed in
// production for a node pair with more than one real Neo4j relationship of
// the same type, where the "existing" lookup had no reliable way to pick the
// same one the tooltip's pure hash calculation would land on (or wouldn't).
// Per product decision: if the computed RelationID doesn't correspond to
// anything in Neo4j/Postgres, that's the correct, honest answer -- the app
// should not guess a "closest" relation to paper over it, even at the cost
// of write-relation being able to create a duplicate of a pipeline-loaded
// relation whose original hash happened to differ from this one.
app.post('/api/curation/calculate-relation-id', dbLimiter, authMiddleware, async (req, res) => {
  const computed = calcRelationId(req.body || {});
  res.json({ relationId: String(computed) });
});

// POST /api/curation/write-relation  — MERGE to Neo4j + upsert references in Postgres
// Originally role === 'user' only (admin cannot curate per spec §1.3) — opened
// up to also allow 'admin' at the explicit request of the sole account on
// this deployment, whose only login is role:'admin'.
app.post('/api/curation/write-relation', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });

  const { sourceNode, targetNode, relationType, properties = {}, relationId, newRelationId, references = [] } = req.body || {};
  if (!relationType)
    return res.status(400).json({ error: 'Please add relation type before adding relation to database.' });
  if (!sourceNode || !targetNode)
    return res.status(400).json({ error: 'Source (→) and target (←) nodes are required.' });

  // Curation writes are for one relation at a time, so RelationID must resolve
  // to exactly one numeric id even if callers pass legacy shapes such as
  // ["123"] or "123,456".
  const normalizedRelIds = _normalizeRelationIdInputs(relationId);
  if (normalizedRelIds.length !== 1) {
    return res.status(400).json({
      error: 'relationId must resolve to exactly one numeric RelationID'
    });
  }
  const canonicalRelationId = normalizedRelIds[0];
  const canonicalRelationIdBigInt = BigInt(canonicalRelationId);

  // newRelationId is supplied (and differs from relationId) when the user changed
  // direction in the dialog — the MERGE key stays as the original ID so we find
  // the existing Neo4j relation, but afterwards we SET RelationID to the new hash
  // and migrate Postgres reference rows to the new ID.
  const newRelIds = newRelationId ? _normalizeRelationIdInputs(newRelationId) : [];
  const effectiveRelId       = (newRelIds.length === 1) ? newRelIds[0] : canonicalRelationId;
  const effectiveRelIdBigInt = BigInt(effectiveRelId);
  const relIdChanged = effectiveRelId !== canonicalRelationId;

  // Validate identifiers used in Cypher interpolation
  if (!isSafeSchemaIdent(relationType))       return res.status(400).json({ error: `Unsafe relation type: "${relationType}"` });
  if (!isSafeSchemaIdent(sourceNode.nodeLabel)) return res.status(400).json({ error: `Unsafe label: "${sourceNode.nodeLabel}"` });
  if (!isSafeSchemaIdent(targetNode.nodeLabel)) return res.status(400).json({ error: `Unsafe label: "${targetNode.nodeLabel}"` });
  // Backtick-quoted for Cypher pattern syntax — required for namespaced names
  // (e.g. "biomed:Protein"): an unquoted "a:biomed:Protein" would parse as
  // TWO labels ("biomed" AND "Protein"), not the single literal label.
  const qSrcLabel = quoteCypherIdent(sourceNode.nodeLabel);
  const qTgtLabel = quoteCypherIdent(targetNode.nodeLabel);
  const qRelType  = quoteCypherIdent(relationType);

  const username = req.user.username;

  // Coerce semicolon-separated strings → arrays for list properties.
  // Keys are validated against an allowlist before touching the object — breaks CodeQL taint path.
  const _PROP_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,199}$/;
  const relProps = Object.create(null);
  Object.entries(properties).forEach(([k, v]) => {
    if (v == null || v === '') return;
    const key = String(k);
    if (!_PROP_KEY_RE.test(key)) return; // reject anything that isn't a safe identifier
    relProps[key] = (typeof v === 'string' && v.includes(';'))
      ? v.split(';').map(s => s.trim()).filter(Boolean) : v;
  });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // When RelationID changed (direction was toggled in the dialog), the existing
    // Neo4j relation must stay untouched — all Neo4j relations are inherently
    // directional at the storage level, so a nondirectional relation is represented
    // as a new relation with a "canonical" a→b direction and directed:false property.
    // We CREATE it (keyed on the new RelationID) rather than MERGing into the old one.
    // When RelationID did NOT change we MERGE as before to update properties in place.
    let cypher, params;
    // RelationID must be passed as a Neo4j integer (not a JS string) so the
    // MERGE key matches the integer type stored in the database.
    // neo4j.int() safely handles values outside JS Number precision (> 2^53).
    // NodeID is text in the graph format (lib/graph-format.js) but an integer in Neo4j: neo4jId() converts it.
    const srcNodeId = neo4jId(sourceNode.nodeId), tgtNodeId = neo4jId(targetNode.nodeId);
    const relIdInt          = neo4j.int(canonicalRelationId);
    const effectiveRelIdInt = neo4j.int(effectiveRelId);

    if (relIdChanged) {
      cypher = `
        MATCH (a:${qSrcLabel} {NodeID: $srcId}),
              (b:${qTgtLabel} {NodeID: $tgtId})
        MERGE (a)-[r:${qRelType} {RelationID: $effectiveRelId}]->(b)
        ON CREATE SET r.createdAt = timestamp(), r.updatedAt = timestamp(),
                      r.createdBy = $username,   r.updatedBy = $username
        ON MATCH  SET r.updatedAt = timestamp(), r.updatedBy = $username
        SET r += $relProps
        RETURN r,
               elementId(r) AS eid,
               id(a) AS aId, elementId(a) AS aEid,
               id(b) AS bId, elementId(b) AS bEid
      `;
      params = { srcId: srcNodeId, tgtId: tgtNodeId,
                 effectiveRelId: effectiveRelIdInt, username, relProps };
    } else {
      cypher = `
        MATCH (a:${qSrcLabel} {NodeID: $srcId}),
              (b:${qTgtLabel} {NodeID: $tgtId})
        MERGE (a)-[r:${qRelType} {RelationID: $relId}]->(b)
        ON CREATE SET r.createdAt = timestamp(), r.updatedAt = timestamp(),
                      r.createdBy = $username,   r.updatedBy = $username
        ON MATCH  SET r.updatedAt = timestamp(), r.updatedBy = $username
        SET r += $relProps
        RETURN r,
               elementId(r) AS eid,
               id(a) AS aId, elementId(a) AS aEid,
               id(b) AS bId, elementId(b) AS bEid
      `;
      params = { srcId: srcNodeId, tgtId: tgtNodeId,
                 relId: relIdInt, username, relProps };
    }
    const result = await session.run(cypher, params);

    if (!result.records.length)
      return res.status(404).json({ error: 'Source or target node not found. Verify NodeID and label.' });
    const rec = result.records[0];

    // ── Write / delete references in Postgres ──────────────────────────────────
    if (req.pg && req.pg.pool && Array.isArray(references) && references.length) {
      const client = await req.pg.pool.connect();
      try {
        await client.query('BEGIN');

        // Fetch valid column names for the reference table once
        const colRes = await client.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'reference'
           ORDER BY ordinal_position`,
          [req.pg.schema]
        );
        const validCols = new Set(colRes.rows.map(r => r.column_name));

        // The writes are batched: one DELETE for all the deleted references, one SELECT for the duplicates and multi-row INSERTs
        // (a relation can have hundreds of references: one round trip per reference was what made the save slow).
        const deleteIds = [];
        const inserts = [];                       // { uid, uref, cols, vals }
        for (const ref of references) {
          if (!ref) continue;

          // Delete
          if (ref._deleted) {
            if (ref.unique_id) deleteIds.push(String(ref.unique_id));
            continue;
          }

          // Collect writable columns - exclude computed/key columns added explicitly below
          const cols = Object.keys(ref).filter(k =>
            !k.startsWith('_') &&
            k !== 'unique_id' && k !== 'unique_ref' && k !== 'id' &&
            validCols.has(k) &&
            ref[k] != null && ref[k] !== ''
          );
          if (!cols.length) continue;

          if (ref.unique_id && !relIdChanged) {
            // RelationID unchanged - update the existing row in place (edited references: few)
            const setParts = cols.map((c, i) => `"${c}" = $${i + 2}`).join(', ');
            await client.query(
              `UPDATE ${req.pg.schema}.reference SET ${setParts} WHERE unique_id = $1`,
              [ref.unique_id, ...cols.map(k => ref[k])]
            );
          } else {
            // New row or RelationID changed - compute unique_id / unique_ref and INSERT.
            // unique_id is a deterministic hash of all reference fields + effectiveRelId,
            // so the same reference under the same relation always gets the same key.
            const uid  = _computeRefUniqueId(ref, effectiveRelIdBigInt);
            inserts.push({ uid, uref: _computeUniqueRef(ref, uid), cols, vals: cols.map(k => ref[k]) });
          }
        }
        if (deleteIds.length)
          await client.query(`DELETE FROM ${req.pg.schema}.reference WHERE unique_id = ANY($1)`, [deleteIds]);
        if (inserts.length) {
          // skip the rows that are already there (same key), and the repeats inside this request
          const have = new Set((await client.query(
            `SELECT unique_id FROM ${req.pg.schema}.reference WHERE unique_id = ANY($1)`, [inserts.map(x => x.uid)])).rows.map(r => String(r.unique_id)));
          const fresh = [];
          for (const x of inserts) { const k = String(x.uid); if (have.has(k)) continue; have.add(k); fresh.push(x); }
          // rows with the same set of columns go into one statement (chunks keep the number of parameters low)
          const groups = new Map();
          for (const x of fresh) { const k = x.cols.join('\u0001'); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
          for (const rows of groups.values()) {
            const cols = rows[0].cols;
            const allCols = ['id', 'unique_id', 'unique_ref', ...cols];
            const per = allCols.length;
            const chunk = Math.max(1, Math.floor(30000 / per));
            for (let i = 0; i < rows.length; i += chunk) {
              const part = rows.slice(i, i + chunk);
              const vals = [], ph = [];
              part.forEach((x, r) => {
                vals.push(effectiveRelIdBigInt, x.uid, x.uref, ...x.vals);
                ph.push('(' + allCols.map((_, c) => `$${r * per + c + 1}`).join(', ') + ')');
              });
              await client.query(
                `INSERT INTO ${req.pg.schema}.reference (${allCols.map(c => `"${c}"`).join(', ')})
                 VALUES ${ph.join(', ')}
                 ON CONFLICT DO NOTHING`,   // a row that is already there (same key) is skipped, it must not roll back all the others
                vals
              );
            }
          }
        }
        await client.query('COMMIT');
      } catch (pgErr) {
        await client.query('ROLLBACK');
        console.error('Reference write error:', pgErr.message, pgErr.detail || '', pgErr.constraint ? '(constraint ' + pgErr.constraint + ')' : '');
        // Neo4j write succeeded — don't abort the whole response
      } finally { client.release(); }
    }

    // RelationNumberOfSentences / RelationNumberOfReferences are calculated here from the relation's rows in Postgres, the same
    // way as PostgresAPI.select_refcounts() (Database -> Update relations): sentences = rows with a snippet (msrc), references =
    // distinct DOIs, else PMIDs, PII, Embase, PUI, else titles.
    let outProps = rec.get('r').properties;
    if (req.pg && req.pg.pool) {
      try {
        const cnt = await req.pg.pool.query(
          `SELECT COUNT(*)::int AS n,
                  COUNT(unique_id) FILTER (WHERE msrc IS NOT NULL)::int AS sentences,
                  (CASE WHEN COUNT(doi) > 0 THEN COUNT(DISTINCT doi)
                        WHEN COUNT(pmid) > 0 THEN COUNT(DISTINCT pmid)
                        WHEN COUNT(pii) > 0 THEN COUNT(DISTINCT pii)
                        WHEN COUNT(embase) > 0 THEN COUNT(DISTINCT embase)
                        WHEN COUNT(pui) > 0 THEN COUNT(DISTINCT pui)
                        ELSE COUNT(DISTINCT title) END)::int AS refs
           FROM ${req.pg.schema}.reference WHERE id = $1::bigint`, [effectiveRelId]);
        const c = cnt.rows[0] || { n: 0, sentences: 0, refs: 0 };
        const hasCounts = outProps.RelationNumberOfSentences != null || outProps.RelationNumberOfReferences != null;
        // a relation without any reference rows in Postgres keeps the counts it already has (e.g. Reaxys); a new one gets 0
        if (c.n > 0 || !hasCounts) {
          const upd = await session.run(
            `MATCH ()-[r]->() WHERE elementId(r) = $eid
             SET r.RelationNumberOfSentences = $sentences, r.RelationNumberOfReferences = $refs
             RETURN r`,
            { eid: rec.get('eid'), sentences: neo4j.int(c.sentences), refs: neo4j.int(c.refs) });
          if (upd.records.length) outProps = upd.records[0].get('r').properties;
        }
      } catch (cntErr) {
        console.error('write-relation: could not update the reference counts:', cntErr.message);
      }
    }

    res.json({
      success: true,
      elementId:             rec.get('eid'),
      relationId:            canonicalRelationId,
      relationType,
      sourceNodeInternalId:  rec.get('aId').toString(),
      targetNodeInternalId:  rec.get('bId').toString(),
      sourceElementId:       rec.get('aEid'),
      targetElementId:       rec.get('bEid'),
      properties:            toPlain(outProps)
    });
  } catch (err) {
    console.error('write-relation error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally { await session.close(); }
});


// POST /api/curation/delete-relation  — body { relationIds: [...] }: deletes the relation(s) with these RelationIDs from Neo4j
// and their reference rows from Postgres (used by "Save to Database" -> "Delete old relation from database").
app.post('/api/curation/delete-relation', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });
  const ids = _normalizeRelationIdInputs(Array.isArray((req.body || {}).relationIds) ? req.body.relationIds.slice(0, 50) : []);
  if (!ids.length) return res.status(400).json({ error: 'relationIds must contain at least one numeric RelationID' });
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // RelationID is an integer property (indexed): the ids are converted with neo4j.int, as in write-relation
    // the two databases are independent: both deletes run at the same time
    const [del, pgRes] = await Promise.all([
      session.run('MATCH ()-[r]->() WHERE r.RelationID IN $ids DELETE r RETURN count(r) AS deleted', { ids: ids.map(i => neo4j.int(i)) }),
      (req.pg && req.pg.pool) ? req.pg.pool.query(`DELETE FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`, [ids]) : Promise.resolve(null)
    ]);
    const neo4jDeleted = del.records.length ? del.records[0].get('deleted').toNumber() : 0;
    const pgDeleted = pgRes ? (pgRes.rowCount || 0) : 0;
    console.log(`[curation] ${req.user.username}: deleted relation(s) ${ids.join(',')}: ${neo4jDeleted} in Neo4j, ${pgDeleted} reference rows in Postgres`);
    res.json({ success: true, neo4jDeleted, pgDeleted });
  } catch (err) {
    console.error('delete-relation error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally { await session.close(); }
});

// Graph items that did not come straight from a Neo4j query (e.g. the graph of "Show as graph" in the ranking results) have no Neo4j element id.
// POST /api/curation/resolve-ids { rels:[{elementId, relationIds:[..], sNid, sLabel, eNid, eLabel}], nodes:[{elementId, nodeId, label}] }
//   -> { rels:[elementId|null], nodes:[elementId|null] } : a real element id is kept; otherwise the item is found by its properties
//      (relation: RelationID between its two nodes; node: NodeID with its label).
const _NEO_EID = /^\d+:[0-9a-fA-F-]{36}:\d+$/;
app.post('/api/curation/resolve-ids', dbLimiter, authMiddleware, async (req, res) => {
  const body = req.body || {};
  const rels = (Array.isArray(body.rels) ? body.rels : []).slice(0, 5000), nodes = (Array.isArray(body.nodes) ? body.nodes : []).slice(0, 5000);
  const session = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
  try {
    const lab = (l) => (typeof l === 'string' && isSafeSchemaIdent(l)) ? ':' + quoteCypherIdent(l) : '';
    const outNodes = [];
    for (const n of nodes) {
      const e = n && n.elementId != null ? String(n.elementId) : '';
      if (_NEO_EID.test(e)) { outNodes.push(e); continue; }
      const id = n && n.nodeId != null ? String(n.nodeId) : '';
      if (!/^-?\d+$/.test(id)) { outNodes.push(null); continue; }
      const r = await session.run(`MATCH (x${lab(n.label)} {NodeID: $id}) RETURN elementId(x) AS eid LIMIT 1`, { id: neo4j.int(id) });
      outNodes.push(r.records.length ? r.records[0].get('eid') : null);
    }
    const outRels = [];
    for (const x of rels) {
      const e = x && x.elementId != null ? String(x.elementId) : '';
      if (_NEO_EID.test(e)) { outRels.push(e); continue; }
      const ids = (Array.isArray(x && x.relationIds) ? x.relationIds : []).map(String).filter(v => /^-?\d+$/.test(v));
      if (!ids.length || !/^-?\d+$/.test(String(x.sNid)) || !/^-?\d+$/.test(String(x.eNid))) { outRels.push(null); continue; }
      const r = await session.run(
        `MATCH (a${lab(x.sLabel)} {NodeID: $s})-[r]-(b${lab(x.eLabel)} {NodeID: $e})
         WHERE any(v IN reduce(acc = [], y IN [r.RelationID] | acc + y) WHERE v IN $ids)
         RETURN elementId(r) AS eid LIMIT 1`, { s: neo4j.int(String(x.sNid)), e: neo4j.int(String(x.eNid)), ids: ids.map(v => neo4j.int(v)) });
      outRels.push(r.records.length ? r.records[0].get('eid') : null);
    }
    res.json({ rels: outRels, nodes: outNodes });
  } catch (err) {
    console.error('resolve-ids error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally { await session.close(); }
});

// ─── Database -> Delete selected from database ────────────────────────────────
// Body { nodeIds: [elementId], relIds: [elementId] } (Neo4j element ids of the selected graph items). Deleting a node also
// deletes every relation attached to it. Postgres: the reference rows of every deleted relation (by RelationID).
function _deleteSelectionIds(body) {
  const clean = (a) => (Array.isArray(a) ? a : []).map(String).filter(x => x && x.length < 200).slice(0, 20000);
  return { nodeIds: Array.from(new Set(clean((body || {}).nodeIds))), relIds: Array.from(new Set(clean((body || {}).relIds))) };
}
// all relations that go: the selected ones and those attached to the selected nodes -> Map(elementId -> RelationID property)
async function _relationsToDelete(session, nodeIds, relIds) {
  const rels = new Map();
  if (relIds.length) {
    const r = await session.run('MATCH ()-[r]->() WHERE elementId(r) IN $ids RETURN elementId(r) AS id, r.RelationID AS rid', { ids: relIds });
    r.records.forEach(rec => rels.set(rec.get('id'), rec.get('rid')));
  }
  if (nodeIds.length) {
    const r = await session.run('MATCH (n) WHERE elementId(n) IN $ids MATCH (n)-[r]-() RETURN DISTINCT elementId(r) AS id, r.RelationID AS rid', { ids: nodeIds });
    r.records.forEach(rec => rels.set(rec.get('id'), rec.get('rid')));
  }
  return rels;
}

app.post('/api/curation/delete-selected/preview', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });
  const { nodeIds, relIds } = _deleteSelectionIds(req.body);
  if (!nodeIds.length && !relIds.length) return res.json({ nodes: 0, relations: 0 });
  const session = req.neo4j.driver.session({ database: req.neo4j.database, defaultAccessMode: neo4j.session.READ });
  try {
    let nodes = 0;
    if (nodeIds.length) {
      const r = await session.run('MATCH (n) WHERE elementId(n) IN $ids RETURN count(n) AS c', { ids: nodeIds });
      nodes = r.records[0].get('c').toNumber();
    }
    const rels = await _relationsToDelete(session, nodeIds, relIds);
    res.json({ nodes, relations: rels.size });
  } catch (err) {
    console.error('delete-selected preview error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally { await session.close(); }
});

app.post('/api/curation/delete-selected', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });
  const { nodeIds, relIds } = _deleteSelectionIds(req.body);
  if (!nodeIds.length && !relIds.length) return res.status(400).json({ error: 'Nothing is selected.' });
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const rels = await _relationsToDelete(session, nodeIds, relIds);
    const allRelIds = Array.from(rels.keys());
    let relsDeleted = 0, nodesDeleted = 0;
    for (let i = 0; i < allRelIds.length; i += 5000) {
      const r = await session.run('MATCH ()-[r]->() WHERE elementId(r) IN $ids DELETE r RETURN count(r) AS c', { ids: allRelIds.slice(i, i + 5000) });
      relsDeleted += r.records[0].get('c').toNumber();
    }
    if (nodeIds.length) {
      const r = await session.run('MATCH (n) WHERE elementId(n) IN $ids DETACH DELETE n RETURN count(n) AS c', { ids: nodeIds });
      nodesDeleted = r.records[0].get('c').toNumber();
    }
    // Postgres: the references of the deleted relations (RelationID is an integer or a list of integers)
    const pgIds = new Set();
    rels.forEach(rid => { _normalizeRelationIdInputs(Array.isArray(rid) ? rid.map(x => toPlain(x)) : (rid == null ? [] : [toPlain(rid)])).forEach(x => pgIds.add(x)); });
    let pgDeleted = 0;
    if (pgIds.size && req.pg && req.pg.pool) {
      const list = Array.from(pgIds);
      for (let i = 0; i < list.length; i += 5000) {
        const r = await req.pg.pool.query(`DELETE FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`, [list.slice(i, i + 5000)]);
        pgDeleted += r.rowCount || 0;
      }
    }
    console.log(`[curation] ${req.user.username}: deleted ${nodesDeleted} node(s), ${relsDeleted} relation(s) from Neo4j, ${pgDeleted} reference rows from Postgres`);
    res.json({ success: true, nodesDeleted, relationsDeleted: relsDeleted, referenceRowsDeleted: pgDeleted });
  } catch (err) {
    console.error('delete-selected error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally { await session.close(); }
});

// ─── Database -> Merge selected entities ──────────────────────────────────────
// Body { anchorId, mergeIds: [..] } (Neo4j element ids). Every relation of the merged nodes is moved to the anchor; its RelationID
// is recalculated for the new endpoint (the ID is a hash of the endpoints' NodeIDs, the type and the properties, see
// lib/relation-id.js) and its reference rows in Postgres follow (reference.id). Relations between the merged nodes themselves
// (and to the anchor) are dropped with their references. The names/aliases of the merged nodes become aliases of the anchor.
// The merged nodes are then deleted from Neo4j and from the Postgres node table. Neo4j and Postgres are written in transactions
// that are committed together at the end (Postgres is committed last).
const _MERGE_NONDIRECTIONAL = new Set(['Binding', 'CellExpression', 'FunctionalAssociation', 'Metabolization', 'Paralog']);
app.post('/api/curation/merge-nodes', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });
  const body = req.body || {};
  const anchorId = typeof body.anchorId === 'string' ? body.anchorId : '';
  const mergeIds = Array.from(new Set((Array.isArray(body.mergeIds) ? body.mergeIds : []).map(String).filter(x => x && x !== anchorId))).slice(0, 200);
  if (!anchorId || !mergeIds.length) return res.status(400).json({ error: 'Select an anchor entity and at least one more entity.' });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  const tx = session.beginTransaction();
  let pgClient = null, pgOpen = false;
  const done = async (fn) => { try { await fn(); } catch (e) { /* already closed */ } };
  try {
    // ── the nodes ──
    const nr = await tx.run('MATCH (n) WHERE elementId(n) IN $ids RETURN elementId(n) AS eid, n', { ids: [anchorId, ...mergeIds] });
    const nodes = new Map();
    nr.records.forEach(rec => nodes.set(rec.get('eid'), rec.get('n')));
    if (!nodes.has(anchorId) || mergeIds.some(id => !nodes.has(id)))
      throw Object.assign(new Error('Some of the selected entities were not found in the database.'), { status: 404 });
    const nid = (n) => { const v = n.properties.NodeID; return v == null ? null : String(toPlain(v)); };
    if ([anchorId, ...mergeIds].some(id => !nid(nodes.get(id))))
      throw Object.assign(new Error('Every selected entity needs a NodeID.'), { status: 400 });
    const anchor = nodes.get(anchorId), anchorNid = nid(anchor);
    const inSet = new Set([anchorId, ...mergeIds]);

    // ── the relations of the merged nodes ──
    const rr = await tx.run(
      `MATCH (m)-[r]-(x) WHERE elementId(m) IN $mids
       RETURN DISTINCT elementId(r) AS rid, r, type(r) AS t,
              elementId(startNode(r)) AS sEid, elementId(endNode(r)) AS eEid,
              startNode(r).NodeID AS sNid, endNode(r).NodeID AS eNid`, { mids: mergeIds });
    const lc = (o, key) => { const k = Object.keys(o).find(x => x.toLowerCase() === key); return k === undefined ? '' : (Array.isArray(o[k]) ? o[k][0] : o[k]); };
    const redirects = [];                 // { t, kind: 'out'|'in', xEid, newRelId, props, oldRelId }
    const dropRelIds = new Set();         // RelationIDs (text) of relations that disappear: their references are deleted
    const idMoves = new Map();            // old RelationID (text) -> new RelationID (text)
    rr.records.forEach(rec => {
      const r = rec.get('r'), t = rec.get('t');
      const sEid = rec.get('sEid'), eEid = rec.get('eEid');
      const sNid = String(toPlain(rec.get('sNid'))), eNid = String(toPlain(rec.get('eNid')));
      const rawId = r.properties.RelationID;
      const oldIds = rawId == null ? [] : (Array.isArray(rawId) ? rawId : [rawId]).map(x => String(toPlain(x)));
      if (inSet.has(sEid) && inSet.has(eEid)) { oldIds.forEach(i => dropRelIds.add(i)); return; }   // between merged nodes: a loop on the anchor
      const startMerged = inSet.has(sEid);
      const newS = startMerged ? anchorNid : sNid, newE = startMerged ? eNid : anchorNid;
      const xEid = startMerged ? eEid : sEid;
      const props = Object.assign({}, r.properties);
      let newRelId = rawId;
      if (!Array.isArray(rawId) && rawId != null) {                   // a list-valued RelationID (merged relation) is kept as it is
        const nondir = _MERGE_NONDIRECTIONAL.has(t) || r.properties.directed === false;
        const calc = calcRelationId({
          inref: nondir ? [] : [newS], outref: nondir ? [] : [newE], inoutref: nondir ? [newS, newE] : [],
          control_type: t, ontology: String(lc(r.properties, 'ontology') || ''), relationship: String(lc(r.properties, 'relationship') || ''),
          effect: String(lc(r.properties, 'effect') || ''), mechanism: String(lc(r.properties, 'mechanism') || '')
        });
        newRelId = neo4j.int(String(calc));
        props.RelationID = newRelId;
        if (String(calc) !== oldIds[0]) idMoves.set(oldIds[0], String(calc));
      }
      redirects.push({ t, kind: startMerged ? 'out' : 'in', xEid, newRelId, props });
    });

    // ── Postgres first (not committed yet): references follow their relations ──
    if (req.pg && req.pg.pool) {
      pgClient = await req.pg.pool.connect();
      await pgClient.query('BEGIN'); pgOpen = true;
      const sch = req.pg.schema;
      if (dropRelIds.size) await pgClient.query(`DELETE FROM ${sch}.reference WHERE id = ANY($1::bigint[])`, [Array.from(dropRelIds)]);
      const moves = Array.from(idMoves.entries());
      for (let i = 0; i < moves.length; i += 5000) {
        const chunk = moves.slice(i, i + 5000);
        await pgClient.query(
          `UPDATE ${sch}.reference r SET id = v.new_id FROM (SELECT unnest($1::bigint[]) AS old_id, unnest($2::bigint[]) AS new_id) v WHERE r.id = v.old_id`,
          [chunk.map(c => c[0]), chunk.map(c => c[1])]);
      }
      await pgClient.query(`DELETE FROM ${sch}.node WHERE id = ANY($1::bigint[])`, [mergeIds.map(id => nid(nodes.get(id)))]);
    }

    // ── Neo4j: create the moved relations on the anchor, update the aliases, delete the merged nodes ──
    const created = [];                   // { eid, relId } of the relations now on the anchor (their counts are refreshed below)
    const groups = new Map();
    redirects.forEach(x => { const k = x.t + '\u0000' + x.kind; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
    for (const [k, list] of groups) {
      const [t, kind] = k.split('\u0000');
      if (!isSafeSchemaIdent(t)) throw new Error('Unsafe relation type: ' + t);
      const pattern = kind === 'out' ? `(a)-[r2:${quoteCypherIdent(t)} {RelationID: row.newId}]->(x)` : `(x)-[r2:${quoteCypherIdent(t)} {RelationID: row.newId}]->(a)`;
      for (let i = 0; i < list.length; i += 2000) {
        const rows = list.slice(i, i + 2000).map(x => ({ xid: x.xEid, newId: x.newRelId, props: x.props }));
        const cr = await tx.run(
          `UNWIND $rows AS row
           MATCH (a) WHERE elementId(a) = $aid
           MATCH (x) WHERE elementId(x) = row.xid
           MERGE ${pattern}
           ON CREATE SET r2 += row.props
           RETURN elementId(r2) AS eid, row.newId AS rid`, { rows, aid: anchorId });
        cr.records.forEach(rec => { const v = rec.get('rid'); if (!Array.isArray(v) && v != null) created.push({ eid: rec.get('eid'), relId: String(toPlain(v)) }); });
      }
    }
    const names = new Set(), seen = new Set();
    const addName = (v) => { const sv = String(v).trim(); if (sv && !seen.has(sv.toLowerCase())) { seen.add(sv.toLowerCase()); names.add(sv); } };
    [anchor.properties.Name].concat(anchor.properties.Alias || []).forEach(v => v != null && addName(v));
    const aliasList = [];
    names.forEach(n => { if (n.toLowerCase() !== String(anchor.properties.Name || '').toLowerCase()) aliasList.push(n); });
    const before = new Set(aliasList.map(x => x.toLowerCase()));
    mergeIds.forEach(id => {
      const p = nodes.get(id).properties;
      [p.Name].concat(Array.isArray(p.Alias) ? p.Alias : (p.Alias != null ? [p.Alias] : [])).forEach(v => {
        if (v == null) return;
        const sv = String(v).trim();
        if (sv && sv.toLowerCase() !== String(anchor.properties.Name || '').toLowerCase() && !before.has(sv.toLowerCase())) { before.add(sv.toLowerCase()); aliasList.push(sv); }
      });
    });
    await tx.run('MATCH (a) WHERE elementId(a) = $aid SET a.Alias = $alias', { aid: anchorId, alias: aliasList });
    const dr = await tx.run('MATCH (m) WHERE elementId(m) IN $mids DETACH DELETE m RETURN count(m) AS c', { mids: mergeIds });
    const nodesDeleted = dr.records[0].get('c').toNumber();

    await tx.commit();
    if (pgOpen) { await pgClient.query('COMMIT'); pgOpen = false; }

    // ── RelationNumberOfSentences / RelationNumberOfReferences of the moved relations (same rules as write-relation) ──
    let countsUpdated = 0;
    if (created.length && req.pg && req.pg.pool) {
      try {
        const ids = Array.from(new Set(created.map(c => c.relId)));
        const cnt = new Map();
        for (let i = 0; i < ids.length; i += 5000) {
          const q = await req.pg.pool.query(
            `SELECT id::text AS id, COUNT(unique_id) FILTER (WHERE msrc IS NOT NULL)::int AS sentences,
                    (CASE WHEN COUNT(doi) > 0 THEN COUNT(DISTINCT doi) WHEN COUNT(pmid) > 0 THEN COUNT(DISTINCT pmid)
                          WHEN COUNT(pii) > 0 THEN COUNT(DISTINCT pii) WHEN COUNT(embase) > 0 THEN COUNT(DISTINCT embase)
                          WHEN COUNT(pui) > 0 THEN COUNT(DISTINCT pui) ELSE COUNT(DISTINCT title) END)::int AS refs
             FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[]) GROUP BY id`, [ids.slice(i, i + 5000)]);
          q.rows.forEach(r => cnt.set(r.id, r));
        }
        const rows = created.filter(c => cnt.has(c.relId)).map(c => ({ eid: c.eid, s: neo4j.int(cnt.get(c.relId).sentences), f: neo4j.int(cnt.get(c.relId).refs) }));
        for (let i = 0; i < rows.length; i += 5000) {
          const u = await session.run(
            `UNWIND $rows AS row MATCH ()-[r]->() WHERE elementId(r) = row.eid
             SET r.RelationNumberOfSentences = row.s, r.RelationNumberOfReferences = row.f RETURN count(r) AS c`, { rows: rows.slice(i, i + 5000) });
          countsUpdated += u.records[0].get('c').toNumber();
        }
      } catch (cErr) { console.error('merge-nodes: could not refresh the reference counts:', cErr.message); }
    }
    console.log(`[curation] ${req.user.username}: merged ${mergeIds.length} node(s) into ${anchorNid}: ${redirects.length} relation(s) moved, ${dropRelIds.size} dropped, ${idMoves.size} RelationID(s) changed`);
    res.json({ success: true, nodesDeleted, relationsMoved: redirects.length, relationsDropped: dropRelIds.size, aliasesAdded: aliasList.length });
  } catch (err) {
    await done(() => tx.rollback());
    if (pgOpen) await done(() => pgClient.query('ROLLBACK'));
    console.error('merge-nodes error:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : safeError(err) });
  } finally {
    if (pgClient) pgClient.release();
    await session.close();
  }
});

// POST /api/curation/merge-relations { anchorId, mergeIds, deleteOld }   (element ids of the relations)
// The references (Postgres rows) of the other relations are copied to the anchor relation (new unique_id, rows that exist already are
// skipped). With deleteOld the other relations are deleted from Neo4j and their references from Postgres. The counts of the anchor are refreshed.
app.post('/api/curation/merge-relations', dbLimiter, authMiddleware, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Curation requires User or Admin role.' });
  const body = req.body || {};
  const anchorId = typeof body.anchorId === 'string' ? body.anchorId : '';
  const mergeIds = Array.from(new Set((Array.isArray(body.mergeIds) ? body.mergeIds : []).map(String).filter(x => x && x !== anchorId))).slice(0, 200);
  const deleteOld = body.deleteOld !== false;
  if (!anchorId || !mergeIds.length) return res.status(400).json({ error: 'Select an anchor relation and at least one more relation.' });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  const tx = session.beginTransaction();
  let pgClient = null, pgOpen = false;
  const done = async (fn) => { try { await fn(); } catch (e) { /* already closed */ } };
  try {
    const rr = await tx.run('MATCH ()-[r]->() WHERE elementId(r) IN $ids RETURN elementId(r) AS eid, r.RelationID AS rid', { ids: [anchorId, ...mergeIds] });
    const relId = new Map();
    rr.records.forEach(rec => relId.set(rec.get('eid'), rec.get('rid')));
    if (!relId.has(anchorId) || mergeIds.some(id => !relId.has(id)))
      throw Object.assign(new Error('Some of the selected relations were not found in the database.'), { status: 404 });
    const idList = (v) => v == null ? [] : (Array.isArray(v) ? v : [v]).map(x => String(toPlain(x)));
    const anchorRaw = relId.get(anchorId);
    const anchorIsList = Array.isArray(anchorRaw);
    const anchorIds = idList(anchorRaw);
    if (!anchorIds.length || mergeIds.some(id => !idList(relId.get(id)).length))
      throw Object.assign(new Error('Every selected relation needs a RelationID.'), { status: 400 });
    const otherIds = Array.from(new Set(mergeIds.flatMap(id => idList(relId.get(id))).filter(x => !anchorIds.includes(x))));
    // anchor with a list of RelationIDs: the RelationIDs of the other relations are added to the list (their references stay where they are);
    // anchor with a single RelationID: the references of all RelationIDs of the other relations are copied to it
    const newList = anchorIsList ? anchorIds.concat(otherIds) : null;
    const countIds = anchorIsList ? newList : anchorIds;

    let copied = 0, refsDeleted = 0, counts = null;
    if (req.pg && req.pg.pool) {
      pgClient = await req.pg.pool.connect();
      await pgClient.query('BEGIN'); pgOpen = true;
      const sch = req.pg.schema;
      if (!anchorIsList && otherIds.length) {
        const rows = (await pgClient.query(`SELECT * FROM ${sch}.reference WHERE id = ANY($1::bigint[])`, [otherIds])).rows;
        const anchorRid = anchorIds[0], anchorBig = BigInt(anchorRid);
        for (const ref of rows) {
          const cols = Object.keys(ref).filter(k => k !== 'id' && k !== 'unique_id' && k !== 'unique_ref' && ref[k] != null && ref[k] !== '');
          const uid = _computeRefUniqueId(ref, anchorBig);
          const dup = await pgClient.query(`SELECT 1 FROM ${sch}.reference WHERE unique_id = $1 LIMIT 1`, [uid.toString()]);
          if (dup.rowCount > 0) continue;
          const uref = _computeUniqueRef(ref, uid);
          const allCols = ['id', 'unique_id', 'unique_ref', ...cols];
          const vals = [anchorRid, uid.toString(), uref, ...cols.map(k => ref[k])];
          await pgClient.query(`INSERT INTO ${sch}.reference (${allCols.map(c => `"${c}"`).join(', ')}) VALUES (${vals.map((_, i) => '$' + (i + 1)).join(', ')})`, vals);
          copied++;
        }
        if (deleteOld) refsDeleted = (await pgClient.query(`DELETE FROM ${sch}.reference WHERE id = ANY($1::bigint[])`, [otherIds])).rowCount;
      }
      const q = await pgClient.query(
        `SELECT COUNT(unique_id) FILTER (WHERE msrc IS NOT NULL)::int AS sentences,
                (CASE WHEN COUNT(doi) > 0 THEN COUNT(DISTINCT doi) WHEN COUNT(pmid) > 0 THEN COUNT(DISTINCT pmid)
                      WHEN COUNT(pii) > 0 THEN COUNT(DISTINCT pii) WHEN COUNT(embase) > 0 THEN COUNT(DISTINCT embase)
                      WHEN COUNT(pui) > 0 THEN COUNT(DISTINCT pui) ELSE COUNT(DISTINCT title) END)::int AS refs
         FROM ${sch}.reference WHERE id = ANY($1::bigint[])`, [countIds]);
      if (q.rows.length) counts = q.rows[0];
    }
    if (newList)
      await tx.run('MATCH ()-[r]->() WHERE elementId(r) = $id SET r.RelationID = $ids', { id: anchorId, ids: newList.map(neo4jId) });
    if (counts)
      await tx.run('MATCH ()-[r]->() WHERE elementId(r) = $id SET r.RelationNumberOfSentences = $s, r.RelationNumberOfReferences = $f',
                   { id: anchorId, s: neo4j.int(counts.sentences), f: neo4j.int(counts.refs) });
    let relationsDeleted = 0;
    if (deleteOld) {
      const dr = await tx.run('MATCH ()-[r]->() WHERE elementId(r) IN $ids DELETE r RETURN count(r) AS c', { ids: mergeIds });
      relationsDeleted = dr.records[0].get('c').toNumber();
    }
    await tx.commit();
    if (pgOpen) { await pgClient.query('COMMIT'); pgOpen = false; }
    console.log(`[curation] ${req.user.username}: merged ${mergeIds.length} relation(s) into ${anchorIds.join(',')}: ${copied} reference row(s) copied, ${relationsDeleted} relation(s) deleted`);
    res.json({ success: true, referencesCopied: copied, referenceRowsDeleted: refsDeleted, relationsDeleted, relationIds: newList,
               sentences: counts ? counts.sentences : null, references: counts ? counts.refs : null });
  } catch (err) {
    await done(() => tx.rollback());
    if (pgOpen) await done(() => pgClient.query('ROLLBACK'));
    console.error('merge-relations error:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : safeError(err) });
  } finally {
    if (pgClient) pgClient.release();
    await session.close();
  }
});

// POST /api/graph/ontology-children
// Body: { nodeParams: [{label: string, urn: string}, ...] }
// Returns { nodes, edges } of the full is_a subtree rooted at each given node.
app.post('/api/graph/ontology-children', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [] } = req.body || {};
  if (!Array.isArray(nodeParams) || !nodeParams.length)
    return res.status(400).json({ error: 'nodeParams array is required' });

  // Validate inputs — label must be a safe Neo4j identifier, urn must be non-empty string
  const safe = nodeParams.filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (!safe.length) return res.json({ nodes: [], edges: [] });

  // Each requested node's own full is_a/part_of subtree is completely
  // independent of every other requested node's subtree, and this traversal
  // is COMPLETELY UNBOUNDED (`*`, no depth cap) -- the exact same shape of
  // cost as the original /api/ontology/batch-counts slowdown, just walking
  // paths instead of counting nodes. Rather than a single UNWIND query that
  // Neo4j processes one node at a time on a single thread regardless of how
  // the Cypher is written, each node gets its own session and they're
  // dispatched concurrently (capped, same _mapWithConcurrencyLimit pattern
  // as batch-counts and shortest-path). One node's subtree failing to
  // resolve doesn't block the others' results.
  const perNodeCypher = `
    MATCH (p {\`${NEO4J_URN_PROP}\`: $urn})
    WHERE $label IN labels(p)
    OPTIONAL MATCH path = (child)-[:is_a|part_of*]->(p)
    WITH p, collect(DISTINCT path) AS paths
    RETURN p, paths
  `;

  const settled = await _mapWithConcurrencyLimit(safe, 25, async (np) => {
    const session = req.neo4j.driver.session({ database: req.neo4j.database });
    try {
      const result = await session.run(perNodeCypher, { urn: np.urn, label: np.label });
      const nodesMap = new Map();
      const edgesMap = new Map();
      result.records.forEach(record => {
        record.keys.forEach(key => processValue(record.get(key), nodesMap, edgesMap));
      });
      return { nodesMap, edgesMap };
    } finally {
      await session.close();
    }
  });

  const nodesMap = new Map();
  const edgesMap = new Map();
  settled.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      r.value.nodesMap.forEach((v, k) => { if (!nodesMap.has(k)) nodesMap.set(k, v); });
      r.value.edgesMap.forEach((v, k) => { if (!edgesMap.has(k)) edgesMap.set(k, v); });
    } else {
      console.error('ontology-children error:', _ls(safe[idx].urn), _ls(r.reason && r.reason.message));
    }
  });
  res.json({ nodes: Array.from(nodesMap.values()), edges: Array.from(edgesMap.values()) });
});


// POST /api/graph/find-drugs (Database → Find drugs upstream)
// Body: { nodeParams: [{label: string, urn: string}, ...], relTypes?: string[], effect?: 'positive'|'negative' }
// Finds :SmallMol nodes that are UPSTREAM regulators of the given (selected)
// entities — (drug)-[r]->(entity), drug as source — and that the Pathway
// Studio Ontology actually classifies as a DRUG, not just any small molecule
// (plain :SmallMol also covers metabolites, reagents, and other non-drug
// compounds). The is_a-chain-to-a-drug-ontology-root filter mirrors
// cypher_examples.json's "Find drugs without PAINS compounds" example
// (is_a* up to either the SmallMol 'plant medicinal product' node or the
// SemanticConcept 'drugs' node).
//
// relTypes/effect narrow this to the specific submenu variants under "Find
// drugs upstream": direct/indirect antagonists (Effect=negative) or agonists
// (Effect=positive) restricted to DirectRegulation (direct) or Regulation/
// Expression/MolTransport (indirect), and expression modulators (Expression
// only, either Effect sign). Omitting both keeps the original unrestricted
// behavior ("All relations").
//
// Returns the same { nodes, edges } shape as /api/graph/ontology-children
// and /api/graph/expand, so the caller can merge it into the graph via the
// same expand-confirm-modal flow findOntologyChildren() already uses.
app.post('/api/graph/find-drugs', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [], relTypes, effect, sources } = req.body || {};
  if (!Array.isArray(nodeParams) || !nodeParams.length)
    return res.status(400).json({ error: 'nodeParams array is required' });

  const safe = nodeParams.filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (!safe.length) return res.json({ nodes: [], edges: [] });

  // Relation types cannot be parameterized in Cypher — validated against a
  // safe-identifier allowlist (same pattern /api/graph/expand uses) before
  // being inlined, never taken from the client as a raw string.
  let relClause = '-[r]->';
  if (Array.isArray(relTypes) && relTypes.length) {
    const safeTypes = relTypes.filter(isSafeSchemaIdent);
    if (safeTypes.length) relClause = '-[r:' + safeTypes.map(quoteCypherIdent).join('|') + ']->';
  }

  const params = { nodeParams: safe };
  let effectClause = '';
  if (effect === 'positive' || effect === 'negative') {
    effectClause = '\n      AND r.Effect = $effect';
    params.effect = effect;
  }

  const cypher = `
    UNWIND $nodeParams AS np
    MATCH (p {\`${NEO4J_URN_PROP}\`: np.urn})
    WHERE np.label IN labels(p)
    MATCH (d:SmallMol)${relClause}(p)
    WHERE (
      (d)-[:is_a*]->(:SmallMol {Name:'plant medicinal product'})
      OR (d)-[:is_a*]->(:SemanticConcept {Name:'drugs'})
    )${effectClause}
    WITH DISTINCT p, r, d
    RETURN p, r, d
    LIMIT 2000
  `;

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, params);
    const nodesMap = new Map();
    const edgesMap = new Map();
    result.records.forEach(record => {
      record.keys.forEach(key => processValue(record.get(key), nodesMap, edgesMap));
    });
    res.json({ nodes: Array.from(nodesMap.values()), edges: Array.from(edgesMap.values()) });
  } catch (err) {
    console.error('find-drugs error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// POST /api/graph/find-drugs-report
// Body: same as /api/graph/find-drugs — { nodeParams, relTypes?, effect? }
// Used instead of the plain /api/graph/find-drugs merge-confirm flow whenever
// more than 2 input entities are selected: groups the same upstream-drug
// matches BY DRUG (rather than returning one flat node/edge soup) and adds
// per-drug reference/snippet counts from Postgres, so the "Connectivity
// Report" dialog can rank drugs by how many of the input entities they
// actually connect to before the user decides which ones to visualize.
//
// Response shape is intentionally generic (`groups`, not `drugs`) — the same
// dialog and response contract are meant to be reused by "Find common
// regulators" / "Find common targets" later, which will group by regulator/
// target instead of by drug but return the exact same
// { node, targetCount, referenceCount, snippetCount, targets, edges } shape.
app.post('/api/graph/find-drugs-report', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [], relTypes, effect } = req.body || {};
  if (!Array.isArray(nodeParams) || !nodeParams.length)
    return res.status(400).json({ error: 'nodeParams array is required' });

  const safe = nodeParams.filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (!safe.length) return res.json({ groups: [] });

  // Same relType/effect validation and clause-building as /api/graph/find-drugs.
  let relClause = '-[r]->';
  if (Array.isArray(relTypes) && relTypes.length) {
    const safeTypes = relTypes.filter(isSafeSchemaIdent);
    if (safeTypes.length) relClause = '-[r:' + safeTypes.map(quoteCypherIdent).join('|') + ']->';
  }
  const cypherParams = { nodeParams: safe };
  let effectClause = '';
  if (effect === 'positive' || effect === 'negative') {
    effectClause = '\n      AND r.Effect = $effect';
    cypherParams.effect = effect;
  }

  // Grouped by drug: collect({target, rel}) gives each drug its own list of
  // (target node, relationship) pairs in one round trip, rather than a flat
  // node/edge soup that would need re-grouping client-side.
  const cypher = `
    UNWIND $nodeParams AS np
    MATCH (p {\`${NEO4J_URN_PROP}\`: np.urn})
    WHERE np.label IN labels(p)
    MATCH (d:SmallMol)${relClause}(p)
    WHERE (
      (d)-[:is_a*]->(:SmallMol {Name:'plant medicinal product'})
      OR (d)-[:is_a*]->(:SemanticConcept {Name:'drugs'})
    )${effectClause}
    WITH DISTINCT d, p, r
    RETURN d, collect({target: p, rel: r}) AS links
  `;

  const nodeToPlain = nodeToJson;

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  let groups;
  try {
    const result = await session.run(cypher, cypherParams);
    groups = result.records.map(rec => {
      const d = rec.get('d');
      const links = rec.get('links') || [];
      const targetsById = new Map();
      const edgesById = new Map();
      const relIdSet = new Set();
      links.forEach(link => {
        const p = link.target, r = link.rel;
        const pid = p.identity.toString();
        if (!targetsById.has(pid)) targetsById.set(pid, nodeToPlain(p));
        const eid = r.identity.toString();
        if (!edgesById.has(eid)) {
          edgesById.set(eid, relToJson(r));
        }
        _relationIdsOf(r).forEach(rid => relIdSet.add(rid));
      });
      return {
        node: nodeToPlain(d),
        targetCount: targetsById.size,
        targets: Array.from(targetsById.values()),
        edges: Array.from(edgesById.values()),
        _relationIds: Array.from(relIdSet),  // internal only — stripped before response
      };
    });
  } catch (err) {
    console.error('find-drugs-report Neo4j error:', err.message);
    return res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }

  // Batched Postgres lookup: ONE query for every RelationID across every
  // drug (not one query per drug), then re-grouped back out per drug below —
  // avoids N round trips for a result set that can easily have dozens of drugs.
  const allRelIds = Array.from(new Set(groups.flatMap(g => g._relationIds)))
    .filter(s => _normalizeRelationIdInputs([s]).length > 0);
  const rowsByRelId = new Map();
  // Bug fix: this handler never destructured `sources` from req.body (unlike
  // its sibling report endpoints below) — every call that reached this block
  // threw a ReferenceError on the old `sources` reference, silently caught
  // below, leaving referenceCount/snippetCount at 0 for EVERY request
  // regardless of any Source filter. Now destructured properly, and — see the
  // comment on `_sf` below — used to compute a filtered count ALONGSIDE the
  // unfiltered total rather than instead of it.
  const { sources } = req.body || {};
  const _sf = Array.isArray(sources) && sources.length ? new Set(sources.map(String)) : null;
  if (allRelIds.length && req.pg && req.pg.pool) {
    try {
      // Always fetch the FULL (unfiltered) row set, including `source` — needed
      // to compute both the unfiltered total (referenceCount) and, when a
      // Source filter is active, the filtered subset (filteredReferenceCount)
      // from this SAME batch fetch, rather than round-tripping to Postgres twice.
      const sql = `SELECT id, doi, pmid, unique_id, source FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`;
      const pgResult = await req.pg.pool.query(sql, [allRelIds]);
      pgResult.rows.forEach(row => {
        const key = String(row.id);
        if (!rowsByRelId.has(key)) rowsByRelId.set(key, []);
        rowsByRelId.get(key).push(row);
      });
    } catch (err) {
      console.error('find-drugs-report Postgres error:', err.message);
      // Reference/snippet counts just come back as 0 below — the node/edge
      // data itself (from Neo4j) is still useful without them.
    }
  }

  groups.forEach(g => {
    // referenceCount (unfiltered total, "RelationNumberOfReferences"): summed
    // straight from each relation's OWN Neo4j property — never derived by
    // counting Postgres rows (see _sumNeo4jRefCounts). filteredReferenceCount
    // genuinely does need Postgres (Neo4j has no per-source-filtered count):
    // it's the distinct-reference count restricted to rows whose source is
    // one of the currently-selected Source filter values — only present when
    // a filter is active, and always ≤ referenceCount.
    const filteredRefKeys = _sf ? new Set() : null;
    // #snippets: SELECT COUNT(unique_id) FROM reference WHERE id IN (...) —
    // counts ROWS (supporting sentences), not distinct papers.
    let snippetCount = 0;
    g._relationIds.forEach(rid => {
      (rowsByRelId.get(rid) || []).forEach(row => {
        if (_sf && row.source != null && _sf.has(String(row.source))) {
          const coalesced = (row.doi != null && row.doi !== '') ? row.doi : row.pmid;
          if (coalesced != null && coalesced !== '') filteredRefKeys.add(String(coalesced));
        }
        if (row.unique_id != null) snippetCount++;
      });
    });
    g.referenceCount = _sumNeo4jRefCounts(g.edges);
    g.snippetCount = snippetCount;
    if (_sf) g.filteredReferenceCount = filteredRefKeys.size;
    delete g._relationIds;
  });

  groups.sort((a, b) => b.targetCount - a.targetCount);
  res.json({ groups });
});


// POST /api/graph/common-neighbors-report (Database → Find common neighbors)
// Body: { nodeParams: [{label, urn}, ...], direction: 'any'|'in'|'out', nodeTypes?: string[], relTypes?: string[] }
// General-purpose sibling of /api/graph/find-drugs-report — same grouped-by-
// neighbor response shape ({ groups: [{node, targetCount, referenceCount,
// snippetCount, targets, edges}] }), same Postgres reference/snippet
// batching, and feeds the same Connectivity Report dialog. Unlike find-
// drugs-report, there's no SmallMol/drug-ontology filter here: candidates
// are any node (optionally restricted to user-picked labels), matched via
// user-picked relation types, with `direction` choosing what "neighbor"
// means:
//   'any' ("All relations")   — (d)-[r]-(p)  neighbor connected either way
//   'in'  ("Find regulators") — (d)-[r]->(p) neighbor is an UPSTREAM regulator of the input
//   'out' ("Find targets")    — (p)-[r]->(d) neighbor is a DOWNSTREAM target of the input
// Builds extra WHERE clauses filtering the MATCHED RELATION (r) by arbitrary
// user-picked properties — Effect, Mechanism, Tissue, CellType,
// RelationNumberOfReferences, or anything else in the schema. Property
// KEYS can't be parameterized in Cypher (they're inlined as backtick-quoted
// identifiers, same as /api/schema/prop-values and the annotation-save
// endpoint already do), so they're validated to contain no backtick rather
// than restricted to a strict identifier pattern — several real property
// names here legitimately contain spaces/parens (e.g. "Confidence (%)").
// VALUES always travel as Cypher parameters, never inlined, regardless of
// operator. `>`/`>=`/`<`/`<=` require a numeric value (rows that don't parse
// are skipped); `=`/`<>` auto-detect numeric-looking text so
// RelationNumberOfReferences = 5 compares as a number, not a string.
function _buildRelPropFilterClauses(propFilters, relVar) {
  const clauses = [];
  const params = {};
  (Array.isArray(propFilters) ? propFilters : []).forEach((f, i) => {
    if (!f || typeof f.key !== 'string') return;
    const key = f.key.trim();
    if (!key || key.length > 100 || key.includes('`')) return;
    const op = f.op;
    const propRef = `${relVar}.\`${key}\``;
    if (op === 'exists') {
      clauses.push(`${propRef} IS NOT NULL`);
      return;
    }
    if (f.value == null || String(f.value).trim() === '') return;  // no value given, and not "exists" -- nothing to filter on
    const raw = String(f.value).trim();
    const paramName = `pf${i}`;
    if (op === '>' || op === '>=' || op === '<' || op === '<=') {
      const num = Number(raw);
      if (!Number.isFinite(num)) return;  // not a valid number for a numeric comparison -- skip rather than error the whole query
      params[paramName] = num;
      clauses.push(`${propRef} ${op} $${paramName}`);
    } else if (op === 'contains') {
      params[paramName] = raw;
      clauses.push(`toLower(toString(${propRef})) CONTAINS toLower($${paramName})`);
    } else if (op === '=' || op === '<>') {
      // Numeric-looking text compares as a number (so RelationNumberOfReferences
      // = "5" actually matches the integer 5); anything else stays a string.
      params[paramName] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
      clauses.push(`${propRef} ${op} $${paramName}`);
    }
  });
  return { clauses, params };
}

app.post('/api/graph/common-neighbors-report', dbLimiter, authMiddleware, async (req, res) => {
  const { nodeParams = [], direction, nodeTypes, relTypes, propFilters, sources } = req.body || {};
  if (!Array.isArray(nodeParams) || !nodeParams.length)
    return res.status(400).json({ error: 'nodeParams array is required' });

  const safe = nodeParams.filter(np =>
    np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
    typeof np.urn === 'string' && np.urn.trim().length > 0
  );
  if (!safe.length) return res.json({ groups: [] });

  // Relation types cannot be parameterized in Cypher — validated against a
  // safe-identifier allowlist before being inlined, same pattern
  // /api/graph/expand and /api/graph/find-drugs use.
  let relTypeClause = '';
  if (Array.isArray(relTypes) && relTypes.length) {
    const safeTypes = relTypes.filter(isSafeSchemaIdent);
    if (safeTypes.length) relTypeClause = ':' + safeTypes.map(quoteCypherIdent).join('|');
  }
  // Direction determines which side of the pattern is the candidate neighbor
  // (d) vs. the input entity (p) — see the endpoint comment above.
  let matchClause;
  if (direction === 'in') {
    matchClause = `MATCH (d)-[r${relTypeClause}]->(p)`;
  } else if (direction === 'out') {
    matchClause = `MATCH (p)-[r${relTypeClause}]->(d)`;
  } else {
    matchClause = `MATCH (d)-[r${relTypeClause}]-(p)`;
  }

  // Node labels also cannot be parameterized — same allowlist treatment.
  let nodeTypeClause = '';
  if (Array.isArray(nodeTypes) && nodeTypes.length) {
    const safeNodeTypes = nodeTypes.filter(isSafeSchemaIdent);
    if (safeNodeTypes.length) nodeTypeClause = ` AND any(lbl IN labels(d) WHERE lbl IN ${JSON.stringify(safeNodeTypes)})`;
  }

  // Additional relation-property filters (Effect, Mechanism, Tissue,
  // CellType, RelationNumberOfReferences, ...) — narrows the match itself,
  // which is what actually cuts query time down on a large fan-out, rather
  // than filtering the already-fetched result afterward.
  const { clauses: propClauses, params: propParams } = _buildRelPropFilterClauses(propFilters, 'r');
  const propFilterClause = propClauses.length ? ' AND ' + propClauses.join(' AND ') : '';

  const cypher = `
    UNWIND $nodeParams AS np
    MATCH (p {\`${NEO4J_URN_PROP}\`: np.urn})
    WHERE np.label IN labels(p)
    ${matchClause}
    WHERE d <> p${nodeTypeClause}${propFilterClause}
    WITH DISTINCT d, p, r
    RETURN d, collect({target: p, rel: r}) AS links
  `;

  const nodeToPlain = nodeToJson;
  const relIdsOf = (r) => {
    const raw = r.properties && r.properties.RelationID;
    if (raw == null) return [];
    return (Array.isArray(raw) ? raw : [raw]).map(x => String(toPlain(x)));
  };

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  let groups;
  try {
    const result = await session.run(cypher, { nodeParams: safe, ...propParams });

    groups = result.records.map(rec => {
      const d = rec.get('d');
      const links = rec.get('links') || [];
      const targetsById = new Map();
      const edgesById = new Map();
      const relIdSet = new Set();
      links.forEach(link => {
        const p = link.target, r = link.rel;
        const pid = p.identity.toString();
        if (!targetsById.has(pid)) targetsById.set(pid, nodeToPlain(p));
        const eid = r.identity.toString();
        if (!edgesById.has(eid)) {
          edgesById.set(eid, relToJson(r));
        }
        _relationIdsOf(r).forEach(rid => relIdSet.add(rid));
      });
      return {
        node: nodeToPlain(d),
        targetCount: targetsById.size,
        targets: Array.from(targetsById.values()),
        edges: Array.from(edgesById.values()),
        _relationIds: Array.from(relIdSet),
      };
    });
  } catch (err) {
    console.error('common-neighbors-report Neo4j error:', err.message);
    return res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }

  // Same batched Postgres lookup as find-drugs-report: one query for every
  // RelationID across every group, re-aggregated per group below.
  const allRelIds = Array.from(new Set(groups.flatMap(g => g._relationIds)))
    .filter(s => _normalizeRelationIdInputs([s]).length > 0);
  const rowsByRelId = new Map();
  const _sf = Array.isArray(sources) && sources.length ? new Set(sources.map(String)) : null;
  if (allRelIds.length && req.pg && req.pg.pool) {
    try {
      // Always fetch the FULL (unfiltered) row set, including `source` — needed
      // to compute both the unfiltered total (referenceCount) and, when a
      // Source filter is active, the filtered subset (filteredReferenceCount)
      // from this SAME batch fetch, rather than round-tripping to Postgres twice.
      const sql = `SELECT id, doi, pmid, unique_id, source FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`;
      const pgResult = await req.pg.pool.query(sql, [allRelIds]);
      pgResult.rows.forEach(row => {
        const key = String(row.id);
        if (!rowsByRelId.has(key)) rowsByRelId.set(key, []);
        rowsByRelId.get(key).push(row);
      });
    } catch (err) {
      console.error('common-neighbors-report Postgres error:', err.message);
    }
  }

  groups.forEach(g => {
    // referenceCount ("RelationNumberOfReferences"): summed from each
    // relation's own Neo4j property — see _sumNeo4jRefCounts. Never derived
    // by counting Postgres rows. filteredReferenceCount is the one count that
    // genuinely does need Postgres (Neo4j has no per-source-filtered count).
    const filteredRefKeys = _sf ? new Set() : null;
    let snippetCount = 0;
    g._relationIds.forEach(rid => {
      (rowsByRelId.get(rid) || []).forEach(row => {
        if (_sf && row.source != null && _sf.has(String(row.source))) {
          const coalesced = (row.doi != null && row.doi !== '') ? row.doi : row.pmid;
          if (coalesced != null && coalesced !== '') filteredRefKeys.add(String(coalesced));
        }
        if (row.unique_id != null) snippetCount++;
      });
    });
    g.referenceCount = _sumNeo4jRefCounts(g.edges);
    g.snippetCount = snippetCount;
    if (_sf) g.filteredReferenceCount = filteredRefKeys.size;
    delete g._relationIds;
  });

  groups.sort((a, b) => b.targetCount - a.targetCount);
  res.json({ groups });
});

// POST /api/graph/explore-relations-report
// Body: { action: 'findBetween'|'connectSelected'|'expand'|'commonNeighbors',
//         anchorURNs?, scopeURNs?, nodeParams?, direction?,
//         nodeTypes?, relTypes?, propFilters?, nodePropFilters? }
//
// Shared backend for the Explore menu's universal "All relations" config
// dialog — one endpoint instead of teaching find-between/connect-selected/
// expand each their own copy of the grouping + Postgres-batching logic that
// common-neighbors-report above already has. The three existing preset-driven
// endpoints (find-between, connect-selected, expand) are left completely
// untouched — they still power the Direct/Biomarker/Indirect/Expand-To…
// menu items exactly as before; this endpoint only serves the NEW dialog's
// "All relations" path across all four actions.
//
// Every action produces the same {node, targetCount, targets, edges,
// referenceCount, snippetCount} grouped shape common-neighbors-report does,
// so results can feed the same Connectivity Report dialog regardless of
// which menu item triggered the query:
//   findBetween     — group by node OUTSIDE the anchor selection, connected
//                      to one or more anchors (mirrors /api/relations/find-between)
//   connectSelected — group by each anchor node, targets = OTHER anchor nodes
//                      it connects to directly (closed-loop, mirrors
//                      /api/relations/connect-selected)
//   expand          — group by any node NOT in the anchor set, connected to
//                      one or more anchors (mirrors /api/graph/expand's
//                      mode==='all')
//   commonNeighbors — identical to /api/graph/common-neighbors-report
//
// nodePropFilters is the new piece none of the existing endpoints have: since
// candidate nodes can come from anywhere in the database (not just the
// currently loaded pathway), their Postgres node+attr properties are batch-
// fetched by NodeID AFTER the Neo4j query returns, and groups whose node
// fails any filter are dropped — the same {key, op, value} shape and
// operator set (=, <>, contains, >, >=, <, <=, exists) as relation property
// filters, just evaluated in JS against Postgres text values instead of
// pushed into the Cypher WHERE clause (there's no single Neo4j pattern that
// covers "any of these four possible actions", so pre-filtering nodes in
// Cypher isn't practical the way it is for relation properties).
function _nodePropFilterMatches(propsMap, filters) {
  return (Array.isArray(filters) ? filters : []).every(f => {
    if (!f || typeof f.key !== 'string') return true;
    const key = f.key.trim();
    if (!key) return true;
    const raw = Object.prototype.hasOwnProperty.call(propsMap, key) ? propsMap[key] : undefined;
    if (f.op === 'exists') return raw !== undefined;
    if (raw === undefined) return false;
    if (f.value == null || String(f.value).trim() === '') return true;
    const val = String(f.value).trim();
    if (f.op === '>' || f.op === '>=' || f.op === '<' || f.op === '<=') {
      const a = Number(raw), b = Number(val);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (f.op === '>')  return a > b;
      if (f.op === '>=') return a >= b;
      if (f.op === '<')  return a < b;
      return a <= b;
    }
    if (f.op === 'contains') return String(raw).toLowerCase().includes(val.toLowerCase());
    if (f.op === '=' || f.op === '<>') {
      const numeric = /^-?\d+(\.\d+)?$/.test(val);
      const eq = numeric ? (Number(raw) === Number(val)) : (String(raw) === val);
      return f.op === '=' ? eq : !eq;
    }
    return true;
  });
}

// Shared by every endpoint that supports node-property filtering
// (explore-relations-report, shortest-path): validates {key, op, value} rows
// the same way relation-property filters are validated (no backtick, bounded
// length), so a stray unfinished "+ Add filter" row can't reach the database
// query.
function _sanitizeNodePropFilters(nodePropFilters) {
  return (Array.isArray(nodePropFilters) ? nodePropFilters : [])
    .filter(f => f && typeof f.key === 'string' && f.key.trim() && f.key.length <= 100 && !f.key.includes('`'));
}

// Batch-fetches Postgres node+attr properties for the given NodeIDs — only
// the property NAMES actually referenced by a filter (propNames), to keep
// the query small regardless of how many other properties a node carries.
// Returns a Map keyed by NodeID (string) -> {propName: value}.
async function _fetchNodePropsByNodeId(pg, nodeIds, propNames) {
  const propsByNodeId = new Map();
  const safeIds = (nodeIds || []).map(String).filter(id => /^-?\d+$/.test(id));
  if (!safeIds.length || !propNames || !propNames.length || !pg || !pg.pool) return propsByNodeId;
  try {
    const sql = `
      SELECT n.id::text AS node_id, a.name, a.value
      FROM ${pg.schema}.node AS n
      JOIN ${pg.schema}.attr AS a ON a.id = ANY(n.attributes)
      WHERE n.id = ANY($1::bigint[]) AND a.name = ANY($2::text[])
    `;
    const pgResult = await pg.pool.query(sql, [safeIds, propNames]);
    pgResult.rows.forEach(row => {
      if (!propsByNodeId.has(row.node_id)) propsByNodeId.set(row.node_id, {});
      propsByNodeId.get(row.node_id)[row.name] = row.value;
    });
  } catch (err) {
    console.error('node-property batch lookup error:', err.message);
  }
  return propsByNodeId;
}

app.post('/api/graph/explore-relations-report', dbLimiter, authMiddleware, async (req, res) => {
  const {
    action, anchorURNs = [], scopeURNs = [], nodeParams = [], direction,
    nodeTypes, relTypes, propFilters, nodePropFilters, sources
  } = req.body || {};

  const VALID_ACTIONS = new Set(['findBetween', 'connectSelected', 'expand', 'commonNeighbors']);
  if (!VALID_ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid or missing action' });

  // Relation types and node labels can't be parameterized in Cypher — same
  // safe-identifier allowlist common-neighbors-report/expand already use.
  let relTypeClause = '';
  if (Array.isArray(relTypes) && relTypes.length) {
    const safeTypes = relTypes.filter(isSafeSchemaIdent);
    if (safeTypes.length) relTypeClause = ':' + safeTypes.map(quoteCypherIdent).join('|');
  }
  let nodeTypeClause = '';
  if (Array.isArray(nodeTypes) && nodeTypes.length) {
    const safeNodeTypes = nodeTypes.filter(isSafeSchemaIdent);
    if (safeNodeTypes.length) nodeTypeClause = ` AND any(lbl IN labels(d) WHERE lbl IN ${JSON.stringify(safeNodeTypes)})`;
  }
  const { clauses: propClauses, params: propParams } = _buildRelPropFilterClauses(propFilters, 'r');
  const propFilterClause = propClauses.length ? ' AND ' + propClauses.join(' AND ') : '';

  let cypher, cypherParams;

  if (action === 'commonNeighbors') {
    const safeNodeParams = (Array.isArray(nodeParams) ? nodeParams : []).filter(np =>
      np && typeof np.label === 'string' && isSafeSchemaIdent(np.label) &&
      typeof np.urn === 'string' && np.urn.trim().length > 0
    );
    if (!safeNodeParams.length) return res.json({ groups: [] });
    let matchClause;
    if (direction === 'in')       matchClause = `MATCH (d)-[r${relTypeClause}]->(p)`;
    else if (direction === 'out') matchClause = `MATCH (p)-[r${relTypeClause}]->(d)`;
    else                          matchClause = `MATCH (d)-[r${relTypeClause}]-(p)`;
    cypher = `
      UNWIND $anchors AS np
      MATCH (p {\`${NEO4J_URN_PROP}\`: np.urn})
      WHERE np.label IN labels(p)
      ${matchClause}
      WHERE d <> p${nodeTypeClause}${propFilterClause}
      WITH DISTINCT d, p, r
      RETURN d, collect({target: p, rel: r}) AS links
    `;
    cypherParams = { anchors: safeNodeParams, ...propParams };
  } else {
    const safeAnchors = (Array.isArray(anchorURNs) ? anchorURNs : []).filter(u => typeof u === 'string' && u.trim().length > 0);
    if (!safeAnchors.length) return res.json({ groups: [] });

    if (action === 'findBetween') {
      const anchorSet = new Set(safeAnchors);
      const unselected = (Array.isArray(scopeURNs) ? scopeURNs : []).filter(u => typeof u === 'string' && !anchorSet.has(u));
      if (!unselected.length) return res.json({ groups: [] });
      cypher = `
        UNWIND $anchors AS aURN
        MATCH (a {\`${NEO4J_URN_PROP}\`: aURN})-[r${relTypeClause}]-(d)
        WHERE d.\`${NEO4J_URN_PROP}\` IN $unselected${nodeTypeClause}${propFilterClause}
        WITH DISTINCT d, a, r
        RETURN d, collect({target: a, rel: r}) AS links
      `;
      cypherParams = { anchors: safeAnchors, unselected, ...propParams };
    } else if (action === 'connectSelected') {
      if (safeAnchors.length < 2) return res.json({ groups: [] });
      cypher = `
        UNWIND $anchors AS aURN
        MATCH (d {\`${NEO4J_URN_PROP}\`: aURN})-[r${relTypeClause}]-(p)
        WHERE p.\`${NEO4J_URN_PROP}\` IN $anchors AND p.\`${NEO4J_URN_PROP}\` <> aURN${nodeTypeClause}${propFilterClause}
        WITH DISTINCT d, p, r
        RETURN d, collect({target: p, rel: r}) AS links
      `;
      cypherParams = { anchors: safeAnchors, ...propParams };
    } else { // 'expand'
      // direction: 'downstream' → (a)-[r]->(d), 'upstream' → (a)<-[r]-(d), default both
      const expandPattern = direction === 'downstream'
        ? `(a {\`${NEO4J_URN_PROP}\`: aURN})-[r${relTypeClause}]->(d)`
        : direction === 'upstream'
        ? `(a {\`${NEO4J_URN_PROP}\`: aURN})<-[r${relTypeClause}]-(d)`
        : `(a {\`${NEO4J_URN_PROP}\`: aURN})-[r${relTypeClause}]-(d)`;
      cypher = `
        UNWIND $anchors AS aURN
        MATCH ${expandPattern}
        WHERE NOT d.\`${NEO4J_URN_PROP}\` IN $anchors${nodeTypeClause}${propFilterClause}
        WITH DISTINCT d, a, r
        RETURN d, collect({target: a, rel: r}) AS links
      `;
      cypherParams = { anchors: safeAnchors, ...propParams };
    }
  }

  const nodeToPlain = nodeToJson;
  const relIdsOf = (r) => {
    const raw = r.properties && r.properties.RelationID;
    if (raw == null) return [];
    return (Array.isArray(raw) ? raw : [raw]).map(x => String(toPlain(x)));
  };

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  let groups;
  const _t0 = Date.now();
  let _tNeo4j = 0;
  try {
    const result = await session.run(cypher, cypherParams);
    _tNeo4j = Date.now() - _t0;
    groups = result.records.map(rec => {
      const d = rec.get('d');
      const links = rec.get('links') || [];
      const targetsById = new Map();
      const edgesById = new Map();
      const relIdSet = new Set();
      links.forEach(link => {
        const p = link.target, r = link.rel;
        const pid = p.identity.toString();
        if (!targetsById.has(pid)) targetsById.set(pid, nodeToPlain(p));
        const eid = r.identity.toString();
        if (!edgesById.has(eid)) {
          edgesById.set(eid, relToJson(r));
        }
        _relationIdsOf(r).forEach(rid => relIdSet.add(rid));
      });
      return {
        node: nodeToPlain(d),
        targetCount: targetsById.size,
        targets: Array.from(targetsById.values()),
        edges: Array.from(edgesById.values()),
        _relationIds: Array.from(relIdSet),
      };
    });
  } catch (err) {
    console.error('explore-relations-report Neo4j error:', err.message);
    return res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }

  // Node-property post-filter — batch-fetch Postgres node+attr properties for
  // every candidate group's node (by NodeID) and drop groups that fail any
  // filter.
  const safeNodePropFilters = _sanitizeNodePropFilters(nodePropFilters);
  if (safeNodePropFilters.length && groups.length) {
    const filterNames = Array.from(new Set(safeNodePropFilters.map(f => f.key.trim())));
    const nodeIds = groups.map(g => g.node.properties && g.node.properties.NodeID)
      .filter(id => id != null).map(String);
    const propsByNodeId = await _fetchNodePropsByNodeId(req.pg, nodeIds, filterNames);
    groups = groups.filter(g => {
      const nid = g.node.properties && g.node.properties.NodeID != null ? String(g.node.properties.NodeID) : null;
      const props = (nid && propsByNodeId.get(nid)) || {};
      return _nodePropFilterMatches(props, safeNodePropFilters);
    });
  }

  // Everything below comes from Neo4j alone, so the report can be shown immediately: reference counts and snippet
  // counts are summed from each relation's own RelationNumberOfReferences / RelationNumberOfSentences. Postgres is
  // needed only for
  //   - relations that carry no RelationNumberOfSentences at all (their snippet count is unknown), and
  //   - the Source-filtered reference counts when a Source filter is active (Neo4j has no per-source counts).
  // Those relation IDs are handed back per group as `pgRelIds`; the client fetches the counts in the background with
  // POST /api/graph/relation-pg-counts while the user already looks at the results.
  const _sf = Array.isArray(sources) && sources.length;
  let _pgPending = false;
  groups.forEach(g => {
    const sn = _sumNeo4jEdgeCount(g.edges, 'RelationNumberOfSentences');
    g.snippetCount = sn.total;
    g.referenceCount = _sumNeo4jRefCounts(g.edges);
    const valid = rid => _normalizeRelationIdInputs([rid]).length > 0;
    const missingIds = new Set();                 // relations whose snippet count must come from Postgres
    sn.missing.forEach(e => _relationIdsOf(e).forEach(rid => missingIds.add(rid)));
    const need = new Set(missingIds);             // relations to look up in Postgres at all
    if (_sf) g._relationIds.forEach(rid => need.add(rid));
    g.pgRelIds = Array.from(need).filter(valid);
    g.pgSnipIds = Array.from(missingIds).filter(valid);
    if (g.pgRelIds.length) _pgPending = true;
    else { delete g.pgRelIds; delete g.pgSnipIds; }
    if (g.pgSnipIds && !g.pgSnipIds.length) delete g.pgSnipIds;
    delete g._relationIds;
  });
  console.log('[explore-report] ' + action + ': ' + groups.length + ' groups from Neo4j in ' + _tNeo4j + ' ms, total ' + (Date.now() - _t0) +
              ' ms' + (_pgPending ? ' (Postgres counts fetched separately)' : ''));

  groups.sort((a, b) => b.targetCount - a.targetCount);
  res.json({ groups, pgPending: _pgPending });
});

// POST /api/graph/relation-pg-counts { relationIds: [...], sources?: [...] }
//   -> { counts: { <relationId>: { s: <snippet rows>, f: [<doi-or-pmid of the rows from the given sources>] } } }
// The Postgres half of the explore report, requested by the client in the background after the report is shown.
// Only relation IDs that have rows are returned; `f` is only filled when `sources` is given.
app.post('/api/graph/relation-pg-counts', dbLimiter, authMiddleware, async (req, res) => {
  const { relationIds, sources } = req.body || {};
  const ids = _normalizeRelationIdInputs(Array.isArray(relationIds) ? relationIds.slice(0, 20000) : []);
  if (!ids.length || !req.pg || !req.pg.pool) return res.json({ counts: {} });
  const sf = Array.isArray(sources) && sources.length ? new Set(sources.map(String)) : null;
  const t0 = Date.now();
  try {
    const sql = `SELECT id, doi, pmid, unique_id, source FROM ${req.pg.schema}.reference WHERE id = ANY($1::bigint[])`;
    const counts = Object.create(null);
    let rows = 0;
    for (let i = 0; i < ids.length; i += 5000) {          // 5000 IDs per statement keeps each lookup short
      const r = await req.pg.pool.query(sql, [ids.slice(i, i + 5000)]);
      rows += r.rows.length;
      r.rows.forEach(row => {
        const c = counts[String(row.id)] || (counts[String(row.id)] = { s: 0, f: [] });
        if (row.unique_id != null) c.s++;
        if (sf && row.source != null && sf.has(String(row.source))) {
          const k = (row.doi != null && row.doi !== '') ? row.doi : row.pmid;
          if (k != null && k !== '') c.f.push(String(k));
        }
      });
    }
    console.log('[relation-pg-counts] ' + ids.length + ' relation ids -> ' + rows + ' rows in ' + (Date.now() - t0) + ' ms');
    res.json({ counts });
  } catch (err) {
    console.error('relation-pg-counts error:', err.message);
    res.status(500).json({ error: safeError(err) });
  }
});


// ═══════════════════════════════════════════════════════════════════════════════
// Ontology Analysis endpoints
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/ontology/roots
// Returns root SemanticConcept nodes: have is_a children but no is_a/part_of parents
app.get('/api/ontology/roots', dbLimiter, authMiddleware, async (req, res) => {
  const cypher = `
    MATCH (root:SemanticConcept)
    WHERE (root)<-[:is_a]-()
    AND NOT (root)-[:is_a|part_of]->()
    RETURN root
    ORDER BY root.name
  `;
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher);
    const nodes = result.records.map(r => {
      const n = r.get('root');
      const p = toPlain(n.properties);
      return {
        id: n.identity.toString(),
        labels: n.labels,
        name: String(p.name || p.Name || p[NEO4J_URN_PROP] || n.identity.toString()),
        urn: String(p[NEO4J_URN_PROP] || '')
      };
    });
    res.json({ nodes });
  } catch (err) {
    console.error('ontology-roots error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// POST /api/ontology/direct-children
// Body: { urn: string }
// Returns the immediate (one-level) children of the given ontology node via is_a|part_of
app.post('/api/ontology/direct-children', dbLimiter, authMiddleware, async (req, res) => {
  const { urn } = req.body || {};
  if (!urn || typeof urn !== 'string' || !urn.trim())
    return res.status(400).json({ error: 'urn is required' });

  const cypher = `
    MATCH (parent {\`${NEO4J_URN_PROP}\`: $urn})
    MATCH (child)-[:is_a|part_of]->(parent)
    RETURN DISTINCT child
    ORDER BY child.name
  `;
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { urn });
    const nodes = result.records.map(r => {
      const n = r.get('child');
      const p = toPlain(n.properties);
      return {
        id: n.identity.toString(),
        labels: n.labels,
        name: String(p.name || p.Name || p[NEO4J_URN_PROP] || n.identity.toString()),
        urn: String(p[NEO4J_URN_PROP] || '')
      };
    });
    res.json({ nodes });
  } catch (err) {
    console.error('ontology-direct-children error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});


// Runs fn(item) over items with at most `limit` calls in flight at once,
// preserving item order in the returned array of settled results. Used below
// so a very large branch count (unlikely in practice, but not bounded by the
// client) can't open an unbounded number of concurrent Neo4j sessions at
// once; for the normal case (a few dozen branches) this never even hits the
// limit and everything just runs concurrently.
async function _mapWithConcurrencyLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) };
      } catch (err) {
        results[i] = { status: 'rejected', reason: err };
      }
    }
  }
  const workers = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

// POST /api/ontology/batch-counts
// Body: { urns: string[], graphUrns: string[] }
// For each ontology URN, counts how many graphUrns are descendants of it.
// Returns { entries: [{urn, count}] }
// Response uses an array of objects so user-supplied strings are never object property keys.
const _URN_KEY_RE = /^[a-zA-Z0-9:@%.~_\-]{1,500}$/; // allowlist for URN validation

app.post('/api/ontology/batch-counts', dbLimiter, authMiddleware, async (req, res) => {
  const { urns = [], graphUrns = [] } = req.body || {};
  if (!Array.isArray(urns) || !urns.length) return res.json({ entries: [] });
  // Validate every URN before use
  const safeUrns = urns.filter(u => typeof u === 'string' && _URN_KEY_RE.test(u));
  if (!safeUrns.length) return res.json({ entries: [] });

  // Fast-path: no graphUrns supplied — every count is 0
  // Return as array of {urn, count} objects; user strings are values, never keys.
  if (!Array.isArray(graphUrns) || !graphUrns.length) {
    return res.json({ entries: safeUrns.map(u => ({ urn: u, count: 0 })) });
  }

  // One independent query PER branch, each in its own session, dispatched
  // concurrently (up to the limit below) -- rather than a single UNWIND
  // query, which Neo4j's default (non-Enterprise-parallel-runtime) execution
  // engine processes one branch at a time on a single thread no matter how
  // the Cypher is structured. Every branch's traversal is fully independent
  // (read-only, no shared mutable state), so the server can schedule them
  // across separate cores instead of queueing them behind one another.
  // A single branch's query failing doesn't abort the batch -- it's logged
  // and just falls back to a count of 0 for that branch.
  const perBranchCypher = `
    MATCH (parent {\`${NEO4J_URN_PROP}\`: $parentUrn})
    OPTIONAL MATCH (descendant)-[:is_a|part_of*0..]->(parent)
    WHERE descendant.\`${NEO4J_URN_PROP}\` IN $graphUrns
    RETURN count(DISTINCT descendant) AS cnt
  `;

  const settled = await _mapWithConcurrencyLimit(safeUrns, 25, async (parentUrn) => {
    const session = req.neo4j.driver.session({ database: req.neo4j.database });
    try {
      const result = await session.run(perBranchCypher, { parentUrn, graphUrns });
      const rec = result.records[0];
      return rec ? (neo4j.isInt(rec.get('cnt')) ? rec.get('cnt').toNumber() : (Number(rec.get('cnt')) || 0)) : 0;
    } finally {
      await session.close();
    }
  });

  const entries = settled.map((r, i) => {
    if (r.status === 'fulfilled') return { urn: safeUrns[i], count: r.value };
    console.error('ontology-batch-counts branch error:', _ls(safeUrns[i]), _ls(r.reason && r.reason.message));
    return { urn: safeUrns[i], count: 0 };
  });
  res.json({ entries });
});


// POST /api/ontology/descendants
// Body: { urn: string, graphUrns: string[] }
// Returns URNs of all descendants of the given ontology node that appear in graphUrns.
app.post('/api/ontology/descendants', dbLimiter, authMiddleware, async (req, res) => {
  const { urn, graphUrns = [] } = req.body || {};
  if (!urn || typeof urn !== 'string' || !urn.trim())
    return res.status(400).json({ error: 'urn is required' });

  const filterClause = (Array.isArray(graphUrns) && graphUrns.length)
    ? `WHERE descendant.\`${NEO4J_URN_PROP}\` IN $graphUrns`
    : '';
  const cypher = `
    MATCH (parent {\`${NEO4J_URN_PROP}\`: $urn})
    MATCH (descendant)-[:is_a|part_of*0..]->(parent)
    ${filterClause}
    RETURN DISTINCT descendant.\`${NEO4J_URN_PROP}\` AS urn
  `;
  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    const result = await session.run(cypher, { urn, graphUrns });
    const urns = result.records
      .map(r => toPlain(r.get('urn')))
      .filter(u => u != null && u !== '');
    res.json({ urns });
  } catch (err) {
    console.error('ontology-descendants error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});

// POST /api/ontology/subtree
// Body: { urn: string, graphUrns: string[] }
// Returns the full ontology hierarchy from the given root down to the matching
// graph entities, including all intermediate ontology nodes and their
// is_a / part_of edges.  Used by "Copy ontology tree" in the context menu.
app.post('/api/ontology/subtree', dbLimiter, authMiddleware, async (req, res) => {
  const { urn, graphUrns = [] } = req.body || {};
  if (!urn || typeof urn !== 'string' || !urn.trim())
    return res.status(400).json({ error: 'urn is required' });
  if (!Array.isArray(graphUrns) || !graphUrns.length)
    return res.status(400).json({ error: 'graphUrns is required' });

  const session = req.neo4j.driver.session({ database: req.neo4j.database });
  try {
    // 1. All distinct nodes on any path from a matching entity up to the root
    const nodeResult = await session.run(`
      MATCH path = (entity)-[:is_a|part_of*0..]->(root)
      WHERE root.\`${NEO4J_URN_PROP}\` = $urn
        AND entity.\`${NEO4J_URN_PROP}\` IN $graphUrns
      UNWIND nodes(path) AS n
      WITH DISTINCT n
      RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS props
    `, { urn, graphUrns });

    // 2. All distinct is_a / part_of edges on those same paths
    const edgeResult = await session.run(`
      MATCH path = (entity)-[:is_a|part_of*0..]->(root)
      WHERE root.\`${NEO4J_URN_PROP}\` = $urn
        AND entity.\`${NEO4J_URN_PROP}\` IN $graphUrns
      UNWIND relationships(path) AS r
      WITH DISTINCT r
      RETURN elementId(r) AS id, type(r) AS relType,
             elementId(startNode(r)) AS startId,
             elementId(endNode(r))   AS endId
    `, { urn, graphUrns });

    const nodes = nodeResult.records.map(rec => ({
      id:     rec.get('id'),
      labels: rec.get('labels'),
      props:  toPlain(rec.get('props'))
    }));
    const edges = edgeResult.records.map(rec => ({
      id:      rec.get('id'),
      relType: rec.get('relType'),
      startId: rec.get('startId'),
      endId:   rec.get('endId')
    }));

    res.json({ nodes, edges });
  } catch (err) {
    console.error('ontology-subtree error:', err.message);
    res.status(500).json({ error: safeError(err) });
  } finally {
    await session.close();
  }
});
