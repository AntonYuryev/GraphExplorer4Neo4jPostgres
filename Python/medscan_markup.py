"""
medscan_markup.py - marks up the entities of a text with a local Elsevier NLP (MedScan) installation.

The sentence pipeline is the one of the locscan.ini of the cartridge (NLPmanager, runSentencePipeline in main.js):
    [input] sentence:=${MEDSCAN} -a -- ${rq} | ${PROTGLUE} | ${CONCEPTSCAN}
Only the stages BEFORE conceptscan are run (MedScan, then reglue): what goes into conceptscan is the entity markup
    msrc <TAB> ... ID{msid,msid=words in the sentence} ...
Used by the Build graph chat ("Find entities").
"""
import os, re, subprocess, threading, time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

CARTRIDGE = 'Standard'
ORGANISM = 'Mammal'
MAX_SENTENCES = 200
MAX_SENTENCE_LEN = 3500
STAGE_TIMEOUT = None  # no time limit: the cartridges with big dictionaries (GeneticVariant) are slow

_ID_RANGES = {0: 'Protein', 1: 'SmallMol', 2: 'CellObject', 3: 'Complex', 4: 'CellProcess', 5: 'Virus', 6: 'Tissue',
              7: 'Organism', 8: 'Organ', 9: 'Disease', 10: 'CellType', 11: 'CellLineName', 12: 'FunctionalClass',
              13: 'Treatment', 15: 'ClinicalParameter', 16: 'MedicalProcedure', 17: 'GeneticVariant',
              18: 'Pathogen', 31: 'Unclassified', 45: 'Domain'}


class MedscanError(Exception):
    pass


# ── locscan.ini interpreter (port of parsePipelineIni / expandIniText / splitIniPipe / iniTokens / iniStage) ──
def _parse_ini(path: str) -> Dict[str, Dict[str, str]]:
    sections: Dict[str, Dict[str, str]] = {}
    current = None
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f.read().splitlines():
            line = line.strip()
            if not line:
                continue
            m = re.match(r'^\[(\w+)\]$', line)
            if m:
                current = m.group(1).lower()
                sections.setdefault(current, {})
                continue
            if current is not None:
                eq = line.find('=')
                if eq > 0:
                    sections[current][line[:eq].strip()] = line[eq + 1:].strip()
    return sections


def _expand(text: str, abbrevs: Dict[str, str]) -> str:
    t = text or ''
    for _ in range(8):
        n = re.sub(r'\$\{([A-Za-z0-9_]+)\}', lambda m: abbrevs.get(m.group(1), m.group(0)), t)
        if n == t:
            break
        t = n
    return t


def _split_pipe(text: str) -> List[str]:
    out, cur, q = [], '', ''
    for c in text or '':
        if q:
            cur += c
            if c == q:
                q = ''
            continue
        if c in ('"', "'"):
            q = c
            cur += c
            continue
        if c == '|':
            out.append(cur.strip())
            cur = ''
            continue
        cur += c
    out.append(cur.strip())
    return [x for x in out if x]


def _tokens(stage: str) -> List[str]:
    return [m.group(1) if m.group(1) is not None else m.group(2) if m.group(2) is not None else m.group(3)
            for m in re.finditer(r'"([^"]*)"|\'([^\']*)\'|(\S+)', stage)]


def _stage(stage_text: str, variables: Dict[str, str], defaults: Dict[str, str], sentence: str) -> Tuple[str, List[str]]:
    def val(k: str) -> str:
        if variables.get(k):
            return variables[k]
        d = defaults.get(k, '')
        env = re.match(r'^\$([A-Za-z_]\w*)$', d)
        if env:
            return os.environ.get(env.group(1), '')
        return '' if d.startswith('<') else d

    toks = _tokens(stage_text)
    args: List[str] = []
    for tok in toks[1:]:
        if tok in ('${rq}', '${rudq}'):
            args.append(sentence)
            continue
        if '$' not in tok:
            args.append(tok)
            continue
        empty = [False]

        def sub(m):
            v = val(m.group(1))
            if not v:
                empty[0] = True
            return v
        t = re.sub(r'\$\{?([A-Za-z])\}?', sub, tok)
        if empty[0] or '$' in t or not t:
            continue
        args.append(t)
    exe = re.sub(r'^\.[\\/]', '', toks[0] if toks else '')
    return exe, args


# ── object names {msid: (name, urn)} ─────────────────────────────────────────────────────────────────────────
_NAMES_CACHE: Dict[str, Dict[str, Tuple[str, str]]] = {}
_NAMES_LOCK = threading.Lock()


def _load_objnames(cartridge_dir: str, install_dir: str) -> Dict[str, Tuple[str, str]]:
    key = cartridge_dir
    with _NAMES_LOCK:
        if key in _NAMES_CACHE:
            return _NAMES_CACHE[key]
        names: Dict[str, Tuple[str, str]] = {}
        paths = [os.path.join(cartridge_dir, 'xfdata', f'{ORGANISM}.ObjectNames.tab'),
                 os.path.join(install_dir, 'user_dict', f'{ORGANISM}.UserNames.tab')]
        for p in paths:
            if not os.path.exists(p):
                continue
            with open(p, 'r', encoding='utf-8', errors='replace') as f:
                for line in f:
                    row = line.rstrip('\r\n').split('\t')
                    if len(row) >= 3:
                        names[row[0]] = (row[1], row[2].strip())
        _NAMES_CACHE[key] = names
        return names


# ── markup parsing ───────────────────────────────────────────────────────────────────────────────────────────
def _strip_nested(s: str) -> str:
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r'ID\{[^{}=]*=([^{}]*)\}', r'\1', s)
    return s


def parse_markup(markup: str, objnames: Dict[str, Tuple[str, str]]) -> List[Dict[str, Any]]:
    """'a ID{356=CD95 ligand} b' -> [{'text':'a '}, {'text':'CD95 ligand','ids':['356'],'entities':[{...}]}, {'text':' b'}]"""
    segs: List[Dict[str, Any]] = []
    pos, n = 0, len(markup)
    while pos < n:
        start = markup.find('ID{', pos)
        if start < 0:
            break
        depth, i = 0, start + 2
        end = -1
        while i < n:
            if markup[i] == '{':
                depth += 1
            elif markup[i] == '}':
                depth -= 1
                if depth == 0:
                    end = i
                    break
            i += 1
        if end < 0:
            break  # broken markup: the rest is plain text
        inner = markup[start + 3:end]
        eq = inner.find('=')
        if eq < 0:
            segs.append({'text': markup[pos:end + 1]})
            pos = end + 1
            continue
        if start > pos:
            segs.append({'text': markup[pos:start]})
        ids = [x.strip() for x in inner[:eq].split(',') if x.strip()]
        text = _strip_nested(inner[eq + 1:])
        use = ids[1:] if len(ids) > 1 else ids   # with several ids the first one is the group of the phrase
        ents = []
        for msid in use:
            name, urn = objnames.get(msid, ('', ''))
            try:
                objtype = _ID_RANGES.get(int(msid) // 1000000, '')
            except ValueError:
                objtype = ''
            ents.append({'msid': msid, 'name': name or text, 'urn': urn, 'type': objtype})
        segs.append({'text': text, 'ids': ids, 'entities': ents})
        pos = end + 1
    if pos < n:
        segs.append({'text': markup[pos:]})
    return segs


# ── running the pipeline ─────────────────────────────────────────────────────────────────────────────────────
def split_sentences(text: str) -> List[str]:
    text = re.sub(r'[*_`#]+', '', text or '')                       # markdown marks
    parts = re.split(r'(?<=[.;])\s+|[\r\n]+', text)
    return [p.strip() for p in parts if p and len(p.strip()) >= 3][:MAX_SENTENCES]


_PROC_SLOTS = threading.BoundedSemaphore(max(2, os.cpu_count() or 4))


def _run(exe_path: str, args: List[str], cwd: str, stdin: Optional[bytes]) -> Tuple[bytes, str, int]:
    try:
        with _PROC_SLOTS:                                           # all cartridges together never run more Medscan processes than the machine has cores
            p = subprocess.run([exe_path] + args, cwd=cwd, input=stdin if stdin is not None else b'',
                               capture_output=True, timeout=STAGE_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise MedscanError(f'{os.path.basename(exe_path)} did not finish in time')
    except OSError as e:
        raise MedscanError(f'Cannot start {exe_path}: {e}')
    return p.stdout, p.stderr.decode('utf-8', errors='replace'), p.returncode


def _msout_of_sentence(cart_dir: str, ini: Dict[str, Dict[str, str]], license: str, user_dir: str, sentence: str) -> Tuple[str, str]:
    """-> (what goes into conceptscan, the output of all stages: the TextMods line may be in any of them)"""
    abbrevs, defaults = ini.get('abbreviations', {}), ini.get('defaults', {})
    definition = ini.get('input', {}).get('sentence:')
    if not definition:
        raise MedscanError('locscan.ini has no "sentence:=" line in [input].')
    variables = {'Q': ORGANISM, 't': license, 'W': user_dir}
    prev: Optional[bytes] = None
    everything: List[str] = []
    for st in _split_pipe(_expand(definition, abbrevs)):
        exe, args = _stage(st, variables, defaults, sentence)
        base = re.sub(r'\.exe$', '', exe, flags=re.I).lower()
        if base == 'conceptscan':
            break                                                   # only the stages up to conceptscan
        exe_file = exe if exe.lower().endswith('.exe') or os.name != 'nt' else exe + '.exe'
        # the stage name comes from locscan.ini: it must be a plain file name that resolves inside the cartridge folder
        cart_real = os.path.realpath(cart_dir)
        exe_path = os.path.join(cart_dir, exe_file)
        if os.path.basename(exe_file) != exe_file or os.path.commonpath([os.path.realpath(exe_path), cart_real]) != cart_real:
            raise MedscanError(f'locscan.ini names a program outside the cartridge folder: {exe_file}')
        if not os.path.exists(exe_path):
            raise MedscanError(f'{exe_file} was not found in {cart_dir}. Check the Elsevier NLP Installation Directory in Settings -> Elsevier.')
        out, err, code = _run(exe_path, args, cart_dir, prev)
        if code != 0 and not out:
            raise MedscanError(f'{base} failed (exit code {code}): {err.strip()[:500]}')
        prev = out
        everything.append(out.decode('utf-8', errors='replace'))
    return (prev or b'').decode('utf-8', errors='replace'), '\n'.join(everything)


# ── abbreviations defined in the text ────────────────────────────────────────────────────────────────────────
# MedScan resolves the abbreviations a text defines itself ("Cancer stem-like cell (CSC) ..."): the output has
#   TextMods <TAB> 22: '(CSC) ' -> ''  130: 'CSC ' -> 'Cancer stem-like cell '
# and the markup of the changed text. Each abbreviation gets the entity MedScan marked for its full form.
_TEXTMODS_RE = re.compile(r"\d+:\s*'([^']*)'\s*->\s*'([^']*)'")


_DEFINITION_RE = re.compile(r"((?:[A-Za-z][\w'-]*[ ]+){0,7}[A-Za-z][\w'-]*)[ ]*\(([A-Z][A-Za-z0-9]{1,9})\)")


def _initials_match(abbr_: str, words: List[str]) -> bool:
    """the letters of the abbreviation are the initials (in order, the first of the first word) of the words: 'CSC' - 'Cancer stem-like cell'"""
    letters = [c.lower() for c in abbr_ if c.isalpha()]
    pieces = [w.lower() for word in words for w in re.split(r'-', word) if w]
    if not letters or not pieces or letters[0] != pieces[0][0]:
        return False
    i = 0
    for piece in pieces:
        if i < len(letters) and piece[0] == letters[i]:
            i += 1
    return i == len(letters)


def definitions_in_text(flat: str) -> List[Tuple[str, str]]:
    """[(abbreviation, full form)] written in the text as 'full form (ABBR)', also those MedScan does not report in TextMods"""
    out = []
    for m in _DEFINITION_RE.finditer(flat):
        words = m.group(1).split()
        abbr_ = m.group(2)
        base = abbr_[:-1] if abbr_.endswith('s') and len(abbr_) > 2 and abbr_[:-1].isupper() else abbr_
        n = len([c for c in base if c.isalpha()])
        for k in range(max(1, n - 1), min(len(words), n + 3) + 1):     # the last k words are the full form
            tail = words[-k:]
            if _initials_match(base, tail):
                out.append((abbr_, ' '.join(tail)))
                break
    return out


def find_abbreviations(cart_dir: str, ini: Dict[str, Dict[str, str]], license: str, user_dir: str, text: str,
                       objnames: Dict[str, Tuple[str, str]]) -> Dict[str, Dict[str, Any]]:
    """{abbreviation: {'full': full form, 'ids': MedScan ids of the marked full form, 'entity': {...}}}"""
    flat = re.sub(r'\s+', ' ', re.sub(r'[*_`#]+', '', text or '')).strip()
    chunks, cur = [], ''
    for part in re.split(r'(?<=[.;])\s+', flat):                  # chunks of whole sentences: the definition and its uses stay together
        if cur and len(cur) + len(part) + 1 > MAX_SENTENCE_LEN:
            chunks.append(cur)
            cur = ''
        cur = (cur + ' ' + part).strip()
    if cur:
        chunks.append(cur)
    found: Dict[str, Dict[str, Any]] = {}
    for ab_, full_ in definitions_in_text(flat):                    # written as "full form (ABBR)" in the text
        if ab_ not in found:
            found[ab_] = {'full': full_, 'ids': None, 'entity': None}
            print(f'abbreviations: {ab_} = {full_} (defined in the text)')
    for chunk in chunks:
        try:
            msout, everything = _msout_of_sentence(cart_dir, ini, license, user_dir, chunk[:MAX_SENTENCE_LEN])
        except MedscanError as e:
            print(f'abbreviations: Medscan failed on a chunk of {len(chunk)} characters: {e}')
            continue                                                 # the abbreviations are an addition: they must not stop the markup
        mods = [(o.strip(' ()'), r.strip()) for line in everything.splitlines() if line.startswith('TextMods')
                for o, r in _TEXTMODS_RE.findall(line)]
        mods = [(a, f) for a, f in mods if f and a and len(a) <= 12 and ' ' not in a and a.lower() != f.lower()]
        print(f'abbreviations: TextMods line {"found" if "TextMods" in everything else "NOT found"} in the Medscan output; abbreviations: {mods}')
        if not mods:
            continue
        m = re.search(r'^msrc\t(.*)$', msout, flags=re.M)
        segs = parse_markup(re.sub(r'\s*CONTEXT\{[^{}]*\}', '', m.group(1).rstrip('\r')), objnames) if m else []
        full2seg = {re.sub(r'\s+', ' ', sg['text']).strip().lower(): sg for sg in segs if len(sg.get('entities', [])) == 1}
        for abbr_, full in mods:
            sg = full2seg.get(re.sub(r'\s+', ' ', full).lower())
            if abbr_ in found and (found[abbr_]['entity'] or not sg):
                continue
            if sg:
                found[abbr_] = {'full': full, 'ids': sg['ids'], 'entity': sg['entities'][0]}
            else:                                                    # the full form is part of a longer marked phrase here: propagate_markup looks for it in the sentences
                found[abbr_] = {'full': full, 'ids': None, 'entity': None}
            print(f'abbreviations: {abbr_} = {full}' + ('' if sg else ' (the entity is looked up for the full form)'))
    # the full form was not a phrase of its own in the text run ("Cancer stem-like cell expansion" is one phrase there): ask MedScan for the full form alone
    for abbr_, info in found.items():
        if info['entity']:
            continue
        try:
            alone, _ = _msout_of_sentence(cart_dir, ini, license, user_dir, info['full'])
        except MedscanError as e:
            print(f'abbreviations: cannot mark up "{info["full"]}": {e}')
            continue
        m = re.search(r'^msrc\t(.*)$', alone, flags=re.M)
        segs = [sg for sg in (parse_markup(re.sub(r'\s*CONTEXT\{[^{}]*\}', '', m.group(1).rstrip('\r')), objnames) if m else []) if sg.get('entities')]
        if len(segs) == 1 and len(segs[0]['entities']) == 1:
            info['entity'], info['ids'] = segs[0]['entities'][0], segs[0]['ids']
            print(f'abbreviations: {abbr_} -> {info["entity"]["name"]} ({info["entity"]["urn"]})')
        else:
            print(f'abbreviations: "{info["full"]}" is not one entity for MedScan: {[sg["text"] for sg in segs]}')
    return found


# ── the same markup for the same names elsewhere in the text ─────────────────────────────────────────────────
def propagate_markup(marked: List[List[Dict[str, Any]]], abbreviations: Dict[str, Dict[str, Any]] = None) -> int:
    """
    MedScan marks an abbreviation only where the sentence gives it the right context ("TET1" next to "O-GlcNAcylates").
    The names it did mark (the words of the single-entity phrases and the database names of all entities) are marked
    in the same way wherever they stand unmarked in the text. Changes `marked` in place; returns the number of added marks.
    """
    key2ent: Dict[str, Tuple[Dict[str, Any], List[str]]] = {}      # name -> (entity, ids of the markup)
    for ab, info in (abbreviations or {}).items():                  # the abbreviations the text defines come first: "CSC" = ID{10000000,10000340=CSC}
        if info.get('entity'):
            key2ent[ab] = key2ent[ab + 's'] = (info['entity'], info['ids'])      # CSC, CSCs
    for segs in marked:
        for seg in segs:
            ents = seg.get('entities')
            if not ents:
                continue
            pairs = [(e['name'], e, [e['msid']]) for e in ents]
            if len(ents) == 1:
                pairs.append((seg['text'].strip(), ents[0], seg.get('ids') or [ents[0]['msid']]))   # the words of the phrase ("TET1" for "TET1")
            for k, e, ids in pairs:
                if len(k) >= 2 and k not in key2ent:
                    key2ent[k] = (e, ids)
    for ab, info in (abbreviations or {}).items():                  # the full form was not a phrase of its own in the text run: its entity is the one the sentences marked for it
        if not info.get('entity'):
            full = re.sub(r'\s+', ' ', info['full']).lower()
            for segs in marked:
                for seg in segs:
                    if len(seg.get('entities', [])) == 1 and re.sub(r'\s+', ' ', seg['text']).strip().lower() == full:
                        info['entity'], info['ids'] = seg['entities'][0], seg.get('ids') or [seg['entities'][0]['msid']]
                        break
                if info.get('entity'):
                    break
            if info.get('entity'):
                key2ent[ab] = key2ent[ab + 's'] = (info['entity'], info['ids'])
    if not key2ent:
        return 0
    keys = sorted(key2ent, key=len, reverse=True)
    pattern = re.compile('(?<![A-Za-z0-9])(?:' + '|'.join(('(?i:%s)' if len(k) >= 6 else '%s') % re.escape(k) for k in keys) + ')(?![A-Za-z0-9])')
    lower = {k.lower(): k for k in keys if len(k) >= 6}
    added = 0
    for si, segs in enumerate(marked):
        out: List[Dict[str, Any]] = []
        for seg in segs:
            if seg.get('entities'):
                out.append(seg)
                continue
            text, pos = seg['text'], 0
            for m in pattern.finditer(text):
                word = m.group(0)
                hit = key2ent.get(word) or key2ent.get(lower.get(word.lower(), ''))
                if not hit:
                    continue
                ent, ids = hit
                if m.start() > pos:
                    out.append({'text': text[pos:m.start()]})
                out.append({'text': word, 'ids': list(ids), 'entities': [ent], 'propagated': True})
                pos = m.end()
                added += 1
            if pos < len(text):
                out.append({'text': text[pos:]})
        marked[si] = out
    return added


def resolve_dirs(install_dir: str) -> Tuple[str, str]:
    """(cartridge folder, installation folder) of the Elsevier NLP Installation Directory of the Settings"""
    install_dir = (install_dir or '').strip().strip('"')
    cart_dir = os.path.join(install_dir, CARTRIDGE + '.bin')
    if not os.path.isdir(cart_dir):
        if os.path.exists(os.path.join(install_dir, 'locscan.ini')):   # the cartridge folder itself was given
            return install_dir, os.path.dirname(install_dir)
        raise MedscanError(f'{cart_dir} does not exist. The Elsevier NLP Installation Directory must contain {CARTRIDGE}.bin.')
    return cart_dir, install_dir


def cartridges(install_dir: str, use: Optional[List[str]] = None) -> Tuple[List[Tuple[str, str]], str]:
    """([(name, folder)] of every cartridge (<name>.bin with locscan.ini) of the installation, the installation folder)"""
    install_dir = (install_dir or '').strip().strip('"')
    if os.path.exists(os.path.join(install_dir, 'locscan.ini')):      # the cartridge folder itself was given
        return [(os.path.basename(install_dir.rstrip('\\/')).replace('.bin', ''), install_dir)], os.path.dirname(install_dir.rstrip('\\/'))
    found = sorted((d[:-4], os.path.join(install_dir, d)) for d in (os.listdir(install_dir) if os.path.isdir(install_dir) else [])
                   if d.lower().endswith('.bin') and os.path.exists(os.path.join(install_dir, d, 'locscan.ini')))
    if found and len(found) > 1 or use:
        want = {u.lower() for u in (use or [CARTRIDGE])}                  # the cartridges ticked in Settings -> Elsevier; Standard by default
        chosen = [c for c in found if c[0].lower() in want]
        if not chosen and use:
            raise MedscanError('None of the cartridges ticked in Settings -> Elsevier is in ' + install_dir)
        found = chosen or found
    if not found:
        raise MedscanError(f'No cartridge (a *.bin folder with locscan.ini) was found in {install_dir}. Check the Elsevier NLP Installation Directory in Settings -> Elsevier.')
    return found, install_dir


def objnames_for(install_dir: str, use: Optional[List[str]] = None) -> Dict[str, Tuple[str, str]]:
    """{MedScan ID: (name, URN)} of the installation: Standard first, the other cartridges add the ids only they have"""
    carts, inst = cartridges(install_dir, use)
    carts.sort(key=lambda c: c[0] != CARTRIDGE)
    names: Dict[str, Tuple[str, str]] = {}
    for _, d in carts:
        for k, v in _load_objnames(d, inst).items():
            names.setdefault(k, v)
    return names


def serialize_markup(segs: List[Dict[str, Any]]) -> str:
    """segments -> the sentence with ID{ids=text} around every marked entity (the markup MedScan writes)"""
    return ''.join(('ID{' + ','.join(seg['ids']) + '=' + seg['text'] + '}') if seg.get('entities') else seg['text'] for seg in segs)


def _markup_cartridge(text: str, sentences: List[str], license: str, cart_dir: str, install_dir: str, workers: int = 4):
    """the whole text through one cartridge -> (marked: segments of every sentence, abbreviations)"""
    ini = _parse_ini(os.path.join(cart_dir, 'locscan.ini'))
    user_dir = os.path.join(install_dir, 'user_dict')
    user_dir = user_dir if os.path.isdir(user_dir) else ''
    objnames = _load_objnames(cart_dir, install_dir)

    def one(sentence: str) -> List[Dict[str, Any]]:
        msout, _ = _msout_of_sentence(cart_dir, ini, license, user_dir, sentence)
        m = re.search(r'^msrc\t(.*)$', msout, flags=re.M)
        line = re.sub(r'\s*CONTEXT\{[^{}]*\}', '', m.group(1).rstrip('\r')) if m else sentence   # CONTEXT{id} marks are not part of the text
        return parse_markup(line, objnames)

    with ThreadPoolExecutor(max_workers=workers + 1, thread_name_prefix='medscan') as ex:   # +1: the abbreviations must not take a sentence's worker
        abbr_future = ex.submit(find_abbreviations, cart_dir, ini, license, user_dir, text, objnames)
        marked = list(ex.map(one, sentences))
        abbreviations = abbr_future.result()
    propagate_markup(marked, abbreviations)
    return marked, abbreviations


def _seg_key(seg: Dict[str, Any]) -> str:
    """a marked phrase as it matters: its text and the entities (URN, else MedScan id); the group id and the 'propagated' flag are not a difference"""
    return re.sub(r'\s+', ' ', seg['text']).strip() + '=' + ','.join(sorted(e['urn'] or e['msid'] for e in seg['entities']))


def _version_key(segs: List[Dict[str, Any]]) -> str:
    return '\x00'.join(_seg_key(sg) if sg.get('entities') else re.sub(r'\s+', ' ', sg['text']) for sg in segs).strip()


def markup_text(text: str, license: str, install_dir: str, use_cartridges: Optional[List[str]] = None) -> Dict[str, Any]:
    """
    text -> every cartridge of the installation marks it up in parallel (the pipeline up to conceptscan). The cartridges mark
    slightly different things, so per sentence the identical markups are merged and the different ones are all kept:
      {'sentences': [{'versions': [{'segments': [...], 'cartridges': ['Standard', ...]}]}],
       'canonical_text', 'entity_count', 'abbreviations', 'markup' (one line per distinct version), 'cartridges', 'failed'}
    """
    license = (license or '').strip()
    if not license or not (install_dir or '').strip():
        raise MedscanError('Medscan is not set up: enter the Elsevier NLP license key and installation directory in Settings -> Elsevier.')
    carts, install_dir = cartridges(install_dir, use_cartridges)
    sentences = [s[:MAX_SENTENCE_LEN] for s in split_sentences(text)]
    if not sentences:
        raise MedscanError('There is no text to mark up.')

    results: Dict[str, Tuple[List[List[Dict[str, Any]]], Dict[str, Dict[str, Any]]]] = {}
    failed: Dict[str, str] = {}

    def run(c: Tuple[str, str]):
        name, d = c
        try:
            t0 = time.time()
            results[name] = _markup_cartridge(text, sentences, license, d, install_dir)
            print(f'medscan: cartridge {name} done in {time.time() - t0:.0f} s')
        except MedscanError as e:
            failed[name] = str(e)
            print(f'medscan: cartridge {name} failed: {e}')

    with ThreadPoolExecutor(max_workers=len(carts), thread_name_prefix='cartridge') as ex:
        list(ex.map(run, sorted(carts, key=lambda c: c[0] != 'GeneticVariant')))   # the cartridge with the huge variant dictionary starts first
    if not results:
        raise MedscanError('No cartridge could process the text: ' + '; '.join(f'{n}: {m}' for n, m in failed.items()))

    order = [n for n, _ in sorted(carts, key=lambda c: c[0] != CARTRIDGE) if n in results]   # Standard first
    out_sentences, canonical, count, lines = [], [], 0, []
    for si in range(len(sentences)):
        versions: Dict[str, Dict[str, Any]] = {}
        for n in order:
            segs = results[n][0][si]
            key = _version_key(segs)
            if key in versions:
                versions[key]['cartridges'].append(n)
            else:
                versions[key] = {'segments': segs, 'cartridges': [n]}
        vs = list(versions.values())
        if len(vs := list(versions.values())) > 1:      # what differs: the first two versions
            a_, b_ = ([x for x in v['segments'] if x.get('entities')] for v in vs[:2])
            ka, kb = [_seg_key(x) for x in a_], [_seg_key(x) for x in b_]
            print(f'medscan: sentence {si + 1} differs ({",".join(vs[0]["cartridges"])} vs {",".join(vs[1]["cartridges"])}): only in the first: {[k for k in ka if k not in kb]}; only in the second: {[k for k in kb if k not in ka]}')
        if any(any(sg.get('entities') for sg in v['segments']) for v in vs):      # a cartridge that marked nothing adds no version
            vs = [v for v in vs if any(sg.get('entities') for sg in v['segments'])]
        out_sentences.append({'versions': vs})
        for vi, v in enumerate(vs):
            parts = []
            for seg in v['segments']:
                ents = seg.get('entities')
                if ents:
                    count += len(ents)
                    parts.append(' and '.join(e['name'] for e in ents))
                else:
                    parts.append(seg['text'])
            if vi == 0:
                canonical.append(re.sub(r'\s+', ' ', ''.join(parts)).strip().rstrip('.;'))
            lines.append(re.sub(r'[\r\n]+', ' ', serialize_markup(v['segments'])).strip())
    abbreviations: Dict[str, str] = {}
    for n in order:
        for a, i in results[n][1].items():
            if i.get('entity'):
                abbreviations.setdefault(a, i['full'])
    print(f'medscan: {len(order)} cartridges ({", ".join(order)}); {sum(len(s["versions"]) for s in out_sentences)} distinct markups of {len(sentences)} sentences')
    return {'sentences': out_sentences, 'canonical_text': '. '.join(c for c in canonical if c) + '.', 'entity_count': count,
            'abbreviations': abbreviations, 'markup': '\n'.join(lines), 'cartridges': order, 'failed': failed}
