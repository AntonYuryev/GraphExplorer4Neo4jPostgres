"""
NCBI (PubMed / PMC, pmc.ncbi.nlm.nih.gov) as the backup of Europe PMC for the article features of the agent service:
  - DOI / PMID / PMCID in the LLM chat          -> fetch_article()
  - "Summarize N recent articles" / "methods"   -> search_articles()
Everything returns dicts shaped like the Europe PMC "core" results (title, authorString, pubYear, abstractText, pmid, pmcid, doi, ...),
so the callers in agent_service.py do not care which source answered. Each row carries "_src".
"""
import json, re, time, urllib.error, urllib.parse, urllib.request
from typing import Any, Dict, List, Optional

SRC = "NCBI PubMed/PMC"
_EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/"
_IDCONV = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/"
_COMMON = "tool=GraphExplorer"
_last_call = [0.0]


def _get(url: str, timeout: int = 25) -> bytes:
    """GET with the pause NCBI asks for (3 requests per second without an API key) and one retry on 429/5xx"""
    for attempt in range(2):
        wait = 0.35 - (time.time() - _last_call[0])
        if wait > 0:
            time.sleep(wait)
        _last_call[0] = time.time()
        _pu = urllib.parse.urlsplit(url)
        if _pu.scheme != "https" or _pu.hostname not in ("eutils.ncbi.nlm.nih.gov", "www.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"):
            raise ValueError("only NCBI hosts may be called here")
        req = urllib.request.Request(url, headers={"User-Agent": "GraphExplorer"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as exc:
            if attempt == 0 and exc.code in (429, 500, 502, 503, 504):
                time.sleep(1.5)
                continue
            raise
    raise RuntimeError("unreachable")


def _xml_root(data: bytes):
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    return ET.fromstring(data)


def _txt(el) -> str:
    return " ".join("".join(el.itertext()).split()) if el is not None else ""


def convert_ids(ident: str) -> Dict[str, str]:
    """{pmid, pmcid, doi} of a PMID / PMCID / DOI (PMC ID converter of pmc.ncbi.nlm.nih.gov); {} when unknown"""
    url = _IDCONV + "?format=json&" + _COMMON + "&ids=" + urllib.parse.quote(ident)
    recs = json.loads(_get(url)).get("records", [])
    if not recs or recs[0].get("status") == "error":
        return {}
    r = recs[0]
    return {k: str(r[k]) for k in ("pmid", "pmcid", "doi") if r.get(k)}


def _fetch_pubmed(pmids: List[str]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for c in range(0, len(pmids), 100):
        chunk = pmids[c:c + 100]
        url = (_EUTILS + "efetch.fcgi?db=pubmed&retmode=xml&" + _COMMON + "&id=" + ",".join(chunk))
        root = _xml_root(_get(url, 40))
        for art in root.findall(".//PubmedArticle"):
            mc = art.find("MedlineCitation")
            if mc is None:
                continue
            a = mc.find("Article")
            pmid = _txt(mc.find("PMID"))
            abstract_parts = []
            for ab in (a.findall("Abstract/AbstractText") if a is not None else []):
                label = ab.get("Label")
                abstract_parts.append((label + ": " if label else "") + _txt(ab))
            authors = []
            for au in (a.findall("AuthorList/Author") if a is not None else []):
                nm = (_txt(au.find("LastName")) + " " + _txt(au.find("Initials"))).strip() or _txt(au.find("CollectiveName"))
                if nm:
                    authors.append(nm)
            year = _txt(a.find("Journal/JournalIssue/PubDate/Year")) if a is not None else ""
            if not year and a is not None:
                m = re.search(r"\d{4}", _txt(a.find("Journal/JournalIssue/PubDate/MedlineDate")))
                year = m.group(0) if m else ""
            ad = a.find("ArticleDate") if a is not None else None
            first = ""
            if ad is not None:
                first = "-".join(_txt(ad.find(t)).zfill(2 if t != "Year" else 4) for t in ("Year", "Month", "Day") if _txt(ad.find(t)))
            ids = {i.get("IdType"): _txt(i) for i in art.findall("PubmedData/ArticleIdList/ArticleId")}
            out.append({
                "id": pmid, "pmid": pmid, "doi": ids.get("doi", ""), "pmcid": ids.get("pmc", ""),
                "title": _txt(a.find("ArticleTitle")) if a is not None else "",
                "journalTitle": _txt(a.find("Journal/Title")) if a is not None else "",
                "authorString": ", ".join(authors),
                "pubYear": year, "firstPublicationDate": first or year,
                "abstractText": "\n".join(abstract_parts),
                "isOpenAccess": "Y" if ids.get("pmc") else "N",
                "_src": SRC,
            })
    return out


def fetch_full_text_xml(pmcid: str) -> bytes:
    """JATS XML of a PMC article (efetch db=pmc). Articles outside the open-access subset come without a body."""
    num = re.sub(r"\D", "", pmcid)
    return _get(_EUTILS + "efetch.fcgi?db=pmc&retmode=xml&" + _COMMON + "&id=" + num, 60)


def fetch_article(kind: str, ident: str) -> Optional[Dict[str, Any]]:
    """EPMC-shaped record of a DOI / PMID / PMCID, or None when NCBI does not know it"""
    ids = convert_ids(ident)
    pmid = ident if kind == "pmid" else ids.get("pmid", "")
    if not pmid and kind == "doi":      # not in the converter (it only knows PMC articles): PubMed can find it by DOI
        r = json.loads(_get(_EUTILS + "esearch.fcgi?db=pubmed&retmode=json&" + _COMMON + "&term="
                            + urllib.parse.quote(f'"{ident}"[AID]')))
        found = r.get("esearchresult", {}).get("idlist", [])
        pmid = found[0] if found else ""
    if not pmid:
        return None
    rows = _fetch_pubmed([pmid])
    if not rows:
        return None
    if ids.get("pmcid") and not rows[0].get("pmcid"):
        rows[0]["pmcid"], rows[0]["isOpenAccess"] = ids["pmcid"], "Y"
    return rows[0]


_GENERIC_WORDS = {"syndrome", "disease", "disorder", "condition", "and", "of", "the", "type", "form", "with", "in", "susceptibility", "to", "from", "like"}
_SPELLING = {"tumour": "tumor", "oedema": "edema", "anaemia": "anemia", "haemorrhage": "hemorrhage", "leukaemia": "leukemia", "foetal": "fetal"}


def _canon_token(t: str) -> str:
    t = t.lower()
    for k in ("tumour", "oedema", "anaemia", "haemorrhage", "leukaemia", "foetal"):
        t = t.replace(k, _SPELLING[k])
    if len(t) > 4 and t.endswith("s") and not t.endswith(("ss", "us", "is")):
        t = t[:-1]
    return t


_GENERIC_SINGLES = {"hereditary", "familial", "inherited", "genetic", "cancer", "cancers", "tumor", "tumour", "tumors", "tumours", "neoplasm", "neoplasms",
                    "disease", "diseases", "syndrome", "syndromes", "disorder", "disorders", "condition", "conditions", "mutation", "variant", "protein", "gene", "susceptibility"}
VARIANT_WORDS = ["variant", "mutation", "polymorphism", "SNP", "germline","allele", "alteration", "aberration", "rearrangement", "divergence", "recombination", "genetic", "aneuploidy", "polyploidy"]


_AA3 = {"Ala": "A", "Arg": "R", "Asn": "N", "Asp": "D", "Cys": "C", "Gln": "Q", "Glu": "E", "Gly": "G", "His": "H", "Ile": "I", "Leu": "L", "Lys": "K",
        "Met": "M", "Phe": "F", "Pro": "P", "Ser": "S", "Thr": "T", "Trp": "W", "Tyr": "Y", "Val": "V", "Ter": "*"}
_HGVS_RE = re.compile(r"^(N[MPCGR]_\d+)(?:\.\d+)?\(([A-Za-z0-9-]{2,15})\):(c\.[^\s(]+)(?:\s*\((p\.[^)\s]+)\))?")


def hgvs_parts(name: str) -> Optional[Dict[str, Any]]:
    """NM_032043.3(BRIP1):c.736A>G (p.Ile246Val) -> {acc: NM_032043, gene: BRIP1, cdna: c.736A>G, prot: [p.Ile246Val, p.I246V, Ile246Val]}; None for any other name"""
    m = _HGVS_RE.match(str(name or "").strip())
    if not m:
        return None
    acc, gene, cdna, prot = m.group(1), m.group(2), m.group(3), m.group(4)
    forms: List[str] = []
    if prot:
        forms.append(prot)
        short = re.sub(r"([A-Z][a-z]{2})", lambda x: _AA3.get(x.group(1), x.group(1)), prot)
        if short != prot:
            forms.append(short)
        if prot.startswith("p."):
            forms.append(prot[2:])
            if short != prot:
                forms.append(short[2:])           # H939R, the one-letter form without "p."
    return {"acc": acc, "gene": gene, "cdna": cdna, "prot": forms}


_SUBST_TOKEN = re.compile(
    r"(?:[cgmn]\.)?\(?\d+(?:[+-]\d+)?[ACGTU]>[ACGTU]\)?"                      # DNA / cDNA substitution: c.1597C>T, 1597C>T, g.123A>G, c.726+219T>G
    r"|p\.\(?[A-Z][a-z]{2}\d+(?:[A-Z][a-z]{2}|Ter|\*)\)?"                      # protein, three letters: p.Leu533Phe
    r"|(?:p\.)?[A-Z]\d+[A-Z*]"                                                 # protein, one letter: L533F, p.L533F
    r"|[A-Z][a-z]{2}\d+(?:[A-Z][a-z]{2}|Ter)")                                  # Leu533Phe
_SUBST_TOKEN_FULL = re.compile("(?:" + _SUBST_TOKEN.pattern + ")$")


def substitution_codes(names: List[str]) -> List[str]:
    """the names of a variant that are HGVS substitution codes (DNA, cDNA or protein level); a name that holds several codes ("1597C>G p.Leu533Val") gives them one by one.
    Free-text aliases ("mutation in SMAD4", "juvenile polyposis variant") are dropped: they match thousands of unrelated articles"""
    out: List[str] = []
    for n in names or []:
        n = str(n or "").strip()
        if not n or re.fullmatch(r"rs\d{3,}", n, re.I) or hgvs_parts(n):
            continue
        for tok in re.split(r"[\s,;]+", n):
            if tok and _SUBST_TOKEN_FULL.match(tok) and tok.lower() not in [x.lower() for x in out]:
                out.append(tok)
    return out


def variant_match_terms(names: List[str]) -> Dict[str, List[str]]:
    """what names a variant in an article: strong = rsIDs (found anywhere), weak = the pieces of its HGVS names (c.736A>G, p.Ile246Val, NM_032043), which count
    only in an article that also names the gene; genes = the gene symbols of the HGVS names"""
    strong: List[str] = []
    weak: List[str] = []
    genes: List[str] = []
    for n in names or []:
        n = str(n or "").strip()
        if re.fullmatch(r"rs\d{3,}", n, re.I):
            if n.lower() not in [x.lower() for x in strong]:
                strong.append(n)
            continue
        h = hgvs_parts(n)
        if h:
            for t in [h["cdna"]] + h["prot"] + [h["acc"], h["cdna"][2:]]:      # also the DNA change without "c.": papers often write 736A>G
                if t.lower() not in [x.lower() for x in weak]:
                    weak.append(t)
            if h["gene"].lower() not in [x.lower() for x in genes]:
                genes.append(h["gene"])
    return {"strong": strong, "weak": weak, "genes": genes}


def add_gene_names(vm: Dict[str, List[str]], extra: List[str]) -> None:
    """a paper writes HARS where the HGVS name says HARS1: the gene symbol without its trailing number, and the one-word names (symbols) of the
    proteins the variant changes, also name the gene"""
    have = {g.lower() for g in vm["genes"]}
    cands = list(vm["genes"])
    cands += [str(x).strip() for x in (extra or []) if re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{1,11}", str(x).strip())]
    for g in cands:
        for c in (g, re.sub(r"\d+$", "", g)):
            if len(c) >= 3 and c.lower() not in have:
                have.add(c.lower())
                vm["genes"].append(c)


def variant_own_group(names: List[str], with_gene: bool = True, cap: int = 10, max_parts: int = 16) -> str:
    """OR-group of the names of a variant: rsIDs; the pieces of its HGVS names, each together with the gene symbol ("c.736A>G" AND BRIP1) so that the same change in
    another gene does not match; other names as smart_terms makes them. '' when there is nothing to search for"""
    vm = variant_match_terms(names)
    parts: List[str] = ['"' + r + '"' for r in vm["strong"]]
    for n in names or []:
        h = hgvs_parts(n)
        if not h:
            continue
        pieces = [h["cdna"]] + h["prot"][:2]
        if with_gene:
            parts += [f'("{p}" AND {h["gene"]})' for p in pieces]
        else:
            parts += ['"' + h["cdna"] + '"'] + ['"' + p + '"' for p in h["prot"][:1]]
    parts += ['"' + o + '"' for o in substitution_codes(names)[:cap]]          # only HGVS substitution codes, no free-text aliases
    return "(" + " OR ".join(parts[:max_parts]) + ")" if parts else ""


def variant_forms(names: List[str], cap: int = 24) -> List[str]:
    """OR-group of every form in which a variant is named, to be searched in the whole text with no gene condition:
    rs2141285787, c.4106A>G, p.Gln1369Arg, p.Q1369R, 4106A>G, Gln1369Arg, Q1369R. A name that is no HGVS code is added as smart_terms makes it. '' when there is nothing"""
    forms: List[str] = []
    def add(t: str) -> None:
        t = str(t or "").strip()
        if t and t.lower() not in [x.lower() for x in forms]:
            forms.append(t)
    for n in names or []:
        if re.fullmatch(r"rs\d{3,}", str(n).strip(), re.I):
            add(str(n).strip())
    for n in names or []:
        h = hgvs_parts(n)
        if not h:
            continue
        add(h["cdna"])
        for p in h["prot"]:
            if p.startswith("p."):
                add(p)
        add(h["cdna"][2:])                                  # 4106A>G: papers often write the change without "c."
        for p in h["prot"]:
            if not p.startswith("p."):
                add(p)
    for o in substitution_codes(names):                     # only HGVS substitution codes: free-text aliases such as "mutation in SMAD4" match unrelated articles
        add(o)
    return forms[:cap]


def variant_forms_group(names: List[str], cap: int = 24) -> str:
    forms = variant_forms(names, cap)
    return "(" + " OR ".join('"' + f + '"' for f in forms) + ")" if forms else ""


def variant_stages(source: List[str], target: List[str], source_extra: Optional[List[str]], target_extra: Optional[List[str]]) -> Optional[Dict[str, Any]]:
    """The term lists for the three stages of a search for a relation with a GeneticVariant (None when the relation has none). The stages are run one after the
    other, each only when the ones before found nothing:
      1. any form of the variant name AND the other entity (disease) AND the gene (its symbol and the names / aliases of its protein);
      2. any form of the variant name AND the protein the variant changes (names and aliases);
      3. the protein (names and aliases) AND a general genetics word AND the other entity.
    {"forms": [...], "protein": [...], "other": [...]}: the term lists every search engine writes in its own syntax."""
    if bool(source_extra) == bool(target_extra):
        return None
    v_own, v_extra, other = (source, source_extra, target) if source_extra else (target, target_extra, source)
    return {"forms": variant_forms(v_own), "protein": smart_terms(v_extra or [], 10), "other": prune_terms(smart_terms(other, 10))}


def prune_terms(terms: List[str]) -> List[str]:
    """Shorter OR-group with the same hits: a phrase that contains another phrase of the group ("bulbar motor neuron" next to "motor neuron",
    "guam amyotrophic lateral sclerosis" next to "amyotrophic lateral sclerosis") is dropped, because the shorter phrase finds it too; and so is a
    lower-case single word that is only a piece of a phrase that stays ("Sclerosis", "Amyotrophic" next to "amyotrophic lateral sclerosis").
    Abbreviations (ALS, DBA) and single words that belong to no kept phrase (bulbar) stay."""
    def toks(t: str) -> List[str]:
        return re.findall(r"[a-z0-9']+", t.lower())
    uniq: List[str] = []
    for t in terms or []:
        if t and t.lower() not in [u.lower() for u in uniq]:
            uniq.append(t)
    multi = [t for t in uniq if len(toks(t)) > 1]
    def inside(small: List[str], big: List[str]) -> bool:
        return len(small) < len(big) and any(big[i:i + len(small)] == small for i in range(len(big) - len(small) + 1))
    kept_multi = [t for t in multi if not any(q is not t and inside(toks(q), toks(t)) for q in multi)]
    pieces = {w for t in kept_multi for w in toks(t)}
    out: List[str] = []
    for t in uniq:
        if t in multi:
            if t in kept_multi:
                out.append(t)
        elif t == t.upper() or t.lower() not in pieces:
            out.append(t)
    return out


def _is_noise_term(n: str) -> bool:
    """a term that would match far too much (a bare generic word) or that is a database id, not a name (GNB:1848244)"""
    if " " not in n and (n.lower() in _GENERIC_SINGLES or n.lower() in _GENERIC_WORDS):
        return True
    toks = re.findall(r"[a-z0-9']+", n.lower())
    if " " in n and toks and all(t in _GENERIC_WORDS for t in toks):
        return True                                   # "susceptibility to", "disease type": nothing that names anything (it matched unrelated articles that held a variant name)
    return bool(re.match(r"^[A-Za-z]+:\d+$", n) or re.match(r"^N[MPCGR]_\d+", n))   # database ids and RefSeq/HGVS names never occur in an abstract as such


def smart_terms(names: List[str], cap: int = 10) -> List[str]:
    """The search terms of an entity. Up to `cap` names are used as they are. A node with more names (a disease has dozens of aliases) gets
    a shorter, smarter list: its one-word names (gene symbols, ids) stay, the long phrases are cut down to their common core by dropping
    generic words (syndrome, disease, ...) and merging plurals and spellings (tumours -> tumor), and the cores that most aliases share
    are kept: "hereditary tumor syndrome", "familial tumours", "Hereditary Cancer Syndromes" -> "hereditary tumor", "familial tumor", "hereditary cancer"."""
    cleaned: List[str] = []
    for n in names or []:
        n = re.sub(r'["\\\[\]()]', " ", str(n or "")).strip()
        n = " ".join(n.split())
        if _is_noise_term(n):
            continue
        if len(n) >= 2 and n.lower() not in [c.lower() for c in cleaned]:
            cleaned.append(n)
    if len(cleaned) <= cap:
        return cleaned
    primary = cleaned[0]
    singles = [n for n in cleaned if " " not in n]
    counts: Dict[str, int] = {}
    first_seen: Dict[str, int] = {}
    for i, n in enumerate(cleaned):
        if " " not in n:
            continue
        toks = [_canon_token(t) for t in re.split(r"[\s,;/-]+", n) if t]
        core = [t for t in toks if t and t not in _GENERIC_WORDS]
        if len(core) < 2:
            continue                                    # a single generic word ("cancer") would match far too much
        phrase = " ".join(core)
        counts[phrase] = counts.get(phrase, 0) + 1
        first_seen.setdefault(phrase, i)
    phrases = sorted(counts, key=lambda p: (-counts[p], first_seen[p]))
    out: List[str] = []
    def add(t: str) -> None:
        if t and t.lower() not in [o.lower() for o in out]:
            out.append(t)
    pcore = [t for t in (_canon_token(x) for x in re.split(r"[\s,;/-]+", primary)) if t and t not in _GENERIC_WORDS]
    if " " in primary and len(pcore) < 2:
        add(primary)                                    # e.g. "Alzheimer disease": its core is one word, so the name itself is kept
    for t in singles[:4 if phrases else cap]:
        add(t)
    for p in phrases:
        if len(out) >= cap:
            break
        add(p)
    return out[:cap]


def _group(names: List[str]) -> str:
    cleaned: List[str] = smart_terms(names, 10)
    return "(" + " OR ".join(f'"{n}"[Title/Abstract]' for n in cleaned) + ")" if cleaned else ""


def _entity_group(own: List[str], extra: Optional[List[str]]) -> str:
    """own names OR (names of the protein a variant changes AND a variant word): the protein alone is not enough to match an article on a variant"""
    g = _group(own)
    ex = _group(extra or [])
    if not ex:
        return g
    words = "(" + " OR ".join(f"{w}[Title/Abstract]" for w in VARIANT_WORDS) + ")"
    return f"({g} OR ({ex} AND {words}))" if g else f"({ex} AND {words})"


NCBI_QUERY_RAN: Dict[str, int] = {}      # {"n": number of the query that found the articles} of the last NCBI search, for the note under the heading


def pubmed_queries(source: List[str], target: List[str], source_extra: Optional[List[str]], target_extra: Optional[List[str]]) -> List[str]:
    """PubMed queries (title/abstract) for the two entities: for a relation with a variant two stages (see variant_stages), else one"""
    st = variant_stages(source, target, source_extra, target_extra)
    if st:
        q = lambda terms: "(" + " OR ".join(f'"{t}"[Title/Abstract]' for t in terms) + ")"
        out = []
        if st["forms"] and st["other"]:
            out.append(f"({q(st['forms'])} AND {q(st['other'])}" + (f" AND {q(st['protein'][:6])}" if st["protein"] else "") + ")")      # and the gene (symbol, protein names)
        if st["forms"] and st["protein"]:
            out.append(f"({q(st['forms'])} AND {q(st['protein'])})")
        if st["protein"] and st["other"]:
            words = "(" + " OR ".join(f"{w}[Title/Abstract]" for w in VARIANT_WORDS) + ")"
            out.append(f"({q(st['protein'])} AND {words} AND {q(st['other'])})")
        return out
    a, b = _entity_group(source, source_extra), _entity_group(target, target_extra)
    return [f"{a} AND {b}"] if a and b else []


def search_articles(source: List[str], target: List[str], refs: Optional[List[Dict[str, Any]]], page_size: int,
                    full_text_only: bool = False, source_extra: Optional[List[str]] = None, target_extra: Optional[List[str]] = None,
                    phase: Optional[int] = None) -> List[Dict[str, Any]]:
    """The most recent articles about the relation, newest first (the same two steps as the Europe PMC search):
    1. the references of the relation in the graph; 2. articles that mention both entities in the title or abstract.
    full_text_only: only articles that are in PMC
    phase: 1, 2, 3 = run only that stage of the sequential queries of a variant relation (see variant_stages) and, in phase 1, look up the references;
    None = the references and all the stages one after the other"""
    out: List[Dict[str, Any]] = []
    seen = set()
    def add(rows):
        for x in rows:
            if full_text_only and not x.get("pmcid"):
                continue
            k = x.get("pmid") or x.get("doi")
            if k and k not in seen:
                seen.add(k)
                out.append(x)
    pmids, dois = [], []
    for r in (refs or [])[:120]:
        if not isinstance(r, dict):
            continue
        p, d = str(r.get("pmid") or "").strip(), str(r.get("doi") or "").strip()
        if p.isdigit():
            pmids.append(p)
        elif d and re.match(r"^10\.\d{4,9}/\S+$", d):
            dois.append(d)
    if phase not in (None, 1):
        pmids, dois = [], []                     # the references are looked up in the first phase only
    if dois:   # one search for all DOIs
        term = " OR ".join(f'"{d.replace(chr(34), "")}"[AID]' for d in dois[:40])
        r = json.loads(_get(_EUTILS + "esearch.fcgi?db=pubmed&retmode=json&retmax=100&" + _COMMON + "&term=" + urllib.parse.quote(term)))
        pmids += r.get("esearchresult", {}).get("idlist", [])
    if pmids:
        ref_rows = _fetch_pubmed(list(dict.fromkeys(pmids))[:100])
        for x in ref_rows:
            x["_ref"] = True                     # a reference that supports the relation in the database
        add(ref_rows)
    out.sort(key=lambda x: str(x.get("firstPublicationDate") or x.get("pubYear") or ""), reverse=True)
    out.sort(key=lambda x: 0 if x.get("_ref") else 1)
    out = out[:page_size]
    NCBI_QUERY_RAN.clear()
    if len(out) < page_size:
        terms = pubmed_queries(source, target, source_extra, target_extra)
        for n, t in enumerate(terms, 1):                 # a variant relation: the queries one after the other, the next only when the one before finds nothing
            if phase is not None and n != phase:
                continue                                 # the caller runs the stages phase by phase
            term = f"{t} AND hasabstract" + (" AND pubmed pmc[sb]" if full_text_only else "")
            r = json.loads(_get(_EUTILS + "esearch.fcgi?db=pubmed&retmode=json&sort=pub_date&retmax=%d&%s&term=%s"
                                % (page_size, _COMMON, urllib.parse.quote(term))))
            ids = [i for i in r.get("esearchresult", {}).get("idlist", []) if i not in seen]
            if ids:
                add(_fetch_pubmed(ids))
                NCBI_QUERY_RAN["n"] = n
                break
        out = out[:page_size]
    return out
