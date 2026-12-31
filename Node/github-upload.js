/**
 * github-upload.js
 * Run once from inside the graph-explorer folder:
 *   GITHUB_TOKEN=ghp_xxx node github-upload.js
 *
 * Uploads all project files to one or more GitHub repositories.
 *
 * SECURITY NOTE (read before editing this file):
 * This script used to have a GitHub Personal Access Token hardcoded above,
 * and used to upload settings.json with a regex-based "credential redaction"
 * pass applied in memory. That redaction list silently fell out of sync with
 * the real secret values (the JWT secret and the LLM API key were NOT
 * actually being redacted) and would have leaked live production credentials
 * to a public repository. Both problems are fixed by design now:
 *   1. The token is read from an environment variable, never committed.
 *   2. settings.json is never uploaded at all. Publish settings.example.json
 *      instead (a placeholder template) and let each deployer create their
 *      own real settings.json locally (it's already in .gitignore).
 * Do not reintroduce either pattern.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
// These scripts live in Node/; the application folder (the project root) is one level up.
const APP_DIR = path.resolve(__dirname, '..');

// ── Auth ──────────────────────────────────────────────────────────────────────
// Token: GITHUB_TOKEN environment variable, else the one-line file GithubToken.txt (gitignored) — never stored in this file.
function readToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  for (const dir of [APP_DIR]) {
    try { const t = fs.readFileSync(path.join(dir, 'GithubToken.txt'), 'utf8').trim(); if (t) return t; } catch (e) { /* try the next folder */ }
  }
  return '';
}
const TOKEN = readToken();
if (!TOKEN) {
  console.error('No GitHub token found: set GITHUB_TOKEN or put the token in GithubToken.txt next to this script.');
  console.error('Run as: GITHUB_TOKEN=ghp_xxx node github-upload.js');
  process.exit(1);
}

// ── Targets ───────────────────────────────────────────────────────────────────
const TARGETS = [
  {
    owner:  'elsevier-health',
    repo:   'psg-graphexplorer-neo4j-postgres',
    branch: 'main',
    token:  TOKEN,
    create: false  // repo already exists; no admin rights to create
  },
  {
    owner:  'AntonYuryev',
    repo:   'GraphExplorer4Neo4jPostgres',
    branch: 'main',
    token:  TOKEN,
    create: true,   // create repo if it doesn't exist
    private: true   // create as PRIVATE by default — flip to false only once
                     // you've independently verified no secrets are in this
                     // file list (see FILES below)
  }
];

// Files to upload — relative to the application folder (the parent of this script's Node/ folder).
// settings.json / users.json / agent_skills/agent_library/ are intentionally NOT here —
// they hold live credentials and per-installation state. See .gitignore.
const FILES = [
  // application
  'Node/server.js',
  // Python code: everything is in the Python/ folder (same path in the repository)
  'Python/rnef_import_runner.py',
  'Python/curation_runner.py',
  'Python/node_citation_runner.py', // Database -> Node citation count
  'Python/relation_citation_runner.py', // Database -> Relation citation enrichment
  'Python/relation_confidence_runner.py', // Database -> Relation confidence
  'Python/ranking_runner.py',      // Ranking -> Indications for targets
  'Python/ranking_compare.py',     // compares the results of two ranking runs (usage in its docstring)
  'Python/ranking_paginate.py',    // big result sheets of the ranking viewer (pages, sort, filter)
  'Python/agent_service.py',
  'Python/medscan_markup.py',      // Text2graph "Find entities": marks up text with a local Medscan installation (imported by text2cypher_agent.py)
  'Python/ncbi_articles.py',       // NCBI PubMed/PMC backup for Europe PMC (imported by agent_service.py)
  'Python/summarize_agent.py',
  'Python/text2cypher_agent.py',
  'Python/cypher_guard.py',          // write guard: the AI agent never runs a Cypher statement that changes the database (imported by text2cypher_agent.py and agent_service.py)
  'Python/rnef_to_json.py',
  'Python/rnef_index.py',
  'agent_skills/cypher_examples.json',
  'Python/requirements_agent.txt',
  'package.json',
  'package-lock.json',
  'settings.example.json',
  'agent_skills/agent_library/user_vocabulary.json',
  'agent_skills/text2cypher/explain-a-cypher-query.md',
  'agent_skills/summarize/conflicting-evidence.md',
  'agent_skills/curate/validate-effect-sign.md',
  'agent_skills/help/ontology-analysis.md',
  // browser client
  'public/agentic_ai_block.js',
  'public/index.html',
  'public/app.js',
  'public/app.css',
  'public/lib/relation-id.js',
  'public/lib/graph-format.js',   // the one graph JSON format (also required by server.js)
  'public/lib/rc-plot.js',        // Database -> Relation Citation enrichment -> Plot distribution
  'public/lib/node-link.js',      // text-to-node links shared by the AI agents (LLM chat answers, Summarize)
  'public/vendor/cytoscape.min.js',
  'public/vendor/cytoscape-dagre.js',
  'public/vendor/cytoscape-klay.js',
  'public/vendor/dagre.min.js',
  'public/vendor/klay.js',
  'public/vendor/d3.min.js',
  'public/vendor/d3-sankey.min.js',
  'public/vendor/exceljs.min.js',
  'public/vendor/jszip.min.js',
  'Node/scripts/vendor-libs.js',
  // ResnetGraph library subset imported by the Python runners (Import RNEF, Curate, Refresh Reference count, agents)
  'Python/ResnetGraph/ElsevierAPI/api/MedscanAPI/medscan.py',   // imported by text2cypher_agent.py (MedScan)
  'Python/ResnetGraph/ElsevierAPI/api/EmbioPSG_API/cypher.py',
  'Python/ResnetGraph/ElsevierAPI/api/EmbioPSG_API/postgres.py',
  'Python/ResnetGraph/ElsevierAPI/api/EmbioPSG_API/PSnx2Neo4j.py',
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/NetworkxObjects.py',
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/references.py',
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/ResnetGraph.py',
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/SemanticSearchNeo4j.py',     // ranking base class
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/TargetIndicationsNeo4j.py',  // Indications4targets (ranking algorithm)
  'Python/ResnetGraph/ElsevierAPI/api/ResnetAPI/PSPathway.py',
  'Python/ResnetGraph/ElsevierAPI/utils/utils.py',
  'Python/ResnetGraph/ElsevierAPI/utils/pandas/panda_tricks.py',
  'Python/ResnetGraph/scripts/Neo4j/GraphCurator.cypher',   // Database -> Curate steps
  // repository files
  'Node/github-upload.js',      // publish to GitHub (reads GITHUB_TOKEN / GithubToken.txt; holds no secret)
  'Node/github-download.js',    // restore from GitHub
  'README.md',
  '.gitignore',
  '.github/workflows/codeql.yml',
  // documentation
  'docs/Graph_Explorer_FRD.docx',
  'docs/Graph_Explorer_User_Manual.docx',
];

// ── Helpers ───────────────────────────────────────────────────────────────────
function apiRequest(method, apiPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: 'api.github.com',
      path: apiPath,
      method,
      headers: {
        'Authorization': `token ${token}`,
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'GraphExplorer-Upload',
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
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
    if (data) req.write(data);
    req.end();
  });
}

// Output of the three parallel uploads is interleaved, so every line carries its repository's tag.
function makeLog(target) {
  const tag = `[${target.repo}]`;
  return {
    log:  (...a) => console.log(tag, ...a),
    warn: (...a) => console.warn(tag, ...a),
    err:  (...a) => console.error(tag, ...a),
  };
}

async function createRepo(target, L) {
  L.log(`Creating repository ${target.owner}/${target.repo}...`);
  const res = await apiRequest('POST', '/user/repos', {
    name: target.repo,
    description: 'Web app for exploring and curating Neo4j graph data with PostgreSQL reference lookup',
    private: target.private !== false,
    auto_init: true
  }, target.token);
  if (res.status === 201) {
    L.log(`✓ Repository created: ${res.body.html_url}`);
    return true;
  } else if (res.status === 422 && res.body.errors && res.body.errors[0]?.message?.includes('already exists')) {
    L.log('✓ Repository already exists, continuing...');
    return true;
  } else {
    L.err('✗ Failed to create repo:', JSON.stringify(res.body));
    return false;
  }
}

const encodeRepoPath = p => p.split('/').map(encodeURIComponent).join('/');

// {path → blob sha} of the whole branch from ONE request, so unchanged files need no request at all.
// null when the tree cannot be read (e.g. a repository that was only just created and is still empty).
async function remoteShaMap(target, L) {
  const res = await apiRequest('GET', `/repos/${target.owner}/${target.repo}/git/trees/${encodeURIComponent(target.branch)}?recursive=1`, null, target.token);
  if (res.status !== 200) {
    const why = res.status === 404 ? 'repository or branch not found, or the token has no access to it (for an organisation repository the token must be authorised for SSO: GitHub > Settings > Developer settings > Tokens > Configure SSO)'
              : res.status === 401 ? 'the token is invalid or expired'
              : res.status === 403 ? 'access denied (SSO not authorised for this token, or rate limit)' : '';
    L.err(`GitHub answered HTTP ${res.status}: ${(res.body && res.body.message) || ''} ${why}`);
    return null;
  }
  if (res.body.truncated) L.warn('WARNING: repo tree listing was truncated by GitHub — unchanged files may be uploaded again.');
  const map = new Map();
  for (const n of res.body.tree) if (n.type === 'blob') map.set(n.path, n.sha);
  return map;
}

// Creates/updates one file. GitHub rejects two simultaneous commits to the same branch, so the files of ONE
// repository are always sent one after another; only the repositories themselves run in parallel.
async function putFile(target, rel, buf, remoteSha, L) {
  const apiPath = `/repos/${target.owner}/${target.repo}/contents/${encodeRepoPath(rel)}`;
  let sha = remoteSha;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await apiRequest('PUT', apiPath, {
      message: `${sha ? 'Update' : 'Add'} ${rel}`,
      content: buf.toString('base64'),
      branch: target.branch,
      ...(sha ? { sha } : {})
    }, target.token);
    if (res.status === 200 || res.status === 201) return { ok: true, action: sha ? 'update' : 'add' };
    if ((res.status === 409 || res.status === 422) && attempt < 3) {   // stale sha / branch moved: look the file up again and retry
      const cur = await apiRequest('GET', `${apiPath}?ref=${encodeURIComponent(target.branch)}`, null, target.token);
      sha = cur.status === 200 ? cur.body.sha : undefined;
      if (sha && sha === gitBlobSha(buf)) return { ok: true, action: 'unchanged' };
      continue;
    }
    return { ok: false, error: `HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}` };
  }
}

// Uploads files = [[local absolute path, path in the repo], ...] to one repository.
// lf: normalise CRLF to LF before comparing/uploading (what GitHub stores).
async function syncFiles(target, files, { lf = false } = {}) {
  const L = makeLog(target);
  L.log(`=== ${target.owner}/${target.repo}@${target.branch}${DRY_RUN ? '  (dry run)' : ''} ===`);
  if (target.create && !DRY_RUN) {
    if (!(await createRepo(target, L))) { L.err('Aborting this target: could not create or verify repository.'); process.exitCode = 1; return; }
    await new Promise(r => setTimeout(r, 1500));
  }
  const remote = await remoteShaMap(target, L);
  if (!remote && !target.create) { L.err(`✗ Cannot read ${target.owner}/${target.repo}@${target.branch}`); process.exitCode = 1; return; }
  L.log(`${files.length} local file(s) to check`);

  let uploaded = 0, skipped = 0, failed = 0;
  for (const [localPath, rel] of files) {
    let buf;
    try { buf = fs.readFileSync(localPath); }
    catch (e) { if (e.code === 'ENOENT') { L.log(`- Skipping ${rel} (not found locally)`); continue; } throw e; }
    if (lf) buf = toLF(buf);
    let remoteSha = remote ? remote.get(rel) : undefined;
    if (!remote) {   // tree unavailable: ask for this file's sha
      const cur = await apiRequest('GET', `/repos/${target.owner}/${target.repo}/contents/${encodeRepoPath(rel)}?ref=${encodeURIComponent(target.branch)}`, null, target.token);
      if (cur.status === 200) remoteSha = cur.body.sha;
    }
    if (remoteSha === gitBlobSha(buf)) { skipped++; continue; }
    if (DRY_RUN) { L.log(`[dry-run] would ${remoteSha ? 'update' : 'add'} ${rel}`); uploaded++; continue; }
    const r = await putFile(target, rel, buf, remoteSha, L);
    if (r.ok) { if (r.action === 'unchanged') skipped++; else { L.log(`✓ ${r.action} ${rel}`); uploaded++; } }
    else { L.err(`✗ ${rel}: ${r.error}`); failed++; }
  }
  L.log(`Done: ${uploaded} ${DRY_RUN ? 'would change' : 'uploaded'}, ${skipped} unchanged, ${failed} failed → https://github.com/${target.owner}/${target.repo}`);
  if (failed) process.exitCode = 1;
}

function uploadToTarget(target) {
  return syncFiles(target, FILES.map(f => [path.join(APP_DIR, f), f]));
}

// ── Third target: ResnetGraph/ElsevierAPI → AntonYuryev/ElsevierAPI_Project ─────
// Same behavior as ResnetGraph/github-sync.js "upload": every file under
// ResnetGraph/ElsevierAPI goes to ElsevierAPI/<same path> in the repo, but files whose
// content already matches GitHub (compared by git blob SHA) are skipped, so only real
// changes become commits. Pass --dry-run to list what would be uploaded.
const ELSEVIERAPI_TARGET = {
  owner:     process.env.GH_OWNER      || 'AntonYuryev',
  repo:      process.env.GH_REPO       || 'ElsevierAPI_Project',
  branch:    process.env.GH_BRANCH     || 'main',
  remoteDir: (process.env.GH_REMOTE_DIR || 'ElsevierAPI').replace(/^\/+|\/+$/g, ''),
  token:     TOKEN,
};
const ELSEVIERAPI_LOCAL = path.join(APP_DIR, 'Python', 'ResnetGraph', 'ElsevierAPI');
// Files from outside Python/ResnetGraph/ElsevierAPI that also go to this repo: local path → path in the repo.
const ELSEVIERAPI_EXTRA_FILES = {
  'Python/ResnetGraph/scripts/Neo4j/GraphCurator.cypher': 'scripts/Neo4j/GraphCurator.cypher',   // GitHub paths are case-sensitive: the folder there is "Neo4j"
};
const DRY_RUN = process.argv.includes('--dry-run');
const SKIP_DIRS  = new Set(['__pycache__', '.git', 'node_modules', '.ipynb_checkpoints']);
const SKIP_FILES = /(\.py[cod]|\.pyo|\.pyd|^\.DS_Store|^Thumbs\.db)$/i;

function listLocalFiles(dir, rel = '') {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }   // no existsSync() first: nothing can change between a check and the read
  catch (e) { if (e.code === 'ENOENT') return out; throw e; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...listLocalFiles(path.join(dir, e.name), rel ? rel + '/' + e.name : e.name));
    } else if (!SKIP_FILES.test(e.name)) {
      out.push(rel ? rel + '/' + e.name : e.name);
    }
  }
  return out;
}

// Local files are CRLF on Windows while GitHub stores LF: compare/upload the LF form so
// identical files aren't reported as changed and line endings in the repo are never rewritten.
function isBinary(buf) { return buf.includes(0); }
function toLF(buf) {
  return isBinary(buf) ? buf : Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}
// git's blob object id: sha1("blob <size>\0" + bytes)
function gitBlobSha(buf) {
  return require('crypto').createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function syncElsevierAPI() {
  const t = ELSEVIERAPI_TARGET;
  // [local absolute path, path in the repo]
  const files = listLocalFiles(ELSEVIERAPI_LOCAL).map(rel => [path.join(ELSEVIERAPI_LOCAL, rel), `${t.remoteDir}/${rel}`]);
  for (const [local, remotePath] of Object.entries(ELSEVIERAPI_EXTRA_FILES)) files.push([path.join(APP_DIR, local), remotePath]);
  return syncFiles(t, files, { lf: true });   // ResnetGraph/ElsevierAPI + extra files → AntonYuryev/ElsevierAPI_Project
}

// ── Main ──────────────────────────────────────────────────────────────────────
// The three repositories are independent, so they are uploaded at the same time.
async function main() {
  console.log(`=== Graph Explorer → GitHub Upload (${TARGETS.length + 1} repositories in parallel) ===`);
  await Promise.all([...TARGETS.map(uploadToTarget), syncElsevierAPI()]);
  console.log('\n=== Done ===');
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
