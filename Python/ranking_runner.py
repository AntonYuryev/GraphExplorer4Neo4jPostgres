"""
Ranking -> Indications for targets. Started by the App (server.js, /api/ranking/indications/*) as:

  python ranking_runner.py <job.json>

job.json (written by the App, deleted here as soon as it has been read since it
contains database credentials):
  {
    "mode":           "check" | "run",
    "APIconfig":      { ... built by the App from the user's Neo4j/Postgres settings, the same
                        builder Import RNEF uses ... },
    "targets_config": { "targets": [...], "indication_types": [...], ... }   (keys as in targets_config.json)
    -- "run" only --
    "out_dir":        "<folder for result.json and ranking.xlsx>",
    "log_file":       "<path of the log file to create>"
  }

"check": finds which of targets_config["targets"] exist in the database (Name or Alias, case-insensitive) and prints
         one line  @@CHECK {"found": [...], "missing": [...], "total": N}.
"run":   TargetIndicationsNeo4j.runIndications4targets(APIconfig, targets_config) -> {sheet_name: DataFrame}, then
         writes out_dir/result.json (what the results view shows) and out_dir/ranking.xlsx (Export to Excel).
         Progress messages go to stdout (the App streams them to the dialog) and to log_file. A user-readable failure
         is printed as  @@ERROR {"kind": ..., "message": ..., "targets": [...]}  and the stack trace goes ONLY to the log.
Credentials are never printed or logged.
"""
import json
import os
import re
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)   # makes the `ResnetGraph...` package importable

MAX_TARGETS = 10
EXCEL_SHEET_MAX = 31
EXCEL_CELL_MAX = 32000          # Excel allows 32,767 characters per cell
INPUT_SHEET = 'Input'
GRAPH_FILE = 'graph.json'
MODE_LABEL = {-1: 'antagonist', 1: 'agonist', 0: 'both'}


class UserError(Exception):
    """A failure the user can understand and act on; shown in the dialog without a stack trace."""
    def __init__(self, kind, message, targets=None):
        super().__init__(message)
        self.kind = kind
        self.targets = list(targets or [])


def _emit(tag, payload):
    print(f'@@{tag} ' + json.dumps(payload, ensure_ascii=False, default=str), flush=True)


def clean_targets(names):
    """Trims, drops blanks, drops duplicates (case-insensitive, first spelling kept), keeps the order."""
    out, seen = [], set()
    for n in names or []:
        n = str(n).strip()
        if n and n.lower() not in seen:
            seen.add(n.lower())
            out.append(n)
    return out


# ───────────────────────────── check ─────────────────────────────
def check_targets(APIconfig: dict, names: list) -> dict:
    """Which of the names exist in Neo4j as a Name or an Alias of a protein-type node."""
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.PSnx2Neo4j import neo4j_nx
    from ResnetGraph.ElsevierAPI.api.ResnetAPI.NetworkxObjects import PROTEIN_TYPES
    names = clean_targets(names)
    neo4j = neo4j_nx(APIconfig)
    names2nodes = neo4j.find_nodes_by_names(names, PROTEIN_TYPES)
    nodes = [n for ns in names2nodes.values() for n in ns]
    known = set()
    for node in nodes:
        for prop in ('Name', 'Alias'):
            known.update(str(v).lower() for v in node.get_props(prop))
    found = [n for n in names if n.lower() in known]
    missing = [n for n in names if n.lower() not in known]
    # search string -> the name(s) of the node(s) it matched: a node whose Name equals the string first, otherwise the nodes
    # that have it as an Alias (the same order as the lookup itself)
    matches = []
    for n in names:
        low = n.lower()
        by_name = [str(node.name()) for node in nodes if low in {str(v).lower() for v in node.get_props('Name')}]
        by_alias = [str(node.name()) for node in nodes if low in {str(v).lower() for v in node.get_props('Alias')}]
        found_names = list(dict.fromkeys(by_name or by_alias))
        matches.append({'search': n, 'found': found_names})
    return {'found': found, 'missing': missing, 'total': len(names), 'matches': matches}


# ───────────────────────────── results ─────────────────────────────
def _jsonable_cell(v):
    import math
    if v is None:
        return None
    if isinstance(v, float):
        return None if (math.isnan(v) or math.isinf(v)) else v
    if isinstance(v, (str, int, bool)):
        return v
    try:
        import numpy as np
        if isinstance(v, np.generic):
            return _jsonable_cell(v.item())
    except ImportError:
        pass
    if isinstance(v, (list, tuple, set, frozenset)):
        return ', '.join(str(x) for x in v)
    return str(v)


def sheets_to_json(report: dict) -> dict:
    """{name: DataFrame} -> {name: {"columns": [...], "rows": [[...], ...]}} in the order of the dict."""
    out = {}
    for name, frame in report.items():
        cols = [str(c) for c in frame.columns]
        rows = [[_jsonable_cell(v) for v in rec] for rec in frame.itertuples(index=False, name=None)]
        out[str(name)] = {'columns': cols, 'rows': rows}
    return out


def excel_sheet_name(name: str, used: set) -> str:
    """Excel sheet names: at most 31 characters, none of  : \\ / ? * [ ]  and not starting/ending with an apostrophe;
    unique (case-insensitively) inside the workbook."""
    base = re.sub(r'[:\\/?*\[\]]', '_', str(name)).strip().strip("'") or 'Sheet'
    base = base[:EXCEL_SHEET_MAX]
    cand, i = base, 2
    while cand.lower() in used:
        suffix = f' ({i})'
        cand = base[:EXCEL_SHEET_MAX - len(suffix)] + suffix
        i += 1
    used.add(cand.lower())
    return cand


def input_frame(targets_config: dict):
    """The 'Input' worksheet: one row per targets_config key."""
    import pandas as pd
    rows = []
    for k, v in targets_config.items():
        if k == 'mode_of_action':
            shown = f'{v} ({MODE_LABEL.get(v, v)})'
        elif isinstance(v, (list, tuple)):
            shown = ', '.join(str(x) for x in v)
        elif isinstance(v, dict):
            shown = json.dumps(v, ensure_ascii=False)
        else:
            shown = v
        rows.append({'Parameter': k, 'Value': shown})
    return pd.DataFrame(rows, columns=['Parameter', 'Value'])


def _excel_safe(frame):
    """Copy of the frame whose cells Excel can store (lists -> text, no NaN/inf, cells <= 32,000 characters)."""
    import pandas as pd
    safe = pd.DataFrame({str(c): [_jsonable_cell(v) for v in frame[c].tolist()] for c in frame.columns})
    safe.columns = [str(c) for c in frame.columns]
    for c in safe.columns:
        safe[c] = safe[c].map(_excel_text)
    return safe


_HYPERLINK_RE = re.compile(r'^=HYPERLINK\("((?:[^"]|"")*)","((?:[^"]|"")*)"\)$', re.I)


def _excel_text(v):
    """A string cell Excel can open: text that starts with '=' would be written as a formula (a snippet like
    '= ID{1}-induced ...' makes Excel report a corrupt file), and HYPERLINK() arguments are limited to 255 characters."""
    if not isinstance(v, str):
        return v
    if v.startswith('='):
        m = _HYPERLINK_RE.match(v)
        if m and len(m.group(1)) <= 255 and len(m.group(2)) <= 255:
            return v
        v = m.group(2).replace('""', '"') if m else ' ' + v      # too long for HYPERLINK: keep the text; other '=' text stays text
    return v[:EXCEL_CELL_MAX] if len(v) > EXCEL_CELL_MAX else v


def write_excel(path: str, report: dict, targets_config: dict) -> list:
    """One workbook: sheet 'Input' (the targets_config values) first, then one sheet per DataFrame. Returns the sheet names written."""
    import pandas as pd
    used, written = set(), []
    with pd.ExcelWriter(path, engine='xlsxwriter') as writer:
        name = excel_sheet_name(INPUT_SHEET, used)
        input_frame(targets_config).to_excel(writer, sheet_name=name, index=False)
        writer.sheets[name].set_column(0, 0, 24)
        writer.sheets[name].set_column(1, 1, 60)
        written.append(name)
        for sheet, frame in report.items():
            name = excel_sheet_name(sheet, used)
            _excel_safe(frame).to_excel(writer, sheet_name=name, index=False)
            written.append(name)
    return written


# ───────────────────────────── run ─────────────────────────────
def _redacted(cfg: dict) -> dict:
    """The run configuration for the log. targets_config holds no credentials; anything that looks like one is hidden anyway."""
    return {k: ('***' if re.search(r'pass|psw|pwd|secret|token|key', k, re.I) else v) for k, v in cfg.items()}


def _classify(exc: BaseException):
    """(kind, message) for failures the user can act on, else None."""
    text = f'{type(exc).__module__}.{type(exc).__name__} {exc}'
    low = text.lower()
    m = re.search(r"Database does not exist\. Database name: '([^']+)'", text)
    if m:
        return 'connection', f"The Neo4j database '{m.group(1)}' does not exist. Check Settings → My Connection."
    m = re.search(r"Couldn't connect to ([\w.\-]+:\d+).*?\[(\w+)\]", text, re.S)
    if m:
        why = 'did not answer (connection timed out - check the VPN / network and try again)' if m.group(2) == 'TimeoutError' else f'refused the connection ({m.group(2)})'
        return 'connection', f'Neo4j at {m.group(1)} {why}.'
    if re.search(r'serviceunavailable|authError|connection refused|could not connect|unable to retrieve routing|'
                 r'name or service not known|getaddrinfo|timed out|operationalerror|connectionerror', text, re.I):
        which = 'Postgres' if re.search(r'psycopg|postgres|operationalerror', low) else 'Neo4j'
        return 'connection', f'Cannot connect to {which}. Check your connection settings and that the database is reachable.'
    if 'authenticat' in low or 'unauthorized' in low:
        return 'connection', 'Neo4j rejected the user name or password (Settings → My Connection).'
    return None


SHEETS_DIR = 'sheets'


def write_result_files(out_dir: str, sheets: dict) -> None:
    """One file per sheet (sheets/<name>.json) so the server can send a sheet without loading the others
    (the snippets sheets can have 100 000+ rows); result.json is only the small index."""
    sdir = os.path.join(out_dir, SHEETS_DIR)
    os.makedirs(sdir, exist_ok=True)
    import ranking_paginate
    for name, sheet in sheets.items():
        if len(sheet['rows']) > ranking_paginate.PAGE_THRESHOLD:     # big (snippets) sheets: pages of 1000 rows only
            ranking_paginate.write_pages(sdir, name, sheet['columns'], sheet['rows'])
            continue
        with open(os.path.join(sdir, name + '.json'), 'w', encoding='utf-8') as f:
            json.dump(sheet, f, ensure_ascii=False, default=str, indent=2)
    index = {n: {'columns': s['columns'], 'rows': len(s['rows'])} for n, s in sheets.items()}   # 'rows' counts the WEIGHTS row too
    with open(os.path.join(out_dir, 'result.json'), 'w', encoding='utf-8') as f:
        json.dump({'sheetFiles': True, 'sheets': index}, f, ensure_ascii=False, default=str, indent=2)


def run_ranking(APIconfig: dict, targets_config: dict, out_dir: str, max_workers: int = None) -> dict:
    """Runs the ranking and writes result.json / ranking.xlsx / graph.json into out_dir. Returns {"sheets": [{name, rows, columns}]}.
    max_workers: most threads the ranking may use for its parallel database work (1 = fully sequential);
    None keeps the default of Indications4targets (min(4, number of tasks))."""
    names = clean_targets(targets_config.get('targets'))
    if not names:
        raise UserError('input', 'Enter at least one target.')
    if len(names) > MAX_TARGETS:
        raise UserError('input', f'Enter at most {MAX_TARGETS} targets.')
    targets_config = dict(targets_config, targets=names)

    chk = check_targets(APIconfig, names)
    if not chk['found']:
        raise UserError('targets', 'None of the targets was found in the database: ' + ', '.join(chk['missing']) + '.', chk['missing'])
    if chk['missing']:
        # the run goes on with the targets that exist; the dialog already told the user which are missing
        print(f'Targets not found in the database and skipped: {", ".join(chk["missing"])}', flush=True)
        targets_config['targets'] = chk['found']
        keep = {n.lower() for n in chk['found']}
        tn = targets_config.get('target_names')
        if isinstance(tn, dict):
            targets_config['target_names'] = {k: v for k, v in tn.items() if str(k).lower() in keep}
        elif isinstance(tn, (list, tuple)):
            targets_config['target_names'] = [k for k in tn if str(k).lower() in keep]
        if isinstance(targets_config.get('partners'), dict):
            targets_config['partners'] = {k: v for k, v in targets_config['partners'].items() if str(k).lower() in keep}

    from ResnetGraph.ElsevierAPI.api.ResnetAPI import TargetIndicationsNeo4j as ti_module
    if max_workers and hasattr(ti_module, 'Indications4targets'):
        ti_module.Indications4targets.max_workers = int(max_workers)
        print(f'Ranking will use at most {int(max_workers)} worker thread(s) per parallel step', flush=True)
    os.makedirs(out_dir, exist_ok=True)
    # graph.json: the relations behind the RefCount cells (the results window opens them as snippets / a graph)
    report = ti_module.runIndications4targets(APIconfig, targets_config, os.path.join(out_dir, GRAPH_FILE))
    if not isinstance(report, dict) or not any(len(f) for f in report.values()):
        raise UserError('empty', 'No indications were found for ' + ', '.join(targets_config['targets']) +
                        ('. Try turning on the "Predict indications from ..." options.' if not (targets_config.get('add_biomarker_indications') or targets_config.get('add_modulators_indications') or targets_config.get('add_cells_indications')) else '.'), targets_config['targets'])

    sheets = sheets_to_json(report)
    write_result_files(out_dir, sheets)
    write_excel(os.path.join(out_dir, 'ranking.xlsx'), report, targets_config)
    return {'sheets': [{'name': n, 'rows': len(s['rows']), 'columns': len(s['columns'])} for n, s in sheets.items()]}


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except AttributeError:
            pass

    if len(sys.argv) != 2:
        print('Usage: python ranking_runner.py <job.json>')
        return 2
    with open(sys.argv[1], 'r', encoding='utf-8') as f:
        job = json.load(f)
    if os.environ.get('RANKING_KEEP_JOB') != '1':   # =1 only for debugging under VS Code: the saved job file is reused
        try:
            os.remove(sys.argv[1])          # credentials: don't leave the file behind
        except OSError:
            pass

    api_config = job['APIconfig']
    cfg = job.get('targets_config') or {}
    mode = job.get('mode', 'run')

    if mode == 'check':
        sys.stderr = sys.stdout
        try:
            _emit('CHECK', check_targets(api_config, cfg.get('targets')))
            return 0
        except BaseException as e:
            traceback.print_exc(file=sys.stderr)
            c = _classify(e)
            _emit('ERROR', {'kind': c[0] if c else 'error', 'message': c[1] if c else f'Could not check the targets: {e}'})
            return 1

    out_dir = job['out_dir']
    log_path = job['log_file']
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    log = open(log_path, 'w', encoding='utf-8')
    real_stdout = sys.stdout
    real_stderr = sys.stderr

    class Tee:                           # stdout -> dialog AND log file
        def write(self, data):
            log.write(data)
            real_stdout.write(data)
        def flush(self):
            log.flush()
            real_stdout.flush()

    sys.stdout = Tee()
    sys.stderr = sys.stdout
    started = time.time()
    code = 0
    try:
        import logging
        logging.getLogger('neo4j.notifications').setLevel(logging.ERROR)
        print(f'Ranking: indications for targets - started {time.strftime("%Y-%m-%d %H:%M:%S")}', flush=True)
        print('Run configuration: ' + json.dumps(_redacted(cfg), ensure_ascii=False), flush=True)   # no credentials
        mw = job.get('max_workers') or os.environ.get('RANKING_MAX_WORKERS')
        summary = run_ranking(api_config, cfg, out_dir, int(mw) if mw else None)
        _emit('RESULT', summary)
        print(f'Ranking finished OK in {time.time() - started:.1f}s - ended {time.strftime("%Y-%m-%d %H:%M:%S")}', flush=True)
    except UserError as e:
        log.write(traceback.format_exc())            # the stack trace goes to the log only
        _emit('ERROR', {'kind': e.kind, 'message': str(e), 'targets': e.targets})
        code = 1
    except BaseException as e:
        log.write(traceback.format_exc())
        c = _classify(e)
        _emit('ERROR', {'kind': c[0] if c else 'error',
                        'message': c[1] if c else f'The ranking failed: {type(e).__name__}: {e}. The log file has the details.'})
        code = 1
    finally:
        print(f'Duration {time.time() - started:.1f}s', flush=True)
        sys.stdout = real_stdout
        sys.stderr = real_stderr
        log.close()
    return code


if __name__ == '__main__':
    sys.exit(main())
