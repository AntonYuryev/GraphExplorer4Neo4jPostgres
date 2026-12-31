/**
 * github-download.js
 * Downloads every file of the project repo from GitHub into this folder, overwriting
 * local copies (files whose content already matches are skipped).
 *
 * Run from inside the GraphExplorer folder. The GitHub token is NEVER stored in this
 * file; it is read from, in this order:
 *   1. the GITHUB_TOKEN environment variable
 *   2. a one-line file GithubToken.txt next to this script (listed in .gitignore)
 *
 *   GITHUB_TOKEN=ghp_xxx node github-download.js [--dry-run]
 *
 * By default downloads from AntonYuryev/GraphExplorer4Neo4jPostgres.
 * Set SOURCE=elsevier to pull from elsevier-health/psg-graphexplorer-neo4j-postgres instead.
 *
 * The list of files is the repo's own file tree (everything github-upload.js put there), so the
 * download can never get out of step with the upload. Per-installation files that must never be
 * overwritten (settings.json, users.json, settings-*.json, users-*.json, GithubToken.txt) are
 * skipped even if they were ever committed by mistake.
 */

const https  = require('https');
const fs     = require('fs');
const path   = require('path');
// These scripts live in Node/; the application folder (the project root) is one level up.
const APP_DIR = path.resolve(__dirname, '..');
const crypto = require('crypto');

// ── Auth ──────────────────────────────────────────────────────────────────────
function readToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  try {
    const t = fs.readFileSync(path.join(APP_DIR, 'GithubToken.txt'), 'utf8').trim();
    if (t) return t;
  } catch (e) { /* no token file */ }
  return '';
}
const TOKEN = readToken();
if (!TOKEN) {
  console.error('No GitHub token found. Set the GITHUB_TOKEN environment variable or put the token in GithubToken.txt next to this script.');
  process.exit(1);
}
const DRY_RUN = process.argv.includes('--dry-run');

// ── Source ────────────────────────────────────────────────────────────────────
const USE_ELSEVIER = (process.env.SOURCE || '').toLowerCase() === 'elsevier';
const SOURCE = USE_ELSEVIER
  ? { owner: 'elsevier-health', repo: 'psg-graphexplorer-neo4j-postgres', branch: 'main' }
  : { owner: 'AntonYuryev',     repo: 'GraphExplorer4Neo4jPostgres',       branch: 'main' };

// Per-installation files that hold credentials/state: never overwritten by a download.
const PROTECTED = /^(settings|users)(-[^/]*)?\.json$|(^|\/)GithubToken\.txt$/i;
const PROTECTED_EXCEPT = new Set(['settings.example.json']);

// ── Helpers ───────────────────────────────────────────────────────────────────
function apiRequest(apiPath) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.github.com',
      path: apiPath,
      method: 'GET',
      headers: {
        'Authorization': `token ${TOKEN}`,
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'GraphExplorer-Download',
      }
    }, res => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const encodePath = p => p.split('/').map(encodeURIComponent).join('/');

// Download raw bytes from raw.githubusercontent.com (no 1 MB limit).
function rawRequest(filePath) {
  const rawPath = `/${SOURCE.owner}/${SOURCE.repo}/${SOURCE.branch}/${encodePath(filePath)}`;
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'raw.githubusercontent.com',
      path: rawPath,
      method: 'GET',
      headers: {
        'Authorization': `token ${TOKEN}`,
        'User-Agent': 'GraphExplorer-Download',
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// git's blob object id: sha1("blob <size>\0" + bytes) — identifies a file's content
function gitBlobSha(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

// A repo path may only land inside this folder (no absolute paths, no "..")
function safeLocalPath(filePath) {
  const abs = path.resolve(APP_DIR, filePath);
  const rel = path.relative(APP_DIR, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

async function downloadFile(filePath, remoteSha, stats) {
  const absPath = safeLocalPath(filePath);
  if (!absPath) { console.error(`  ✗ ${filePath}: unsafe path, skipped`); stats.failed++; return; }

  // read once instead of existsSync() + readFileSync(): no window between the check and the use (CodeQL js/file-system-race)
  let local = null;
  try { local = fs.readFileSync(absPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (local && gitBlobSha(local) === remoteSha) { stats.same++; return; }
  if (DRY_RUN) { console.log(`  [dry-run] would ${local ? 'update' : 'add'} ${filePath}`); stats.changed++; return; }

  const res = await apiRequest(`/repos/${SOURCE.owner}/${SOURCE.repo}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(SOURCE.branch)}`);
  let content;
  if (res.status === 200 && res.body.content) {
    // Normal path: file is ≤ 1 MB and returned inline by the Contents API.
    content = Buffer.from(res.body.content, 'base64');
  } else {
    // File is > 1 MB (GitHub returns 200 with no content field, or 403) —
    // fall back to raw.githubusercontent.com which has no size limit.
    const reason = res.status === 200
      ? `size ${res.body.size || '?'} bytes — no inline content`
      : `HTTP ${res.status}`;
    console.log(`  ↓ ${filePath} (${reason} — fetching via raw endpoint)`);
    const raw = await rawRequest(filePath);
    if (raw.status !== 200) {
      console.error(`  ✗ ${filePath}: raw HTTP ${raw.status}`);
      stats.failed++;
      return;
    }
    content = raw.body;
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content);
  console.log(`  ✓ ${filePath}`);
  stats.changed++;
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`=== Graph Explorer ← GitHub Download ===`);
  console.log(`Source: ${SOURCE.owner}/${SOURCE.repo}@${SOURCE.branch}${DRY_RUN ? '  (dry run)' : ''}\n`);

  const treeRes = await apiRequest(`/repos/${SOURCE.owner}/${SOURCE.repo}/git/trees/${encodeURIComponent(SOURCE.branch)}?recursive=1`);
  if (treeRes.status !== 200) {
    console.error(`Cannot read the repository file list (HTTP ${treeRes.status}).`);
    process.exit(1);
  }
  if (treeRes.body.truncated) console.warn('WARNING: GitHub truncated the file list — some files may be missing from this run.');

  const files = [];
  const seenLower = new Map();
  for (const n of treeRes.body.tree) {
    if (n.type !== 'blob') continue;
    if (PROTECTED.test(n.path) && !PROTECTED_EXCEPT.has(n.path)) { console.log(`  - Skipping ${n.path} (per-installation file, never overwritten)`); continue; }
    // Windows/macOS file systems ignore case: two repo paths that differ only in case would overwrite each other
    const lower = n.path.toLowerCase();
    if (seenLower.has(lower)) { console.warn(`  ! ${n.path} differs only in case from ${seenLower.get(lower)} — skipped; delete one of them in the repo`); continue; }
    seenLower.set(lower, n.path);
    files.push(n);
  }

  const stats = { changed: 0, same: 0, failed: 0 };
  for (const f of files) {
    await downloadFile(f.path, f.sha, stats);
  }

  console.log(`\n=== Done: ${stats.changed} ${DRY_RUN ? 'would change' : 'downloaded'}, ${stats.same} unchanged, ${stats.failed} failed ===`);
  console.log('settings.json, users.json and agent_skills/agent_library/* (except user_vocabulary.json) are not in the repo — your local copies are unchanged.');
  if (stats.failed) process.exitCode = 1;
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
