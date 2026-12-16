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


def _group(names: List[str]) -> str:
    cleaned: List[str] = []
    for n in (names or [])[:10]:
        n = re.sub(r'["\\\[\]]', " ", str(n or "")).strip()
        if len(n) >= 2 and n.lower() not in [c.lower() for c in cleaned]:
            cleaned.append(n)
    return "(" + " OR ".join(f'"{n}"[Title/Abstract]' for n in cleaned) + ")" if cleaned else ""


def search_articles(source: List[str], target: List[str], refs: Optional[List[Dict[str, Any]]], page_size: int,
                    full_text_only: bool = False) -> List[Dict[str, Any]]:
    """The most recent articles about the relation, newest first (the same two steps as the Europe PMC search):
    1. the references of the relation in the graph; 2. articles that mention both entities in the title or abstract.
    full_text_only: only articles that are in PMC"""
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
    if dois:   # one search for all DOIs
        term = " OR ".join(f'"{d.replace(chr(34), "")}"[AID]' for d in dois[:40])
        r = json.loads(_get(_EUTILS + "esearch.fcgi?db=pubmed&retmode=json&retmax=100&" + _COMMON + "&term=" + urllib.parse.quote(term)))
        pmids += r.get("esearchresult", {}).get("idlist", [])
    if pmids:
        add(_fetch_pubmed(list(dict.fromkeys(pmids))[:100]))
    out.sort(key=lambda x: str(x.get("firstPublicationDate") or x.get("pubYear") or ""), reverse=True)
    out = out[:page_size]
    if len(out) < page_size:
        a, b = _group(source), _group(target)
        if a and b:
            term = f"{a} AND {b} AND hasabstract" + (" AND pubmed pmc[sb]" if full_text_only else "")
            r = json.loads(_get(_EUTILS + "esearch.fcgi?db=pubmed&retmode=json&sort=pub_date&retmax=%d&%s&term=%s"
                                % (page_size, _COMMON, urllib.parse.quote(term))))
            ids = [i for i in r.get("esearchresult", {}).get("idlist", []) if i not in seen]
            if ids:
                add(_fetch_pubmed(ids))
            out = out[:page_size]
    return out
