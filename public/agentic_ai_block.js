
// ================================================================================
// AGENTIC AI — frontend module
// ================================================================================

/**
 * _safeDoiUrl(rawUrl, doiId) → string
 *
 * Returns a safe https://doi.org/ URL for use in anchor href attributes.
 * The text comes from LLM output, so it is never used as a link as-is (CodeQL
 * "DOM text reinterpreted as HTML"): the link is always REBUILT on https://doi.org/
 * from a validated DOI, with the DOI percent-encoded.
 *
 * Resolution order:
 *  1. rawUrl, but only when it points at doi.org / dx.doi.org — its DOI is taken from the path and rebuilt.
 *     Any other host (or scheme such as javascript:) is ignored.
 *  2. doiId, when it looks like a real DOI (10.NNNN/suffix)
 *  3. https://doi.org/
 */
function _safeDoiUrl(rawUrl, doiId) {
  function buildFromDoi(id) {
    id = String(id || '').trim();
    var slash = id.indexOf('/');
    if (slash < 0 || !/^10\.\d{4,9}$/.test(id.slice(0, slash)) || slash === id.length - 1) return null;
    return 'https://doi.org/' + encodeURIComponent(id.slice(0, slash)) + '/' +
           encodeURIComponent(id.slice(slash + 1)).replace(/%2F/gi, '/');
  }
  if (rawUrl) {
    var s = String(rawUrl).trim();
    if (/^\/\/doi\.org\//i.test(s)) s = 'https:' + s;
    else if (/^(dx\.)?doi\.org\//i.test(s)) s = 'https://' + s;
    try {
      var parsed = new URL(s);
      var host = parsed.hostname.toLowerCase();
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && (host === 'doi.org' || host === 'dx.doi.org')) {
        var fromUrl = buildFromDoi(decodeURIComponent(parsed.pathname.replace(/^\//, '')));
        if (fromUrl) return fromUrl;
      }
    } catch (e) {
      // not a URL (or malformed %-escapes) — fall through to doiId
    }
  }
  return buildFromDoi(doiId) || 'https://doi.org/';
}

// ── Panel resize (drag left border) ─────────────────────────────────────────
(function () {
  var MIN_W = 320;
  var MAX_W = Math.round(window.innerWidth * 0.92);
  var _dragging = false;
  var _startX, _startW;

  document.addEventListener('DOMContentLoaded', function () {
    var resizer = document.getElementById('agentic-panel-resizer');
    var panel   = document.getElementById('agentic-panel');
    if (!resizer || !panel) return;

    // Restore saved width
    var saved = localStorage.getItem('agentPanelWidth');
    if (saved && Number(saved) >= MIN_W) panel.style.width = saved + 'px';

    resizer.addEventListener('mousedown', function (e) {
      e.preventDefault();
      _dragging = true;
      _startX   = e.clientX;
      _startW   = panel.offsetWidth;
      document.body.style.cursor    = 'ew-resize';
      document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', function (e) {
      if (!_dragging) return;
      var delta = _startX - e.clientX;          // dragging left → delta > 0 → wider
      var newW  = Math.min(Math.max(_startW + delta, MIN_W), Math.round(window.innerWidth * 0.92));
      panel.style.width = newW + 'px';
    });

    document.addEventListener('mouseup', function () {
      if (!_dragging) return;
      _dragging = false;
      document.body.style.cursor    = '';
      document.body.style.userSelect = '';
      localStorage.setItem('agentPanelWidth', panel.offsetWidth);
    });
  });
}());

// ── State ────────────────────────────────────────────────────────────────────
var _agentPanelOpen    = false;
var _summarizeRenderCount = 0;  // incremented per _renderSummarizeReply call for unique TOC anchor ids
var _agentChatHistory  = [];   // [{role,content}]
var _agentLastCypher   = null;
var _agentLibraryFiles = [];
var _agentCurrentMode  = 'text2cypher';  // 'text2cypher' or 'summarize'
var _agentConfig       = {
  model_name:  '',
  temperature: 0.2,
  top_p:       0.9,
  json_mode:   false,
};
var _agentWorkflow     = [];
var _agentStatusTimer  = null;

// ── Panel open/close ─────────────────────────────────────────────────────────
function openAgenticPanel(mode) {
  // Called from menu (e.g., onclick="openAgenticPanel('summarize')")
  // Switch mode and open the panel
  console.log('[openAgenticPanel] Called with mode:', mode);
  if (mode === 'summarize' || mode === 'text2cypher' || mode === 'llm' || mode === 'buildgraph') {
    switchAgentMode(mode);
  }
  toggleAgenticPanel();
}

function toggleAgenticPanel() {
  var panel = document.getElementById('agentic-panel');
  _agentPanelOpen = !_agentPanelOpen;
  console.log('[toggleAgenticPanel] Panel now:', _agentPanelOpen ? 'OPEN' : 'CLOSED');
  panel.style.display = _agentPanelOpen ? 'flex' : 'none';
  if (_agentPanelOpen) {
    _agentPollStatus();
    document.getElementById('agent-input').focus();
  } else {
    clearTimeout(_agentStatusTimer);
  }
}

// true once the agent service has this user's database schema (pushed when the page loads the schema after login/restart);
// null = not known yet. Text2Cypher cannot answer before that: it has neither the schema nor the Neo4j connection.
var _agentSchemaReady = null;
function _agentApplyHealth(r) {
  _agentSchemaReady = !!(r && r.schema_loaded);
  if (_agentSchemaReady) _agentSetStatus(true, (r && r.llm_model) || 'connected');
  else _agentSetStatus(null, 'Database schema is loading…');
  return _agentSchemaReady;
}

function _agentPollStatus() {
  clearTimeout(_agentStatusTimer);
  api('/api/agent/health', null, 'GET')
    .then(function(r) { _agentApplyHealth(r); })
    .catch(function()  { _agentSchemaReady = null; _agentSetStatus(false, 'AI agent service is starting…'); })
    .then(function() {
      if (!_agentPanelOpen) return;
      // poll quickly while the schema is still loading so the panel unlocks as soon as it is there
      _agentStatusTimer = setTimeout(_agentPollStatus, _agentSchemaReady === false ? 2000 : 10000);
    });
}

function _agentSetStatus(ok, label) {
  var dot = document.getElementById('agent-status-dot');
  var lbl = document.getElementById('agent-status-label');
  if (dot) dot.style.background = ok === null ? '#e0a800' : (ok ? '#3a9c66' : '#c0392b');   // null = amber: loading
  if (lbl) lbl.textContent = label;
}

// ── Chat ─────────────────────────────────────────────────────────────────────
function agentInputKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); agentSend(); }
}

async function agentSend() {
  var input = document.getElementById('agent-input');
  var msg = (input.value || '').trim();
  console.log('[agentSend] Starting send, current mode:', _agentCurrentMode);
  if (!msg) {
    console.log('[agentSend] Empty message, aborting');
    return;
  }
  // Typed after 'Ask LLM' in an SQL editor: whatever else the user asked, the SQL the LLM suggests must be for Postgres
  if (_agentSqlAskPending) {
    _agentSqlAskPending = false;
    if (_agentCurrentMode === 'llm') msg += '\n\nNote: the database is PostgreSQL, so any SQL you suggest must be valid PostgreSQL SQL.';
  }
  // Build graph chat: the text is a pathway description; the graph opens in a new graph tab (no LLM call)
  if (_agentCurrentMode === 'buildgraph') {
    input.value = '';
    input.rows = 2;
    await agentFindEntities(msg, true);     // Send = "Find entities", then the graph is built from that markup without waiting for approval
    return;
  }
  // Text2Cypher needs the database schema (and the Neo4j connection pushed with it). Right after an app restart the
  // agent can be opened before that has happened; then the LLM must not be called (it ended in the misleading
  // "Neo4j not configured" error). Ask the service now, and keep the typed text so the user can simply send again.
  if (_agentCurrentMode === 'text2cypher' && _agentSchemaReady !== true) {
    var _ready = false, _serviceDown = false;
    try { _ready = _agentApplyHealth(await api('/api/agent/health', null, 'GET')); } catch (_e) { _ready = false; _serviceDown = true; }
    if (!_ready) {
      _agentAppendMessage('assistant', _serviceDown
        ? 'The AI agent service is being prepared (it is starting). Please wait a moment, then send your question again.'
        : 'Database schema is loading… please wait a moment, then send your question again.');
      _agentPollStatus();
      return;
    }
  }
  input.value = '';
  input.rows = 2;

  _agentAppendMessage('user', msg);
  _agentChatHistory.push({ role: 'user', content: msg });

  var sendBtn  = document.getElementById('agent-send-btn');
  var thinking = document.getElementById('agent-thinking-indicator');
  sendBtn.disabled = true;
  if (thinking) thinking.style.display = 'inline';

  try {
    var result;
    if (_agentCurrentMode === 'summarize') {
      var _t0 = performance.now();
      console.log('[agentSend] SUMMARIZE mode - building graph from Cytoscape');
      // Summarize mode: include current graph
      var currentGraph = _buildCurrentGraphFromCy();
      console.log('[agentSend] ✓ Built graph in ' + (performance.now()-_t0).toFixed(0) + 'ms:', { nodes: currentGraph.nodes.length, edges: currentGraph.edges.length });

      // ── References are fetched server-side (Node.js → Postgres) before  ──
      // ── forwarding to Python, so we skip the expensive browser DB fetch. ──
      // Use RelationNumberOfReferences for the status message counts.
      var edgesWithRefs = currentGraph.edges.filter(function(e) { return (e.numberOfReferences || 0) > 0; }).length;
      var totalRefs = currentGraph.edges.reduce(function(sum, e) { return sum + (e.numberOfReferences || 0); }, 0);
      var debugSampleRefs = [];
      console.log('[agentSend] References (from RelationNumberOfReferences):', { totalRefs: totalRefs, edgesWithRefs: edgesWithRefs });

      // Dump first raw graphData edge to diagnose field names
      var rawEdgeDump = '';
      if (graphData && graphData.edges && graphData.edges.length > 0) {
        var re0 = graphData.edges[0];
        var p0 = re0.properties || {};
        rawEdgeDump = '\nRaw graphData.edges[0] keys: ' + Object.keys(re0).join(', ') +
                      '\n  .properties keys: ' + Object.keys(p0).join(', ') +
                      '\n  RelationID=' + p0.RelationID + ' RelationIDs=' + JSON.stringify(p0.RelationIDs) +
                      '\n  RelationNumberOfReferences=' + p0.RelationNumberOfReferences +
                      '\n  has inline refs: ' + (Array.isArray(p0.references) ? p0.references.length : 'no') +
                      '\nBuilt edge[0] keys: ' + (currentGraph.edges[0] ? Object.keys(currentGraph.edges[0]).join(', ') : 'none') +
                      '\n  relationId=' + (currentGraph.edges[0] && currentGraph.edges[0].relationId) +
                      ' references.length=' + (currentGraph.edges[0] && Array.isArray(currentGraph.edges[0].references) ? currentGraph.edges[0].references.length : 0);
      }

      var relationIds = _extractRelationIds(currentGraph.edges);
      console.log('[agentSend] Extracted relation_ids:', relationIds);

      // Scope the summary to the user's canvas selection, if any nodes/edges
      // are currently selected — otherwise fall back to the whole graph.
      var hasSelection = (currentGraph.selectedNodes && currentGraph.selectedNodes.length > 0) ||
                          (currentGraph.selectedEdges && currentGraph.selectedEdges.length > 0);
      var summaryScope = hasSelection ? 'selected' : 'all';

      // “Analyzing graph...” status — only shown for full-graph summarize (not selection),
      // and only once at the start of a conversation.
      if (!hasSelection && _agentChatHistory.length === 1) {
        var _graphLabel = currentGraph.tabName || currentGraph.graphName || '';
        var _graphPrefix = _graphLabel
          ? 'Analyzing graph “' + _graphLabel + '” with '
          : 'Analyzing graph with ';
        _agentAppendMessage('assistant',
          _graphPrefix + currentGraph.nodes.length + ' nodes, ' +
          currentGraph.edges.length + ' edges. ' +
          '(' + edgesWithRefs + ' edges are supported by ' + totalRefs + ' references)'
        );
      }
      // ─────────────────────────────────────────────────────────────────────
      console.log('[agentSend] Summary scope:', summaryScope,
        '(selectedNodes=' + (currentGraph.selectedNodes ? currentGraph.selectedNodes.length : 0) +
        ', selectedEdges=' + (currentGraph.selectedEdges ? currentGraph.selectedEdges.length : 0) + ')');

      // ── Fetch database credentials from server ──────────────────────────
      var _tCreds = performance.now();
      var dbCredentials = null;
      try {
        var credsResp = await api('/api/db-credentials', null, 'GET');
        if (credsResp) {
          dbCredentials = credsResp;
          console.log('[agentSend] ✓ Fetched db_credentials in ' + (performance.now()-_tCreds).toFixed(0) + 'ms');
        }
      } catch (e) {
        console.warn('[agentSend] Failed to fetch db_credentials:', e);
      }

      var payload = {
        message: msg,
        history: _agentChatHistory.slice(0, -1),
        llm:     {},
        NodeJSGraph: currentGraph,
        scope: summaryScope,
        sourceFilter: window._activeSourceFilter || null,
        relation_ids: relationIds,
        db_credentials: dbCredentials,
        debug_inline_refs: debugSampleRefs,
      };

      // Estimate payload size before sending
      var _tSerial = performance.now();
      var _payloadBytes = 0;
      try { _payloadBytes = new Blob([JSON.stringify(payload)]).size; } catch(e) {}
      console.log('[agentSend] ✓ Payload ready in ' + (performance.now()-_tSerial).toFixed(0) + 'ms | size: ' + (_payloadBytes/1024).toFixed(1) + ' KB | nodes: ' + payload.NodeJSGraph.nodes.length + ' edges: ' + payload.NodeJSGraph.edges.length + ' history: ' + payload.history.length);

      var _tSend = performance.now();
      console.log('[agentSend] → Sending to /api/agent/summarize-chat …');
      result = await api('/api/agent/summarize-chat', payload);
      console.log('[agentSend] ✓ Response received in ' + (performance.now()-_tSend).toFixed(0) + 'ms (total from Send: ' + (performance.now()-_t0).toFixed(0) + 'ms)');
    } else if (_agentCurrentMode === 'llm') {
      // LLM mode — general knowledge, no graph context
      console.log('[agentSend] LLM mode');
      var payload = {
        message: msg,
        history: _agentChatHistory.slice(0, -1),
        llm:     {},
      };
      result = await api('/api/agent/llm-chat', payload);
      console.log('[agentSend] Response received from /api/agent/llm-chat:', result);
    } else {
      // Text2Cypher mode (default)
      console.log('[agentSend] TEXT2CYPHER mode');
      var payload = {
        message: msg,
        history: _agentChatHistory.slice(0, -1),
        llm:     {},
      };
      console.log('[agentSend] Payload sent to /api/agent/chat:', payload);
      result = await api('/api/agent/chat', payload);
      console.log('[agentSend] Response received from /api/agent/chat:', result);
    }

    var reply = result.reply || '(no reply)';
    console.log('[agentSend] Appending assistant reply:', reply.slice(0, 100) + '...');
    _agentChatHistory.push({ role: 'assistant', content: reply });
    _agentAppendMessage('assistant', reply, result.generated_cypher, result.cypher_results);

    // After a Summarize reply that lacks supporting info, nudge user toward the LLM tab
    if (_agentCurrentMode === 'summarize' && _replyLacksInfo(reply)) {
      _agentAppendMessage('assistant',
        '💡 **Tip:** The Summarize agent is limited to knowledge from the pathway\'s supporting sentences. ' +
        'For general biology questions, switch to the **LLM** tab — it has access to broad scientific knowledge without this restriction.'
      );
    }

    var _pick = _agentPickCypher(reply, result.generated_cypher);
    if (_pick) {
      _pick = formatCypher(_pick);
      _agentLastCypher = _pick;
      var bar = document.getElementById('agent-cypher-bar');
      var pre = document.getElementById('agent-cypher-preview');
      if (bar) bar.style.display = 'block';
      if (pre) pre.textContent = _pick;
    }
  } catch(err) {
    console.error('[agentSend] ERROR:', err);
    _agentAppendMessage('error', 'Error: ' + (err.message || String(err)));
  } finally {
    sendBtn.disabled = false;
    if (thinking) thinking.style.display = 'none';
  }
}


// ── 'Ask LLM' button of the SQL editors (Database → SQL editor, SQL2Cypher, Cypher2SQL) ──────────────────
// Puts the SQL of the editor into the input of the AI chat (LLM tab: general knowledge, no graph context) and opens the chat.
// The user adds questions or comments and presses Send; the request then carries the note that the SQL must be for Postgres.
var _agentSqlAskPending = false;
function askLlmAboutSql(editorId) {
  var ed = document.getElementById(editorId);
  var sql = ed ? String(ed.value || '').trim() : '';
  switchAgentMode('llm');
  if (!_agentPanelOpen) toggleAgenticPanel();
  var input = document.getElementById('agent-input');
  if (!input) return;
  var block = 'My Postgres SQL query:\n```sql\n' + sql + '\n```\n\n';
  input.value = (input.value.trim() ? input.value.replace(/\s+$/, '') + '\n\n' : '') + block;
  input.rows = 8;
  _agentSqlAskPending = true;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  input.scrollTop = input.scrollHeight;
}

// ── Reference merging ───────────────────────────────────────────────────────
async function _mergeDbReferencesIntoGraph(currentGraph) {
  /**
   * Fetches database references for all relationIds in the graph edges,
   * merges them with inline (RNEF) references, deduplicates, and updates each edge's references array.
   * This ensures each edge has both inline + database references combined.
   */
  if (!currentGraph || !Array.isArray(currentGraph.edges)) return currentGraph;

  // Collect all unique relationIds
  var allRelationIds = new Set();
  currentGraph.edges.forEach(function(e) {
    if (e.relationId) allRelationIds.add(e.relationId);
    if (Array.isArray(e.relationIds)) e.relationIds.forEach(function(rid) { allRelationIds.add(rid); });
  });

  var relationIdsArray = Array.from(allRelationIds);
  console.log('[_mergeDbReferencesIntoGraph] Fetching db refs for relationIds:', relationIdsArray);

  if (relationIdsArray.length === 0) {
    console.log('[_mergeDbReferencesIntoGraph] No relationIds found, skipping db fetch');
    return currentGraph;
  }

  // Fetch database references (same endpoint used by tooltip)
  var dbRefsByRelId = {};
  try {
    var dbRefs = await api('/api/references', { relationIds: relationIdsArray });
    console.log('[_mergeDbReferencesIntoGraph] Fetched', dbRefs.length, 'database reference rows');
    
    // Organize by relationId so we can map them back to edges
    dbRefs.forEach(function(ref) {
      var rid = ref.id;  // 'id' field from reference table is the relationId
      if (!dbRefsByRelId[rid]) dbRefsByRelId[rid] = [];
      dbRefsByRelId[rid].push(ref);
    });
  } catch(e) {
    console.warn('[_mergeDbReferencesIntoGraph] Failed to fetch db references:', e);
    return currentGraph;
  }

  // Deduplication key: (doi, pmid, sentence) tuple
  function _refKey(ref) {
    return JSON.stringify([
      (ref.doi || '').toLowerCase().trim(),
      (ref.pmid || '').toLowerCase().trim(),
      (ref.msrc || ref.sentence || '').toLowerCase().trim()
    ]);
  }

  // Merge inline + database refs for each edge
  currentGraph.edges.forEach(function(edge) {
    var inlineRefs = edge.references || [];
    var dbRefs = [];

    // Collect all db refs for this edge's relationIds
    if (edge.relationId) {
      var rid = edge.relationId;
      if (dbRefsByRelId[rid]) dbRefs = dbRefs.concat(dbRefsByRelId[rid]);
    }
    if (Array.isArray(edge.relationIds)) {
      edge.relationIds.forEach(function(rid) {
        if (dbRefsByRelId[rid]) dbRefs = dbRefs.concat(dbRefsByRelId[rid]);
      });
    }

    // Merge, deduplicate by key, keep inline first then db
    var seen = new Set();
    var merged = [];
    
    inlineRefs.forEach(function(ref) {
      var key = _refKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(ref);
      }
    });

    dbRefs.forEach(function(ref) {
      var key = _refKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(ref);
      }
    });

    edge.references = merged;
    console.log('[_mergeDbReferencesIntoGraph] Edge', edge.source, '→', edge.target, 
                'has', merged.length, 'combined references (', inlineRefs.length, 'inline,', dbRefs.length, 'db)');
  });

  return currentGraph;
}

// Puts every clause of a one-line Cypher statement on its own line (the usual convention), e.g.
//   MATCH (a)-[r]-(b) WHERE a.x = 1 RETURN a LIMIT 10   ->   MATCH (a)-[r]-(b)\nWHERE a.x = 1\nRETURN a\nLIMIT 10
// The LLM often writes the whole query on one line. Text inside quotes and inside (), [] or {} (a subquery such as
// NOT EXISTS { MATCH ... }) is left alone, and a statement that already has line breaks is returned as it is.
function formatCypher(cypher) {
  var src = String(cypher == null ? '' : cypher).trim();
  if (!src || src.indexOf('\n') >= 0) return src;
  var KEYWORDS = ['OPTIONAL MATCH', 'DETACH DELETE', 'ORDER BY', 'UNION ALL', 'UNION', 'MATCH', 'WHERE', 'WITH', 'RETURN',
                  'SKIP', 'LIMIT', 'UNWIND', 'CREATE', 'MERGE', 'SET', 'DELETE', 'REMOVE', 'CALL', 'YIELD'];
  var isWord = function (c) { return /[A-Za-z0-9_$]/.test(c || ''); };
  var out = '', depth = 0, quote = null, prevWord = '', i = 0;
  while (i < src.length) {
    var ch = src.charAt(i);
    if (quote) {                                  // inside '...', "..." or `...`
      out += ch;
      if (ch === '\\' && quote !== '`') { out += src.charAt(i + 1); i += 2; continue; }
      if (ch === quote) quote = null;
      i++; continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; i++; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    if (depth === 0 && /[A-Za-z]/.test(ch) && !isWord(src.charAt(i - 1)) && src.charAt(i - 1) !== '.') {
      var hit = null;
      for (var k = 0; k < KEYWORDS.length && !hit; k++) {
        var kw = KEYWORDS[k];
        if (src.substr(i, kw.length).toUpperCase() === kw && !isWord(src.charAt(i + kw.length))) hit = kw;
      }
      if (hit) {
        // "STARTS WITH" / "ENDS WITH" and "ON CREATE SET" / "ON MATCH SET" are not clause starts
        var inline = (hit === 'WITH' && /^(STARTS|ENDS)$/i.test(prevWord)) ||
                     (hit === 'SET' && /^(CREATE|MATCH)$/i.test(prevWord)) ||
                     ((hit === 'CREATE' || hit === 'MATCH') && /^ON$/i.test(prevWord));
        if (!inline && out.trim()) out = out.replace(/[ \t]+$/, '') + '\n';
        out += src.substr(i, hit.length);
        prevWord = hit.split(' ').pop();
        i += hit.length;
        continue;
      }
    }
    if (isWord(ch)) {
      var j = i; while (j < src.length && isWord(src.charAt(j))) j++;
      prevWord = src.slice(i, j);
      out += prevWord; i = j; continue;
    }
    out += ch; i++;
  }
  return out;
}

// ```cypher ... ``` blocks written by the LLM in its reply. Each one becomes a clickable box that loads
// the statement into the Cypher editor — the statement the LLM PROPOSES (e.g. an update it does not run itself)
// is not the same as generated_cypher, which is only the last query the agent executed (often a verification query).
// A fenced block is only Cypher if it starts with a Cypher clause; diagrams, pathways and plain text in code
// fences (common in LLM answers) must never be loaded into the query editor.
function _agentLooksCypher(code) {
  return /^\s*(\/\/[^\n]*\n\s*)*(MATCH|OPTIONAL\s+MATCH|WITH|CALL|CREATE|MERGE|UNWIND|RETURN|SET|DELETE|DETACH|REMOVE|EXPLAIN|PROFILE|SHOW|LOAD|FOREACH|USE)\b/i.test(code);
}
function _agentCypherBlocks(text) {
  var blocks = [], re = /```[ \t]*(?:cypher)?[ \t]*\n([\s\S]*?)(?:```|$)/gi, m;
  while ((m = re.exec(String(text || ''))) !== null) {
    var code = formatCypher(m[1].trim());
    if (code && _agentLooksCypher(code)) blocks.push(code);
  }
  return blocks;
}
// The statement a click on the reply should load: the first proposed statement that changes data (SET / CREATE /
// MERGE / DELETE / REMOVE) — that is what the user asked for — else the first block, else the executed query.
function _agentPickCypher(reply, generated) {
  var blocks = _agentCypherBlocks(reply);
  var write = blocks.filter(function (b) { return /\b(SET|CREATE|MERGE|DELETE|REMOVE)\b/i.test(b); })[0];
  return write || blocks[0] || generated || null;
}
function _agentMakeCypherBox(code, hint) {
  var box = document.createElement('div');
  box.style.cssText = 'margin-top:8px;background:#0d1220;border:1px solid #2a4a7f;border-radius:6px;padding:8px 10px;font-family:monospace;font-size:11px;color:#a8c4ff;white-space:pre-wrap;word-break:break-word;cursor:pointer';
  box.title = 'Click to load into query bar';
  box.textContent = code;
  if (hint) {
    var h = document.createElement('div');
    h.style.cssText = 'font-size:10px;color:#4a5580;margin-top:4px;font-family:sans-serif';
    h.textContent = hint;
    box.appendChild(h);
  }
  box.onclick = function () { _agentLastCypher = code; agentLoadCypherToBar(); };
  return box;
}

// Terms of a relation's entities that are linked to the graph nodes in an LLM literature reply (same idea as the entity links of the Summarize tab):
// the node name, its aliases (generic one-word aliases left out) and, for a variant whose alias is an HGVS name, the pieces of that name:
// NM_002109.6(HARS1):c.989A>G (p.Tyr330Cys) -> NM_002109, c.989A>G, 989A>G, p.Tyr330Cys, Tyr330Cys, p.Y330C, Y330C
var _AA3TO1 = { Ala: 'A', Arg: 'R', Asn: 'N', Asp: 'D', Cys: 'C', Gln: 'Q', Glu: 'E', Gly: 'G', His: 'H', Ile: 'I', Leu: 'L', Lys: 'K', Met: 'M', Phe: 'F', Pro: 'P', Ser: 'S', Thr: 'T', Trp: 'W', Tyr: 'Y', Val: 'V' };
function _hgvsPieces(name) {
  var m = /^(N[MPCGR]_\d+)(?:\.\d+)?\(([A-Za-z0-9-]{2,15})\):(c\.[^\s(]+)(?:\s*\((p\.[^)\s]+)\))?/.exec(String(name || '').trim());
  if (!m) return null;
  var out = [m[1], m[3], m[3].slice(2)];
  if (m[4]) {
    var p3 = m[4], p1 = p3.replace(/([A-Z][a-z]{2})/g, function (x) { return _AA3TO1[x] || x; });
    out.push(p3, p3.slice(2));
    if (p1 !== p3) out.push(p1, p1.slice(2));
  }
  return out;
}
function _agentLinkTermsOf(names, nodeId, urn) {
  var out = [], seen = {};
  function add(t) {
    t = String(t || '').trim();
    if (t.length < 3 || seen[t.toLowerCase()]) return;
    seen[t.toLowerCase()] = 1; out.push({ term: t, id: nodeId, urn: urn || '' });      // the node's URN travels with the link: node ids differ in another subgraph tab
  }
  (names || []).forEach(function (n, i) {
    var h = _hgvsPieces(n);
    if (h) { h.forEach(add); return; }
    if (i === 0 || /[A-Z0-9\s-]/.test(String(n).slice(1)) || /\d/.test(n)) add(n);      // a lower-case one-word alias (disease, cancer) is too generic to link
  });
  return out;
}
var _agentLinkTerms = [];      // set while a literature reply is rendered

// The article an link of a literature reply points to: "pmid:123456" | "pmcid:PMC123456" | "doi:10.1136/x" ('' for any other link)
function _agentArticleOfHref(href) {
  var h = String(href || ''), m;
  if ((m = /^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{5,9})\/?$/.exec(h))) return 'pmid:' + m[1];
  if ((m = /^https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/(PMC\d{4,9})\/?$/i.exec(h))) return 'pmcid:' + m[1].toUpperCase();
  if ((m = /^https:\/\/europepmc\.org\/article\/MED\/(\d{5,9})$/.exec(h))) return 'pmid:' + m[1];
  if ((m = /^https:\/\/europepmc\.org\/article\/PMC\/(PMC\d{4,9})$/i.exec(h))) return 'pmcid:' + m[1].toUpperCase();
  if ((m = /^https:\/\/doi\.org\/(10\.\d{4,9}\/\S+)$/.exec(h))) { try { return 'doi:' + decodeURIComponent(m[1]); } catch (e) { return ''; } }
  return '';
}

// Plain LLM text with its article identifiers made clickable: PMID -> PubMed, PMC id -> PubMed Central, DOI -> doi.org, and **bold**.
// Every link is REBUILT from the validated identifier (never from the text itself), so the text cannot inject a URL.
function _agentAppendLinked(container, text) {
  var ID_SRC = /PMID\s*[:#]?\s*(\d{5,9})|\b(PMC\d{4,9})\b|(?:\bDOI\s*[:#]?\s*)?\b(10\.\d{4,9}\/[^\s,;"'<>()\[\]]+)/.source;
  var ents = (_agentLinkTerms || []).slice().sort(function (a, b) { return b.term.length - a.term.length; });
  var termToId = {};
  ents.forEach(function (x) { if (!(x.term.toLowerCase() in termToId)) termToId[x.term.toLowerCase()] = x; });
  var ID_RE = new RegExp(ID_SRC + (ents.length ? '|(?<![A-Za-z0-9])(' + ents.map(function (x) { return x.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|') + ')(?![A-Za-z0-9])' : ''), 'gi');
  function nodeLink(label, ent) { return GraphNodeLink.makeLink(label, ent); }      // shared: public/lib/node-link.js
  function link(label, href) {
    var el = document.createElement('a');
    el.textContent = label; el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer';
    el.style.cssText = 'color:#7ab0ff;text-decoration:underline';
    var art = _agentArticleOfHref(href);
    if (art) el.setAttribute('data-article', art);              // "pmid:123", "pmcid:PMC123", "doi:10.x/y": what "Create reference" works from
    return el;
  }
  // [Europe PMC](https://europepmc.org/article/MED/123456) - the only markdown link form accepted here, and only to Europe PMC article pages
  var EPMC_LINK = /\[([^\]\n]{1,40})\]\((https:\/\/(?:europepmc\.org\/article\/(?:MED|PMC)\/[A-Za-z0-9]{1,12}|www\.sciencedirect\.com\/science\/article\/pii\/[A-Za-z0-9]{8,30}))\)/g;
  function plain(parent, s) {
    var at = 0, k;
    EPMC_LINK.lastIndex = 0;
    while ((k = EPMC_LINK.exec(s)) !== null) {
      if (k.index > at) plain0(parent, s.slice(at, k.index));
      parent.appendChild(link(k[1], k[2]));
      at = k.index + k[0].length;
    }
    if (at < s.length) plain0(parent, s.slice(at));
  }
  function plain0(parent, s) {
    var last = 0, m;
    ID_RE.lastIndex = 0;
    while ((m = ID_RE.exec(s)) !== null) {
      var whole = m[0], href = null;
      if (m[4]) {
        var nid = termToId[m[4].toLowerCase()];
        if (nid === undefined) continue;
        if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
        parent.appendChild(nodeLink(whole, nid));
        last = m.index + whole.length; ID_RE.lastIndex = last;
        continue;
      }
      if (m[1]) href = 'https://pubmed.ncbi.nlm.nih.gov/' + m[1] + '/';
      else if (m[2]) href = 'https://pmc.ncbi.nlm.nih.gov/articles/' + m[2].toUpperCase() + '/';
      else if (m[3]) {
        var doi = m[3].replace(/[.:]+$/, '');
        whole = whole.slice(0, whole.length - (m[3].length - doi.length));
        var u = _safeDoiUrl(null, doi);
        href = u && u !== 'https://doi.org/' ? u : null;
      }
      if (!href) continue;
      if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
      parent.appendChild(link(whole, href));
      last = m.index + whole.length;
      ID_RE.lastIndex = last;
    }
    if (last < s.length) parent.appendChild(document.createTextNode(s.slice(last)));
  }
  var s = String(text == null ? '' : text), last = 0, b, BOLD = /\*\*([^*\n]+)\*\*/g;
  while ((b = BOLD.exec(s)) !== null) {
    if (b.index > last) plain(container, s.slice(last, b.index));
    var st = document.createElement('strong'); plain(st, b[1]);
    if (/^(Database reference sentence from this article|\[this relation has an LLM summary reference to this article\])/i.test(b[1])) st.style.color = '#f0c674';      // a calm amber: the sentence of the relation's own database reference stands out without alarming
    container.appendChild(st);
    last = b.index + b[0].length;
  }
  if (last < s.length) plain(container, s.slice(last));
}

function _agentAppendMessage(role, content, cypher, results) {
  var container = document.getElementById('agent-chat-messages');
  if (!container) return;

  var bubble = document.createElement('div');
  var baseStyle = 'max-width:96%;padding:10px 14px;border-radius:10px;font-size:13px;line-height:1.55;word-break:break-word;';
  if (role === 'user')        bubble.style.cssText = baseStyle + 'align-self:flex-end;background:#2a4a7f;color:#e0e8ff;border-bottom-right-radius:3px;white-space:pre-wrap';
  else if (role === 'error')  bubble.style.cssText = baseStyle + 'align-self:flex-start;background:#4a1c1c;color:#ffaaaa;border-bottom-left-radius:3px;white-space:pre-wrap';
  else {
    bubble.style.cssText = baseStyle + 'align-self:flex-start;background:#1e2a45;color:#c8d0e8;border-bottom-left-radius:3px';
    // Rich rendering for assistant messages: PMID links + entity highlighting
    if (_agentCurrentMode === 'summarize') {
      _renderSummarizeReply(content, bubble);
    } else {
      bubble.style.whiteSpace = 'pre-wrap';
      var _fenceRe = /```[ \t]*(?:cypher)?[ \t]*\n([\s\S]*?)(?:```|$)/gi, _fm, _last = 0, _hasFence = false;
      var _text = String(content || '');
      while ((_fm = _fenceRe.exec(_text)) !== null) {
        _hasFence = true;
        var _before = _text.slice(_last, _fm.index).replace(/\n+$/, '');
        if (_before) _agentAppendLinked(bubble, _before);
        if (_fm[1].trim()) {
          var _cb = formatCypher(_fm[1].trim());
          if (_agentLooksCypher(_cb)) bubble.appendChild(_agentMakeCypherBox(_cb, 'Click to load into the Cypher editor'));
          else {
            var _pb = _agentMakeCypherBox(_fm[1].replace(/\s+$/, ''), '');
            _pb.onclick = null; _pb.style.cursor = 'text'; _pb.title = '';
            bubble.appendChild(_pb);
          }
        }
        _last = _fenceRe.lastIndex;
      }
      if (_hasFence) {
        var _rest = _text.slice(_last).replace(/^\n+/, '');
        if (_rest) _agentAppendLinked(bubble, _rest);
      } else {
        _agentAppendLinked(bubble, content);
      }
    }
  }
  if (role !== 'assistant' || _agentCurrentMode !== 'summarize') {
    bubble.style.whiteSpace = 'pre-wrap';
    if (!bubble.childNodes.length) bubble.textContent = content;
  }

  var _shownBlocks = _agentCypherBlocks(content).map(function (b) { return b.replace(/\s+/g, ' '); });
  if (cypher && _shownBlocks.indexOf(String(cypher).trim().replace(/\s+/g, ' ')) < 0) {
    var cypherBox = document.createElement('div');
    cypherBox.style.cssText = 'margin-top:8px;background:#0d1220;border:1px solid #2a4a7f;border-radius:6px;padding:8px 10px;font-family:monospace;font-size:11px;color:#a0cfff;white-space:pre-wrap;word-break:break-all;cursor:pointer';
    cypherBox.title = 'Click to load into query bar';
    cypher = formatCypher(cypher);
    cypherBox.textContent = cypher;
    cypherBox.onclick = function() { _agentLastCypher = cypher; agentLoadCypherToBar(); };
    bubble.appendChild(cypherBox);
  }
  if (results && results.length > 0) {
    var resBox = document.createElement('div');
    resBox.style.cssText = 'margin-top:6px;font-size:11px;color:#7a8099';
    resBox.textContent = results.length + ' row(s) returned';
    bubble.appendChild(resBox);
  }

  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;
}

// ── Rich rendering for summarize-mode LLM replies ────────────────────────────
// Renders markdown headings/bold/bullets, makes PMIDs into PubMed links and DOIs
// into doi.org links, and wraps graph entity names in clickable spans that select
// them on the graph.
function _renderSummarizeReply(text, container) {
  // Collect node names from current graph for entity linking
  var nodeNames = GraphNodeLink.collect(cy);  // [{label, id, urn}], shared: public/lib/node-link.js

  // Normalise LLM citation tokens so PMID_RE / DOI_RE can match them cleanly.
  //   Pass 0:   strip LLM-generated malformed citation wrappers
  //   Pass 1:   flatten [PMID X](url)  → plain "PMID X"
  //   Pass 1.5: consolidate mixed PMID+DOI blocks so PMIDs are never fragmented by DOIs
  //   Pass 2:   merge residual adjacent "PMID X, PMID Y" → "PMID X, Y"
  //   Pass 2.5: consolidate consecutive [DOI:d](url) links → one magic token for annotateText

  // Pass 0A: [[DOI:xxx](url1)](url2) → [DOI:xxx](url1)
  //   LLM sometimes double-wraps a DOI markdown link inside another markdown link.
  //   The outer [ breaks _DM matching in Pass 1.5 and leaves stray characters in output.
  text = text.replace(/\[\[DOI([^\]]*)\]\(([^)]*)\)\]\([^)]*\)/gi, '[DOI$1]($2)');

  // Pass 0B: [DOI refs](https://doi.org/10.xxx) or [DOI ref](…) → DOI:10.xxx
  //   LLM copies our rendered "DOI refs" link format into its next reply.
  //   Convert to plain DOI text so Pass 1.5 _DP token can handle it normally.
  text = text.replace(/\[DOI refs?\]\(https?:\/\/doi\.org\/([^)]+)\)/gi, 'DOI:$1');

  // Pass 1: flatten markdown PMID links → plain text (case-insensitive, \d{1,9} for short PMIDs)
  text = text.replace(/\[PMID[:\s]+(\d{1,9})\]\([^)]*\)/gi, 'PMID $1');

  // Pass 1.5: consolidate mixed PMID+DOI citation blocks.
  // After Pass 1, interleaved "PMID X, [DOI:...](url), PMID Y" blocks prevent Pass 2
  // from merging all PMIDs into one cluster.  Extract every PMID and DOI from each
  // block, then emit:
  //   "PMID x1, x2, x3 [DOI:d1](url1) [DOI:d2](url2)"  when ≤ 25 PMIDs
  //   "PMID x1, x2, ..., x25"                           when > 25 PMIDs (DOIs dropped)
  (function() {
    var _PT  = 'PMID[:\\s]+\\d{1,9}(?:\\s*,\\s*\\d{1,9})*';   // PMID cluster token
    var _DM  = '\\[DOI[:\\s]+[^\\]]+\\]\\([^)]*\\)';           // DOI markdown link token
    var _DP  = 'DOI[:\\s]+10\\.\\d{4,9}\\/[^\\s,\\]\\)"\']+';  // DOI plain-text token
    var _ANY = '(?:' + _PT + '|' + _DM + '|' + _DP + ')';
    var _SEP = '(?:\\s*,\\s*|\\s+)';
    var _BLOCK = new RegExp(_ANY + '(?:' + _SEP + _ANY + ')+', 'gi');
    var _TOK   = new RegExp(_PT + '|' + _DM + '|' + _DP, 'gi');
    text = text.replace(_BLOCK, function(block) {
      var pmids = [], dois = [], _m;
      _TOK.lastIndex = 0;
      while ((_m = _TOK.exec(block)) !== null) {
        var tok = _m[0];
        if (/^PMID/i.test(tok)) {
          pmids = pmids.concat(tok.match(/\d{1,9}/g) || []);
        } else {
          var _mdM = tok.match(/^\[DOI[:\s]+([^\]]+)\]\(([^)]*)\)/i);
          if (_mdM) {
            dois.push({id: _mdM[1].replace(/^[:\s]+/, '').trim(), url: _mdM[2]});
          } else {
            var _plM = tok.match(/^DOI[:\s]+(10\.\d{4,9}\/[^\s,\]\)"']+)/i);
            if (_plM) dois.push({id: _plM[1], url: 'https://doi.org/' + _plM[1]});
          }
        }
      }
      var MAX = 25, out = '';
      if (pmids.length > 0) {
        // PMIDs present — use them and drop DOIs.
        // PMID links already cover the articles; mixing in DOI links produces
        // redundant "(references [DOI:xxx])" output.
        out = 'PMID ' + pmids.slice(0, MAX).join(', ');
      } else if (dois.length > 0) {
        // No PMIDs — DOIs are the only citation, so include them.
        dois.forEach(function(d) { out += (out ? ' ' : '') + '[DOI:' + d.id + '](' + d.url + ')'; });
      }
      return out || block;
    });
  })();

  // Pass 2: merge residual adjacent "PMID X, PMID Y" → "PMID X, Y"
  text = text.replace(/PMID\s+\d{1,9}(?:,\s*PMID\s+\d{1,9})+/gi, function(match) {
    var ids = match.match(/\d{1,9}/g) || [];
    return 'PMID ' + ids.slice(0, 25).join(', ');
  });

  // Pass 2.5: consolidate consecutive [DOI:d](url) tokens (space-separated, emitted by
  // Pass 1.5) into one magic token that annotateText decodes as a single "DOI refs" link.
  // Format: [DOI refs](__DOISDAT__id1++id2__SEP__url1++url2)
  text = text.replace(/(\[DOI[:\s]+[^\]]+\]\([^)]*\))(?:\s+(\[DOI[:\s]+[^\]]+\]\([^)]*\)))+/gi, function(block) {
    var _doiRe = /\[DOI[:\s]+([^\]]+)\]\(([^)]*)\)/gi, _dm2, _ids = [], _urls = [];
    while ((_dm2 = _doiRe.exec(block)) !== null) {
      _ids.push(_dm2[1].trim().replace(/^[:\s]+/, ''));
      _urls.push(_dm2[2]);
    }
    return '[DOI refs](__DOISDAT__' + _ids.join('++') + '__SEP__' + _urls.join('++') + ')';
  });

  var PMID_RE = /PMIDs?[:\s]+\d{1,9}(?:\s*,\s*(?:PMIDs?[:\s]+)?\d{1,9})*/gi;
  var DOI_RE  = /DOIs?[:\s]+10\.\d{4,9}\/[^\s,\]\)"']+/gi;
  // Matches the magic token emitted by Pass 2.5 — decoded in annotateText as one "DOI refs" link.
  var DOIREFS_RE = /\[DOI refs\]\(__DOISDAT__[^)]+\)/gi;

  var entityParts = nodeNames.map(function(n) {
    // Escape regex special chars, then wrap with word boundaries so "ATR" does
    // not match inside "treatments" or "latrunculin" (whole-token match only).
    // Allow common English plural suffixes (s / es) so "anthocyanins" matches
    // the "anthocyanin" node, and "processes" matches "process", etc.
    // Names ending in "y" also get an "ies" alternative (activity → activities).
    var escaped = n.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var suffix = /y$/i.test(escaped)
      ? '(?:ies|e?s)?'   // activity→activities, also activitys/es as fallback
      : '(?:e?s)?';      // anthocyanin→anthocyanins, process→processes
    return '\\b' + escaped + suffix + '\\b';
  });
  var combinedRE = entityParts.length
    ? new RegExp('(' + PMID_RE.source + ')|(' + DOI_RE.source + ')|(' + DOIREFS_RE.source + ')|(' + entityParts.join('|') + ')', 'gi')
    : new RegExp('(' + PMID_RE.source + ')|(' + DOI_RE.source + ')|(' + DOIREFS_RE.source + ')', 'gi');

  // Map label (lowercase) → node id for click handler.
  // Also register common plural forms so clicking a highlighted plural still
  // selects the correct node on the graph.
  var labelToId = {};
  nodeNames.forEach(function(n) {
    var lbl = n.label.toLowerCase();
    labelToId[lbl] = n.id;
    labelToId[lbl + 's']  = n.id;   // simple plural: anthocyanin→anthocyanins
    labelToId[lbl + 'es'] = n.id;   // sibilant plural: process→processes
    if (/y$/.test(lbl)) {
      labelToId[lbl.slice(0, -1) + 'ies'] = n.id;  // activity→activities
    }
  });

  function annotateText(rawText, parentEl) {
    if (!rawText) return;
    var lastIndex = 0;
    var re = new RegExp(combinedRE.source, 'gi');
    var m;
    while ((m = re.exec(rawText)) !== null) {
      // Text before this match
      if (m.index > lastIndex) {
        parentEl.appendChild(document.createTextNode(rawText.slice(lastIndex, m.index)));
      }
      var matched = m[0];
      var pmidMatch    = /^PMIDs?\b/i.test(matched);
      var doiRefsMatch = !pmidMatch && matched.indexOf('[DOI refs](__DOISDAT__') === 0;
      var doiMatch     = !pmidMatch && !doiRefsMatch && /^DOIs?\b/i.test(matched);
      if (pmidMatch) {
        // PMIDs are converted to real numbers, so only digits can ever end up in the PubMed URL below
        var pmids = (matched.match(/\d{1,9}/g) || []).map(function (x) { return parseInt(x, 10); });
        var pmidsCapped = pmids.slice(0, 25);  // PubMed URL cap
        var a = document.createElement('a');
        // Single PMID → direct article page; multiple PMIDs → one "Pubmed references"
        // link that opens all matching abstracts via PubMed's multi-UID search.
        a.href = pmidsCapped.length > 1
          ? 'https://pubmed.ncbi.nlm.nih.gov/?term=' + pmidsCapped.join('%2C+') + '%5Buid%5D'
          : 'https://pubmed.ncbi.nlm.nih.gov/' + pmidsCapped[0] + '/';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = pmids.length > 1 ? pmids.length + ' references' : 'PMID ' + pmidsCapped[0];
        a.title = pmidsCapped.join(', ');  // show actual PMIDs on hover
        a.style.cssText = 'color:#6ab4ff;text-decoration:underline;cursor:pointer';
        parentEl.appendChild(a);
      } else if (doiRefsMatch) {
        // Multiple DOIs consolidated by Pass 2.5 → one "DOI refs" hyperlink.
        // Format inside: __DOISDAT__id1++id2__SEP__url1++url2
        var _inner = matched.slice(22, -1);  // strip '[DOI refs](__DOISDAT__' (22 chars) and trailing ')'
        var _sepIdx = _inner.indexOf('__SEP__');
        var _doiIds  = (_sepIdx >= 0 ? _inner.slice(0, _sepIdx) : _inner).split('++');
        var _doiUrls = (_sepIdx >= 0 ? _inner.slice(_sepIdx + 7).split('++') : []);
        var doiRefsLink = document.createElement('a');
        doiRefsLink.href = _safeDoiUrl(_doiUrls[0], _doiIds[0]);
        doiRefsLink.target = '_blank';
        doiRefsLink.rel = 'noopener noreferrer';
        doiRefsLink.textContent = 'DOI refs';
        doiRefsLink.title = _doiIds.join(', ');  // all DOI ids on hover
        doiRefsLink.style.cssText = 'color:#6ab4ff;text-decoration:underline;cursor:pointer';
        parentEl.appendChild(doiRefsLink);
      } else if (doiMatch) {
        var doiId = (matched.match(/10\.\d{4,9}\/[^\s,\]\)"']+/i) || [matched])[0];
        var doiLink = document.createElement('a');
        doiLink.href = _safeDoiUrl(null, doiId);
        doiLink.target = '_blank';
        doiLink.rel = 'noopener noreferrer';
        doiLink.textContent = matched;
        doiLink.style.cssText = 'color:#6ab4ff;text-decoration:underline;cursor:pointer';
        parentEl.appendChild(doiLink);
      } else {
        // Entity name
        var nodeId = labelToId[matched.toLowerCase()];
        // Find the canonical (singular) label stored in nodeNames for this node id.
        // We store the canonical label (not the matched plural) so the fallback
        // label-search in the click handler compares against the actual node label.
        var canonLabel = matched, canonUrn = '';
        if (nodeId) {
          for (var _cni = 0; _cni < nodeNames.length; _cni++) {
            if (nodeNames[_cni].id === nodeId) { canonLabel = nodeNames[_cni].label; canonUrn = nodeNames[_cni].urn || ''; break; }
          }
        }
        var span = GraphNodeLink.makeLink(matched, { id: nodeId || '', urn: canonUrn, label: canonLabel });
        parentEl.appendChild(span);
      }
      lastIndex = m.index + matched.length;
    }
    if (lastIndex < rawText.length) {
      parentEl.appendChild(document.createTextNode(rawText.slice(lastIndex)));
    }
  }

  function renderInlineMarkdown(rawText, parentEl) {
    // Handle **bold** inline
    var parts = rawText.split(/(\*\*[^*]+\*\*)/g);
    parts.forEach(function(part) {
      if (/^\*\*[^*]+\*\*$/.test(part)) {
        var b = document.createElement('strong');
        annotateText(part.slice(2, -2), b);
        parentEl.appendChild(b);
      } else {
        annotateText(part, parentEl);
      }
    });
  }

  // Unique prefix for all anchor IDs within this one summarization call,
  // so identical section names in different summarizations don't collide.
  var _callId = ++_summarizeRenderCount;
  var _tocHeadings = [];   // [{label, id}] collected during render

  // Helper: register a heading element for the TOC and return the id assigned.
  function _registerHeading(rawLabel, el) {
    var id = 'ai-sec-' + _callId + '-' + _tocHeadings.length;
    el.id = id;
    // Strip markdown bold (**) for the TOC label
    var label = rawLabel.replace(/\*\*/g, '').trim();
    _tocHeadings.push({ label: label, id: id });
    return id;
  }

  // LLMs often emit inline LaTeX for arrows/symbols ($\rightarrow$, $\to$, ...)
  // even though this panel is plain text/markdown — shown raw it looks like
  // "glucose-6-phosphate $\rightarrow$ pyruvic acid". Convert the common
  // ones to Unicode, and unwrap any remaining simple $\cmd$ to its glyph.
  var _LATEX_SYMBOLS = {
    rightarrow: '→', to: '→', longrightarrow: '→', leftarrow: '←',
    leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐',
    Leftrightarrow: '⇔', uparrow: '↑', downarrow: '↓',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ',
    kappa: 'κ', mu: 'μ', gt: '>', lt: '<', geq: '≥', leq: '≤',
    pm: '±', times: '×', approx: '≈', neq: '≠', infty: '∞'
  };
  text = String(text).replace(/\$\s*\\([A-Za-z]+)\s*\$/g, function(whole, cmd) {
    return Object.prototype.hasOwnProperty.call(_LATEX_SYMBOLS, cmd) ? _LATEX_SYMBOLS[cmd] : whole;
  });

  var lines = text.split('\n');
  var i = 0;
  var prevWasBlank = true; // treat start-of-text as "after a blank line"

  // Returns true when a plain-text line should be auto-promoted to a section
  // title.  Triggered only on the first non-empty line after a blank line (or
  // the very start of the reply).  Heuristics that disqualify a line:
  //   • ends with sentence-ending punctuation (it's a sentence, not a heading)
  //   • contains "PMID" or "[" (citation or markdown link — already content)
  //   • longer than 100 chars (too long to be a title)
  //   • starts with an explicit markdown prefix (handled separately above)
  function _isAutoTitle(line) {
    var t = line.trim();
    if (!t || t.length > 100) return false;
    if (/[.?!,;:]$/.test(t)) return false;
    if (/PMID|\[/.test(t)) return false;
    return true;
  }

  while (i < lines.length) {
    var line = lines[i];
    var trimmed = line.trim();

    if (/^#{3,6}\s+/.test(line)) {
      // ### through ###### — deeper levels render like ### rather than
      // falling through to plain text with literal "####" showing.
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:13px;color:#8ab4e8;margin-top:12px;margin-bottom:4px;border-bottom:1px solid #2a3a5a;padding-bottom:3px';
      var _raw = line.replace(/^#{3,6}\s+/, '');
      _registerHeading(_raw, h);
      renderInlineMarkdown(_raw, h);
      container.appendChild(h);
      prevWasBlank = false;
    } else if (/^##\s+/.test(line)) {
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:14px;color:#a0c4ff;margin-top:14px;margin-bottom:5px';
      var _raw = line.replace(/^##\s+/, '');
      _registerHeading(_raw, h);
      renderInlineMarkdown(_raw, h);
      container.appendChild(h);
      prevWasBlank = false;
    } else if (/^#\s+/.test(line)) {
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:15px;color:#b8d4ff;margin-top:16px;margin-bottom:6px';
      var _raw = line.replace(/^#\s+/, '');
      _registerHeading(_raw, h);
      renderInlineMarkdown(_raw, h);
      container.appendChild(h);
      prevWasBlank = false;
    } else if (/^[-*]\s+/.test(line)) {
      var li = document.createElement('div');
      li.style.cssText = 'padding-left:16px;margin:2px 0';
      var bullet = document.createTextNode('• ');
      li.appendChild(bullet);
      renderInlineMarkdown(line.replace(/^[-*]\s+/, ''), li);
      container.appendChild(li);
      prevWasBlank = false;
    } else if (trimmed === '') {
      // Blank line → small spacer
      var spacer = document.createElement('div');
      spacer.style.height = '6px';
      container.appendChild(spacer);
      prevWasBlank = true;
    } else if (prevWasBlank && _isAutoTitle(trimmed)) {
      // Plain-text title: first non-empty line after a blank (or start),
      // styled the same as ### but with a slightly different accent colour
      // to distinguish LLM-generated section titles from markdown headings.
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:13px;color:#c8a4f0;margin-top:14px;margin-bottom:4px;border-bottom:1px solid #3a2a5a;padding-bottom:3px';
      _registerHeading(trimmed, h);
      renderInlineMarkdown(trimmed, h);
      container.appendChild(h);
      prevWasBlank = false;
    } else {
      var p = document.createElement('div');
      p.style.marginBottom = '2px';
      renderInlineMarkdown(line, p);
      container.appendChild(p);
      prevWasBlank = false;
    }
    i++;
  }

  // ── Table of contents ────────────────────────────────────────────────────────
  // Only shown when there are at least 2 sections — a single-section reply
  // doesn't benefit from a TOC.
  if (_tocHeadings.length >= 2) {
    var toc = document.createElement('div');
    toc.style.cssText = 'background:#141828;border:1px solid #2a3050;border-radius:6px;padding:8px 12px;margin-bottom:10px;font-size:12px';

    var tocTitle = document.createElement('div');
    tocTitle.style.cssText = 'font-weight:600;color:#7a8099;margin-bottom:5px;font-size:11px;letter-spacing:0.05em;text-transform:uppercase';
    tocTitle.textContent = 'Contents';
    toc.appendChild(tocTitle);

    _tocHeadings.forEach(function(entry, idx) {
      var row = document.createElement('div');
      row.style.cssText = 'padding:1px 0';
      var a = document.createElement('a');
      a.href = '#' + entry.id;
      a.textContent = (idx + 1) + '.  ' + entry.label;
      a.style.cssText = 'color:#6ab4ff;text-decoration:none;cursor:pointer';
      a.onmouseover = function() { a.style.textDecoration = 'underline'; };
      a.onmouseout  = function() { a.style.textDecoration = 'none'; };
      a.onclick = function(e) {
        e.preventDefault();
        var target = document.getElementById(entry.id);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      row.appendChild(a);
      toc.appendChild(row);
    });

    // Prepend TOC before all other content in this container
    container.insertBefore(toc, container.firstChild);
  }
}

function agentLoadCypherToBar() {
  if (!_agentLastCypher) return;
  _agentLastCypher = formatCypher(_agentLastCypher);
  // The Cypher editor (query bar) is hidden until the user opens it — open it, otherwise the text is
  // copied into an editor nobody can see and the click appears to do nothing.
  var bar = document.getElementById('query-bar');
  if (bar && bar.style.display === 'none') bar.style.display = '';
  // Try plain textarea first, then CodeMirror
  var input = document.getElementById('cypher-input') || document.querySelector('textarea[placeholder*="Cypher"]');
  if (input) {
    input.value = _agentLastCypher;
    if (typeof cypherAutoResize === 'function') cypherAutoResize(input);   // grow to the text (the editor starts one row high)
    input.dispatchEvent(new Event('input'));
    setTimeout(function() { input.focus(); }, 50);
  }
  if (window.cypherEditor && window.cypherEditor.setValue) window.cypherEditor.setValue(_agentLastCypher);
}

function agentClearChat() {
  _agentChatHistory = [];
  _agentLastCypher  = null;
  var bar = document.getElementById('agent-cypher-bar');
  if (bar) bar.style.display = 'none';
  var container = document.getElementById('agent-chat-messages');
  var _welcome = _agentCurrentMode === 'buildgraph' ? 'Describe a pathway in text (one step per sentence, source first, for example "Hyperglycemia increases glucose. Glucose activates OGT.") and press Send. The entities are looked up in the database and the pathway is shown as a graph.' : 'Ask anything about your graph &mdash; I can translate natural language to Cypher, run queries, and chain multi-step workflows.';
  if (container) container.innerHTML = '<div style="text-align:center;color:#5a6080;font-size:12px;padding:20px 0">' + _welcome + '</div>';
}

// ── Agent mode switching ─────────────────────────────────────────────────────
function switchAgentMode(mode) {
  var validModes = { 'text2cypher': 1, 'summarize': 1, 'llm': 1, 'buildgraph': 1 };
  if (!mode || !validModes[mode]) {
    console.log('[switchAgentMode] Invalid mode:', mode);
    return;
  }

  console.log('[switchAgentMode] Switching to mode:', mode);
  var _prevMode = _agentCurrentMode;
  _agentCurrentMode = mode;
  // Only clear chat when the mode actually changes — not when the panel is merely
  // closed and reopened in the same mode.  The user must press "Clear chat" to
  // wipe the history explicitly.
  // Each mode keeps its own conversation: the current chat is stashed when
  // leaving a mode and restored when coming back to it.
  if (_prevMode !== mode) {
    window._agentModeChats = window._agentModeChats || {};
    var _box = document.getElementById('agent-chat-messages');
    var _bar = document.getElementById('agent-cypher-bar');
    if (_prevMode) {
      window._agentModeChats[_prevMode] = {
        history: _agentChatHistory,
        cypher: _agentLastCypher,
        html: _box ? _box.innerHTML : '',
        scroll: _box ? _box.scrollTop : 0,
        barShown: !!(_bar && _bar.style.display !== 'none')
      };
    }
    var _saved = window._agentModeChats[mode];
    if (_saved) {
      _agentChatHistory = _saved.history;
      _agentLastCypher  = _saved.cypher;
      if (_box) { _box.innerHTML = _saved.html; _box.scrollTop = _saved.scroll; }
      if (_bar) _bar.style.display = _saved.barShown ? '' : 'none';
    } else {
      agentClearChat();
    }
  }

  // Update tab highlighting
  var tabs = document.querySelectorAll('.agent-mode-tab');
  tabs.forEach(function(tab) {
    tab.classList.toggle('active', tab.getAttribute('data-mode') === mode);
  });

  // Update panel title
  var title = document.getElementById('agent-panel-title');
  if (title) {
    title.textContent = mode === 'summarize' ? '🤖 Summarize'
                      : mode === 'llm'       ? '🤖 LLM'
                      : mode === 'buildgraph' ? '🕸 Text2graph'
                      :                        '🤖 Text2Cypher';
  }

  // Update message placeholder
  var input = document.getElementById('agent-input');
  if (input) {
    input.placeholder = mode === 'summarize'
      ? 'Ask a question about the current graph and its references…'
      : mode === 'buildgraph'
      ? 'Paste or type a pathway description (for example "A increases B. B activates C.") and press Send (finds the entities with Medscan and builds the graph) or Find entities (shows the markup first)…'
      : mode === 'llm'
      ? 'Ask anything — general biology, mechanisms, drugs, diseases… Put a DOI or PMID in the message to have that article downloaded and reviewed.'
      : 'Ask anything about your graph…';
  }

  // "Find entities" (Medscan markup of the pathway text) belongs to the Build graph chat
  var findBtn = document.getElementById('agent-find-entities-btn');
  if (findBtn) findBtn.style.display = mode === 'buildgraph' ? '' : 'none';

  // Show summarize-only action buttons only in summarize mode
  var summarizeBar = document.getElementById('agent-summarize-actions');
  if (summarizeBar) summarizeBar.style.display = mode === 'summarize' ? '' : 'none';
}

// Returns true when a Summarize reply appears to contain no useful pathway info,
// which is the cue to suggest the LLM tab for general-knowledge follow-ups.
function _replyLacksInfo(reply) {
  if (!reply) return false;
  var lower = reply.toLowerCase();
  // Sentinel phrases the summarize agent uses when it has no supporting sentences
  var sentinels = [
    'no information available',
    'no relevant information',
    'no supporting sentences',
    'no supporting evidence',
    'not mentioned in',
    'not found in the',
    'no data available',
    'cannot find information',
    'unable to find',
    'no pathway information',
  ];
  return sentinels.some(function(s) { return lower.indexOf(s) !== -1; });
}

// ── Summarize mode actions ───────────────────────────────────────────────────

function agentSummarizeAll() {
  _ensureSummarizeMode();
  var input = document.getElementById('agent-input');
  input.value = 'Summarize all relations in the current graph using the supporting sentences and provide a comprehensive overview of the biological pathway.';
  agentSend();
}

function agentSummarizeSelected() {
  // Get selected nodes/edges from Cytoscape
  if (!cy || typeof cy.nodes !== 'function') {
    console.log('[agentSummarizeSelected] No Cytoscape instance');
    return;
  }

  var selectedElements = cy.$(":selected");
  if (!selectedElements || selectedElements.length === 0) {
    alert('Please select nodes or edges to summarize');
    return;
  }

  var selectedEdgeEls = selectedElements.edges();
  var selectedEdges = selectedEdgeEls.length;
  var selectedNodes = selectedElements.nodes().length;

  // Count supporting references from RelationNumberOfReferences on each selected edge
  var selectedTotalRefs = 0;
  selectedEdgeEls.forEach(function(cyEdge) {
    var edgeId = String(cyEdge.data('id'));
    var gde = (graphData && graphData.edges || []).find(function(e) { return String(e.id) === edgeId; }) || {};
    var n = (gde.properties || {}).RelationNumberOfReferences;
    if (n) selectedTotalRefs += Number(n);
  });

  _ensureSummarizeMode();
  var input = document.getElementById('agent-input');
  var refPart = selectedTotalRefs > 0 ? ' supported by ' + selectedTotalRefs + ' references' : '';
  input.value = 'Summarize the ' + selectedEdges + ' selected relation(s)' + refPart + ' and ' + selectedNodes + ' selected node(s) using their supporting sentences and references.';
  agentSend();
}

// ── Right-click on a relation: "Summarize evidence" / "Summarize 10 recent articles" ─────────────────────────────
// "Summarize evidence": only this relation is selected and the Summarize agent gets the same prompt as the "Summarize All" button
// true when at least one reference of the relation has a supporting sentence (msrc); also true when that cannot be found out
async function _agentEdgeHasMsrc(cyEdge) {
  var relId = cyEdge.data('relId'), relIds = cyEdge.data('relIds') || (relId ? [relId] : []);
  var rows = (relId && typeof refsCache !== 'undefined' && refsCache[relId]) || null;
  if (!rows || !rows.length) {
    try { if (relIds.length) rows = await api('/api/references', { relationIds: relIds, sources: window._activeSourceFilter || undefined }); } catch (err) { return true; }
  }
  if (!rows || !rows.length) {
    var raw = (graphData && graphData.edges || []).find(function(ge) { return String(ge.id) === String(cyEdge.id()); });
    rows = raw && raw.properties && Array.isArray(raw.properties.references) ? raw.properties.references : [];
  }
  return (rows || []).some(function(r) { return String(r.msrc || r.sentence || '').trim() !== ''; });
}

async function summarizeEvidenceFromContext() {
  hideContextMenu();
  if (!contextTarget || contextTarget.type !== 'edge' || !cy) return;
  var e = cy.getElementById(contextTarget.id);
  if (!e || !e.length) return;
  // no supporting sentences: nothing for the LLM to analyse, so nothing is sent to it
  if (!(await _agentEdgeHasMsrc(e))) {
    if (_agentCurrentMode !== 'summarize') switchAgentMode('summarize');
    if (!_agentPanelOpen) toggleAgenticPanel();
    _agentAppendMessage('assistant', 'There is nothing to analyze for the LLM in this relation: none of its references has a supporting sentence (msrc is empty). '
      + 'Use "Summarize 10 recent articles" on the relation to read the literature instead.');
    return;
  }
  cy.elements().unselect();
  e.select();
  if (typeof updateSelectionInfo === 'function') updateSelectionInfo();
  agentSummarizeAll();
}

// names of a canvas node: its label first, then its aliases from the graph data
async function _agentNodeNames(cyNode) {
  var names = [];
  var lab = cyNode.data('label') || cyNode.data('Name') || '';
  if (lab) names.push(String(lab));
  var gn = (graphData && graphData.nodes || []).find(function(n) { return String(n.id) === String(cyNode.id()); });
  var al = gn && gn.properties ? (gn.properties.Alias || gn.properties.alias) : null;
  if (al) (Array.isArray(al) ? al : String(al).split(';')).forEach(function(x) {
    x = String(x).trim();
    if (x && names.indexOf(x) < 0 && names.length < 60) names.push(x);
  });
  // synonyms of the entity from the database (nodes of evidence graphs carry only a name): the articles often use another name, e.g. TDP-43 for TARDBP
  var urn = cyNode.data('URN') || cyNode.data('urn');
  if (urn) {
    try {
      var pr = await api('/api/nodes/load-properties', { urns: [String(urn)], properties: ['Alias'] });
      var av = pr && pr.byUrn && pr.byUrn[String(urn)] ? pr.byUrn[String(urn)].Alias : '';
      String(av || '').split(/\s*\|\s*|;/).forEach(function(x) {
        x = x.trim();
        if (x.length >= 3 && names.length < 60 && names.map(function(m) { return m.toLowerCase(); }).indexOf(x.toLowerCase()) < 0) names.push(x);
      });
    } catch (e) { /* the name alone is used */ }
  }
  return names;
}

// "Summarize 10 recent articles": the agent service finds the 10 most recent articles that mention both entities
// (Europe PMC) and the LLM writes a bullet-point synopsis of their findings
// PMIDs / DOIs of the references that support the relation: the articles it came from
async function _agentEdgeRefs(cyEdge) {
  var relId = cyEdge.data('relId'), relIds = cyEdge.data('relIds') || (relId ? [relId] : []);
  // The references come from Postgres: there every reference has its own single Source and its sentence (msrc). The cache of the browser may hold the references
  // that are stored with the relation in Neo4j, which have neither, so it is only the fallback.
  var rows = null;
  try { if (relIds.length) rows = await api('/api/references', { relationIds: relIds, sources: window._activeSourceFilter || undefined }); } catch (e) { rows = null; }
  if (!rows || !rows.length) rows = (relId && typeof refsCache !== 'undefined' && refsCache[relId]) || null;
  if (!rows || !rows.length) {
    var raw = (graphData && graphData.edges || []).find(function(ge) { return ge.id === cyEdge.id(); });
    rows = raw && raw.properties && Array.isArray(raw.properties.references) ? raw.properties.references : [];
  }
  // ClinVar relations carry placeholder references: the same general articles (ClinVar archive, Sherloc, ACMG-AMP ...) are attached to every variant. They are
  // recognised by their PMIDs and are not sent. ClinVar references with any other PMID are real citations of the variant and go to the analysis as usual.
  var PLACEHOLDER_PMIDS = { '26582918': 1, '28492532': 1, '25326637': 1, '25741868': 1 };
  rows = (rows || []).filter(function(r) {
    return !(/clinvar|dbsnp/i.test(String(r.source || '')) && PLACEHOLDER_PMIDS[String(r.pmid || r.PMID || '').trim()]);
  });
  // newest first (publication year, then the higher PMID): the agent service looks up only the first references and takes the most recent ones of them
  var yr = function(r) { var y = parseInt(r.pubyear != null ? r.pubyear : (r.pubYear != null ? r.pubYear : r.year), 10); return isNaN(y) ? 0 : y; };
  var pm = function(r) { var p = parseInt(r.pmid || r.PMID, 10); return isNaN(p) ? 0 : p; };
  rows = (rows || []).slice().sort(function(a, b) { return (yr(b) - yr(a)) || (pm(b) - pm(a)); });
  var seen = {}, out = [];
  rows.forEach(function(r) {
    var pmid = String(r.pmid || r.PMID || '').trim(), doi = String(r.doi || r.DOI || '').trim();
    var k = pmid || doi;
    if (!k) return;
    var rsrc = String(r.source || '').trim();                       // the reference's own Source in Postgres (one value)
    // only the sentences of Medscan and Curated references are of use: the ClinVar and dbSNP ones are the same boilerplate for every variant
    var sentOK = !/^\s*(Record from (ClinVar|dbSNP)\b|ClinVar: public archive of interpretations)/i.test(String(r.msrc || ''));        // the three default ClinVar sentences are the same for every variant
    var sent = (sentOK && out.length < 120 && (/medscan|curated/i.test(rsrc) && !/clinvar|dbsnp/i.test(rsrc))) ? String(r.msrc || '').trim().slice(0, 1500) : '';       // only the newest 120 references travel with their sentence          // the sentence of the reference in the database (NLP markup; the agent service removes it)
    var isLlm = /^llm summary$/i.test(rsrc);                          // made earlier with "Create reference"
    if (seen[k]) {                                                    // another reference to the same article: its sentence too (at most 3)
      if (sent && seen[k].msrc.length < 3 && seen[k].msrc.indexOf(sent) < 0) seen[k].msrc.push(sent);
      if (isLlm) seen[k].llm = true;
      return;
    }
    seen[k] = { pmid: pmid, doi: doi, msrc: sent ? [sent] : [] };
    if (isLlm) seen[k].llm = true;
    out.push(seen[k]);
  });
  return out;
}

// A ClinVar relation of a GeneticVariant: the variant is searched for by its own name and by the names and aliases of the protein it changes
// (GeneticChange), which the articles use far more often than an rsID or an HGVS string.
function _isClinVarRelation(cyEdge) {
  var raw = (graphData && graphData.edges || []).find(function(ge) { return String(ge.id) === String(cyEdge.id()); });
  var src = (raw && raw.properties && (raw.properties.Source != null ? raw.properties.Source : raw.properties.source)) || cyEdge.data('Source') || '';
  return /clinvar/i.test(Array.isArray(src) ? src.join(';') : String(src));
}
// the protein names of a GeneticVariant (kept apart from its own names): they are searched only together with a variant word (mutation, ...)
async function _variantExtraNames(cyNode) {
  if (String(cyNode.data('NodeType') || '') !== 'GeneticVariant') return [];
  var extra = [];
  var urn = cyNode.data('URN') || cyNode.data('urn');
  if (urn) {
    try {
      var r = await api('/api/literature/variant-terms', { urns: [String(urn)] });
      var e = r && r.byUrn && r.byUrn[String(urn)];
      if (e && Array.isArray(e.names)) extra = e.names.slice();
    } catch (err) { /* the variant's own names are used */ }
  }
  var m = /\(([A-Za-z0-9-]{2,15})\):/.exec(String(cyNode.data('label') || ''));      // NM_015599.3(PGM3):c.1624T>G -> PGM3
  if (m) extra.unshift(m[1]);
  var seen = {}, out = [];
  extra.forEach(function(x) {
    x = String(x).trim();
    if (x && !seen[x.toLowerCase()] && out.length < 30) { seen[x.toLowerCase()] = 1; out.push(x); }
  });
  return out;
}

// AlphaMissense (alphamissense.hegelab.org): a link OUT to the page of the variant's gene, scrolled to the changed residue. Nothing is fetched or copied from that site.
// The gene and residue come from an HGVS name of the variant: NM_005359.6(SMAD4):c.1597C>T (p.Leu533Phe) -> SMAD4, residue 533
function _alphaMissenseUrl(names) {
  for (var i = 0; i < (names || []).length; i++) {
    var m = /^N[MPCGR]_\d+(?:\.\d+)?\(([A-Za-z0-9-]{2,15})\):c\.\S+\s*\(p\.\(?[A-Z][a-z]{2}(\d{1,5})[A-Z][a-z]{2}\)?\)/.exec(String(names[i] || '').trim());
    if (m) return 'https://alphamissense.hegelab.org/hotspot?uid=' + encodeURIComponent(m[1]) + '&resi=' + m[2];
  }
  return '';
}
async function openAlphaMissenseFromContext() {
  hideContextMenu();
  if (!contextTarget || !cy) return;
  var v = null;
  if (contextTarget.type === 'node') v = cy.getElementById(contextTarget.id);
  else {
    var e = cy.getElementById(contextTarget.id);
    if (e && e.length) v = String(e.source().data('NodeType') || '') === 'GeneticVariant' ? e.source() : e.target();
  }
  if (!v || !v.length || String(v.data('NodeType') || '') !== 'GeneticVariant') return;
  var url = _alphaMissenseUrl(await _agentNodeNames(v));
  if (!url) { showAlignHint('No HGVS name with a protein change (such as NM_005359.6(SMAD4):c.1597C>T (p.Leu533Phe)) was found for this variant.'); return; }
  window.open(url, '_blank', 'noopener,noreferrer');
}

// " (TP53)": the gene symbol of a variant, to make sense of its references - the first of the variant's extra names that is a gene symbol (one word, letters and digits)
function _geneOfVariant(extra) {
  var g = (extra || []).filter(function(x) { return /^[A-Za-z][A-Za-z0-9-]{1,11}$/.test(String(x).trim()); })[0];
  return g ? ' (' + String(g).trim() + ')' : '';
}
// "(FunctionalAssociation, RelationID: 498111998800241132, -4955356901835922558)": the relation type, the effect and the RelationID(s) of the edge
function _relTitleSuffix(relType, effect, cyEdge) {
  var ids = cyEdge.data('relIds') || (cyEdge.data('relId') ? [cyEdge.data('relId')] : []);
  ids = ids.map(function(x) { return String(x).trim(); }).filter(function(x) { return /^-?\d+$/.test(x); });
  var parts = [];
  if (relType) parts.push(relType);
  if (effect) parts.push(effect);
  if (ids.length) parts.push('RelationID: ' + ids.join(', '));
  return parts.length ? ' (' + parts.join(', ') + ')' : '';
}

function summarizeRecentArticlesFromContext() { return _summarizeRelationLiterature('articles'); }
async function _summarizeRelationLiterature(kind) {
  hideContextMenu();
  if (!contextTarget || contextTarget.type !== 'edge' || !cy) return;
  var e = cy.getElementById(contextTarget.id);
  if (!e || !e.length) return;
  var s = e.source(), t = e.target();
  var sn = await _agentNodeNames(s), tn = await _agentNodeNames(t);
  var sx = [], tx = [];
  if (sn.length && tn.length && _isClinVarRelation(e)) { sx = await _variantExtraNames(s); tx = await _variantExtraNames(t); }
  if (!sn.length || !tn.length) { showAlignHint('The relation has no entity names to search for.'); return; }
  if (_agentCurrentMode !== 'llm') switchAgentMode('llm');
  if (!_agentPanelOpen) toggleAgenticPanel();
  var relType = e.data('relType') || '', effect = e.data('effect') || '';
  var msg = (kind === 'methods' ? 'Summarize the methods of the 10 most recent full-text articles about ' : 'Summarize the 10 most recent articles about ') + sn[0] + _geneOfVariant(sx) + ' \u2192 ' + tn[0] + _geneOfVariant(tx) + _relTitleSuffix(relType, effect, e);
  _agentAppendMessage('user', msg);
  _agentChatHistory.push({ role: 'user', content: msg });
  // the relation the articles belong to: "Create reference" (text selected in the reply) adds its reference to this relation
  var sIsVar = String(s.data('NodeType') || '') === 'GeneticVariant', tIsVar = String(t.data('NodeType') || '') === 'GeneticVariant';
  var _rel = { edgeId: e.id(), srcId: s.id(), tgtId: t.id(), srcUrn: String(s.data('URN') || ''), tgtUrn: String(t.data('URN') || ''), relType: relType, variant: tIsVar && !sIsVar ? tn.slice(0, 30) : (sIsVar ? sn.slice(0, 30) : []), disease: tIsVar && !sIsVar ? sn.slice(0, 6) : tn.slice(0, 6) };
  _rel.key = 'r' + (++_agentRelSeq);
  _agentRelations[_rel.key] = _rel;                        // each reply is tagged with its own relation (below): Create reference uses the relation of the reply the selected link is in
  _agentLastRelation = _rel;
  var sendBtn = document.getElementById('agent-send-btn'), thinking = document.getElementById('agent-thinking-indicator');
  if (sendBtn) sendBtn.disabled = true;
  if (thinking) thinking.style.display = 'inline';
  try {
    var refs = await _agentEdgeRefs(e);
    var r = await api(kind === 'methods' ? '/api/agent/relation-methods' : '/api/agent/relation-articles', { source: sn, target: tn, source_extra: sx, target_extra: tx, clinvar: _isClinVarRelation(e), reltype: relType, effect: effect, count: 10, refs: refs, llm: {} });
    var reply = r.reply || '(no reply)';
    _agentChatHistory.push({ role: 'assistant', content: reply });
    _agentLinkTerms = _agentLinkTermsOf(sn, s.id(), s.data('URN')).concat(_agentLinkTermsOf(tn, t.id(), t.data('URN')));
    try { _agentAppendMessage('assistant', reply); } finally { _agentLinkTerms = []; }
    var _box = document.getElementById('agent-chat-messages');
    if (_box && _box.lastElementChild) _box.lastElementChild.setAttribute('data-rel-key', _rel.key);
  } catch (err) {
    _agentAppendMessage('assistant', 'Could not summarize the ' + (kind === 'methods' ? 'methods' : 'articles') + ': ' + (err.message || err));
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    if (thinking) thinking.style.display = 'none';
  }
}

// "Summarize methods": Materials & Methods sections of the 10 most recent open-access full-text articles about the relation
function summarizeMethodsFromContext() {
  return _summarizeRelationLiterature('methods');
}

// Enable/disable the "Summarize selected" button based on current Cytoscape selection.
function _updateSummarizeSelectedBtn() {
  var btn = document.getElementById('agent-summarize-selected-btn');
  if (!btn) return;
  var hasSelection = cy && typeof cy.$ === 'function' && cy.$(":selected").length > 0;
  btn.disabled = !hasSelection;
  if (hasSelection) {
    btn.style.borderColor = '#4f8ef7';
    btn.style.color = '#4f8ef7';
    btn.style.cursor = 'pointer';
  } else {
    btn.style.borderColor = '#3a3f55';
    btn.style.color = '#3a3f55';
    btn.style.cursor = 'not-allowed';
  }
}

// Switch to summarize mode and open the panel if it isn't already open.
function _ensureSummarizeMode() {
  if (_agentCurrentMode !== 'summarize') {
    switchAgentMode('summarize');
  }
  if (!_agentPanelOpen) {
    toggleAgenticPanel();
  }
}

// ── Graph building for agent ─────────────────────────────────────────────────

// Collect all unique integer relation IDs from an array of built edges.
function _extractRelationIds(edges) {
  var seen = {};
  var ids = [];
  (edges || []).forEach(function(e) {
    var candidates = [];
    if (e.relationId != null && e.relationId !== '') candidates.push(e.relationId);
    if (Array.isArray(e.relationIds)) e.relationIds.forEach(function(r) { candidates.push(r); });
    candidates.forEach(function(r) {
      var n = parseInt(String(r), 10);
      if (!isNaN(n) && !seen[n]) { seen[n] = true; ids.push(n); }
    });
  });
  console.log('[_extractRelationIds] Extracted IDs from', edges.length, 'edges:', ids);
  return ids;
}

function _buildCurrentGraphFromCy() {
  // Extract current Cytoscape data and merge with graphData references.
  // Field names must match what summarize_agent.py expects:
  //   Nodes: urn, aliases, label, type
  //   Edges: source/target (names), sourceURN/targetURN, sourceType/targetType,
  //          sourceNodeId/targetNodeId, type, effect, mechanism,
  //          relationId, relationIds, references (array)
  //   Graph/pathway name: tabName / graphName — summarize_agent.py's
  //     get_graph_names() reads these (among a few other synonyms) to seed
  //     anatomy/context lookups from the graph's title (e.g. "lung cancer"
  //     tab name -> "lung" anatomy token). The only app-side value that's
  //     actually kept up to date today is the active tab's name (tabs[]),
  //     so that's what we send.
  console.log('[_buildCurrentGraphFromCy] Starting graph build...');
  var currentTabName = (Array.isArray(tabs) && tabs[activeTabIdx] && tabs[activeTabIdx].name) || '';
  if (!cy || typeof cy.nodes !== 'function') {
    console.log('[_buildCurrentGraphFromCy] No Cytoscape instance, returning empty graph');
    return { nodes: [], edges: [], tabName: currentTabName, graphName: currentTabName };
  }

  // Index graphData nodes by id for fast URN / alias lookup
  var gdNodeById = {};
  if (graphData && Array.isArray(graphData.nodes)) {
    graphData.nodes.forEach(function(n) { if (n.id != null) gdNodeById[String(n.id)] = n; });
    console.log('[_buildCurrentGraphFromCy] Indexed', graphData.nodes.length, 'nodes from graphData');
  }

  // Index graphData edges by id for fast reference lookup
  var gdEdgeById = {};
  if (graphData && Array.isArray(graphData.edges)) {
    graphData.edges.forEach(function(e) { if (e.id != null) gdEdgeById[String(e.id)] = e; });
    console.log('[_buildCurrentGraphFromCy] Indexed', graphData.edges.length, 'edges from graphData');
  }

  // Build nodes array — also track which ones are currently selected on the
  // canvas (cyNode.selected()) so the backend can scope its summary to just
  // the user's selection instead of always summarizing the whole graph.
  var nodes = [];
  var selectedNodes = [];
  cy.nodes().forEach(function(cyNode) {
    var d = cyNode.data();
    // Cytoscape node data has all n.properties spread in (see _buildCyNodeData)
    // so URN, Alias, Name etc. are directly on `d`.
    var urn = d.URN || d.urn || '';
    var gdn = gdNodeById[String(d.id)] || {};
    var gdProps = (gdn.properties) || {};
    var nodeObj = {
      id:      d.id,
      urn:     urn,
      label:   d.label || d.Name || d.id,
      type:    d.nodeType || d.NodeType || '',
      aliases: d.Alias ? (Array.isArray(d.Alias) ? d.Alias : String(d.Alias).split(',')) : (gdProps.Alias ? String(gdProps.Alias).split(',') : [])
    };
    nodes.push(nodeObj);
    // Push the SAME object (not a clone) so later in-place edits (e.g. the
    // reference merge below) are automatically reflected in both arrays.
    if (cyNode.selected()) selectedNodes.push(nodeObj);
  });
  console.log('[_buildCurrentGraphFromCy] Built', nodes.length, 'nodes,', selectedNodes.length, 'selected');

  // Build edges array — same "selected" tracking as nodes above.
  var edges = [];
  var selectedEdges = [];
  cy.edges().forEach(function(cyEdge) {
    var d = cyEdge.data();
    // Cytoscape edge data fields come from _buildCyEdgeData:
    //   relId (string), relIds (array|null), relType, effect, mechanism
    //   source/target are Cytoscape node IDs — we need names from those nodes
    var srcNode = cy.getElementById(d.source);
    var tgtNode = cy.getElementById(d.target);
    var srcData = srcNode.length ? srcNode.data() : {};
    var tgtData = tgtNode.length ? tgtNode.data() : {};

    // Get raw graphData edge for properties.references and full property access
    var gde = gdEdgeById[String(d.id)] || {};
    var gdeProps = gde.properties || {};

    // Build relation IDs — Python expects camelCase: relationId / relationIds
    var relId = d.relId || (gdeProps.RelationID != null ? String(gdeProps.RelationID) : null);
    var relIds = d.relIds || (Array.isArray(gdeProps.RelationIDs) ? gdeProps.RelationIDs : null);

    // References: only present for RNEF/file-loaded edges (properties.references)
    var refs = (gdeProps.references && Array.isArray(gdeProps.references)) ? gdeProps.references : [];

    var edgeObj = {
      id:           d.id,
      source:       srcData.Name || srcData.label || d.source,
      target:       tgtData.Name || tgtData.label || d.target,
      sourceURN:    srcData.URN  || srcData.urn  || '',
      targetURN:    tgtData.URN  || tgtData.urn  || '',
      sourceType:   srcData.nodeType || srcData.NodeType || '',
      targetType:   tgtData.nodeType || tgtData.NodeType || '',
      sourceNodeId: d.source,
      targetNodeId: d.target,
      type:         d.relType || gde.type || '',
      effect:       d.effect  || gdeProps.Effect || gdeProps.effect || '',
      mechanism:    d.mechanism || gdeProps.Mechanism || gdeProps.mechanism || '',
      relationId:          relId,
      relationIds:         relIds,
      references:          refs,
      numberOfReferences:  gdeProps.RelationNumberOfReferences != null ? Number(gdeProps.RelationNumberOfReferences) : 0
    };
    edges.push(edgeObj);
    // Same object reference (not a clone) so the reference-merge step below
    // updates this entry too, everywhere it appears.
    if (cyEdge.selected()) selectedEdges.push(edgeObj);
  });
  console.log('[_buildCurrentGraphFromCy] Built', edges.length, 'edges,', selectedEdges.length, 'selected');
  if (edges.length > 0) {
    console.log('[_buildCurrentGraphFromCy] First edge details:', edges[0]);
  }

  // Merge pathway-level properties (Description, Notes, Organ, Tissue, etc.)
  // from the currently open RNEF pathway so Python's init_resnet_graph() /
  // graph2analyze() can populate PSPathway props and prompt_introduction()
  // can include them in the LLM prompt.
  // currentPathwayProperties is a let variable in app.js (same global scope).
  var pathwayMeta = {};
  if (typeof currentPathwayProperties !== 'undefined' && currentPathwayProperties &&
      typeof currentPathwayProperties === 'object') {
    Object.keys(currentPathwayProperties).forEach(function(k) {
      var v = currentPathwayProperties[k];
      if (v != null && v !== '' && typeof v === 'string') {
        pathwayMeta[k] = v;
      }
    });
  }

  return Object.assign({
    nodes: nodes, edges: edges, selectedNodes: selectedNodes, selectedEdges: selectedEdges,
    tabName: currentTabName, graphName: currentTabName
  }, pathwayMeta);
}

// ── Library browser ───────────────────────────────────────────────────────────
function openAgentLibrary() {
  document.getElementById('agent-library-modal').style.display = 'flex';
  agentLibraryRefresh();
}
function closeAgentLibrary() {
  document.getElementById('agent-library-modal').style.display = 'none';
}

async function agentLibraryRefresh() {
  var list = document.getElementById('agent-library-list');
  list.innerHTML = '<div style="color:#5a6080;font-size:12px;text-align:center;padding:20px">Loading...</div>';
  try {
    var data = await api('/api/agent/library', null, 'GET');
    _agentLibraryFiles = data.files || [];
    _renderLibraryList(_agentLibraryFiles);
  } catch(e) {
    list.innerHTML = '<div style="color:#ff6b6b;font-size:12px;padding:10px">Failed to load library: ' + escHtml(String(e && e.message)) + '</div>';
  }
}

function agentLibraryFilter(q) {
  var lower = q.toLowerCase();
  _renderLibraryList(_agentLibraryFiles.filter(function(f) {
    return f.name.toLowerCase().includes(lower) || (f.description || '').toLowerCase().includes(lower);
  }));
}

function _renderLibraryList(files) {
  var list = document.getElementById('agent-library-list');
  if (!files.length) {
    list.innerHTML = '<div style="color:#5a6080;font-size:12px;text-align:center;padding:20px">No files found.</div>';
    return;
  }
  list.innerHTML = '';
  files.forEach(function(f) {
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;background:#252a40;border:1px solid #2a3050;border-radius:6px;padding:10px 12px';
    var desc = escHtml(f.description || '') + (f.steps ? ' &middot; ' + f.steps + ' step(s)' : '') + (f.created ? ' &middot; ' + f.created.slice(0,10) : '');
    row.innerHTML =
      '<div style="flex:1;min-width:0">' +
        '<div style="font-size:13px;color:#e0e0e0;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + escHtml(f.name) + '</div>' +
        '<div style="font-size:11px;color:#5a6080;margin-top:2px">' + desc + '</div>' +
      '</div>' +
      '<button onclick="agentLibraryLoad(\'' + String(f.id).replace(/[^A-Za-z0-9_.-]/g, '') + '\')" style="padding:4px 10px;background:#4f8ef7;border:none;border-radius:4px;color:#fff;font-size:11px;cursor:pointer;white-space:nowrap">Load</button>' +
      '<button onclick="agentLibraryDelete(\'' + String(f.id).replace(/[^A-Za-z0-9_.-]/g, '') + '\',this)" style="padding:4px 10px;background:transparent;border:1px solid #4a1c1c;border-radius:4px;color:#ff6b6b;font-size:11px;cursor:pointer;white-space:nowrap">Delete</button>';
    list.appendChild(row);
  });
}

async function agentLibraryLoad(fileId) {
  try {
    var data = await api('/api/agent/library/' + fileId, null, 'GET');
    if (data.llm_config) Object.assign(_agentConfig, data.llm_config);
    if (data.workflow && data.workflow.length) _agentWorkflow = data.workflow;
    var summary = 'Loaded: ' + data.name + (data.description ? '\n' + data.description : '');
    if (data.notes) summary += '\n\nNotes: ' + data.notes;
    if (data.workflow && data.workflow.length) {
      summary += '\n\nWorkflow steps:\n' + data.workflow.map(function(s, i) {
        return (i+1) + '. [' + s.type + '] ' + (s.description || s.prompt_template || '');
      }).join('\n');
    }
    _agentAppendMessage('assistant', summary);
    closeAgentLibrary();
  } catch(e) { alert('Failed to load file: ' + e.message); }
}

async function agentLibraryDelete(fileId, btn) {
  if (!confirm('Delete this library file?')) return;
  btn.disabled = true;
  try {
    await api('/api/agent/library/' + fileId, null, 'DELETE');
    agentLibraryRefresh();
  } catch(e) { alert('Delete failed: ' + e.message); btn.disabled = false; }
}

function agentLibrarySaveNew() {
  closeAgentLibrary();
  document.getElementById('asave-name').value        = '';
  document.getElementById('asave-description').value = '';
  document.getElementById('asave-notes').value       = '';
  document.getElementById('asave-error').style.display = 'none';
  document.getElementById('agent-save-modal').style.display = 'flex';
}

async function agentLibraryDoSave() {
  var name = (document.getElementById('asave-name').value || '').trim();
  if (!name) {
    document.getElementById('asave-error').textContent = 'Name is required';
    document.getElementById('asave-error').style.display = 'block';
    return;
  }
  try {
    await api('/api/agent/library', {
      name:        name,
      description: document.getElementById('asave-description').value || '',
      notes:       document.getElementById('asave-notes').value || '',
      llm_config:  _agentConfig,
      workflow:    _agentWorkflow,
    });
    closeAgentSave();
  } catch(e) {
    document.getElementById('asave-error').textContent = 'Save failed: ' + e.message;
    document.getElementById('asave-error').style.display = 'block';
  }
}

function closeAgentSave() {
  document.getElementById('agent-save-modal').style.display = 'none';
}

// ── Config dialog ─────────────────────────────────────────────────────────────
function openAgentConfig() {
  document.getElementById('acfg-temperature').value = _agentConfig.temperature;
  document.getElementById('acfg-top-p').value       = _agentConfig.top_p;
  document.getElementById('acfg-model').value       = _agentConfig.model_name || '';
  document.getElementById('acfg-json-mode').checked = !!_agentConfig.json_mode;
  _renderWorkflowSteps();
  document.getElementById('agent-config-modal').style.display = 'flex';
}
function closeAgentConfig() {
  document.getElementById('agent-config-modal').style.display = 'none';
}
function saveAgentConfig() {
  _agentConfig.temperature = parseFloat(document.getElementById('acfg-temperature').value) || 0.2;
  _agentConfig.top_p       = parseFloat(document.getElementById('acfg-top-p').value) || 0.9;
  _agentConfig.model_name  = document.getElementById('acfg-model').value.trim();  // empty = use server-side LLM settings
  _agentConfig.json_mode   = document.getElementById('acfg-json-mode').checked;
  closeAgentConfig();
}

function _renderWorkflowSteps() {
  var container = document.getElementById('acfg-workflow-steps');
  container.innerHTML = '';
  if (!_agentWorkflow.length) {
    container.innerHTML = '<div style="color:#5a6080;font-size:12px">No steps. Click &quot;+ Add step&quot; to build a multi-step workflow.</div>';
    return;
  }
  _agentWorkflow.forEach(function(step, idx) {
    var row = document.createElement('div');
    row.style.cssText = 'background:#252a40;border:1px solid #2a3050;border-radius:6px;padding:8px 10px;display:flex;gap:8px;align-items:flex-start';
    var typeOpts = ['text2cypher','llm','write_back'].map(function(t) {
      return '<option value="' + t + '"' + (step.type === t ? ' selected' : '') + '>' + t + '</option>';
    }).join('');
    row.innerHTML =
      '<div style="flex:1">' +
        '<div style="display:flex;gap:6px;margin-bottom:4px">' +
          '<select onchange="_agentUpdateStep(' + idx + ',\'type\',this.value)" style="background:#1e2235;border:1px solid #3a3f55;border-radius:4px;color:#e0e0e0;font-size:11px;padding:2px 4px">' + typeOpts + '</select>' +
          '<span style="font-size:11px;color:#5a6080">Step ' + (idx+1) + '</span>' +
        '</div>' +
        '<input type="text" value="' + escHtml(step.description || '') + '" placeholder="Description" oninput="_agentUpdateStep(' + idx + ',\'description\',this.value)" style="width:100%;background:#1e2235;border:1px solid #3a3f55;border-radius:4px;color:#e0e0e0;font-size:11px;padding:3px 6px;margin-bottom:3px;box-sizing:border-box">' +
        '<input type="text" value="' + escHtml(step.prompt_template || step.cypher_template || '') + '" placeholder="Prompt template — use {input} for user input" oninput="_agentUpdateStep(' + idx + ',\'prompt_template\',this.value)" style="width:100%;background:#1e2235;border:1px solid #3a3f55;border-radius:4px;color:#e0e0e0;font-size:11px;padding:3px 6px;box-sizing:border-box">' +
      '</div>' +
      '<button onclick="_agentRemoveStep(' + idx + ')" style="background:none;border:none;color:#ff6b6b;cursor:pointer;font-size:16px;padding:0;flex-shrink:0">x</button>';
    container.appendChild(row);
  });
}

function agentAddWorkflowStep() {
  _agentWorkflow.push({ step: _agentWorkflow.length + 1, type: 'text2cypher', description: '', prompt_template: '{input}' });
  _renderWorkflowSteps();
}
function _agentUpdateStep(idx, key, value) {
  if (_agentWorkflow[idx]) _agentWorkflow[idx][key] = value;
}
function _agentRemoveStep(idx) {
  _agentWorkflow.splice(idx, 1);
  _agentWorkflow.forEach(function(s, i) { s.step = i + 1; });
  _renderWorkflowSteps();
}

async function agentRunWorkflow() {
  if (!_agentWorkflow.length) { alert('No workflow steps defined. Open the Config dialog to add steps.'); return; }
  var input     = document.getElementById('agent-input');
  var userInput = (input.value || '').trim() || '{input}';
  input.value   = '';

  _agentAppendMessage('user', 'Running workflow (' + _agentWorkflow.length + ' step(s))...\nInput: ' + userInput);
  var sendBtn  = document.getElementById('agent-send-btn');
  var thinking = document.getElementById('agent-thinking-indicator');
  sendBtn.disabled = true;
  if (thinking) thinking.style.display = 'inline';

  try {
    var result = await api('/api/agent/workflow/execute', {
      workflow: _agentWorkflow,
      input:    userInput,
      llm:      {},
    });
    var lines = ['Workflow completed:'];
    (result.results || []).forEach(function(r) {
      lines.push('Step ' + r.step + ' [' + r.type + ']: ' + (r.status || ''));
      if (r.cypher) { lines.push('  Cypher: ' + r.cypher.slice(0, 120)); _agentLastCypher = r.cypher; }
      if (r.row_count !== undefined) lines.push('  Rows: ' + r.row_count);
      if (r.reply) lines.push('  ' + r.reply.slice(0, 300));
      if (r.error) lines.push('  Error: ' + r.error);
    });
    _agentAppendMessage('assistant', lines.join('\n'));
  } catch(e) {
    _agentAppendMessage('error', 'Workflow failed: ' + e.message);
  } finally {
    sendBtn.disabled = false;
    if (thinking) thinking.style.display = 'none';
  }
}

// ── Default model lists per provider URL ────────────────────────────────────
var _LLM_DEFAULT_MODELS = {
  'https://generativelanguage.googleapis.com/v1beta/openai/': [
    'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash-lite',
    'gemini-1.5-pro', 'gemini-1.5-flash'
  ],
  'https://api.openai.com/v1': [
    'gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo'
  ],
  'https://api.anthropic.com': [
    'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5',
    'claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022', 'claude-3-opus-20240229'
  ],
  'https://api.groq.com/openai/v1': [
    'llama-3.3-70b-versatile', 'llama-3.1-8b-instant',
    'mixtral-8x7b-32768', 'gemma2-9b-it'
  ],
  'https://api.together.xyz': [
    'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
    'mistralai/Mixtral-8x7B-Instruct-v0.1'
  ],
  'https://api.replicate.com': [
    'meta/llama-3.1-405b-instruct', 'meta/llama-3.1-70b-instruct',
    'meta/llama-3.1-8b-instruct'
  ],
  // Elsevier Cerebus / Portkey gateway — no /models endpoint; models listed manually
  'https://gw.nonprod.cerebus.tio.elsevier.systems/v1': [
    '@sandbox-shared-google/gemini-3.6-flash',
    '@sandbox-shared-google/gemini-2.5-pro',
    '@sandbox-shared-google/gemini-2.0-flash',
  ],
  'https://gw.nonprod.cerebus.tio.elsevier.systems/v1/chat/completions': [
    '@sandbox-shared-google/gemini-3.6-flash',
    '@sandbox-shared-google/gemini-2.5-pro',
    '@sandbox-shared-google/gemini-2.0-flash',
  ],
};

function _populateModelSelect(providerUrl, savedModel) {
  var modelInput = document.getElementById('llms-user-model');
  var datalist   = document.getElementById('llms-model-datalist');
  var defaults   = _LLM_DEFAULT_MODELS[providerUrl] || [];
  // Rebuild datalist suggestions
  datalist.innerHTML = '';
  var allModels = defaults.slice();
  if (savedModel && allModels.indexOf(savedModel) < 0) {
    allModels.unshift(savedModel);
  }
  allModels.forEach(function(m) {
    var opt = document.createElement('option');
    opt.value = m;
    datalist.appendChild(opt);
  });
  // Set input value: keep existing if it's still in the list, else use savedModel / first
  if (savedModel) {
    modelInput.value = savedModel;
  } else if (allModels.length && !modelInput.value) {
    modelInput.value = allModels[0];
  }
}

// ── LLM Settings modal ────────────────────────────────────────────────────────
// Every value a save stores; the Save button stays disabled after a save until one of them changes.
function _llmsSig() {
  var ids = ['llms-user-provider', 'llms-user-apikey', 'llms-user-model', 'llms-user-temperature', 'llms-user-top-p'];
  var parts = ids.map(function (id) { var e = document.getElementById(id); return e ? e.value : ''; });
  var jm = document.getElementById('llms-user-json-mode'); parts.push(jm && jm.checked ? '1' : '0');
  Array.prototype.forEach.call(document.querySelectorAll('#llms-providers-list input'), function (e) { parts.push(e.value); });
  return parts.join('');
}

// "Auth Header (optional)" box of a custom provider: name of the HTTP header that carries the API key
// (e.g. x-portkey-api-key for the Cerebus gateway). Empty = standard "Authorization: Bearer".
function _llmsAuthInputHtml(value) {
  return '<input type="text" placeholder="Auth Header (optional)" title="HTTP header that carries the API key, e.g. x-portkey-api-key. Leave empty for the standard Authorization: Bearer." value="' +
         escHtml(String(value || '')) + '" class="llms-provider-auth" style="flex:1;background:#1a1f30;border:1px solid #3a3f55;border-radius:3px;color:#e0e0e0;padding:5px 8px;font-size:12px">';
}
var _llmsKnownProviders = [];   // providers as last loaded from the server: [{name,url,auth_header}]
// Auth header of the provider whose URL is `url`. Admin edits not saved yet (rows in the dialog) win over the server list.
function _llmsAuthHeaderFor(url) {
  var found = '';
  _llmsKnownProviders.forEach(function(p) { if (p.url === url && p.auth_header) found = p.auth_header; });
  document.querySelectorAll('#llms-providers-list > div').forEach(function(row) {
    var u = row.querySelector('.llms-provider-url'), a = row.querySelector('.llms-provider-auth');
    if (u && a && u.value.trim() === url) found = a.value.trim();
  });
  return found;
}

async function openLLMSettings() {
  _saveGuardReset('llm', 'llms-save-btn');
  _saveGuardWatch('llm-settings-modal', 'llm', 'llms-save-btn', _llmsSig);
  document.getElementById('llm-settings-error').style.display   = 'none';
  document.getElementById('llm-settings-success').style.display = 'none';
  try {
    var userData = await api('/api/settings/my-llm', null, 'GET');

    // Check if user is admin by checking their role (not by trying to call admin endpoint)
    var currentUser = window._currentUser || {};
    var isAdmin = currentUser.role === 'admin';
    
    // Load provider list and admin settings
    var data = {};
    try {
      data = await api('/api/settings/llm', null, 'GET');
    } catch(err) {
      console.error('[LLM] Failed to load provider settings:', err);
      data = { providers: [] };
    }

    _llmsKnownProviders = Array.isArray(data.providers) ? data.providers : [];
    // Show/hide admin section based on actual user role
    var adminSection = document.getElementById('llms-admin-section');
    if (isAdmin) {
      adminSection.style.display = 'block';

      // Populate custom providers list (admin can only edit custom ones, not defaults)
      var providersList = document.getElementById('llms-providers-list');
      providersList.innerHTML = '';
      if (data.custom_providers && Array.isArray(data.custom_providers)) {
        data.custom_providers.forEach(function(provider, index) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:8px;align-items:center;padding:8px;background:#252a40;border-radius:4px;border:1px solid #3a3f55';
          row.innerHTML = '<input type="text" placeholder="Provider name" value="' + escHtml(String(provider.name || '')) + '" data-index="' + index + '" class="llms-provider-name" style="flex:1;background:#1a1f30;border:1px solid #3a3f55;border-radius:3px;color:#e0e0e0;padding:5px 8px;font-size:12px">' +
                          '<input type="text" placeholder="API URL" value="' + escHtml(String(provider.url || '')) + '" data-index="' + index + '" class="llms-provider-url" style="flex:1;background:#1a1f30;border:1px solid #3a3f55;border-radius:3px;color:#e0e0e0;padding:5px 8px;font-size:12px">' +
                          _llmsAuthInputHtml(provider.auth_header) +
                          '<button type="button" onclick="llmsRemoveProvider(' + index + ')" style="padding:3px 8px;background:#3a2a2a;border:1px solid #5a3a3a;border-radius:3px;color:#d0a0a0;font-size:11px;cursor:pointer">Remove</button>';
          providersList.appendChild(row);
        });
      }

    } else {
      adminSection.style.display = 'none';
    }

    // Populate provider dropdown FIRST (options use URL as value)
    var providerSelect = document.getElementById('llms-user-provider');
    providerSelect.innerHTML = '<option value="">— Select provider —</option>';
    if (data.providers && Array.isArray(data.providers)) {
      data.providers.forEach(function(provider) {
        var option = document.createElement('option');
        option.value = provider.url || '';
        option.textContent = provider.name || 'Unknown';
        providerSelect.appendChild(option);
      });
    }

    // Restore saved provider selection
    var savedUrl = userData.url || '';
    var savedModel = userData.model_name || '';
    providerSelect.value = savedUrl;

    // Populate model dropdown with defaults for the saved provider, restoring saved model
    _populateModelSelect(savedUrl, savedModel);

    document.getElementById('llms-user-apikey').value = '';  // never returned for security; leave empty to keep saved key
    document.getElementById('llms-user-temperature').value = userData.temperature !== undefined ? userData.temperature : 0.2;
    document.getElementById('llms-user-top-p').value = userData.top_p !== undefined ? userData.top_p : 0.9;
    document.getElementById('llms-user-json-mode').checked = !!userData.json_mode;

  } catch(e) {
    document.getElementById('llm-settings-error').textContent = 'Failed to load settings: ' + e.message;
    document.getElementById('llm-settings-error').style.display = 'block';
  }
  document.getElementById('llm-settings-modal').style.display = 'flex';
}

function llmsUserProviderChanged() {
  var selectedProvider = document.getElementById('llms-user-provider').value;
  _populateModelSelect(selectedProvider, '');
  document.getElementById('llms-user-models-status').textContent = '';
}

async function llmsUserFetchModels() {
  var statusEl = document.getElementById('llms-user-models-status');
  var apiKey = document.getElementById('llms-user-apikey').value.trim();
  var provider = document.getElementById('llms-user-provider').value.trim();
  
  if (!provider) {
    statusEl.textContent = 'Please select a provider';
    statusEl.style.color = '#e07070';
    return;
  }
  
  if (!apiKey) {
    statusEl.textContent = 'Please enter API key';
    statusEl.style.color = '#e07070';
    return;
  }
  
  statusEl.textContent = 'Fetching...';
  statusEl.style.color = '#a0b0d0';
  
  try {
    var result = await api('/api/agent/list-models', {
      url: provider,
      apikey: apiKey
    });
    
    var models = result.models || [];
    if (models.length === 0) {
      statusEl.textContent = 'No models found';
      statusEl.style.color = '#7a8099';
      return;
    }
    
    // Populate datalist with live API results; preserve any typed model name
    var modelInput = document.getElementById('llms-user-model');
    var datalist   = document.getElementById('llms-model-datalist');
    var currentModel = modelInput.value;
    datalist.innerHTML = '';
    models.forEach(function(model) {
      var option = document.createElement('option');
      option.value = model;
      datalist.appendChild(option);
    });
    // Auto-select only if nothing typed yet or if typed value is no longer relevant
    if (!currentModel || models.indexOf(currentModel) >= 0) {
      modelInput.value = (models.indexOf(currentModel) >= 0) ? currentModel : models[0];
    }
    
    statusEl.textContent = models.length + ' models loaded';
    statusEl.style.color = '#70d070';
  } catch(e) {
    statusEl.textContent = 'Error: ' + (e.message || 'Failed to fetch');
    statusEl.style.color = '#e07070';
    console.error('[LLM] Fetch models error:', e);
  }
}

async function llmsUserTestConnection() {
  var resultEl = document.getElementById('llms-user-ping-result');
  var apiKey = document.getElementById('llms-user-apikey').value.trim();
  var provider = document.getElementById('llms-user-provider').value.trim();
  
  if (!provider) {
    resultEl.textContent = 'Select provider';
    resultEl.style.color = '#e07070';
    return;
  }
  
  if (!apiKey) {
    resultEl.textContent = 'Enter API key';
    resultEl.style.color = '#e07070';
    return;
  }
  
  var modelName = document.getElementById('llms-user-model').value.trim();
  if (!modelName) {
    resultEl.textContent = 'Select a model first (click Fetch, then choose one)';
    resultEl.style.color = '#e07070';
    return;
  }

  resultEl.textContent = 'Testing...';
  resultEl.style.color = '#a0b0d0';
  
  try {
    // Resolve the provider NAME to its URL (as app.js's own version does) —
    // sending the bare name as `url` meant the agent was never pinged against
    // the real endpoint. A masked placeholder key is sent as empty so the
    // server falls back to the user's saved key.
    var provObj = (typeof _llmProviders !== 'undefined' && _llmProviders.find)
      ? (_llmProviders.find(function(p) { return p.name === provider; }) || {}) : {};
    // In this dialog the dropdown value can be the provider's URL itself rather than its name (then there is no
    // list entry to look up, and the value is the URL to use).
    var provUrl = provObj.url || (/^https?:\/\//i.test(provider) ? provider : '');
    if (!provUrl) {   // an admin may have typed the URL in the custom-providers list without saving yet
      document.querySelectorAll('.llms-provider-name').forEach(function(nameEl) {
        if (nameEl.value.trim() === provider) {
          var urlEl = nameEl.parentNode.querySelector('.llms-provider-url');
          if (urlEl && urlEl.value.trim()) provUrl = urlEl.value.trim();
        }
      });
    }
    // Never send the provider NAME as the URL (it was the fallback before): the agent then tried to call "Cerebus" as an
    // address and reported only "Ping failed due to an internal error".
    if (!/^https?:\/\//i.test(provUrl)) {
      resultEl.textContent = '✗ Provider "' + provider + '" has no API URL — set it under Admin — Custom providers and Save';
      resultEl.style.color = '#e07070';
      return;
    }
    var result = await api('/api/agent/ping-llm', {
      llm: {
        url:        provUrl,
        apikey:     (apiKey === '••••••••') ? '' : apiKey,
        model_name: modelName,
        auth_header: _llmsAuthHeaderFor(provUrl)
      }
    });

    // The agent answers HTTP 200 even when the LLM call itself failed
    // (e.g. 401 Invalid API Key) and signals that via ok:false — checking
    // only that the request didn't throw reported "Connection OK" for a
    // rejected key.
    if (!result || result.ok === false) {
      resultEl.textContent = '✗ ' + ((result && result.error) || 'Connection failed');
      resultEl.style.color = '#e07070';
      return;
    }
    resultEl.textContent = '✓ Connection OK — ' + (result.model || modelName);
    resultEl.style.color = '#70d070';
  } catch(e) {
    resultEl.textContent = '✗ ' + (e.message || 'Connection failed');
    resultEl.style.color = '#e07070';
    console.error('[LLM] Ping error:', e);
  }
}

function llmsAddProvider() {
  var providersList = document.getElementById('llms-providers-list');
  var index = providersList.children.length;
  var row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;align-items:center;padding:8px;background:#252a40;border-radius:4px;border:1px solid #3a3f55';
  row.innerHTML = '<input type="text" placeholder="Provider name" value="" data-index="' + index + '" class="llms-provider-name" style="flex:1;background:#1a1f30;border:1px solid #3a3f55;border-radius:3px;color:#e0e0e0;padding:5px 8px;font-size:12px">' +
                  '<input type="text" placeholder="API URL" value="" data-index="' + index + '" class="llms-provider-url" style="flex:1;background:#1a1f30;border:1px solid #3a3f55;border-radius:3px;color:#e0e0e0;padding:5px 8px;font-size:12px">' +
                  _llmsAuthInputHtml('') +
                  '<button type="button" onclick="llmsRemoveProvider(' + index + ')" style="padding:3px 8px;background:#3a2a2a;border:1px solid #5a3a3a;border-radius:3px;color:#d0a0a0;font-size:11px;cursor:pointer">Remove</button>';
  providersList.appendChild(row);
}

function llmsRemoveProvider(index) {
  var providersList = document.getElementById('llms-providers-list');
  if (providersList.children[index]) {
    providersList.children[index].remove();
  }
}

function closeLLMSettings(event) {
  if (event && event.target !== document.getElementById('llm-settings-modal')) return;
  document.getElementById('llm-settings-modal').style.display = 'none';
}

async function saveLLMSettings() {
  var errEl   = document.getElementById('llm-settings-error');
  var okEl    = document.getElementById('llm-settings-success');
  var saveBtn = document.getElementById('llms-save-btn');
  errEl.style.display = 'none';
  okEl.style.display  = 'none';
  saveBtn.disabled    = true;
  var _llmSaved = false;

  try {
    // First, verify auth is working
    console.log('[LLM] Verifying authentication...');
    var authTest = await api('/api/test/user-auth', null, 'GET').catch(e => {
      console.error('[LLM] Auth test failed:', e);
      return null;
    });
    console.log('[LLM] Auth test result:', authTest);

    // All users save their own LLM settings
    var providerSelect = document.getElementById('llms-user-provider');
    var selectedOption = providerSelect.options[providerSelect.selectedIndex];
    var providerName = selectedOption && selectedOption.textContent ? selectedOption.textContent : '';
    var providerUrl = providerSelect.value.trim() || '';
    
    var userPayload = {
      provider_name: providerName,
      url:           providerUrl,
      auth_header:   _llmsAuthHeaderFor(providerUrl),
      apikey:        document.getElementById('llms-user-apikey').value,
      model_name:    document.getElementById('llms-user-model').value.trim() || '',
      temperature:   parseFloat(document.getElementById('llms-user-temperature').value) || 0.2,
      top_p:         parseFloat(document.getElementById('llms-user-top-p').value) || 0.9,
      json_mode:     document.getElementById('llms-user-json-mode').checked,
    };
    console.log('[LLM] Saving user settings:', userPayload);
    await api('/api/settings/my-llm', userPayload);

    // Admin can add custom providers (separate save)
    var adminSection = document.getElementById('llms-admin-section');
    if (adminSection && adminSection.style.display !== 'none') {
      try {
        var custom_providers = [];
        var providerRows = document.getElementById('llms-providers-list').querySelectorAll('div[style*="flex"]');
        providerRows.forEach(function(row) {
          var nameInput = row.querySelector('.llms-provider-name');
          var urlInput = row.querySelector('.llms-provider-url');
          if (nameInput && urlInput && nameInput.value.trim() && urlInput.value.trim()) {
            custom_providers.push({
              name: nameInput.value.trim(),
              url: urlInput.value.trim(),
              auth_header: (row.querySelector('.llms-provider-auth') || { value: '' }).value.trim()
            });
          }
        });

        var adminPayload = {
          custom_providers: custom_providers,
        };
        console.log('[LLM] Saving admin settings:', adminPayload);
        await api('/api/settings/llm', adminPayload);
      } catch(adminErr) {
        console.error('[LLM] Admin settings failed (OK for non-admin):', adminErr.message);
      }
    }

    Object.assign(_agentConfig, {
      model_name:  userPayload.model_name,
      temperature: userPayload.temperature,
      top_p:       userPayload.top_p,
      json_mode:   userPayload.json_mode,
    });
    okEl.textContent   = 'Settings saved.';
    okEl.style.display = 'block';
    _llmSaved = true;
  } catch(e) {
    console.error('[LLM] Save error:', e, 'Message:', e.message);
    errEl.textContent   = 'Save failed: ' + (e.message || String(e));
    errEl.style.display = 'block';
  } finally {
    saveBtn.disabled = false;
  }
  if (_llmSaved) _saveGuardArm('llm', 'llms-save-btn', _llmsSig);   // nothing left to save until a setting changes
}

// ── Init on login ─────────────────────────────────────────────────────────────
function _initAgenticAI() {
  var btn = document.getElementById('agentic-ai-btn');
  if (btn) btn.style.display = 'inline-block';

  var currentUser = window._currentUser || {};
  if (currentUser.role === 'admin') {
    var llmItem = document.getElementById('settings-llm-item');
    if (llmItem) llmItem.style.display = 'block';
  }

  api('/api/settings/llm', null, 'GET').then(function(d) {
    Object.assign(_agentConfig, {
      model_name:  d.model_name  || 'claude-sonnet-4-6',
      temperature: d.temperature !== undefined ? d.temperature : 0.2,
      top_p:       d.top_p      !== undefined ? d.top_p      : 0.9,
      json_mode:   !!d.json_mode,
    });
  }).catch(function() {});
}

// ── Build a graph from pathway text ──────────────────────────────────────────
// the "Build graph" chat (text of the input box) and "Build graph from selection" (floating button over text selected in
// the chat) send the text to /api/agent/build-graph, which calls parse_build_graph_message() (text2cypher_agent.py).
// It returns the graph (nodes, edges); the app opens it in a new graph tab.
var _selBtn = null;

function _agentSelectionText() {
  var sel = window.getSelection ? window.getSelection() : null;
  var box = document.getElementById('agent-chat-messages');
  if (!sel || sel.isCollapsed || !box || !sel.rangeCount) return '';
  var node = sel.getRangeAt(0).commonAncestorContainer;
  if (!box.contains(node.nodeType === 1 ? node : node.parentNode)) return '';
  return String(sel.toString() || '').trim();
}

// the article links (PMID / DOI / PMC / Europe PMC) inside the selected text of the chat: [{ref:'pmid:123'}...], the first one decides
function _agentSelectedArticles() {
  var sel = window.getSelection ? window.getSelection() : null, box = document.getElementById('agent-chat-messages');
  if (!sel || sel.isCollapsed || !box || !sel.rangeCount) return [];
  var rng = sel.getRangeAt(0), out = [], seen = {};
  box.querySelectorAll('a[data-article]').forEach(function(a) {
    var k = a.getAttribute('data-article');
    if (!seen[k] && rng.intersectsNode(a)) { seen[k] = 1; out.push(k); }
  });
  return out;
}

function _agentUpdateSelectionButton() {
  var txt = _agentSelectionText();
  if (!txt || txt.length < 8) { if (_selBtn) _selBtn.style.display = 'none'; return; }
  if (!_selBtn) {
    _selBtn = document.createElement('button');
    _selBtn.style.cssText = 'position:fixed;z-index:6000;padding:5px 11px;background:#4f8ef7;border:none;border-radius:5px;color:#fff;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.5)';
    _selBtn.onmousedown = function(e) { e.preventDefault(); };   // keep the selection
    _selBtn.onclick = function() {
      var arts = _agentSelectedArticles(), t = _agentSelectionText();
      _selBtn.style.display = 'none';
      if (arts.length) agentCreateReference(arts);
      else if (t) agentBuildGraph(t);
    };
    document.body.appendChild(_selBtn);
  }
  // text that holds the link of an article: the button creates a reference from that article; any other text: Text2graph
  if (_agentSelectedArticles().length) {
    _selBtn.textContent = '\uD83D\uDCCE Create reference';
    _selBtn.title = 'Summarize the linked article (3 sentences, mutation and disease) as a new reference of the relation you summarized; you approve it in the relation dialog';
  } else {
    _selBtn.textContent = '🕸 Text2graph from selection';
    _selBtn.title = 'Build a graph from the selected text';
  }
  var r = window.getSelection().getRangeAt(0).getBoundingClientRect();
  _selBtn.style.display = '';
  _selBtn.style.left = Math.max(8, Math.min(window.innerWidth - 230, r.left)) + 'px';
  _selBtn.style.top  = Math.max(8, r.top - 34) + 'px';
}
document.addEventListener('mouseup', function(e) {
  if (_selBtn && e.target === _selBtn) return;
  setTimeout(_agentUpdateSelectionButton, 0);
});
document.addEventListener('keyup', function(e) { if (e.key === 'Shift' || /^Arrow/.test(e.key)) _agentUpdateSelectionButton(); });

var _agentLastRelation = null;     // {edgeId, variant: [names], disease: [names]} of the last "Summarize ... articles" request
var _agentRefBusy = false;
var _agentRelations = {}, _agentRelSeq = 0;      // key -> relation of a "Summarize ... articles" reply; the reply carries the key in data-rel-key

// the relation of the reply that holds the selected article link (the first selected link; not the last relation that was summarized)
function _agentSelectedRelation() {
  var sel = window.getSelection ? window.getSelection() : null, box = document.getElementById('agent-chat-messages');
  if (!sel || sel.isCollapsed || !box || !sel.rangeCount) return null;
  var rng = sel.getRangeAt(0), found = null;
  box.querySelectorAll('a[data-article]').forEach(function(a) {
    if (!found && rng.intersectsNode(a)) { var b = a.closest('[data-rel-key]'); if (b) found = _agentRelations[b.getAttribute('data-rel-key')] || null; }
  });
  return found;
}

// The relation of the last "Summarize ... articles" request. Saving a reference can replace the relation (a new RelationID, the old edge is removed from the canvas),
// so when the edge itself is gone it is looked for again by its two nodes (id, else URN) and its relation type; the one with the most recent canvas id is taken.
function _agentFindRelationEdge(rel) {
  if (!rel || typeof cy === 'undefined' || !cy) return null;
  var e = cy.getElementById(rel.edgeId);
  if (e && e.length) return e;
  function nodeOf(id, urn) {
    var n = id ? cy.getElementById(id) : null;
    if (n && n.length) return n;
    if (urn) { var m = cy.nodes().filter(function(x) { return String(x.data('URN') || '') === urn; }); if (m.length) return m[0]; }
    return null;
  }
  var a = nodeOf(rel.srcId, rel.srcUrn), b = nodeOf(rel.tgtId, rel.tgtUrn);
  if (!a || !b) return null;
  var cand = a.edgesWith(b).filter(function(x) { return !rel.relType || String(x.data('relType') || '') === rel.relType; });
  if (!cand.length) cand = a.edgesWith(b);
  if (!cand.length) return null;
  // direction: the edges that run the same way as the original relation (source -> target) come first; the reverse ones only when there is none
  var same = cand.filter(function(x) { return x.source().id() === a.id(); });
  if (same.length) cand = same;
  var best = cand[cand.length - 1];                        // the last drawn one: the relation that was just saved
  rel.edgeId = best.id();                                  // from now on it is found directly
  return best;
}

// "Create reference": the article of the selected link is summarized by the LLM (3 sentences: mutation and disease) and opened as a NEW reference in
// Create/Edit Binary Relation of the relation that was summarized. Nothing is written: the user presses "Save to database" to approve it.
async function agentCreateReference(arts) {
  if (_agentRefBusy) return;
  var rel = _agentSelectedRelation() || _agentLastRelation;       // a reply loaded from a saved chat has no relation of its own: the last summarized one
  var edge = _agentFindRelationEdge(rel);
  if (!edge || !edge.length) {
    _agentAppendMessage('assistant', 'Create reference adds the article to a relation: right-click the relation and choose "Summarize 10 recent articles" first (its graph tab must be open), then select the links of an article in the reply.');
    return;
  }
  if (typeof currentRole === 'undefined' || (currentRole !== 'user' && currentRole !== 'admin')) {
    _agentAppendMessage('assistant', 'Creating a reference needs a curator (user or admin) account.');
    return;
  }
  var ids = {};
  arts.forEach(function(a) { var i = a.indexOf(':'); if (!ids[a.slice(0, i)]) ids[a.slice(0, i)] = a.slice(i + 1); });
  var label = ids.pmid ? 'PMID ' + ids.pmid : (ids.doi ? 'DOI ' + ids.doi : ids.pmcid);
  // the relation may already hold a reference to this article that was made with "Create reference" (Source: LLM summary): the user is told and can skip it
  try {
    var have = (await _agentEdgeRefs(edge)).filter(function(r) { return r.llm && ((ids.pmid && String(r.pmid) === ids.pmid) || (ids.doi && String(r.doi).toLowerCase() === ids.doi.toLowerCase())); });
    if (have.length && typeof _askYesNo === 'function') {
      var again = await _askYesNo('Already summarized', 'This relation already has a reference to ' + label + ' with an LLM summary (Source: LLM summary).\nYes creates another reference to it anyway. No skips this article.', true);
      if (!again) { _agentAppendMessage('assistant', label + ' skipped: the relation already has an LLM summary reference to it.'); return; }
    }
  } catch (err) { /* the check is a help only: the reference is created */ }
  _agentRefBusy = true;
  var sendBtn = document.getElementById('agent-send-btn'), thinking = document.getElementById('agent-thinking-indicator');
  if (sendBtn) sendBtn.disabled = true;
  if (thinking) thinking.style.display = 'inline';
  _agentAppendMessage('assistant', '\uD83D\uDCCE Downloading ' + label + ' and summarizing it for the relation ' + ((rel.variant && rel.variant[0]) || '') + ' \u2192 ' + ((rel.disease && rel.disease[0]) || '') + (Object.keys(ids).length && arts.length > 1 ? ' (several articles are selected: the first one is used)' : '') + '\u2026');
  try {
    var r = await api('/api/agent/article-reference', { pmid: ids.pmid || '', doi: ids.doi || '', pmcid: ids.pmcid || '', variant: rel.variant, disease: rel.disease, llm: {} });
    if (!r || !r.ok) { _agentAppendMessage('assistant', 'Could not create the reference: ' + ((r && r.error) || 'no answer')); return; }
    var ref = r.reference || {};
    if (ref.authors && ref.authors.length > 1000) ref.authors = ref.authors.slice(0, 1000);
    _agentAppendMessage('assistant', 'Summary of ' + label + ' (from ' + r.basis + '): ' + ref.msrc + '\n\nThe new reference is open in the relation dialog (Source: LLM summary). Check it and press "Save to database" to add it to the relation.');
    openPairRelationDialogForEdge(edge);
    await rcPairToggleRefs();                              // the references of the relation
    if (!_rcPair.refsLoaded) { await rcPairLoadRefs(); }
    var blank = _rcPair.refs.length && _rcPair.refs[_rcPair.refs.length - 1]._new && !Object.keys(_rcPair.refs[_rcPair.refs.length - 1]).some(function(k) { return k !== '_mode' && k !== '_new'; });
    if (blank) _rcPair.refs.pop();                         // the empty placeholder of a relation without references
    _rcPair.refs.push(Object.assign({ _mode: 'edit', _new: true }, ref));
    _rcPair.refIdx = _rcPair.refs.length - 1;
    rcPairRenderRefNav(); rcPairRenderRefCard();
  } catch (err) {
    _agentAppendMessage('assistant', 'Could not create the reference: ' + (err && err.message ? err.message : err));
  } finally {
    _agentRefBusy = false;
    if (sendBtn) sendBtn.disabled = false;
    if (thinking) thinking.style.display = 'none';
  }
}

// Extract {entities:[{name,abbr,synonyms}], relations:[{source,target,effect}]} from free text.

var _agentBuildBusy = false;
async function agentBuildGraph(text) {
  if (_agentBuildBusy) return;
  _agentBuildBusy = true;
  var btn = document.getElementById('agent-send-btn');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.5'; }
  _agentAppendMessage('assistant', '\uD83D\uDD78 Building the graph\u2026');
  try {
    var creds = await api('/api/db-credentials', null, 'GET');
    var g = await api('/api/agent/build-graph', { message: text, db_credentials: creds });
    if (!g || !g.nodes || !g.nodes.length) {
      _agentAppendMessage('assistant', 'No entities of this text were found in the database, so there is no graph to show.');
      return;
    }
    createNewTab('Pathway: ' + text.replace(/ID\{[^=}]*=([^}]*)\}/g, '$1').replace(/\s+/g, ' ').slice(0, 50));
    mergeGraphData({ nodes: g.nodes, edges: g.edges || [] });
    updateStats();
    applyStyle('effect');
    applyLayout('dagre');
    _agentAppendMessage('assistant', '\u2705 Graph with ' + g.nodes.length + ' nodes and ' + (g.edges || []).length + ' relations is shown in the graph view.');
  } catch (e) {
    _agentAppendMessage('assistant', 'Text2graph failed: ' + (e && e.message ? e.message : e));
  } finally {
    _agentBuildBusy = false;
    if (btn) { btn.disabled = false; btn.style.opacity = ''; }
  }
}

// ── Build graph chat: "Find entities" (Medscan markup) ───────────────────────────────────────────────────────
// The text of the input box is marked up by Medscan (/api/agent/medscan-markup: the sentence pipeline up to conceptscan).
// The marked-up text is shown in a box; the "Build graph from text" button under it sends the text, with every marked entity written under its
// database name, to the graph builder (parse_BuildGraph_message): one sentence = entities linked in the order they are mentioned.
var _agentMarkupColors = { Protein: '#2f6f4f', SmallMol: '#8a5a1f', Disease: '#7a2f3f', CellProcess: '#4a3f8a', CellType: '#1f6a7a', Complex: '#2f6f4f', FunctionalClass: '#2f6f4f' };

// textArg / auto: used by Send, which gives the text itself and builds the graph straight after the markup (auto = true)
async function agentFindEntities(textArg, auto) {
  var input = document.getElementById('agent-input');
  var txt = typeof textArg === 'string' ? textArg.trim() : (input ? String(input.value || '').trim() : '');
  if (txt.length < 3) {
    _agentAppendMessage('assistant', 'Paste or type the pathway description in the box below first, then press 🔍 Find entities.');
    return;
  }
  if (typeof textArg !== 'string') { input.value = ''; input.rows = 2; }
  _agentAppendMessage('user', txt);
  var btn = document.getElementById('agent-find-entities-btn');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.5'; }
  var r = null;
  try {
    r = await api('/api/agent/medscan-markup', { text: txt });
    _agentAppendMarkupBox(r);
  } catch (e) {
    _agentAppendMessage('assistant', 'Find entities failed: ' + (e && e.message ? e.message : e));
  } finally {
    if (btn) { btn.disabled = false; btn.style.opacity = ''; }
  }
  if (auto && r && r.markup) await agentBuildGraph(r.markup);
}

function _agentAppendMarkupBox(r) {
  var container = document.getElementById('agent-chat-messages');
  if (!container) return;
  var bubble = document.createElement('div');
  bubble.style.cssText = 'max-width:96%;padding:10px 14px;border-radius:10px;font-size:13px;line-height:1.55;word-break:break-word;align-self:flex-start;background:#1e2a45;color:#c8d0e8;border-bottom-left-radius:3px';
  var head = document.createElement('div');
  head.textContent = (r.entity_count || 0) + ' entities marked by Medscan' + ((r.cartridges || []).length ? ' (cartridges: ' + r.cartridges.join(', ') + '). Where the cartridges marked a sentence differently, every version is shown, with the cartridges that produced it' : '') + '. If the markup is right, click the text below to build the graph from all versions.';
  if (r.failed && Object.keys(r.failed).length) head.textContent += ' Failed cartridges: ' + Object.keys(r.failed).join(', ') + '.';
  var abbrs = Object.keys(r.abbreviations || {});
  if (abbrs.length) head.textContent += ' Abbreviations defined in the text: ' + abbrs.map(function(a) { return a + ' = ' + r.abbreviations[a]; }).join('; ') + '.';
  bubble.appendChild(head);
  var box = document.createElement('div');
  box.style.cssText = 'margin-top:8px;background:#0d1220;border:1px solid #2a4a7f;border-radius:6px;padding:8px 10px;font-size:12px;color:#c8d0e8;white-space:pre-wrap;word-break:break-word;cursor:text;line-height:1.9';
  // the text is only read and selected here: clicking it must NOT start a build (a click while scrolling started pathway building by accident)
  box.setAttribute('data-markup', r.markup || '');
  (r.sentences || []).forEach(function(sent, si) {
    var versions = sent.versions || (sent.segments ? [{ segments: sent.segments, cartridges: [] }] : []);
    versions.forEach(function(ver, vi) {
      var line = document.createElement('div');
      if (vi > 0) line.style.cssText = 'border-top:1px dotted #2a4a7f;margin-top:2px;padding-top:2px';
      var _segKey = function(sg) { return String(sg.text).replace(/\s+/g, ' ').trim() + '=' + (sg.entities || []).map(function(e) { return e.urn || e.msid; }).sort().join(','); };
      var firstKeys = {};
      if (vi > 0) (versions[0].segments || []).forEach(function(sg) { if (sg.entities && sg.entities.length) firstKeys[_segKey(sg)] = 1; });
      (ver.segments || []).forEach(function(seg) {
        if (seg.entities && seg.entities.length) {
          var sp = document.createElement('span');
          var t = seg.entities[0].type || '';
          sp.textContent = seg.text;
          sp.style.cssText = 'background:' + (_agentMarkupColors[t] || '#35507f') + ';color:#fff;border-radius:3px;padding:1px 4px;margin:0 1px';
          sp.title = seg.entities.map(function(e) { return 'Name: ' + e.name + '\nMedScan ID: ' + e.msid + '\nURN: ' + (e.urn || '(none)') + (e.type ? '\nType: ' + e.type : ''); }).join('\n\n');
          if (vi > 0 && !firstKeys[_segKey(seg)]) { sp.style.boxShadow = '0 0 0 2px #ffd54a'; sp.title = '(differs from the first version of this sentence)\n\n' + sp.title; }
          if (seg.propagated) { sp.style.outline = '1px dashed #c8d0e8'; sp.title = '(marked because the same name was recognised elsewhere in the text)\n\n' + sp.title; }
          line.appendChild(sp);
        } else {
          line.appendChild(document.createTextNode(seg.text));
        }
      });
      if (versions.length > 1 && (ver.cartridges || []).length) {
        var tag = document.createElement('span');
        tag.textContent = ' [' + ver.cartridges.join(', ') + ']';
        tag.style.cssText = 'font-size:10px;color:#6f7fb0;font-family:sans-serif';
        line.appendChild(tag);
      }
      box.appendChild(line);
    });
  });
  var hint = document.createElement('div');
  hint.style.cssText = 'font-size:10px;color:#4a5580;margin-top:6px;font-family:sans-serif';
  hint.textContent = 'Hover an entity to see its MedScan ID, URN and name. A dashed outline means the same name was recognised elsewhere in the text and is marked here too. Each sentence links its entities in the order they are mentioned (subject first).';
  box.appendChild(hint);
  bubble.appendChild(box);
  var buildBtn = document.createElement('button');
  buildBtn.textContent = '\uD83D\uDD78 Build graph from text';
  buildBtn.title = 'Build the graph from the text above, with the entities marked by Medscan';
  buildBtn.style.cssText = 'margin-top:8px;padding:5px 12px;background:#4f8ef7;border:none;border-radius:5px;color:#fff;font-size:12px;font-weight:600;cursor:pointer';
  buildBtn.onclick = function() { agentBuildGraphFromMarkup(box); };
  bubble.appendChild(buildBtn);
  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;
}

function agentBuildGraphFromMarkup(box) {
  var txt = box && box.getAttribute('data-markup');
  if (!txt) return;
  agentBuildGraph(txt);
}
