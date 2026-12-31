# Graph Explorer

**Version 4.0.0** · see [Release 4.0.0](#release-400--whats-new) for what changed.

A web application for exploring, visualizing, and curating biological knowledge graphs stored in **Neo4j**, with **PostgreSQL** literature-reference lookup, RNEF pathway import, a multi-tab graph workspace, Excel/CSV export — and an integrated **AI chat agent** that can translate natural-language questions into Cypher/SQL, visualize the results, and (only with your confirmation) write curated relations back to the graph.

> **Documentation**
> 📘 [Graph_Explorer_User_Manual.docx](docs/Graph_Explorer_User_Manual.docx) — step-by-step guide for end users
> 📗 [Graph_Explorer_FRD.docx](docs/Graph_Explorer_FRD.docx) — complete functional requirements for developers

---

## Project files

```
graph-explorer/
  Node/                           All Node.js code of the app (never served to the browser; public/ is)
    server.js                       Backend server (Node.js/Express) — auth, graph/DB APIs, agent process supervisor,
                                     Database -> Import RNEF / Curate / Update relations job runners
    github-upload.js, github-download.js   Publish to / restore from the GitHub repositories (see "Releasing to GitHub")
    scripts/vendor-libs.js          One-time download of the browser libraries into public/vendor/ (node Node/scripts/vendor-libs.js)
  Python/                         All Python code of the app (server.js starts it from here)
    agent_service.py                AI agent backend (Python/FastAPI) — LLM chat loop, Cypher/SQL execution
    ncbi_articles.py                NCBI PubMed/PMC backup for Europe PMC: article lookup, search and full text (imported by agent_service.py)
    cypher_guard.py                 Write guard: the AI agent never runs a Cypher statement that changes the database (imported by agent_service.py and text2cypher_agent.py)
    ranking_runner.py, ranking_paginate.py, ranking_compare.py   Ranking -> Indications for targets: the runner, the paging/sorting of its result sheets, and a tool that compares two runs
    summarize_agent.py              Literature summarization agent (default outline, Methods/Procedures prompts)
    text2cypher_agent.py            Natural-language → Cypher agent; Text2graph (describe a pathway in text, get it as a graph)
    medscan_markup.py               Text2graph "Find entities": marks up text with a local Elsevier NLP (Medscan) installation
    requirements_agent.txt          Python dependencies (agent service and the ResnetGraph runners)
    rnef_to_json.py                 RNEF → JSON converter for a single pathway (invoked by server.js per-file)
    rnef_index.py                   Walks an entire pathway collection directory once, building the lightweight
                                     index that powers Pathway Collection Browse/Search/Statistics/Anatomy Index
                                     and Pathway Alias resolution (invoked by server.js, separate from rnef_to_json.py)
    rnef_import_runner.py           Database -> Import RNEF: loads .rnef/.xml files into Neo4j + Postgres (started by server.js)
    curation_runner.py              Database -> Curate / Update relations: refreshes relation reference/sentence
                                     counts in Neo4j from Postgres, copies relation properties, writes Bibliometric credibility
                                     from scopus_data.relation_score (started by server.js)
    node_citation_runner.py         Database -> Node citation count: counts the references of each node's relations, per relation
                                     type, and stores them with the node in Postgres (started by server.js)
    relation_citation_runner.py     Database -> Relation citation enrichment: writes CitationEnrichement to every relation in Neo4j from the
                                     references of the relation and the citation densities of its two nodes (started by server.js)
    relation_confidence_runner.py   Database -> Relation confidence: empirical p-value (x100, share with a lower score) of the Citation enrichment of each relation among the
                                     relations of its type, written to Neo4j as "Assertion confidence" (started by server.js)
    ResnetGraph/
      ElsevierAPI/                  The subset of the ElsevierAPI Python library the runners import
                                     (api/EmbioPSG_API, api/ResnetAPI, utils) — also published separately, see "Releasing to GitHub"
      scripts/Neo4j/GraphCurator.cypher   The curation steps run by Database -> Curate (edit this file to change them)
      github-sync.js                Sync of Python/ResnetGraph/ElsevierAPI with the ElsevierAPI_Project repository
  agent_skills/                   Small editable skill files (*.md) pulled into the agent prompts only when relevant
    cypher_examples.json          Curated few-shot Cypher examples the agent learns this graph's conventions from
    agent_library/user_vocabulary.json  Starter vocabulary shared in the repo (see below) — everything else in
                                   agent_skills/agent_library/ (saved workflow snapshots, which can embed a live LLM API
                                   key) is per-installation state and never committed
  package.json                    Node dependency list
  settings.example.json           Template for settings.json (copy and fill in your own credentials)
  settings.json                   Real DB/LLM credentials — created locally, never committed
  users.json                      User accounts (bcrypt-hashed passwords) — created locally, never committed
  public/
    index.html                    App HTML, dialogs, and menus
    app.js                        All frontend logic
    app.css                       Styles
    lib/relation-id.js            RelationID hash shared by browser and server
    lib/graph-format.js           The one graph JSON format (reader/writer shared by browser and server)
    lib/rc-plot.js                Database -> Relation Citation enrichment -> Plot distribution (overlaid density curves, zoom slider)
    agentic_ai_block.js           AI chat panel (loaded after app.js; its functions win over same-named ones in app.js)
    vendor/                       Bundled third-party JS libraries (Cytoscape.js + its dagre/klay layout
                                   extensions, D3 + d3-sankey, ExcelJS, JSZip) — loaded locally, not from a CDN
  docs/                           Graph_Explorer_User_Manual.docx (end users), Graph_Explorer_FRD.docx (functional requirements)
  logs/                           Run logs written at runtime (gitignored): logs/import_logs, logs/curation_logs, logs/node_citation_logs,
                                   logs/relation_citation_logs, logs/relation_confidence_logs
  .github/workflows/codeql.yml    CodeQL code scanning (JavaScript/TypeScript and Python)
```

> `public/agentic_ai_block.js` is the agent chat panel module; `public/index.html` loads it after `app.js`, so for functions defined in both files (for example `agentLoadCypherToBar`) the version in `agentic_ai_block.js` is the one that runs.

---

## Prerequisites

**Node.js v18 or later** — https://nodejs.org (LTS installer).

**Python 3.10+** — required for RNEF file conversion, the AI agent service, and the Database → Import RNEF / Curate / Update relations runners. Install dependencies with:
```bash
pip install -r Python/requirements_agent.txt
```

**An LLM API key** — the agent supports Anthropic Claude (native), Google Gemini (via an OpenAI-compatible endpoint), or any other OpenAI-compatible provider. An admin sets up the provider **URL** once (Settings → Agentic AI / LLM — admin-managed the same way as the Neo4j/Postgres connection URLs under URL Connections for Database Endpoints); each user then picks that provider and enters their own **API key** under My Connection after first login. No key is required just to browse the graph without the AI agent.

**Neo4j with the APOC plugin** (Neo4j 5.9 or later is recommended) — Database → Curate and Update relations use `apoc.periodic.iterate`, `apoc.refactor.mergeRelationships` and `valueType()`. Import RNEF, Curate and Update relations also need a Neo4j login that is allowed to write, and a PostgreSQL account that can write to the `reference` table.

The machine also needs network access to:
- Neo4j at your configured host
- PostgreSQL at your configured host
- Your chosen LLM provider's API endpoint

---

## Installation

```bash
cd graph-explorer
npm install
pip install -r Python/requirements_agent.txt
```

---

## Configuration

Credentials are **never hardcoded in source**. There are two tiers:

- **Admin-level (shared) settings** — the Neo4j bolt URL and the PostgreSQL host/port are set once by an admin under **⚙ Settings ▾ → Database → Connection URLs** (shown dimmed and read-only to everyone else). The list of approved **LLM provider URLs** (e.g. Google Gemini, Anthropic Claude, or any self-hosted/OpenAI-compatible endpoint) is managed the same way — admin-configured once, shared by everyone — but lives in its own **⚙ Settings ▾ → Agentic AI / LLM** admin section rather than that same menu. Either way, the backend only ever calls out to an LLM URL already on the admin's list; a request naming an unlisted URL is rejected.
- **Per-user settings** — every user (including admins) configures their *own* database name/schema/username/password for both Neo4j and Postgres, plus picks a provider from the admin's list and supplies their *own* API key/model/temperature, under **⚙ Settings ▾ → Database → Databases**. A Neo4j database and its complementary Postgres database/schema form a **pair**, listed as `neo4j database/postgres database:schema`; **Add** enters a new pair, **Save** remembers it (usernames and passwords included, in `settings.json`, private to the user who saved it) and **Connect** switches to the selected pair in one click. Each save is tested against the live service before it's stored, so a bad credential never silently persists.

### First-time setup

1. Copy `settings.example.json` to `settings.json` and adjust the placeholder values, or leave `settings.json` absent — the app will create one automatically on first save from the UI.
2. Start the server (see below).
3. Log in as `admin` with the one-time password the server prints on its console the first time it starts (when `users.json` does not exist yet), and change the password immediately.
4. Open **⚙ Settings ▾ → Database → Connection URLs** and enter the shared Neo4j URL and Postgres host (`host` or `host:port`). Separately, open **⚙ Settings ▾ → Agentic AI / LLM** and add the LLM provider URL(s) you want available (e.g. Google Gemini's endpoint, Anthropic's endpoint, or a self-hosted OpenAI-compatible one) — admin-managed the same way as the database endpoints, not something individual users type in freely.
5. Open **⚙ Settings ▾ → Database → Databases**, press **Add**, enter your own Neo4j database/username/password and Postgres database/schema/username/password, and **Connect**. Under **⚙ Settings ▾ → Agentic AI / LLM** pick an LLM provider from the admin's list plus your own API key.

`settings.json` and `users.json` are listed in `.gitignore` — **never commit them**. The `agent_skills/agent_library/` folder is also gitignored: saved agent workflow snapshots can embed your LLM API key in their stored configuration, so it must stay local too.

---

## Starting the server

```bash
node Node/server.js
# → Graph Explorer running at http://localhost:3000
```

`server.js` automatically spawns `Python/agent_service.py` as a child process (auto-detecting `python3`/`python`/`py`), waits for its health check, and pushes your Neo4j/Postgres/LLM configuration and schema to it. If the agent process crashes, it's restarted automatically. The agent service listens only on `127.0.0.1` — it is never reachable directly, only through `server.js`'s own proxy.

Open **http://localhost:3000** in your browser. Stop the server with **Ctrl+C**.

### First admin account

On the very first start (no `users.json` yet) the server creates the user `admin` with a **random one-time password** and prints it once on the console — there is no well-known default password. Log in and change it immediately via **⚙ Settings ▾ → Change Password**. If you lose it, stop the server, delete `users.json` and start again (this also removes all other users).

---

## Feature overview

### Graph, tables, and diagrams

| Category | Feature |
|---|---|
| **Graph view** | Cytoscape.js canvas — tooltips, neighborhood highlighting, drag-to-reposition, right-click Edit Properties / Clone / Merge clones, box-select, undo/redo |
| **Layouts** | CoSE (default/force-directed), Dagre (hierarchical), Circle, Concentric, Grid, Klay (orthogonal, used by Ontology Analysis) |
| **Multi-tab workspace** | Independent graph sessions per tab in one browser window |
| **Table views** | **Nodes**, **Relations** (Neo4j edge properties only), and **References** (edges + PostgreSQL literature + optional Scopus citation metrics) — each sortable/filterable with a configurable column set |
| **Sankey diagram** | Hub-and-spoke flow view aggregating edges by entity label × relation type × effect sign; own Cypher editor with autocomplete/lint, SVG export, round-trip back into Graph view |
| **Ontology Analysis** | Standalone tree viewer rooted at `SemanticConcept` nodes, Hierarchical/Orthogonal layout, per-term entity counts in the current graph, "hide empty branches" toggle, copy-to-clipboard |
| **Cypher History** | Searchable/sortable log of every query run, with date-range filters and "reopen in..." |
| **Explore menu** | Find relations between Selected/Unselected, Connect Selected Nodes, Expand Selected Nodes, Find Common Neighbors, and Shortest Path all share one configuration dialog — per-node-type and per-relation-type checkboxes (grouped into subsections), plus arbitrary "+ Add filter" node/relation property filters; your last-used type selections and filters are remembered per subsection across sessions. Menu items that need 2+ selected nodes dim automatically when fewer are selected |
| **Connectivity Report** | Shared results dialog for the batch/Explore actions above and Find Drugs — sortable by name, node type, target count, reference/snippet count; select rows (including shift-click ranges) to add to the current graph or a new tab; only closes via its own × or Cancel, never an accidental outside click |
| **RNEF pathway import** | Single- or multi-pathway `.rnef`/`.xml` files, saved node positions honored, custom node shapes/colors/gradients from Pathway Studio's own `style_ref` reproduced faithfully (not just the default shape palette) for the handful of node types that use them |
| **Pathway Collection** | Point the app at a curated pathway directory (⚙ Settings → Pathway Collection) and it builds a searchable index: **Browse** (folder tree with recursive pathway counts, including **Pathway Alias** entries — lightweight references to a pathway that lives in a different folder, shown with a 🔗 icon, opening the real pathway on click), **Text/Entity/Combined Search**, **Alphabetical Index**, **Anatomy Index**, and collection-wide **Statistics** |
| **Import/Export** | JSON subgraph save/load, **Save / Save As** for a pathway back into your collection (as a full copy, or as a Pathway Alias pointing at the currently open pathway), Excel/CSV export (with automatic file-splitting for very large result sets), Sankey SVG export |
| **Curation** | Create/Edit Relation dialogs (general multi-node, and a streamlined 2-node pair dialog) — reference management with jump-to-reference-number, Find-by-identifier (DOI/PMID/Source/etc.) with Find-Next cycling through repeat matches, live RelationID preview, full-text tooltips for long property values, `--|` / `-+>` arrows for negative/positive Effect, a **Delete old relation from database?** prompt when the RelationID changes (the delete and the save run in parallel), `createdAt`/`createdBy` set on new relations — restricted to the `user` role, not `admin` |
| **Cypher / SQL editors** | Run Cypher and read-only SQL (`SELECT`/`WITH`/`EXPLAIN`); table results offer **Copy query+result**, **Copy result** and **Save as TSV**; "no data"/error messages stay on screen until closed. An **Ask LLM** button in the SQL editor, SQL2Cypher and Cypher2SQL sends your SQL to the AI chat (told that the database is PostgreSQL) so you can ask about it |
| **SQL2Cypher / Cypher2SQL** | **Database → SQL2Cypher** runs a Postgres query on `reference` or node tables and shows the matching relations/nodes from Neo4j (no relation count before the search when the SQL ends with `LIMIT n`, n < 1000; the UNION parts of the generated Cypher run in parallel; own history, so the generated Cypher is not added to the Cypher history). **Database → Cypher2SQL** runs a Neo4j query that returns RelationID/NodeID values and then a Postgres query on those ids (progress, CSV download, own history) |
| **Text2graph** | AI → Text2graph: describe a pathway in text (optionally marking up entities with a local Medscan installation) and get it as a graph |
| **Admin tools** | User management, shared DB endpoint configuration, and the **Database** maintenance tools described below |

### Database maintenance (admin only)

These items of the **Database** menu write to the shared Neo4j and Postgres databases and are available to the `admin` role only. Each uses the administrator's own Neo4j/Postgres connection (⚙ Settings → My Connection), runs on the server in the background (closing the dialog does not stop it; reopen the dialog to see the live progress again), and writes a time-stamped log file.

| Menu item | What it does |
|---|---|
| **Import RNEF** | Loads one `.rnef`/`.xml` file or a whole folder (a path on the **server**, with a Browse button; files are never uploaded through the browser) into Neo4j and Postgres: new nodes/relations are created, relations already present are not duplicated, and new references are added to Postgres. Choose the reference **Source**; the Import button is locked while a run is active; **Stop** ends the run. Coloured live output in the dialog; log in `logs/import_logs/`. |
| **Curate** | Runs the numbered steps of `Python/ResnetGraph/scripts/Neo4j/GraphCurator.cypher` (merging duplicate/similar relations and cleaning properties) one at a time. Tick the steps to run; the dialog shows the current step, per-step elapsed time, the number of relations changed/failed, a live progress and rough time-left estimate for the long `apoc.periodic.iterate` steps, and the number of relationships in the database before and after the run. **Stop** interrupts the running statement (it is rolled back). The first row refreshes `RelationNumberOfReferences`/`RelationNumberOfSentences` from Postgres (only where the Postgres count is larger). Log in `logs/curation_logs/`. |
| **Update relations** | Three steps, run together or independently: **1.** refresh `RelationNumberOfSentences`/`RelationNumberOfReferences` of every Neo4j relation whose count differs from Postgres **and copy the other relation properties** (`Source`, `Effect`, `CellLineName`, `CellType`, `ChangeType`, `Mechanism`, `ModificationType`, `NCT_ID`, `Organ`, `Organism`, `QuantitativeType`, `Tissue`; mapping `POSTGRES2NEO4J_RELPROPS` in `PSnx2Neo4j.py`) from the Postgres references matched by `RelationID`: a missing property is set to the value, a single value becomes a list `[old, new]`, a list gets the new value appended, and values already present are not added again; **2.** replace list-valued counts (left on relations that exist only in Neo4j and were merged by Curate) by the **sum** of the list; **3.** **Bibliometric credibility**: write the Neo4j relation property `Bibliometric credibility` from the Postgres column `scopus_data.relation_score` (`reference.unique_id = scopus_data.reference_id`, `reference.id` = `RelationID`); a relation merged by Curate (several RelationIDs) gets the **maximum** score; the value is replaced, up-to-date relations are not written. Step 2 runs after step 1; step 3 is independent. Step 3 needs an index on `scopus_data(reference_id)` to be fast. |
| **Node citation count** | For each ticked relation type counts the distinct references of the relations of every node and stores the number with the node in Postgres as `Citation density (<relation type>)`. Nodes that already have it are skipped unless **Refresh all nodes** is ticked. Configurable number of Postgres workers; Stop; log in `logs/node_citation_logs/`. |
| **Relation Citation enrichment** | For every relation of each ticked type calculates `2 · RelationNumberOfReferences / (Node1CitationDensity + Node2CitationDensity)` (Medscan references only) and writes it to Neo4j as `CitationEnrichement` (run Node citation count first). **Refresh all relations** rescoring; log in `logs/relation_citation_logs/`. **📈 Plot distribution** opens a dialog that lists all relation types alphabetically; tick any number of them to overlay their distributions, each normalised to probability density, drawn in the colour (and solid/dashed line style) the type has in the graph. A legend shows the relation counts and the out-of-range share, hovering shows the type, a click highlights a curve in yellow, and a two-handle slider zooms into a region of the x axis (the window is re-read from Neo4j with the same number of bins). |
| **Relation confidence** | For each ticked relation type gives every relation the empirical p-value (× 100) of its `CitationEnrichement` among the relations of the type and stores it in Neo4j as `Assertion confidence` (shown in the relation tooltip next to the reference count); log in `logs/relation_confidence_logs/`. |
| **Reload schema** | Reads the labels, relation types, property keys and the list of reference Sources from the databases again (they are cached). |
| **Statistics** | Neo4j totals, counts per node label and relation type, property keys, Postgres snippet/article/journal counts, and a background-loaded **BySource** tab with a relation-type × Source count table. All values are cached (per user and database, also across server restarts, in `statistics_cache.json`) and recalculated only when you press **Refresh Neo4j** or **Refresh Postgres** (separate buttons — the Postgres counts are slow and change rarely); the dialog shows when each database's values were calculated. **Copy** puts the active tab on the clipboard (tables tab-separated). |

> Curate steps merge and delete relations and cannot be undone — back up the database first and try new steps on a copy. Update relations, Relation Citation enrichment and Relation confidence overwrite relation properties in Neo4j; Node citation count overwrites node attributes in Postgres.

### AI Agent

Click **🤖 AI Agent** to open the chat panel. The agent can:

- Translate natural-language questions into Cypher or read-only PostgreSQL and run them, reporting an exact result count (never an estimate from a truncated sample).
- Visualize results as a new graph, added to your current graph, a Sankey diagram, or a Nodes/Relations/References table — always asking which you want rather than picking for you, and never silently replacing a graph view you've already built.
- Look up and navigate the ontology (`is_a`/`part_of` hierarchy) to resolve ambiguous terms.
- Search PubMed live and turn results into references for a new relation.
- Propose a new or updated relation (`write_relation`) or a batch of property updates (`batch_update`, e.g. inferring Effect sign from literature) — both always go through a human-confirmation step (a chat card you check and approve) before anything is written to Neo4j.
- Learn your terminology over time via **Vocabulary** (chat panel → 🧠) — map a term you use (e.g. "drugs") to the correct Neo4j label(s), once, and every future question resolves it automatically.
- Follow curated query patterns via **Cypher Examples** (chat panel → 📚) — a shared, editable library (`cypher_examples.json`) of worked Cypher patterns and house conventions (label unions, `coalesce()` usage, ontology-aware filters, shortest-path pitfalls, etc.) that the agent consults per question so it doesn't have to rediscover them from scratch each time.
- Save and reload named chat/workflow sessions via **Library** (chat panel → 📁), and run configurable multi-step pipelines via **Pipeline Configuration** (chat panel → ⚙).

Supported LLM providers: Anthropic Claude (native SDK), Google Gemini (OpenAI-compatible endpoint), and any other OpenAI-compatible API. The provider **URL** is set up by an admin (⚙ Settings ▾ → Agentic AI / LLM) the same way the Neo4j and Postgres connection URLs are set up under URL Connections for Database Endpoints — admin-managed once, shared by everyone — and each user then picks a provider from that admin-approved list and supplies their own API key/model/temperature under My Connection. A user cannot point the agent at an arbitrary, unlisted URL.

---

## Release 4.0.0 — what's new

- **Database menu:** Update relations got a third step, **Bibliometric credibility** (`scopus_data.relation_score` → relation property; maximum over the RelationIDs of a merged relation). New tools **Node citation count**, **Relation Citation enrichment** (with **Plot distribution**: overlaid, area-normalised density curves in the graph's relation-type colours and line styles, tooltip, yellow highlight, zoom slider, out-of-range counts) and **Relation confidence**; new **SQL2Cypher** and **Cypher2SQL** with their own histories; **Ask LLM** in the SQL editors; **Reload schema** also reloads the Source list.
- **Relation dialogs:** delete-old-relation prompt with parallel delete and save, Effect arrows, full-text tooltips, Source in the reference search.
- **Text2graph** and a fix for tabs left showing "Naming…".
- **Security and release:** dependency audit clean (`npm audit`), path and executable-name checks added to the ranking-sheet and Medscan code, XML parsed with `defusedxml`, MD5 uses flagged as non-security, the one-time admin password is printed to the console only (not through a logger); the upload list now includes every file the app imports (`public/lib/rc-plot.js`, `medscan_markup.py`, `MedscanAPI/medscan.py`, the GitHub scripts).
- Python dependencies added: `textblob` (Medscan wrapper), `pypdf` (text of PDF articles).
- **Summarize recent articles for a relation** (right-click a relation): searches Europe PMC (NCBI PubMed/PMC as backup) and, with your key, ScienceDirect at the same time; a relation that is not from ClinVar uses its 10 most recent supporting references. For **ClinVar variant relations** the variant is looked for in the text itself (see the Security and search notes below): every article found by a mutation search is read in full (PMC XML with its tables, ScienceDirect XML with its tables, else the PDF) and the sentences that name the mutation are shown with the sentence before and after (or the table legend and row), without the LLM; only articles found by the protein-and-disease search go to the LLM. Each article has a Europe PMC link; the green-blue node names in the answer select the node by id or, in another subgraph tab, by URN.
- **Database menu, unchanged in behaviour but documented together:** Import RNEF, Curate and Update relations (the former Refresh Reference count) are described in the Database maintenance table above and in the User Manual, sections 11.2 to 11.4.
- **Settings → Elsevier** (renamed from Medscan) has two tabs: **NLP** (licence key, installation directory and cartridges of the local Elsevier NLP) and **ScienceDirect** (your Elsevier API key from dev.elsevier.com, stored per user on the server and never returned to the browser; an optional **institutional token**, sent as X-ELS-Insttoken, lets the full text of subscribed ScienceDirect articles be downloaded too). **Summarize 10 recent articles** now searches Europe PMC (with the NCBI fallback) and ScienceDirect (Search V2, `PUT /content/search/sciencedirect`, abstracts from Article Retrieval) in parallel, merges them by DOI and shows the newest first.
- Article searches build their terms from the entity names: up to 10 names are used as they are; an entity with more aliases (a disease has dozens) gets a shorter list in which one-word names (gene symbols, ids) stay and long phrases are cut to the cores that most aliases share, without generic words such as syndrome or disease and with plurals and spellings merged ("hereditary tumor", "familial tumor", "hereditary cancer"). The query that was used is printed under the heading of the summary.

---

## Sample Cypher queries

```cypher
// 50 relations
MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 50

// Genes connected to a protein
MATCH (g:Gene)-[r]->(p:Protein {name:'TP53'}) RETURN g, r, p LIMIT 30

// Paths up to 2 hops from a node
MATCH path=(a {name:'BRCA1'})-[*1..2]-(b) RETURN path LIMIT 40

// Small molecules in a pathway
MATCH (s:SmallMol)-[r]-(t) RETURN s, r, t LIMIT 50

// Fastest way to check if two entities are connected
MATCH p = shortestPath((a)-[:DirectRegulation|Binding*1..3]-(b))
WHERE toLower(a.Name) = toLower('panobinostat') AND toLower(b.Name) = toLower('H3')
RETURN p
```

Ask the AI agent the same questions in plain English and it will build and run the equivalent (or better) query for you.

---

## Running on a shared server

```bash
# Ubuntu/Debian — install Node.js and Python
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs python3 python3-pip

cd /path/to/graph-explorer
npm install
pip install -r Python/requirements_agent.txt
node Node/server.js
```

To keep the server running after logout, use **pm2**:
```bash
npm install -g pm2
pm2 start Node/server.js --name graph-explorer
pm2 save && pm2 startup
```

Colleagues connect at: `http://<server-ip>:3000`

---

## Releasing to GitHub

```bash
# the token is read from the GITHUB_TOKEN environment variable or from GithubToken.txt, never from a source file
node Node/github-upload.js [--dry-run]     # three repositories in one run; unchanged files are skipped
node Node/github-download.js [--dry-run]   # restore the project from GitHub (SOURCE=elsevier for the other repo)
```

- Before a release run `npm run check:syntax` and `npm audit --omit=dev`, then `npm run release:dry-run` (lists what would be uploaded or updated; nothing is sent). A new source file is only published if it is in the `FILES` list of `github-upload.js`: after adding a file that another file imports, check the dry run shows it.
- `github-upload.js` publishes the file list at the top of the script to `AntonYuryev/GraphExplorer4Neo4jPostgres` and `elsevier-health/psg-graphexplorer-neo4j-postgres`, and syncs `Python/ResnetGraph/ElsevierAPI` plus `GraphCurator.cypher` to `AntonYuryev/ElsevierAPI_Project`. Add a new source file to that list when you add one.
- `github-download.js` downloads every file in the repository tree and never overwrites `settings*.json`, `users*.json` or `GithubToken.txt`.
- The token needs the `repo` scope (plus `workflow` to publish `.github/workflows/codeql.yml`). Keep `GithubToken.txt` out of Git (it is in `.gitignore`).
- Pushes to GitHub run CodeQL (`.github/workflows/codeql.yml`) for JavaScript/TypeScript and Python.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `node: command not found` | Install Node.js ≥ 18 from https://nodejs.org |
| `Cannot find module 'express'` | Run `npm install` inside the project folder |
| Agent panel shows "disconnected" | Check that Python 3.10+ and `pip install -r Python/requirements_agent.txt` succeeded; check the server console for `[agent]` startup logs |
| RNEF conversion fails | Ensure Python 3 is installed and on PATH |
| Cannot reach Neo4j / PostgreSQL | Check VPN; update credentials via ⚙ Settings ▾ → Database → Databases |
| "Connection test failed" in settings | Verify host, port, and credentials; check VPN |
| Port 3000 already in use | `PORT=3001 node Node/server.js` (Mac/Linux) · `set PORT=3001 && node Node/server.js` (Windows) |
| Session expired after 12 hours | Log in again; save your work with File → Save Subgraph before long breaks |
| Agent query times out | The agent now applies a 25-second server-side Cypher timeout and reports the exact query that timed out in chat so you (or the agent, on retry) can narrow it — e.g. add `shortestPath()`/`allShortestPaths()` instead of an unbounded variable-length match |
| Curate/Refresh fails with `There is no procedure with the name apoc...` | Install the APOC plugin on the Neo4j server and allow the procedures used by `GraphCurator.cypher` |
| Curate step reports failed operations | Failed batches are rolled back; the log shows the error messages — fix the cause and run the step again |
| `Unsafe PostgreSQL schema name rejected` on start | Open `settings.json` and replace the schema placeholder with your actual PostgreSQL schema name, then restart |

---

## Security notes

- Credentials live only in `settings.json`/`users.json`, both gitignored; `settings.example.json` is the committed template. **Never commit real credentials.**
- The agent service (`agent_service.py`) binds to `127.0.0.1` only and is reachable exclusively through `server.js`'s own reverse proxy, which stamps a trusted username header the browser cannot forge.
- `/api/sql-query` (admin only) accepts `SELECT`/`WITH`/`EXPLAIN` and `CREATE INDEX`; the agent's `postgres` action is `SELECT`/`WITH`-only. No INSERT/UPDATE/DELETE or other DDL.
- The agent's LLM provider URL is resolved against the admin-managed allowlist (the `providers` list set up under Agentic AI / LLM, conceptually the same admin-only tier as the URL Connections for Database Endpoints setting) — a request naming a URL not on that list is rejected, so a user cannot redirect the agent's outbound API calls to an arbitrary host.
- **Which relations get the variant-specific search.** Only a relation whose Source is **ClinVar** gets the variant treatment below (the variant's names and its protein's names, three phases, the variant looked for in the article text). Any other relation, also one with a GeneticVariant, takes the regular route: when it has at least as many supporting references as articles are wanted (10), those references are looked up (the browser sends them newest first) and the 10 most recent are summarised, with no search at all (Europe PMC, ScienceDirect and PubMed are not searched); with fewer references the search fills up the page as before.
- **ClinVar / variant relations: three sequential search phases.** Phase 1 runs in Europe PMC (with the NCBI PubMed fallback) and in ScienceDirect at the same time; phase 2 runs only when neither found articles in phase 1, and phase 3 only when neither found articles in phase 2. The phases: **1)** any form of the variant name (rsID, `c.4106A>G`, `p.Gln1369Arg`, `p.Q1369R`, `4106A>G`, `Gln1369Arg`, `Q1369R`) AND the disease; **2)** any form of the variant name AND the protein the variant changes (names and aliases); **3)** the protein (names and aliases) AND a general genetics word AND the disease (title or abstract). The disease names are pruned so that a phrase that a shorter phrase of the group already finds is left out (`bulbar motor neuron` next to `motor neuron`), as are lower-case single words that are only pieces of a kept phrase. ScienceDirect limits a query to 8 Boolean connectors (the website refuses more) and the API to 500 characters, so a ScienceDirect query takes at most 5 variant names, 4 protein or disease names (3 protein names in phase 3) and is shortened from the end of its longest group of terms until it fits. The note under the heading shows every query, which one found the articles and how many articles it matched (Europe PMC `hitCount`, ScienceDirect `resultsFound`).
- **Articles found by a mutation search (phases 1 and 2) are not summarised by the LLM.** Their full text is downloaded in parallel and searched by plain text matching: the variant's rsID always counts; a piece of its HGVS name (`c.497A>G`, `p.Asp166Gly`, `D166G`) counts when the text also names the gene. The full text comes from PMC (NCBI efetch first, Europe PMC as fallback), from ScienceDirect (Article Retrieval, with your key) or, when there is no XML, from the article's PDF (Europe PMC `api/fulltextRepo` metadata and a signed link, or the free PDF link of the record; at most 30 MB and 300 pages). Tables are searched too: the matching row is shown with the table legend and column headings. PDFs whose font maps character codes to the wrong letters (a shift of 31) are repaired before the search. Supplementary files are not searched. An article that was found but whose text is not available to the app is listed under "found by the mutation search, but no sentence could be extracted".
- **The AI agent never writes to the database on its own.** Its free-form `cypher` action, its `render` action and the workflow `text2cypher` step are checked in code (`cypher_guard.py`) before anything runs: a statement with a write clause (`CREATE`, `MERGE`, `SET`, `DELETE`, `REMOVE`, `DROP`, `FOREACH`, `LOAD CSV`, `IN TRANSACTIONS`) or a write/administration procedure (`apoc.create`, `apoc.cypher.doIt`, `dbms.*`, ...) is refused, logged as `Agent write Cypher BLOCKED`, and shown to you instead, so you can load it into the Cypher editor, review it and run it yourself (the Run button is the approval). The check is conservative: a statement it cannot show to be read-only is refused. Structured writes (`write_relation`, `batch_update`) always require an explicit UI confirmation. The agent's PostgreSQL connection is a read-only session, so the database refuses a write even inside a `WITH` query.
- PDFs are downloaded only from https addresses that resolve to public IP addresses (redirects are checked too), must start with `%PDF`, and are limited in size and pages; PMC ids put into a URL are validated first. A site that answers with a browser check instead of a PDF is not worked around.
- JWT tokens expire after 12 hours; passwords are bcrypt-hashed; login is rate-limited.
- HTTP security headers (CSP, HSTS, X-Frame-Options, etc.) are set by `helmet`.
- Internal error messages are never forwarded to the client in production mode.
- The first admin password is random and shown once on the server console; change it immediately.
- Database → Import RNEF / Curate / Update relations, SQL and user management are admin-only; imports read local server paths with the `.rnef`/`.xml` extensions only, and every database action runs under the signed-in user's own credentials.
- JWTs are signed and verified with HS256 only; the signing secret comes from `JWT_SECRET` or is generated once and stored in `settings.json`.
- Postgres connections use TLS. The settings.json that the app generates (and `settings.example.json`) set `"allowSelfSigned": true` under `postgres`, which accepts a self-signed or private-CA certificate; set it to `false` (or remove it) and set a trusted certificate to verify the server strictly. `PG_SSL_ALLOW_SELF_SIGNED=1` has the same effect as the setting.
- GitHub tokens are never stored in source files; `github-upload.js`/`github-download.js` read `GITHUB_TOKEN` or the gitignored `GithubToken.txt`.
- `npm audit` reports no known vulnerabilities in the production dependencies, and CodeQL (`security-extended`) runs on every push, pull request and weekly.
- File and executable names that come from a request or from a configuration file (ranking sheet names, the programs named by a Medscan `locscan.ini`) are checked to be plain names inside their own folder before they are used; PubMed XML is parsed with `defusedxml`.
- Relation-type names that are placed into Cypher (Node citation count, Relation Citation enrichment and its distribution plot, Relation confidence) must be in the database schema and are never taken from the request as-is.
