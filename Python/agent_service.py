"""
Graph Explorer — Agentic AI Service
FastAPI microservice wrapping Anthropic Claude + neo4j-graphrag concepts + LangGraph.

Start automatically by server.js, or manually:
    python agent_service.py

Port: 3001 (override with AGENT_PORT env var)
"""

import os
import html as _html
import re
import sys

# print() of text with arrows, Greek letters etc. must not crash on a Windows console code page (cp1252)
for _stream in (sys.stdout, sys.stderr):
    try: _stream.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass
from urllib.parse import urlparse as _urlparse
import json
import uuid
import struct
import hashlib
import logging
import time
import threading
from concurrent.futures import ThreadPoolExecutor
import ncbi_articles   # NCBI PubMed/PMC: the backup of Europe PMC
from datetime import datetime
from typing import Optional, List, Dict, Any
from pathlib import Path

import traceback
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
import uvicorn
# Note: register_summarize_routes is imported lazily in startup handler to improve initial startup speed

def _url_host_matches(url: str, domain: str) -> bool:
    """Return True only when the URL hostname is exactly ``domain`` or one of its subdomains.

    Replaces bare substring checks like ``"anthropic.com" in url`` which are
    flagged by CodeQL py/incomplete-url-substring-sanitization (CWE-20): a URL
    such as ``https://evil.com/path/anthropic.com`` would pass the substring
    test but is NOT an Anthropic endpoint.  Parsing the hostname and checking
    for an exact domain match eliminates that false-positive path.
    """
    if not url:
        return False
    try:
        host = (_urlparse(url).hostname or "").lower()
    except Exception:
        return False
    d = domain.lower()
    return host == d or host.endswith("." + d)


def _is_anthropic_url(url: str) -> bool:
    return _url_host_matches(url, "anthropic.com")

# ── Optional heavy deps — imported lazily so the service starts even if missing ──
try:
    import anthropic as _anthropic_mod
    HAS_ANTHROPIC = True
except ImportError:
    HAS_ANTHROPIC = False

try:
    import openai as _openai_mod
    HAS_OPENAI = True
except ImportError:
    HAS_OPENAI = False

GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"

try:
    from neo4j import GraphDatabase as _Neo4jDriver
    from neo4j.graph import Node as _Neo4jNode
    from neo4j.graph import Path as _Neo4jPath
    from neo4j import Query as _Neo4jQuery
    HAS_NEO4J = True
except ImportError:
    HAS_NEO4J = False

# Hard server-side timeout (seconds) applied to every agent-issued Cypher query.
# Without this, a runaway query (e.g. an unbounded variable-length path) can hang
# indefinitely — Neo4j has no default per-query timeout of its own. Wrapping the
# query text in neo4j.Query(..., timeout=N) asks the SERVER to abort the query
# after N seconds with a clean, catchable error instead of hanging the request.
# Increased for debugging: was 25, now 120 to accommodate debugger inspection.
CYPHER_QUERY_TIMEOUT_SECONDS = 120

try:
    import psycopg2
    import psycopg2.extras
    HAS_PG = True
except ImportError:
    HAS_PG = False

# ── LangGraph (optional — used for structured multi-step workflows) ────────────
try:
    from langgraph.graph import StateGraph, END
    from typing import TypedDict
    HAS_LANGGRAPH = True
except ImportError:
    HAS_LANGGRAPH = False

logging.basicConfig(level=logging.INFO, format="%(asctime)s [agent] %(message)s")
log = logging.getLogger("agent")

# ── Log injection hardening (CodeQL: py/log-injection, CWE-117) ─────────────
# Many log.info/log.warning/log.error calls throughout this file interpolate
# request-derived, LLM-generated, or external-system-derived strings (chat
# messages, Cypher/SQL query text, vocabulary terms, driver exception text)
# without stripping newlines first. A value containing \r/\n could forge
# what looks like a separate, fake log line. Rather than sanitizing each of
# the 15+ call sites individually (easy to miss one, and easy for a new call
# site added later to reintroduce the gap), this Filter is attached once,
# here, and strips newline/control characters from every log record's
# message and substitution arguments before they're ever formatted/written.
_LOG_CONTROL_RE = re.compile(r'[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]+')


class _SanitizeLogFilter(logging.Filter):
    def _clean(self, value):
        return _LOG_CONTROL_RE.sub(" ", value) if isinstance(value, str) else value

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = self._clean(record.msg)
        if record.args:
            if isinstance(record.args, dict):
                record.args = {k: self._clean(v) for k, v in record.args.items()}
            else:
                record.args = tuple(self._clean(a) for a in record.args)
        return True

log.addFilter(_SanitizeLogFilter())

app = FastAPI(title="Graph Explorer Agent Service", version="1.0.0")

# This service is only ever called by server.js's own reverse proxy
# (127.0.0.1, see the AGENT_PORT/uvicorn.run() setup at the bottom of this
# file) — no browser talks to it directly, so a wide-open CORS policy serves
# no legitimate purpose here and only widens the blast radius if the port
# were ever accidentally exposed. allow_origins=["*"] combined with
# allow_credentials=True is also individually flagged by CodeQL
# (py/insecure-cors-policy): browsers reject wildcard-origin + credentials in
# practice, but the pattern is still worth avoiding outright.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1", "http://localhost"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def _attach_user_context(request: Request, call_next):
    """Carries the trusted `x-ge-username` header (set only by server.js's
    /api/agent/* proxy, never the client directly) through to run_cypher() /
    run_postgres() via a request-scoped context var, so those helpers can
    resolve the CALLING user's own Neo4j/Postgres credentials — see
    _resolve_neo4j_cfg / _resolve_pg_cfg below."""
    token = _current_username.set(request.headers.get("x-ge-username", ""))
    try:
        return await call_next(request)
    finally:
        _current_username.reset(token)

_CREDENTIAL_LIKE_RE = re.compile(
    r'(password|passwd|pwd|apikey|api[_-]?key|secret|token|authorization)\s*[=:]\s*\S+',
    re.IGNORECASE,
)
_URL_CREDENTIALS_RE = re.compile(r'://[^/\s@]+:[^/\s@]+@')

def _sanitize_public_text(text: str, max_len: int = 300) -> str:
    """Redact credential-shaped substrings and cap length on any text that's
    about to be shown to a user — shared by _safe_exc_str() below (for Python
    exceptions) and by every place that reads an external HTTP error response
    body (he.read().decode(...) from urllib) before returning it to a client.
    An external server's error response is just as capable of accidentally
    (or, from a malicious/compromised provider, deliberately) including
    something credential-shaped as a Python exception's str() is."""
    text = _URL_CREDENTIALS_RE.sub("://***:***@", text)
    text = _CREDENTIAL_LIKE_RE.sub(lambda m: m.group(1) + "=***", text)
    if len(text) > max_len:
        text = text[:max_len] + "... (truncated)"
    return text

def _safe_exc_str(exc: BaseException, max_len: int = 300) -> str:
    """Render an exception as a short, user-facing string — CodeQL flags several
    spots (py/stack-trace-exposure) where a raw exception's str() reaches an
    HTTP response, because driver/library exceptions can incidentally embed a
    password, API key, or full connection string. This is the single place
    that sanitizes an exception before it's shown to a user: redact anything
    that looks like embedded credentials and cap the length so a huge driver
    stack-trace-like message never reaches the client. Every place in this
    file that surfaces an exception to a chat reply or an API response
    (tool_msg text, /ping-llm, /list-models, /workflow/execute, /batch-write)
    should go through this instead of str(exc)/f"{exc}" directly — the goal is
    to keep the message genuinely useful for debugging (e.g. a Neo4j syntax
    error, a timeout notice) without the credential-leak risk of the raw
    exception text.

    Prefixed with "<line>@<file>: " — just the SOURCE FILE'S BASENAME (never
    the full server-side path) and the line number of the single deepest
    traceback frame (where the exception actually occurred), not a full
    stack trace. This intentionally stops short of str(traceback.format_exc())
    or an absolute path, which would hand a client the server's directory
    layout and every call frame in between — still information disclosure
    (OWASP A05), just narrowed to the one detail that actually speeds up
    debugging a chat-visible error."""
    where = ""
    tb = exc.__traceback__
    if tb is not None:
        frames = traceback.extract_tb(tb)
        if frames:
            last = frames[-1]
            where = f"{last.lineno}@{os.path.basename(last.filename)}: "
    return f"{where}{type(exc).__name__}: {_sanitize_public_text(str(exc), max_len)}"


def _safe_http_error_str(he, max_len: int = 300) -> str:
    """Render an urllib HTTPError as a short, user-facing string — same
    rationale as _safe_exc_str(), but reads and sanitizes the response BODY
    (he.read()), not just str(he), since these call sites want the external
    provider's actual error detail (e.g. a Gemini/Anthropic/OpenAI-compatible
    API's JSON error message), not just the generic 'HTTP Error 429' text.
    CodeQL (py/stack-trace-exposure, 'Information exposure through an
    exception') flags he.read().decode()[:200] reaching a response directly —
    the exception's payload is still external, untrusted content and gets the
    same credential-redaction/length-cap treatment before it's shown."""
    try:
        body = he.read().decode("utf-8", errors="replace")
    except Exception:
        body = ""
    return f"HTTP {he.code}: {_sanitize_public_text(body, max_len)}"

@app.exception_handler(Exception)
async def _global_exception_handler(request: Request, exc: Exception):
    """Log full traceback for any unhandled exception — prevents silent socket hang-up."""
    log.error("Unhandled exception on %s %s:\n%s",
              request.method, request.url.path, traceback.format_exc())
    return JSONResponse(status_code=500,
                        content={"error": _safe_exc_str(exc)})

_ALLOWED_LLM_URL_SCHEMES = {"http", "https"}

def _assert_safe_external_url(url: str) -> str:
    """Validate a user-supplied LLM provider URL before it's ever passed to
    urlopen() — CodeQL flags the /list-models route as SSRF-capable (Critical),
    and correctly so: the LLM provider URL under Settings -> My Connection is a
    genuinely user-editable value (by design — 'any OpenAI-compatible endpoint'
    is a documented feature), so it must be treated the same as any other
    externally-supplied URL, not implicitly trusted just because it's typically
    set by an admin/user configuring their own account.

    Enforces:
      - scheme is http or https only (blocks file://, gopher://, etc.)
      - the hostname does not resolve to a private/loopback/link-local/reserved/
        multicast IP address (blocks SSRF against internal services, the
        169.254.169.254 cloud-metadata endpoint, etc., via a URL that looks
        like an ordinary http(s) address)

    Returns the validated hostname (for exact-match provider routing — see
    callers) or raises ValueError with a safe, user-facing message.
    """
    import ipaddress
    import socket
    from urllib.parse import urlparse

    parsed = urlparse(url)
    if parsed.scheme not in _ALLOWED_LLM_URL_SCHEMES:
        raise ValueError(f"Unsupported URL scheme '{parsed.scheme}' — only http/https are allowed")
    host = parsed.hostname
    if not host:
        raise ValueError("URL has no hostname")
    try:
        addrinfo = socket.getaddrinfo(host, None)
    except socket.gaierror as exc:
        raise ValueError(f"Could not resolve host '{host}': {exc}")
    for _family, _type, _proto, _canon, sockaddr in addrinfo:
        ip = ipaddress.ip_address(sockaddr[0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_reserved or ip.is_multicast or ip.is_unspecified):
            raise ValueError(
                f"URL host '{host}' resolves to a private/internal address "
                f"({ip}) — not permitted for security reasons"
            )
    return host

# This script lives in the Python/ folder. users.json is in the application folder one level up,
# next to server.js; everything the agents learn from or save (skills, Cypher examples, the
# library of saved workflows) is in agent_skills/.
APP_DIR = Path(__file__).resolve().parent.parent

# One subfolder per AI menu agent — see the Agent Skills section below.
SKILLS_DIR = APP_DIR / "agent_skills"
SKILLS_DIR.mkdir(exist_ok=True)

LIBRARY_DIR = SKILLS_DIR / "agent_library"
LIBRARY_DIR.mkdir(exist_ok=True)

VOCAB_FILE     = LIBRARY_DIR / "user_vocabulary.json"
EXAMPLES_FILE  = SKILLS_DIR / "cypher_examples.json"
for _skill_agent_name in ("text2cypher", "summarize", "curate", "help"):
    (SKILLS_DIR / _skill_agent_name).mkdir(exist_ok=True)

# ─────────────────────────────────────────────────────────────────────────────
#  Cypher examples (user-editable few-shot examples injected into system prompt)
# ─────────────────────────────────────────────────────────────────────────────

def _load_examples() -> List[Dict]:
    """Load user-provided Cypher examples from cypher_examples.json."""
    if EXAMPLES_FILE.exists():
        try:
            with open(EXAMPLES_FILE, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                return data
        except Exception as e:
            log.warning("Could not load cypher_examples.json: %s", e)
    return []

def _save_examples(examples: List[Dict]) -> None:
    """Overwrite cypher_examples.json with the given list. Read fresh on every
    prompt build (_load_examples has no cache), so edits take effect on the very
    next chat request — no service restart needed."""
    EXAMPLES_FILE.write_text(json.dumps(examples, indent=2, ensure_ascii=False), "utf-8")

_STOPWORDS = frozenset("""
a an the of to for in on with and or but is are was were be been being this that these those
find all any some what which who how many much show get list return does do can i want need
me my you your it its we our them their a's about above after again against as at because
before below between by could did down during each few from further has have having
he her here hers him himself his if into itself just more most no nor not now once only other
ought over own same she should so than then there through too under until up very will
""".split())
# NOTE: "both" is deliberately NOT a stopword — for this app it's a strong signal word
# ("find X that does BOTH A and B") pointing at common-neighbor/intersection-style
# queries, not a low-content function word.

def _stem(word: str) -> str:
    """Crude plural stripping so 'approach'/'approaches', 'drug'/'drugs',
    'compound'/'compounds' etc. count as the same token for relevance scoring.
    _tokenize() is used ONLY for fuzzy example-matching (never exact lookups),
    so a lightweight heuristic here is safe — no risk of breaking a real query."""
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 4 and word.endswith("es"):
        return word[:-2]
    if len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word

def _tokenize(text: str) -> set:
    """Lowercase, alphanumeric-only tokens with common stopwords removed."""
    words = re.findall(r"[a-zA-Z][a-zA-Z0-9]{2,}", (text or "").lower())
    return {_stem(w) for w in words if w not in _STOPWORDS}

def _select_relevant_examples(user_message: str, examples: List[Dict],
                               max_examples: int = 8, min_fallback: int = 2) -> List[tuple]:
    """Rank examples by keyword overlap with the user's message and return the
    top matches as (original_1based_index, example) tuples — the index matches
    the "Rule #N" numbering shown in the Cypher Examples UI, so users and the
    LLM can refer to the same example by the same number.

    Purely lexical (no embeddings/network calls) — negligible latency, and keeps
    the system prompt from growing linearly with the size of cypher_examples.json.
    The MANDATORY numbered rules elsewhere in the prompt are NOT affected by this
    filtering — this only trims the illustrative worked examples appended at the
    end, so core conventions (label unions, coalesce(), etc.) are never at risk
    of being dropped even if no example scores above zero.
    """
    if not examples:
        return []

    query_tokens = _tokenize(user_message)
    scored = []
    for idx, ex in enumerate(examples, 1):
        if not (ex.get("cypher") or "").strip():
            continue
        # Question words count double — they're the clearest signal of what the
        # example is *for*; notes/cypher contribute supporting matches (e.g. a
        # label or relation-type name mentioned in the query itself). Tags count
        # triple: they exist specifically to catch STRUCTURAL patterns (e.g. "find
        # X connected to BOTH A and B") whose worked example may use placeholder
        # entities (drug names, etc.) that share no vocabulary at all with a real,
        # domain-specific question — the tags are hand-picked trigger phrases that
        # bridge that gap on purpose.
        q_tokens  = _tokenize(ex.get("question", ""))
        n_tokens  = _tokenize(ex.get("notes", ""))
        c_tokens  = _tokenize(ex.get("cypher", ""))
        t_tokens  = _tokenize(" ".join(ex.get("tags") or []))
        score = (2 * len(query_tokens & q_tokens)
                 + len(query_tokens & n_tokens)
                 + len(query_tokens & c_tokens)
                 + 3 * len(query_tokens & t_tokens))
        scored.append((idx, ex, score))

    scored.sort(key=lambda t: (-t[2], t[0]))  # highest score first, stable by original order
    matched = [(idx, ex) for idx, ex, score in scored if score > 0][:max_examples]

    # Safety net: a totally novel/generic question can score 0 against every example.
    # Rather than send none at all, fall back to the first couple of examples in the
    # file so the model still sees at least one worked pattern to imitate the style of.
    if len(matched) < min_fallback:
        seen = {idx for idx, _ in matched}
        for idx, ex, _score in scored:
            if idx not in seen:
                matched.append((idx, ex))
                seen.add(idx)
            if len(matched) >= min_fallback:
                break

    return matched

def _examples_prompt_section(user_message: str = "") -> str:
    """Format the most relevant Cypher examples as a system-prompt section.

    Only the top-scoring examples (by keyword overlap with `user_message`) are
    included instead of the full file — with cypher_examples.json now holding
    ~20 entries and growing, sending every one on every request was inflating
    the prompt (and latency/cost) regardless of relevance to the current question.
    """
    examples = _load_examples()
    if not examples:
        return ""

    selected = _select_relevant_examples(user_message, examples)
    if not selected:
        return ""

    # Sanitized inline at the call site with an explicit, UNCONDITIONAL
    # .replace() chain — the previous version wrapped this in
    # "X.replace(...) if isinstance(user_message, str) else user_message",
    # and CodeQL's py/log-injection check remained flagged: the else-branch
    # returning the raw, unmodified value apparently keeps the expression
    # tainted from the analyzer's perspective, even though that branch is
    # never actually reachable in practice (user_message is always a str
    # here). str(... or "") first removes the need for any such branch.
    log.info("Examples: selected %d of %d (Rule #%s) for message %.60r",
              len(selected), len(examples), ",".join(str(i) for i, _ in selected),
              str(user_message or "").replace("\r\n", " ").replace("\n", " ").replace("\r", " ").replace("\x00", " "))

    lines = ["\n\n## Cypher Query Examples (authoritative patterns for this graph)"]
    lines.append("These examples show correct Cypher for common task types. Follow their patterns exactly. "
                 "Each is numbered to match its \"Rule #N\" label in the app's Cypher Examples dialog — "
                 "refer to that number if you mention a specific example to the user.")
    for i, ex in selected:
        question = ex.get("question", "").strip()
        cypher   = ex.get("cypher", "").strip()
        notes    = ex.get("notes", "").strip()
        lines.append(f"\n### Rule #{i}" + (f": {question}" if question else ""))
        lines.append(f"```cypher\n{cypher}\n```")
        if notes:
            lines.append(f"*Note: {notes}*")
    return "\n".join(lines)

# ─────────────────────────────────────────────────────────────────────────────
#  Agent Skills (file-based capability snippets, shared by all 4 AI agents)
# ─────────────────────────────────────────────────────────────────────────────
# Generalizes the same idea as cypher_examples.json above -- small, individually
# editable units of guidance selected by relevance rather than one big growing
# JSON array -- but as plain files instead, one folder per AI-menu agent
# (agent_skills/text2cypher/, /summarize/, /curate/, /help/), so a new
# capability can be added by dropping in a file, never touching this Python
# file, and it stays entirely out of the prompt on requests it isn't relevant
# to instead of bloating every request regardless of the question asked.
#
# Each skill file looks like:
#
#   ---
#   name: Some short name
#   trigger: comma, separated, trigger, phrases
#   ---
#   Free-text instructions/knowledge for this one capability.
#
# "trigger" phrases are hand-picked words/phrases that should cause this
# skill to be pulled in even if the user's own wording shares little
# vocabulary with the skill body itself -- same role cypher_examples.json's
# "tags" field plays for Cypher examples.

_SKILL_FILE_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n(.*)$", re.DOTALL)

def _parse_skill_file(path: Path) -> Optional[Dict[str, str]]:
    """Parses one skill file's `--- header ---` block plus body. Returns None
    (logging a warning) for a malformed file rather than raising -- one
    broken skill file should never take down every agent's system prompt."""
    try:
        raw = path.read_text(encoding="utf-8")
    except Exception as e:
        log.warning("Could not read skill file %s: %s", path.name, e)
        return None
    m = _SKILL_FILE_RE.match(raw)
    if not m:
        log.warning("Skill file %s is missing its '--- header ---' block, skipping", path.name)
        return None
    header, body = m.group(1), m.group(2).strip()
    meta: Dict[str, str] = {}
    for line in header.splitlines():
        if ":" not in line:
            continue
        key, _, val = line.partition(":")
        meta[key.strip().lower()] = val.strip()
    if not body:
        return None
    return {"name": meta.get("name", path.stem), "trigger": meta.get("trigger", ""),
            "body": body, "file": path.name}

def _load_skills(agent: str) -> List[Dict[str, str]]:
    """Loads every *.md skill file for one agent ('text2cypher' | 'summarize' |
    'curate' | 'help'). Re-read from disk on every call -- same tradeoff as
    _load_examples()/_load_vocabulary(): a saved edit takes effect on the very
    next request, at the cost of a few small file reads per turn, negligible
    next to the LLM call itself."""
    agent_dir = SKILLS_DIR / agent
    if not agent_dir.is_dir():
        return []
    skills = []
    for path in sorted(agent_dir.glob("*.md")):
        parsed = _parse_skill_file(path)
        if parsed:
            skills.append(parsed)
    return skills

def _select_relevant_skills(user_message: str, skills: List[Dict[str, str]],
                            max_skills: int = 3) -> List[Dict[str, str]]:
    """Same lexical keyword-overlap scoring as _select_relevant_examples, over
    a skill's trigger phrases (weighted highest), name, and body. Unlike
    Cypher examples there is no non-empty fallback -- a skill that scores 0
    just isn't relevant to this particular question, and every agent's core
    system prompt already covers its own baseline behavior with no skill
    file loaded at all."""
    if not skills:
        return []
    query_tokens = _tokenize(user_message)
    scored = []
    for skill in skills:
        trigger_tokens = _tokenize(skill.get("trigger", ""))
        name_tokens    = _tokenize(skill.get("name", ""))
        body_tokens    = _tokenize(skill.get("body", ""))
        score = (3 * len(query_tokens & trigger_tokens)
                 + 2 * len(query_tokens & name_tokens)
                 + len(query_tokens & body_tokens))
        if score > 0:
            scored.append((score, skill))
    scored.sort(key=lambda t: -t[0])
    return [skill for _score, skill in scored[:max_skills]]

def _skills_prompt_section(agent: str, user_message: str = "") -> str:
    """Formats the most relevant skill file(s) for one agent as a system-
    prompt section -- generalizes _examples_prompt_section() beyond Cypher."""
    skills = _load_skills(agent)
    if not skills:
        return ""
    selected = _select_relevant_skills(user_message, skills)
    if not selected:
        return ""
    log.info("Skills: selected %d of %d for agent=%s", len(selected), len(skills), agent)
    lines = ["\n\n## Additional Skills (loaded for this question)"]
    for skill in selected:
        lines.append(f"\n### {skill['name']}")
        lines.append(skill["body"])
    return "\n".join(lines)

# ─────────────────────────────────────────────────────────────────────────────
#  Cross-session vocabulary (user term → Neo4j concept mappings)
# ─────────────────────────────────────────────────────────────────────────────

def _load_vocabulary() -> List[Dict]:
    """Load persisted user-term → Neo4j concept mappings."""
    if VOCAB_FILE.exists():
        try:
            return json.loads(VOCAB_FILE.read_text("utf-8")).get("mappings", [])
        except Exception:
            pass
    return []

def _save_vocabulary(mappings: List[Dict]) -> None:
    VOCAB_FILE.write_text(
        json.dumps({"mappings": mappings}, indent=2, ensure_ascii=False), "utf-8"
    )

def _upsert_vocabulary(user_term: str, neo4j_name: str, neo4j_label: str,
                       confirmed: bool = False) -> None:
    """Add or increment a term mapping. Existing entries are updated in place."""
    if not user_term or not neo4j_name:
        return
    # Normalize all three inputs once, right here at the point they enter
    # this function, using the same _log_safe() sanitizer used for logging
    # elsewhere in this file plus an explicit str() cast. Every comparison,
    # stored field, and the log call at the bottom of this function all use
    # these sanitized locals instead of the raw parameters — so the
    # newline-stripped form is what's compared, persisted to
    # user_vocabulary.json, AND logged, consistently, rather than sanitizing
    # only at the log call site.
    user_term   = str(user_term).replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    neo4j_name  = str(neo4j_name).replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    neo4j_label = str(neo4j_label or "").replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    mappings = _load_vocabulary()
    today = datetime.utcnow().date().isoformat()
    for m in mappings:
        if m["user_term"].lower() == user_term.lower() and m["neo4j_name"] == neo4j_name:
            m["use_count"] = m.get("use_count", 0) + 1
            m["last_used"] = today
            if confirmed:
                m["confirmed"] = True
            _save_vocabulary(mappings)
            return
    mappings.append({
        "user_term":   user_term,
        "neo4j_name":  neo4j_name,
        "neo4j_label": neo4j_label,
        "use_count":   1,
        "confirmed":   confirmed,
        "last_used":   today,
    })
    _save_vocabulary(mappings)
    # user_term/neo4j_name/neo4j_label were already normalized at the top of
    # this function, but the SAME literal .replace() chain is applied again
    # here, inline, directly in the log call's own arguments — redundant at
    # runtime, but CodeQL's py/log-injection check does not recognize
    # sanitization performed earlier in the function (even via an identical
    # inline chain) or through a call to a separately-defined function
    # (_log_safe was tried and remained flagged) — only a literal
    # transformation self-contained at the sink call satisfies it.
    log.info(
        "Vocabulary: new mapping '%s' → %s (%s)",
        str(user_term).replace("\r\n", " ").replace("\n", " ").replace("\r", " "),
        str(neo4j_name).replace("\r\n", " ").replace("\n", " ").replace("\r", " "),
        str(neo4j_label).replace("\r\n", " ").replace("\n", " ").replace("\r", " "),
    )

def _vocabulary_prompt_section() -> str:
    """Format the vocabulary as a system-prompt section, sorted by use count."""
    mappings = _load_vocabulary()
    if not mappings:
        return ""
    lines = [
        "\n## User Vocabulary (learned from previous sessions)",
        "Map these user terms before writing any Cypher query. Each entry is tagged [entity] or "
        "[category] — they mean very different things, read the tag, don't guess from the words alone:",
        "- **[entity]** (a single real Neo4j label): the term refers to ONE particular NAMED node — "
        "match it with `toLower(n.Name) = toLower('<name>')` under that label.",
        "- **[category]** (label field is blank; the name field holds one or more labels separated by "
        "`|`, e.g. `SmallMol` or `Protein|FunctionalClass|Complex`): the term refers to a whole TYPE of "
        "entity, not one named node. Use that value directly as the node label(s) in your MATCH, e.g. "
        "`(x:SmallMol)` — never try to match a node whose Name property equals the category string, and "
        "never substitute a different label that merely sounds plausible (e.g. using `Treatment` when "
        "the user's vocabulary says `SmallMol` for 'drugs'/'therapeutic approach') — the user has "
        "explicitly told you which label(s) they mean and that overrides your own judgment.\n",
    ]
    for m in sorted(mappings, key=lambda x: -x.get("use_count", 0)):
        tick = " ✓" if m.get("confirmed") else ""
        is_category = not m.get("neo4j_label")
        kind = "category" if is_category else "entity"
        label_display = m["neo4j_label"] if not is_category else "(none)"
        lines.append(
            f'- "{m["user_term"]}" → [{kind}] label=`{label_display}` name=**{m["neo4j_name"]}**{tick}'
            f'  (used {m.get("use_count", 1)}×)'
        )
    return "\n".join(lines)

# ── Runtime state (updated via /schema endpoint from Node.js) ─────────────────
_state: Dict[str, Any] = {
    "postgres":    {},   # host, port, database, schema, username, password — LEGACY/FALLBACK
    "llm":         {},   # apikey, url, model_name, temperature, top_p, json_mode
}

# ── Per-user Neo4j schema cache ─────────────────────────────────────────────
# Keyed by Graph Explorer username (from the trusted x-ge-username header —
# see _current_username below). Each entry is that user's OWN schema, computed
# by server.js from THAT user's own Neo4j connection (never the admin's or
# another user's) and pushed via POST /schema. Never fall back to another
# user's entry: an unrecognized/missing username simply has no schema yet.
_schema_by_user: Dict[str, Dict[str, Any]] = {}

def _resolve_schema_cfg(username: str) -> Dict[str, Any]:
    return _schema_by_user.get(username) or {
        "neo4j": {}, "schema_text": "", "schema_labels": [], "schema_rel_types": [],
    }

# ── Per-user Neo4j/Postgres credentials ────────────────────────────────────────
# Mirrors server.js: the Postgres host/port is admin-managed and lives in
# _state["postgres"] above (pushed via /schema, one shared value for all
# users). The Neo4j connection/schema, by contrast, is entirely per-user —
# see _schema_by_user above — since it's computed from each user's own Neo4j
# credentials and must never leak between users. WHICH database/schema and
# WHICH login a request uses is each Graph Explorer user's OWN setting, stored
# on their account in users.json — read directly here since agent_service.py
# runs alongside server.js on the same filesystem. server.js's /api/agent/*
# proxy stamps a trusted `x-ge-username` header (never taken from the client)
# on every forwarded request; a request context var carries it from that
# header through to run_cypher()/run_postgres() without threading a parameter
# through every helper function.
import contextvars

# Overridable via USERS_FILE env var (set by server.js when it spawns this
# process — see _doSpawnAgent's env passthrough) so a second Graph Explorer
# instance started from the SAME checkout, with its own USERS_FILE, resolves
# per-user Neo4j/Postgres credentials against ITS users.json, not the default
# instance's. A bare filename resolves relative to the application folder (where server.js is),
# same as the unset-env-var default.
_users_file_env = os.environ.get("USERS_FILE", "").strip()
USERS_FILE = (
    Path(_users_file_env) if (_users_file_env and Path(_users_file_env).is_absolute())
    else APP_DIR / (_users_file_env or "users.json")
)
_current_username: contextvars.ContextVar[str] = contextvars.ContextVar("current_username", default="")

def _load_users() -> List[Dict]:
    try:
        return json.loads(USERS_FILE.read_text("utf-8"))
    except Exception:
        return []

def _resolve_neo4j_cfg(username: str) -> Dict[str, str]:
    # `base` is this user's OWN last-pushed Neo4j connection (via POST /schema,
    # sourced from server.js's per-user req.neo4j) — never another user's or
    # the admin's, since _schema_by_user is keyed by username.
    base     = _resolve_schema_cfg(username).get("neo4j") or {}
    user     = next((u for u in _load_users() if u.get("username") == username), None)
    override = (user or {}).get("neo4j") or {}
    return {
        "url":      override.get("url") or base.get("url", ""),
        "database": override.get("database") or base.get("database") or "neo4j",
        "username": override.get("username") or base.get("username") or "",
        "password": override.get("password") or base.get("password") or "",
    }

def _resolve_pg_cfg(username: str) -> Dict[str, Any]:
    base     = _state.get("postgres") or {}
    user     = next((u for u in _load_users() if u.get("username") == username), None)
    override = (user or {}).get("postgres") or {}
    return {
        "host":     base.get("host", ""),
        "port":     base.get("port", 5432),
        "database": override.get("database") or base.get("database") or "",
        "schema":   override.get("schema")   or base.get("schema")   or "public",
        "username": override.get("username") or base.get("username") or "",
        "password": override.get("password") or base.get("password") or "",
    }

def _resolve_llm_cfg(username: str) -> Dict[str, Any]:
    """Per-user LLM override, persisted server-side via server.js's
    POST /api/settings/my-llm (stored in users.json) — mirrors
    _resolve_neo4j_cfg/_resolve_pg_cfg above. This is what lets the frontend
    stop caching the user's API key in localStorage: once saved, the browser
    never needs to hold or resend the key again, because this function
    resolves it here from the SAME trusted, server-side users.json file the
    Neo4j/Postgres per-user credentials already come from."""
    user = next((u for u in _load_users() if u.get("username") == username), None)
    return (user or {}).get("llm") or {}

# ─────────────────────────────────────────────────────────────────────────────
#  Pydantic models
# ─────────────────────────────────────────────────────────────────────────────

class SchemaPayload(BaseModel):
    neo4j: Dict[str, Any]
    schema_text: str
    labels: List[str] = []      # Neo4j node labels, structured (mirrors schema_text)
    rel_types: List[str] = []   # Neo4j relationship types, structured (mirrors schema_text)
    llm: Optional[Dict[str, Any]] = None
    postgres: Optional[Dict[str, Any]] = None

# ChatMessage / ChatRequest (used only by the /chat route) now live in
# text2cypher_agent.py, imported below via register_text2cypher_routes().

class LibraryFile(BaseModel):
    name: str
    description: str = ""
    llm_config: Dict[str, Any] = {}
    workflow: List[Dict[str, Any]] = []
    notes: str = ""

class ExecuteWorkflowRequest(BaseModel):
    workflow: List[Dict[str, Any]]
    input: str = ""
    llm: Optional[Dict[str, Any]] = None

class LLMConfigPayload(BaseModel):
    url:        Optional[str] = None
    apikey:     Optional[str] = None
    username:   Optional[str] = None
    password:   Optional[str] = None
    model_name: Optional[str] = None
    auth_header: Optional[str] = None
    temperature: float = 0.2
    top_p:       float = 0.9
    json_mode:   bool = False

class VocabEntry(BaseModel):
    user_term:   str
    neo4j_name:  str
    neo4j_label: str = ""
    confirmed:   bool = False

class BatchUpdateItem(BaseModel):
    relationId:   Any          # RelationID string (kept as Any to accept both str and int from callers)
    value:        str          # new property value, e.g. "Positive" / "Negative" / "Unknown"
    relationType: str = ""     # optional — lets the write scope its MATCH to one rel type instead
                                # of scanning every relationship in the database

class BatchWriteRequest(BaseModel):
    property: str = "Effect"
    updates:  List[BatchUpdateItem] = []
    username: str = ""   # logged-in Graph Explorer user, stamped onto r.updatedBy

class CypherExampleItem(BaseModel):
    question: str = ""
    cypher:   str = ""
    notes:    str = ""
    tags:     List[str] = []  # optional trigger phrases boosting relevance-selection score

class ExamplesPayload(BaseModel):
    examples: List[CypherExampleItem]

# ─────────────────────────────────────────────────────────────────────────────
#  Neo4j helpers
# ─────────────────────────────────────────────────────────────────────────────

def _neo4j_driver():
    if not HAS_NEO4J:
        raise RuntimeError("neo4j Python package not installed — run: pip install neo4j")
    cfg = _resolve_neo4j_cfg(_current_username.get())
    if not cfg.get("url"):
        raise RuntimeError("Neo4j not configured — connect via Graph Explorer Settings first")
    return _Neo4jDriver.driver(
        cfg["url"],
        auth=(cfg.get("username", ""), cfg.get("password", "")),
    )

def run_cypher(cypher: str, params: dict = {}) -> List[Dict]:
    driver = _neo4j_driver()
    db = _resolve_neo4j_cfg(_current_username.get()).get("database", "neo4j")
    query = (_Neo4jQuery(cypher, timeout=CYPHER_QUERY_TIMEOUT_SECONDS)
             if HAS_NEO4J else cypher)
    try:
        with driver.session(database=db) as session:
            result = session.run(query, params)
            rows = []
            for r in result:
                rows.append(_row_from_record(r))
            return rows
    finally:
        driver.close()

def _serialize_record(obj: Any) -> Any:
    """Recursively make a Neo4j record JSON-serialisable."""
    if isinstance(obj, dict):
        return {k: _serialize_record(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_serialize_record(i) for i in obj]
    try:
        json.dumps(obj)
        return obj
    except (TypeError, ValueError):
        return str(obj)

def _serialize_path(path) -> Dict:
    """Compact, LLM-friendly summary of a Neo4j Path.

    Backend safety net for a recurring failure: the LLM is repeatedly told (via
    cypher_examples.json) to RETURN lean node-name/relation-type lists instead of
    a raw path object for ranked-path questions, but keeps writing 'RETURN p'
    anyway. A raw Path's default serialization dumps every property of every
    node/relationship on it, which routinely blows past the tool result's
    ~8 000-character sample budget and truncates mid-object — the LLM then
    reports garbled/incomplete rows verbatim to the user. This compacts ANY
    Path-typed column to just names/labels/relationship types/reference counts
    regardless of what RETURN clause the LLM actually wrote, so truncation
    cannot happen here no matter how the query is shaped.
    """
    nodes = list(path.nodes)
    rels  = list(path.relationships)
    return {
        "path_node_names": [n.get("Name") or "" for n in nodes],
        "path_node_labels": [sorted(lbl for lbl in n.labels if lbl != "__Entity__") for n in nodes],
        "path_relationship_types": [r.type for r in rels],
        "path_relationship_references": [r.get("RelationNumberOfReferences") for r in rels],
        "path_hop_count": len(rels),
    }

def _path_signature(path) -> tuple:
    """Hashable identity for a path based on its node-name and relationship-type
    sequence (ignoring internal element IDs). Two separate relationship records
    between the same node pair otherwise show up as visually-identical duplicate
    rows in a ranked path list — this lets callers drop the repeats."""
    node_names = tuple((n.get("Name") or "") for n in path.nodes)
    rel_types  = tuple(r.type for r in path.relationships)
    return (node_names, rel_types)

def _row_from_record(record) -> Dict:
    """Build a JSON-safe row dict from a driver Record, compacting any
    Path-typed column via _serialize_path(). All non-Path columns are
    serialized exactly as before (via record.data()) — zero behavior change
    for the many existing queries that RETURN plain nodes/relationships."""
    data = record.data()
    if HAS_NEO4J:
        for key, value in zip(record.keys(), record.values()):
            if isinstance(value, _Neo4jPath):
                data[key] = _serialize_path(value)
    return _serialize_record(data)

def _run_cypher_analyzed(cypher: str, params: dict = {}) -> tuple:
    """Run a Cypher query once and return
    (serialized_rows, total_count, neighbor_count, neighbor_by_label).

    - serialized_rows / total_count: same as run_cypher() + a separate COUNT(*) would
      have given, but derived from a single pass instead of executing the query twice.
    - neighbor_count / neighbor_by_label: best-effort "neighbor" breakdown, by label.
      Every distinct node seen anywhere in the result is scored by how many ROWS it
      appears in (not how many times — a node counts once per row even if it shows up
      in two columns of that row). Whichever node(s) appear in at least HALF as many
      rows as the single most-frequent node are treated as the SEED/input side — e.g.
      'BRCA1' typically shows up in every row, so it's the max, and anything else that
      frequent is presumably another named seed (like a second entity in a "common to
      both A and B" query). Everything else is a "neighbor", grouped by its primary
      (first, alphabetically) label. This row-frequency approach (rather than picking
      the column with fewest distinct values) is what correctly handles queries that
      UNION branches with swapped source/target roles — a fixed seed entity, dominant
      but not literally 100% column-consistent, still stands out by frequency.
      Requires raw driver Node values (not run_cypher()'s already-serialized output,
      which loses type info — hence this re-implements the fetch instead of calling
      run_cypher()). Returns (None, {}) when fewer than two distinct nodes appear at
      all, or nothing stands out as dominant — callers must treat None as "not
      applicable", not zero.
    """
    if is_write_cypher(cypher):             # last line of defence: the agent's executor itself never runs a write statement
        raise PermissionError("a statement that changes the database is not run by the AI agent; the user runs it from the Cypher editor")
    driver = _neo4j_driver()
    db = _resolve_neo4j_cfg(_current_username.get()).get("database", "neo4j")
    query = (_Neo4jQuery(cypher, timeout=CYPHER_QUERY_TIMEOUT_SECONDS)
             if HAS_NEO4J else cypher)
    rows: List[Dict] = []
    row_count_per_node: Dict[str, int] = {}
    label_per_node: Dict[str, str] = {}
    seen_path_signatures: set = set()
    try:
        with driver.session(database=db) as session:
            result = session.run(query, params)
            for record in result:
                # Drop rows that are a duplicate LOGICAL path (same node-name +
                # relationship-type sequence) — e.g. two separate relationship
                # records between the same two nodes otherwise show up as
                # visually-identical repeated rows in a ranked path list, even
                # though the query has no DISTINCT on the path shape itself.
                # Only ever applies to rows that actually contain a Path column;
                # every other query shape is completely unaffected.
                if HAS_NEO4J:
                    row_path_sigs = [
                        _path_signature(value) for value in record.values()
                        if isinstance(value, _Neo4jPath)
                    ]
                    if row_path_sigs:
                        combined_sig = tuple(row_path_sigs)
                        if combined_sig in seen_path_signatures:
                            continue
                        seen_path_signatures.add(combined_sig)

                rows.append(_row_from_record(record))
                if HAS_NEO4J:
                    nodes_this_row = set()
                    for value in record.values():
                        if isinstance(value, _Neo4jNode):
                            nodes_this_row.add(value.element_id)
                            if value.element_id not in label_per_node:
                                labels = sorted(value.labels) if value.labels else ["Unknown"]
                                label_per_node[value.element_id] = labels[0]
                    for nid in nodes_this_row:
                        row_count_per_node[nid] = row_count_per_node.get(nid, 0) + 1
    finally:
        driver.close()

    neighbor_count, neighbor_by_label = None, {}
    if len(row_count_per_node) >= 2:
        max_freq       = max(row_count_per_node.values())
        seed_threshold = max_freq / 2.0
        neighbor_ids   = [nid for nid, cnt in row_count_per_node.items() if cnt < seed_threshold]
        if neighbor_ids:
            neighbor_count = len(neighbor_ids)
            for nid in neighbor_ids:
                label = label_per_node.get(nid, "Unknown")
                neighbor_by_label[label] = neighbor_by_label.get(label, 0) + 1

    return rows, len(rows), neighbor_count, neighbor_by_label

# ─────────────────────────────────────────────────────────────────────────────
#  PostgreSQL helper
# ─────────────────────────────────────────────────────────────────────────────

def run_postgres(sql: str, params: tuple = ()) -> List[Dict]:
    """Execute a read-only SQL query against the configured PostgreSQL database."""
    if not HAS_PG:
        raise RuntimeError("psycopg2 not installed — run: pip install psycopg2-binary")
    cfg = _resolve_pg_cfg(_current_username.get())
    if not cfg.get("host"):
        raise RuntimeError("PostgreSQL not configured — connect via Graph Explorer Settings first")

    # Safety: only allow SELECT / WITH statements
    stripped = sql.strip().lstrip("(").upper()
    if not (stripped.startswith("SELECT") or stripped.startswith("WITH")):
        raise RuntimeError("Only SELECT/WITH queries are permitted from the agent")

    schema = cfg.get("schema", "public")
    conn = psycopg2.connect(
        host=cfg["host"],
        port=int(cfg.get("port", 5432)),
        dbname=cfg["database"],
        user=cfg["username"],
        password=cfg.get("password", ""),
        options=f"-c search_path={schema}",
        connect_timeout=20,
    )
    conn.set_session(readonly=True)      # PostgreSQL itself refuses a write (e.g. WITH x AS (DELETE ... RETURNING ...) passes the SELECT/WITH check, not this)
    try:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            # sql is the full, dynamic query TEXT generated by the LLM agent from a
            # natural-language question — this is the intended feature (a
            # text-to-SQL agent), not an injection bug, and is the same accepted
            # pattern documented in the FRD/README's Security Considerations
            # section. Mitigations already in place: only SELECT/WITH statements
            # are allowed (checked above), the caller's own least-privilege-scoped
            # DB credentials are used, and results are capped at 500 rows. `params`
            # (actual bound values, when the LLM chooses to use them) IS passed
            # through psycopg2's real parameter binding here, not string-formatted
            # into `sql` — so this does not contain a traditional value-concatenation
            # injection bug on top of the inherent dynamic-query-text design.
            # ACCEPTED FINDING (CodeQL: py/sql-injection) — dismiss manually in
            # the repo's Security tab; inline suppression comments are not
            # honored by this repo's CodeQL Action setup (confirmed after
            # repeated testing with verified-correct syntax/query-ID).
            cur.execute(sql, params or None)
            rows = [dict(r) for r in cur.fetchmany(500)]   # cap at 500 rows
        return rows
    finally:
        conn.close()

# ─────────────────────────────────────────────────────────────────────────────
#  PubMed search helper (NCBI E-utilities — free, no API key required)
# ─────────────────────────────────────────────────────────────────────────────

def run_pubmed_search(query: str, min_date: str = "", max_date: str = "",
                      max_results: int = 10) -> Dict[str, Any]:
    """Search PubMed via NCBI E-utilities and return structured reference rows."""
    import urllib.request
    import urllib.parse

    max_results = max(1, min(int(max_results), 50))

    # Step 1 — esearch: get matching PMIDs
    params: Dict[str, str] = {
        "db":      "pubmed",
        "term":    query,
        "retmax":  str(max_results),
        "retmode": "json",
        "sort":    "relevance",
    }
    if min_date or max_date:
        params["datetype"] = "pdat"
        if min_date:
            params["mindate"] = min_date
        if max_date:
            params["maxdate"] = max_date

    search_url = ("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?"
                  + urllib.parse.urlencode(params))
    try:
        with urllib.request.urlopen(search_url, timeout=15) as r:
            search_data = json.loads(r.read())
    except Exception as exc:
        raise RuntimeError(f"PubMed esearch failed: {_safe_exc_str(exc)}")

    pmids = search_data.get("esearchresult", {}).get("idlist", [])
    if not pmids:
        return {"rows": [], "count": 0, "total": int(
            search_data.get("esearchresult", {}).get("count", 0))}

    # Step 2 — esummary: fetch title / authors / journal / year
    sum_url = (
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?"
        f"db=pubmed&id={','.join(pmids)}&retmode=json"
    )
    try:
        with urllib.request.urlopen(sum_url, timeout=15) as r:
            summary = json.loads(r.read())
    except Exception as exc:
        raise RuntimeError(f"PubMed esummary failed: {_safe_exc_str(exc)}")

    rows = []
    result_map = summary.get("result", {})
    for pmid in pmids:
        doc = result_map.get(pmid)
        if not doc or "error" in doc:
            continue
        auths = doc.get("authors", [])
        author_str = ", ".join(a.get("name", "") for a in auths[:5])
        if len(auths) > 5:
            author_str += " et al."
        # pubdate can be "2024 Jan 15" or "2024"
        pub_year = str(doc.get("pubdate", ""))[:4]
        rows.append({
            "pmid":    pmid,
            "title":   doc.get("title", ""),
            "authors": author_str,
            "pubyear": pub_year,
            "journal": doc.get("source", ""),
        })

    total = int(search_data.get("esearchresult", {}).get("count", len(rows)))
    return {"rows": rows, "count": len(rows), "total": total}

# ─────────────────────────────────────────────────────────────────────────────
#  Ontology lookup helper
# ─────────────────────────────────────────────────────────────────────────────

_REL_TOKEN_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')

def _sanitize_rel_types(via: str) -> str:
    """
    Accept only pipe-separated valid Neo4j relationship-type identifiers.
    Any token that isn't a clean identifier is dropped; falls back to 'is_a|part_of'.
    This prevents Cypher injection via the 'via' parameter.
    """
    tokens = [t.strip() for t in via.split("|")]
    safe   = [t for t in tokens if _REL_TOKEN_RE.match(t)]
    return "|".join(safe) if safe else "is_a|part_of"

def run_ontology_lookup(sub_action: str, term: str = "", concept: str = "",
                        via: str = "is_a|part_of", depth: int = 2) -> Dict[str, Any]:
    """
    Execute an ontology navigation query against Neo4j.
    sub_action: 'alias_search' | 'broaden' | 'narrow'
    """
    safe_via = _sanitize_rel_types(via)
    depth    = min(max(int(depth), 1), 5)   # clamp 1–5

    if sub_action == "alias_search":
        # Search nodes by Alias string OR Name, return ranked matches
        cypher = """
MATCH (n)
WHERE toLower(coalesce(n.Name,  '')) CONTAINS toLower($term)
   OR toLower(coalesce(n.Alias, '')) CONTAINS toLower($term)
RETURN labels(n)[0]          AS label,
       n.Name                AS name,
       n.Alias               AS aliases
ORDER BY
  CASE
    WHEN toLower(coalesce(n.Name,'')) = toLower($term)            THEN 0
    WHEN toLower(coalesce(n.Name,'')) STARTS WITH toLower($term)  THEN 1
    WHEN toLower(coalesce(n.Alias,'')) = toLower($term)           THEN 2
    WHEN toLower(coalesce(n.Alias,'')) CONTAINS toLower($term)    THEN 3
    ELSE 4
  END
LIMIT 15
"""
        rows = run_cypher(cypher, {"term": term})
        return {"sub_action": "alias_search", "term": term, "matches": rows}

    elif sub_action == "broaden":
        # Navigate UP the ontology (towards parent / broader concepts)
        cypher = f"""
MATCH (n)-[:{safe_via}*1..{depth}]->(parent)
WHERE n.Name = $concept
   OR toLower(coalesce(n.Alias,'')) CONTAINS toLower($concept)
RETURN DISTINCT
       labels(parent)[0] AS label,
       parent.Name       AS name,
       parent.Alias      AS aliases
LIMIT 25
"""
        rows = run_cypher(cypher, {"concept": concept})
        return {"sub_action": "broaden", "concept": concept, "direction": "up",
                "via": safe_via, "depth": depth, "parents": rows}

    elif sub_action == "narrow":
        # Navigate DOWN the ontology (towards child / more specific concepts)
        cypher = f"""
MATCH (parent)<-[:{safe_via}*1..{depth}]-(child)
WHERE parent.Name = $concept
   OR toLower(coalesce(parent.Alias,'')) CONTAINS toLower($concept)
RETURN DISTINCT
       labels(child)[0] AS label,
       child.Name       AS name,
       child.Alias      AS aliases
LIMIT 25
"""
        rows = run_cypher(cypher, {"concept": concept})
        return {"sub_action": "narrow", "concept": concept, "direction": "down",
                "via": safe_via, "depth": depth, "children": rows}

    else:
        raise ValueError(f"Unknown ontology sub_action: {sub_action!r}. "
                         "Use 'alias_search', 'broaden', or 'narrow'.")

# Summarize agent implementation lives in summarize_agent.py.

# ─────────────────────────────────────────────────────────────────────────────
#  RelationID calculation  (mirrors server.js calcRelationId / _myhash exactly)
# ─────────────────────────────────────────────────────────────────────────────

def _rid_py_repr(val) -> str:
    """Matches server.js _pyRepr — Python str()-style repr of a list or scalar."""
    if isinstance(val, list):
        if not val:
            return '[]'
        parts = []
        for v in val:
            s = str(v)
            if re.match(r'^-?\d+$', s):
                parts.append(s)
            else:
                parts.append("'" + s.replace('\\', '\\\\').replace("'", "\\'") + "'")
        return '[' + ', '.join(parts) + ']'
    s = str(val)
    return "'" + s.replace('\\', '\\\\').replace("'", "\\'") + "'"

def _rid_myhash(text: str) -> str:
    """MD5-based hash matching server.js _myhash. Returns string to preserve
    full 64-bit precision — JavaScript Number (float64) would corrupt values
    above 2^53-1, so all RelationIDs are handled as strings end-to-end."""
    d = hashlib.md5(text.encode('utf-8'), usedforsecurity=False).digest()   # not a security use: matches server.js _myhash
    high, = struct.unpack_from('>Q', d, 0)   # bytes 0-7 as unsigned 64-bit BE
    low,  = struct.unpack_from('>Q', d, 8)   # bytes 8-15
    MASK  = 0x7FFFFFFFFFFFFFFF
    r     = high ^ low
    if r > MASK:
        r = -(r & MASK)
    return str(r)

def calc_relation_id(inref=None, inoutref=None, outref=None,
                     control_type: str = '', ontology: str = '',
                     relationship: str = '', effect: str = '',
                     mechanism: str = '') -> str:
    """
    Calculate RelationID — identical to server.js calcRelationId.
    Returns string to preserve full 64-bit precision.
    NOTE: the string is only a transport format. RelationID is an INTEGER (int64) in Neo4j: before it is used in a
    Cypher query it must be converted with int() (parameter value or bare digits in the query text), never passed
    as a string, or `r.RelationID = ...` / `IN [...]` will not match the stored integer property.
    inref    : NodeID values of source nodes  (direction →), sorted desc
    inoutref : NodeID values of bidirectional nodes
    outref   : NodeID values of target nodes  (direction ←), sorted desc
    """
    def _desc(lst):
        """Sort list descending by integer value, matching JS BigInt sort."""
        try:
            return sorted(lst or [], key=lambda x: -int(str(x)))
        except (ValueError, TypeError):
            return sorted(lst or [], reverse=True)

    inref    = _desc(inref)
    inoutref = _desc(inoutref)
    outref   = _desc(outref)

    s = '(' + ', '.join([
        _rid_py_repr(inref),
        _rid_py_repr(inoutref),
        _rid_py_repr(outref),
        _rid_py_repr(control_type),
        _rid_py_repr(ontology),
        _rid_py_repr(relationship),
        _rid_py_repr(str(effect).lower()),
        _rid_py_repr(mechanism),
    ]) + ')'
    return _rid_myhash(s)

# ─────────────────────────────────────────────────────────────────────────────
#  LLM helpers
# ─────────────────────────────────────────────────────────────────────────────

# Placeholder the frontend uses to indicate "key is saved server-side, don't echo it".
# _effective_llm must never let this propagate as a real API key value.
_MASKED_KEY_PLACEHOLDER = "•" * 8   # '••••••••'

def _effective_llm(override: Optional[Dict]) -> Dict:
    """Layers three sources, lowest to highest priority:
      1. _state['llm']       — shared/admin-configured defaults
      2. per-user server-side override — from users.json via _resolve_llm_cfg(),
         saved through POST /api/settings/my-llm; this is what the browser's
         API key now persists to instead of localStorage
      3. request-level override — an explicit 'llm' field sent with THIS
         request, e.g. the Settings dialog's 'Test connection' flow trying
         out a new key the user hasn't clicked Save on yet
    Empty-string / None values never clobber an already-set value from a
    lower-priority source, so a request that omits apikey still resolves to
    the per-user stored key rather than wiping it out.
    The masked placeholder '••••••••' is also skipped — the frontend sends it
    when the saved key is already on the server and should not be echoed back."""
    def _keep(v: Any) -> bool:
        return v is not None and v != "" and v != _MASKED_KEY_PLACEHOLDER

    base = dict(_state["llm"])
    base.update({k: v for k, v in _resolve_llm_cfg(_current_username.get()).items()
                 if _keep(v)})
    if override:
        base.update({k: v for k, v in override.items()
                     if _keep(v)})
    return base

def _is_gemini_model(model: str) -> bool:
    return (model or "").lower().startswith("gemini")

def _anthropic_client(llm: Dict):
    if not HAS_ANTHROPIC:
        raise RuntimeError("anthropic package not installed — run: pip install anthropic")
    api_key = llm.get("apikey") or os.environ.get("ANTHROPIC_API_KEY", "")
    if not api_key:
        raise RuntimeError("Anthropic API key not set — configure in Settings → Agentic AI")
    base_url = llm.get("url") or None
    kwargs = {"api_key": api_key}
    if base_url and not _is_anthropic_url(base_url):
        kwargs["base_url"] = base_url
    return _anthropic_mod.Anthropic(**kwargs)

def _openai_client(llm: Dict):
    """OpenAI-compatible client — used for Gemini and any OpenAI-compatible endpoint."""
    if not HAS_OPENAI:
        raise RuntimeError("openai package not installed — run: pip install openai")
    model    = llm.get("model_name", "")
    url      = llm.get("url", "") or ""
    is_gemini = _is_gemini_model(model) or _url_host_matches(url, "generativelanguage.googleapis.com")
    # Auto-select Gemini base URL when model is gemini-* and no custom URL was set
    default_url = GEMINI_BASE_URL if is_gemini else None
    base_url = llm.get("url") or default_url
    env_key  = "GEMINI_API_KEY" if is_gemini else "OPENAI_API_KEY"
    api_key  = llm.get("apikey") or os.environ.get(env_key, "")
    if not api_key:
        raise RuntimeError(f"API key not set — configure in Settings → Agentic AI (env: {env_key})")
    # Normalize base URL: strip a trailing /chat/completions suffix that users may
    # accidentally paste from example code — the OpenAI client appends this itself.
    if base_url and base_url.rstrip("/").endswith("/chat/completions"):
        base_url = base_url.rstrip("/")[: -len("/chat/completions")]
    kwargs: Dict[str, Any] = {"api_key": api_key}
    if base_url:
        kwargs["base_url"] = base_url
    # Optional custom auth header (Admin Settings -> provider "Auth Header (optional)").
    # When set, the API key is sent in that header instead of the standard
    # "Authorization: Bearer" (e.g. x-portkey-api-key for the Cerebus gateway).
    # The SDK still requires a non-empty api_key, so a placeholder is passed.
    auth_header = (llm.get("auth_header") or "").strip()
    if auth_header:
        kwargs["api_key"]         = "unused"
        kwargs["default_headers"] = {auth_header: api_key}
        log.info("[openai_client] custom auth header %r: base_url=%s key_present=%s",
                 auth_header, base_url, bool(api_key))
    elif _url_host_matches(base_url or url, "portkey.ai"):
        kwargs["api_key"]          = "sk-portkey"
        kwargs["default_headers"]  = {"x-portkey-api-key": api_key}
    return _openai_mod.OpenAI(**kwargs)

# Text2Cypher action-parsing helpers (_strip_actions_from_reply, _extract_action,
# _extract_cypher_action), _current_graph_prompt_section, and the Cypher-agent
# _system_prompt() builder now live in text2cypher_agent.py — imported below.
# _extract_cypher_action and _system_prompt are re-imported here because other
# routes in this file (execute_workflow, _call_llm's fallback path, ping_llm)
# still call them directly.
from cypher_guard import is_write_cypher
from text2cypher_agent import _extract_cypher_action, _system_prompt, register_text2cypher_routes

def _call_llm(messages: List[Dict], llm: Dict, system_prompt: str = "") -> tuple:
    """Call the configured LLM and return (text_reply, was_truncated).

    Routes to Anthropic SDK for claude-* models / anthropic.com URLs and
    OpenAI-compatible SDK for everything else (Gemini, OpenAI, Groq, Together…).

    `was_truncated` is True when the provider stopped generating because it hit the
    max-tokens cap (Anthropic `stop_reason == "max_tokens"` / OpenAI-compatible
    `finish_reason == "length"`) rather than finishing naturally. A truncated reply
    can leave an action block (```json {"action": ...}```) unterminated — invalid JSON
    that neither executes nor gets stripped from the visible text — so callers use this
    flag to retry instead of showing broken JSON to the user.
    """
    url          = llm.get("url", "")
    model        = llm.get("model_name") or ""
    temperature  = float(llm.get("temperature", 0.2))
    top_p        = float(llm.get("top_p", 0.9))
    call_timeout = float(llm.get("call_timeout", 180))
    max_tokens   = int(llm.get("max_tokens", 8192))

    # Gemini 2.5 models have "thinking" enabled by default, and on the
    # OpenAI-compatible endpoint the invisible reasoning tokens are drawn from
    # the SAME max_tokens budget as the visible answer. With only the default
    # 8192-token budget, a long internal reasoning pass can consume nearly all
    # of it, leaving the visible reply cut off after just a couple hundred
    # tokens even though the provider reports finish_reason == "length"
    # (truncated). Raise the effective ceiling for these models (unless the
    # user explicitly configured a larger one already) so there's enough room
    # left for the actual answer after reasoning.
    if not llm.get("max_tokens") and model.startswith("gemini-2.5"):
        max_tokens = max(max_tokens, 32768)

    # Determine provider from URL first (reliable), fall back to model name.
    # This prevents routing to Anthropic when the URL is Gemini/OpenAI but the
    # model name hasn't been saved yet — will raise a clear error below.
    is_anthropic = (
        _is_anthropic_url(url)
        or (not url and model.startswith("claude"))
    )

    # Detect provider-model mismatch: e.g. user previously saved a Claude model
    # but has since switched to a Gemini/OpenAI/Groq provider URL.  Clear the
    # stale model so the user is prompted to pick a correct one.
    if model and not is_anthropic:
        if _url_host_matches(url, "generativelanguage.googleapis.com") and not model.startswith("gemini"):
            model = ""
        elif _url_host_matches(url, "openai.com") and model.startswith("claude"):
            model = ""
        elif _url_host_matches(url, "groq.com") and model.startswith("claude"):
            model = ""
        elif _url_host_matches(url, "together.xyz") and model.startswith("claude"):
            model = ""
        elif _url_host_matches(url, "replicate.com") and model.startswith("claude"):
            model = ""

    # If model still not set, try the user's saved model from users.json
    if not model:
        model = _resolve_llm_cfg(_current_username.get()).get("model_name", "")

    if not model:
        raise RuntimeError(
            "No model selected. Please open Settings → Agentic AI / LLM, "
            "choose a provider and select a model, then click Save."
        )

    if system_prompt:
        sp = system_prompt
    else:
        # Fallback path (e.g. workflow steps that don't pre-build a system prompt):
        # use the most recent user message for example-relevance scoring.
        _last_user = next((m.get("content", "") for m in reversed(messages) if m.get("role") == "user"), "")
        sp = _system_prompt(_last_user)
    log.info("LLM call → model=%s prompt_tokens≈%d msg_turns=%d timeout=%ss",
             model, len(sp) // 4, len(messages), int(call_timeout))

    t0 = time.time()
    truncated = False

    if not is_anthropic:
        # ── OpenAI-compatible path (Gemini, OpenAI, Groq, Together, etc.) ────
        # Run in a daemon thread so the synchronous httpx call can't freeze
        # uvicorn's async event loop — mirrors the entity-lookup timeout pattern.
        client = _openai_client(llm)
        oai_messages = [{"role": "system", "content": sp}] + messages
        # Newer OpenAI models (o1, o3, gpt-5.x, etc.) require max_completion_tokens
        # instead of max_tokens. Detect by trying to infer from the model name.
        _use_completion_tokens = any(
            pat in model.lower() for pat in ("o1", "o3", "gpt-5", "gpt5")
        ) or any(
            pat in model for pat in ("/o1", "/o3", "/gpt-5", "/gpt5")
        )
        _max_tokens_key = "max_completion_tokens" if _use_completion_tokens else "max_tokens"
        kwargs_oai: Dict[str, Any] = dict(
            model=model,
            messages=oai_messages,
            **{_max_tokens_key: max_tokens},
            timeout=call_timeout,
        )
        # Newer reasoning models don't support temperature/top_p
        if not _use_completion_tokens:
            kwargs_oai["temperature"] = temperature
            if top_p < 1.0:
                kwargs_oai["top_p"] = top_p
        if model.startswith("gemini-2.5"):
            # Trim how much of the token budget goes to invisible reasoning so
            # more is left for the visible answer (see max_tokens note above).
            kwargs_oai["reasoning_effort"] = "low"

        result_holder: List = []
        error_holder:  List = []

        def _do_oai_call():
            try:
                resp = client.chat.completions.create(**kwargs_oai)
                result_holder.append(resp)
            except Exception as _e:
                error_holder.append(_e)

        oai_thread = threading.Thread(target=_do_oai_call, daemon=True)
        oai_thread.start()
        oai_thread.join(timeout=call_timeout + 10)   # +10s buffer over SDK timeout
        if oai_thread.is_alive():
            raise RuntimeError(
                f"LLM call timed out after {int(call_timeout)}s — "
                "model may be unavailable or the endpoint is not responding"
            )
        if error_holder:
            raise error_holder[0]
        resp  = result_holder[0] if result_holder else None
        text  = (resp.choices[0].message.content or "") if resp else ""
        truncated = bool(resp) and getattr(resp.choices[0], "finish_reason", "") == "length"
    else:
        # ── Anthropic SDK path (Claude models / anthropic.com URL) ───────────
        client = _anthropic_client(llm)
        kwargs = dict(
            model=model,
            max_tokens=max_tokens,
            system=sp,
            messages=messages,
            temperature=temperature,
            timeout=call_timeout,
        )
        if top_p < 1.0:
            kwargs["top_p"] = top_p
        response  = client.messages.create(**kwargs)
        text      = response.content[0].text
        truncated = getattr(response, "stop_reason", "") == "max_tokens"

    log.info("LLM call ← %.1f s  reply_tokens≈%d  truncated=%s", time.time() - t0, len(text) // 4, truncated)
    return text, truncated

# ─────────────────────────────────────────────────────────────────────────────
#  Routes — health & schema
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    _schema_cfg = _resolve_schema_cfg(_current_username.get())
    return {
        "status":        "ok",
        "schema_loaded": bool(_schema_cfg["schema_text"]),
        "schema_chars":  len(_schema_cfg["schema_text"]),
        "neo4j_url":     _schema_cfg["neo4j"].get("url", ""),
        "postgres_host": _state["postgres"].get("host", ""),
        "llm_model":     _state["llm"].get("model_name") or _resolve_llm_cfg(_current_username.get()).get("model_name") or "(not configured)",
        "has_anthropic": HAS_ANTHROPIC,
        "has_openai":    HAS_OPENAI,
        "has_neo4j":     HAS_NEO4J,
        "has_postgres":  HAS_PG,
        "has_langgraph": HAS_LANGGRAPH,
    }

class PingRequest(BaseModel):
    llm: Optional[Dict[str, Any]] = None   # preferred: { url, apikey, model_name, ... }
    # flat fields accepted as fallback for backwards-compat
    url:        Optional[str] = None
    apikey:     Optional[str] = None
    model_name: Optional[str] = None
    test_message: Optional[str] = None

@app.post("/ping-llm")
def ping_llm(req: PingRequest = None):
    """Minimal LLM round-trip — returns model name, provider, and wall-clock time."""
    import urllib.request as _urllib_req
    import urllib.error  as _urllib_err

    # Merge flat top-level fields into llm dict (for backwards-compat with old frontend)
    req_llm = dict(req.llm or {}) if req else {}
    if req and req.url        and not req_llm.get("url"):        req_llm["url"]        = req.url
    if req and req.apikey     and not req_llm.get("apikey"):     req_llm["apikey"]     = req.apikey
    if req and req.model_name and not req_llm.get("model_name"): req_llm["model_name"] = req.model_name

    llm   = _effective_llm(req_llm or None)
    url   = llm.get("url", "")
    model = llm.get("model_name") or ""

    # If model not set, try user's saved settings then raise a clear error
    if not model:
        model = _resolve_llm_cfg(_current_username.get()).get("model_name", "")
    if not model:
        raise HTTPException(status_code=400, detail=(
            "No model selected. Please open Settings → Agentic AI / LLM, "
            "choose a provider and select a model, then click Save."
        ))
    sp    = _system_prompt()
    t0    = time.time()
    try:
        if _is_gemini_model(model):
            api_key = llm.get("apikey") or os.environ.get("GEMINI_API_KEY", "")
            if not api_key:
                return {"ok": False, "error": "Gemini API key not set — configure in Settings → Agentic AI"}
            ping_url  = (f"https://generativelanguage.googleapis.com/v1beta/models/"
                         f"{model}:generateContent")
            ping_body = json.dumps({
                "contents": [{"parts": [{"text": "Reply with only the word PONG."}]}],
                "generationConfig": {"maxOutputTokens": 16},
            }).encode()
            http_req = _urllib_req.Request(
                ping_url, data=ping_body,
                headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
            )
            log.info("Gemini ping → %s", ping_url)

            HARD_TIMEOUT = 15
            ping_result: List = []
            ping_error:  List = []

            def _do_gemini_ping():
                import socket as _sock
                _sock.setdefaulttimeout(HARD_TIMEOUT)
                try:
                    with _urllib_req.urlopen(http_req, timeout=HARD_TIMEOUT) as r:
                        ping_result.append(json.loads(r.read()))
                except _urllib_err.HTTPError as he:
                    try:
                        raw_body = he.read().decode("utf-8", errors="replace")
                    except Exception:
                        raw_body = ""
                    ping_error.append(("http", he.code, _sanitize_public_text(raw_body, 400)))
                except Exception as _e:
                    ping_error.append(("err", 0, str(_e)))

            pt = threading.Thread(target=_do_gemini_ping, daemon=True)
            pt.start()
            pt.join(timeout=HARD_TIMEOUT + 2)

            if pt.is_alive():
                return {"ok": False,
                        "error": (f"Gemini API did not respond within {HARD_TIMEOUT}s. "
                                  "Possible causes: corporate firewall blocking outbound HTTPS, "
                                  "API key not activated, or model name incorrect."),
                        "elapsed_s": round(time.time() - t0, 2), "model": model}

            if ping_error:
                kind, code, msg = ping_error[0]
                if kind == "http":
                    return {"ok": False, "error": f"HTTP {code}: {msg}",
                            "elapsed_s": round(time.time() - t0, 2), "model": model}
                return {"ok": False, "error": msg, "elapsed_s": round(time.time() - t0, 2), "model": model}

            resp_body = ping_result[0] if ping_result else {}
            reply = (resp_body.get("candidates", [{}])[0]
                              .get("content", {})
                              .get("parts", [{}])[0]
                              .get("text", "PONG"))
        elif _is_anthropic_url(url) or (not url and HAS_ANTHROPIC):
            # Anthropic (native SDK)
            if not HAS_ANTHROPIC:
                return {"ok": False, "error": "anthropic package not installed — run: pip install anthropic"}
            client   = _anthropic_client(llm)
            response = client.messages.create(
                model=model, max_tokens=16,
                system="Reply with only the word PONG.",
                messages=[{"role": "user", "content": "ping"}],
                timeout=30,
            )
            reply = response.content[0].text.strip()
        else:
            # OpenAI-compatible endpoint (OpenAI, Groq, Together, Replicate, etc.)
            if not HAS_OPENAI:
                return {"ok": False, "error": "openai package not installed — run: pip install openai"}
            client   = _openai_client(llm)
            _ping_max_key = "max_completion_tokens" if any(
                p in model.lower() for p in ("o1", "o3", "gpt-5", "gpt5")
            ) or any(p in model for p in ("/o1", "/o3", "/gpt-5", "/gpt5")) else "max_tokens"
            response = client.chat.completions.create(
                model=model, **{_ping_max_key: 64},
                messages=[
                    {"role": "system", "content": "Reply with only the word PONG."},
                    {"role": "user",   "content": "ping"},
                ],
                timeout=30,
            )
            # The reply text can be None: a reasoning model (e.g. Gemini 3.x) may spend the whole 16-token budget on
            # thinking and return no text, and that used to end in "AttributeError: 'NoneType' has no attribute 'strip'".
            # A provider that answered at all (HTTP 200) means the connection works.
            _msg = response.choices[0].message if getattr(response, 'choices', None) else None
            reply = ((_msg.content if _msg is not None else None) or '').strip() or '(empty reply - the model answered but returned no text)'
        elapsed  = time.time() - t0
        if _is_anthropic_url(url):
            provider = "anthropic"
        elif _is_gemini_model(model):
            provider = "gemini"
        else:
            provider = "openai-compatible"
        log.info("Ping OK: model=%s elapsed=%.1fs reply=%r", model, elapsed, reply)
        return {"ok": True, "model": model, "provider": provider,
                "elapsed_s": round(elapsed, 2),
                "system_prompt_tokens": len(sp) // 4,
                "reply": reply}
    except Exception as _ping_exc:
        log.exception("Ping failed")
        # Surface provider HTTP errors (401 invalid key, 404 model, ...) — a generic "internal error" made a
        # rejected key indistinguishable from a bug. Only the numeric status code is used, mapped to a fixed
        # explanation: the exception's own text is never returned to the client (it stays in the log above).
        _PING_HINTS = {
            400: "the provider rejected the request — check the model name",
            401: "invalid or missing API key",
            403: "access denied — the key has no permission for this model or endpoint",
            404: "model or endpoint not found — check the model name and URL",
            408: "the provider timed out",
            429: "rate limit or quota exceeded",
        }
        _code = getattr(_ping_exc, "status_code", None)
        _detail = "Ping failed due to an internal error."
        # No HTTP status: the request never got an answer (bad URL, unreachable host, TLS, timeout, missing package ...).
        # Only the exception CLASS name is returned, never its text (the text stays in the log above).
        _detail = (f"Ping failed ({type(_ping_exc).__name__}): no response from the provider - check the URL, "
                   "the network and the key; details are in the agent service log")
        if isinstance(_code, int):
            _hint = _PING_HINTS.get(_code) or ("provider error" if _code >= 500 else "request failed")
            _detail = f"HTTP {_code}: {_hint}"
        return {"ok": False, "error": _detail, "elapsed_s": round(time.time() - t0, 2), "model": model}

# ─────────────────────────────────────────────────────────────────────────────
#  Articles named in the chat (DOI / PMID / PMCID) -> text for the LLM, from Europe PMC (free, open access full text)
# ─────────────────────────────────────────────────────────────────────────────
_ART_DOI_RE  = re.compile(r'\b(10\.\d{4,9}/[^\s"<>\]\)]+)', re.I)
_ART_PMID_RE = re.compile(r'(?:\bPMID\b\s*[:#]?\s*|pubmed\.ncbi\.nlm\.nih\.gov/)(\d{5,9})', re.I)
_ART_PMC_RE  = re.compile(r'\b(PMC\d{4,9})\b', re.I)
_ART_MAX_ARTICLES = 5
_ART_MAX_CHARS    = 60000   # per article: enough for a full paper without swamping the model


def _article_ids(text: str) -> List[tuple]:
    """[(kind, id)] in order of appearance, no duplicates; kind is doi|pmid|pmcid"""
    found = []
    for m in _ART_DOI_RE.finditer(text or ""):
        found.append((m.start(), "doi", m.group(1).rstrip(".,;:")))
    for m in _ART_PMID_RE.finditer(text or ""):
        found.append((m.start(), "pmid", m.group(1)))
    for m in _ART_PMC_RE.finditer(text or ""):
        found.append((m.start(), "pmcid", m.group(1).upper()))
    out, seen = [], set()
    for _, k, v in sorted(found):
        if (k, v.lower()) not in seen:
            seen.add((k, v.lower()))
            out.append((k, v))
    return out[:_ART_MAX_ARTICLES]


_EPMC_DOWN_UNTIL = [0.0]   # after a failure Europe PMC is skipped for 2 minutes: the requests go straight to the NCBI backup


def _epmc_get(url: str, timeout: int = 25) -> bytes:
    import urllib.request, urllib.error, urllib.parse
    if time.time() < _EPMC_DOWN_UNTIL[0]:
        raise ConnectionError("Europe PMC is skipped (it failed a moment ago)")
    _pu = urllib.parse.urlsplit(url)
    if _pu.scheme != "https" or _pu.hostname != "www.ebi.ac.uk":
        raise ValueError("only Europe PMC (https://www.ebi.ac.uk) may be called here")
    req = urllib.request.Request(url, headers={"User-Agent": "GraphExplorer"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as exc:
        if exc.code >= 500 or exc.code == 429:
            _EPMC_DOWN_UNTIL[0] = time.time() + 120
        raise
    except Exception:
        _EPMC_DOWN_UNTIL[0] = time.time() + 120
        raise


def _pmc_xml(pmcid: str) -> bytes:
    """full-text JATS of a PMC article: NCBI first (fast, about 0.3 s), then Europe PMC (often 30-60 s). A slow full-text download
    never marks Europe PMC as down, so the searches that follow are not affected"""
    import urllib.request
    if not re.fullmatch(r"PMC\d{4,9}", str(pmcid or "")):
        raise ValueError("not a PMC id")            # only a validated id is put into a URL
    try:
        data = ncbi_articles.fetch_full_text_xml(pmcid)
        if data and b"<body" in data:
            return data
        if data and b"<article" in data:           # NCBI knows the article but has no XML body (the publisher does not allow it): Europe PMC has none either
            raise ValueError("no full-text XML for this article")
    except ValueError:
        raise
    except Exception as exc:
        log.warning("[articles] NCBI full text of %s: %s", pmcid, type(exc).__name__)
    req = urllib.request.Request(f"https://www.ebi.ac.uk/europepmc/webservices/rest/{pmcid}/fullTextXML", headers={"User-Agent": "GraphExplorer"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return r.read()


def _jats_to_text(xml_bytes: bytes) -> str:
    """text of a JATS full-text article: section titles and paragraphs of the body"""
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    root = ET.fromstring(xml_bytes)
    parts = []
    def walk(el, depth=0):
        tag = el.tag.split("}")[-1]
        if tag in ("title", "label") and depth:
            t = "".join(el.itertext()).strip()
            if t:
                parts.append("\n## " + t)
            return
        if tag == "p":
            t = " ".join("".join(el.itertext()).split())
            if t:
                parts.append(t)
            return
        if tag in ("table-wrap", "fig", "ref-list", "back", "supplementary-material"):
            if tag == "table-wrap" or tag == "fig":
                cap = el.find(".//caption")
                if cap is not None:
                    t = " ".join("".join(cap.itertext()).split())
                    if t:
                        parts.append("[" + tag + "] " + t)
            return
        for ch in el:
            walk(ch, depth + 1)
    body = root.find(".//body")
    if body is not None:
        walk(body, 1)
    return "\n".join(parts)


def fetch_article(kind: str, ident: str) -> Dict[str, Any]:
    """{ok, title, journal, year, ids, full_text(bool), text} or {ok:False, error}"""
    import urllib.parse
    q = {"doi": f'DOI:"{ident}"', "pmid": f"EXT_ID:{ident} AND SRC:MED", "pmcid": f"PMCID:{ident}"}[kind]
    res, epmc_err = [], None
    try:
        url = ("https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=1&query="
               + urllib.parse.quote(q))
        res = json.loads(_epmc_get(url)).get("resultList", {}).get("result", [])
    except Exception as exc:
        epmc_err = exc
        log.warning("[article] Europe PMC lookup failed (%s): trying NCBI", type(exc).__name__)
    if not res:   # backup: PubMed / PMC (pmc.ncbi.nlm.nih.gov)
        try:
            na = ncbi_articles.fetch_article(kind, ident)
        except Exception as exc:
            return {"ok": False, "error": f"lookup failed in Europe PMC ({type(epmc_err).__name__ if epmc_err else 'not found'}) and NCBI ({type(exc).__name__})"}
        if not na:
            return {"ok": False, "error": ("Europe PMC could not be reached and the article is not in NCBI PubMed/PMC" if epmc_err
                                           else "not found in Europe PMC or NCBI PubMed/PMC")}
        res = [na]
    a = res[0]
    pmcid = a.get("pmcid") or ""
    info = {"ok": True, "title": a.get("title", ""), "journal": a.get("journalTitle") or ((a.get("journalInfo") or {}).get("journal") or {}).get("title", ""), "year": a.get("pubYear", ""),
            "doi": a.get("doi", ""), "pmid": a.get("pmid", ""), "pmcid": pmcid, "full_text": False,
            "authors": a.get("authorString", "")}
    text = ""
    if pmcid and a.get("isOpenAccess") == "Y":
        for src in (("ncbi",) if a.get("_src") else ("epmc", "ncbi")):
            try:
                if src == "epmc":
                    text = _jats_to_text(_pmc_xml(pmcid))
                else:
                    text = _jats_to_text(ncbi_articles.fetch_full_text_xml(pmcid))
                info["full_text"] = bool(text.strip())
                if info["full_text"]:
                    break
            except Exception as exc:
                log.warning("[article] full text of %s from %s failed: %s", pmcid, src, type(exc).__name__)
    abstract = _clean_text(a.get("abstractText", ""))
    if abstract:
        text = "ABSTRACT: " + abstract + ("\n\nFULL TEXT:\n" + text if info["full_text"] else "")
    info["text"] = text[:_ART_MAX_CHARS]
    info["truncated"] = len(text) > _ART_MAX_CHARS
    if not info["text"].strip():
        return {"ok": False, "error": "no abstract or open-access text is available"}
    return info


def articles_context(message: str) -> tuple:
    """(context text for the model, short note for the user) for the DOIs / PMIDs / PMCIDs in the message"""
    ids = _article_ids(message)
    if not ids:
        return "", ""
    with ThreadPoolExecutor(max_workers=len(ids), thread_name_prefix="article") as ex:
        arts = list(ex.map(lambda kv: fetch_article(*kv), ids))
    blocks, notes = [], []
    for (kind, ident), a in zip(ids, arts):
        if not a.get("ok"):
            notes.append(f"{ident}: {a.get('error')}")
            continue
        kind_txt = "full text (open access)" if a["full_text"] else "abstract only (the full text is not open access)"
        head = (f"=== ARTICLE {ident} | {a['title']} | {a['authors']} | {a['journal']} {a['year']} | "
                f"DOI {a['doi']} PMID {a['pmid']} {a['pmcid']} | {kind_txt}{' | truncated' if a.get('truncated') else ''} ===")
        blocks.append(head + "\n" + a["text"])
        notes.append(f"{ident}: {kind_txt} - {a['title'][:90]}")
    ctx = ""
    if blocks:
        ctx = ("The application downloaded the article(s) the user named. Their text follows; base your review on it and "
               "say when only the abstract was available.\n\n" + "\n\n".join(blocks))
    return ctx, "; ".join(notes)


class LLMChatRequest(BaseModel):
    message: str
    history: Optional[List[Dict[str, Any]]] = []
    llm:     Optional[Dict[str, Any]] = None
    system:  Optional[str] = None      # replaces the default system prompt (used by structured-output requests)


class RelationArticlesRequest(BaseModel):
    source:   List[str]            # names of the first entity (name first, then aliases)
    target:   List[str]
    reltype:  Optional[str] = ""
    effect:   Optional[str] = ""
    count:    Optional[int] = 10
    refs:     Optional[List[Dict[str, Any]]] = None   # references of the relation in the graph: [{pmid, doi}]
    llm:      Optional[Dict[str, Any]] = None
    source_extra: Optional[List[str]] = None   # names of the protein(s) a GeneticVariant changes: matched only together with a variant word (mutation, ...)
    target_extra: Optional[List[str]] = None
    sd_inst_token: Optional[str] = None   # the user's Elsevier institutional token (X-ELS-Insttoken): full text of subscribed articles too
    sd_api_key: Optional[str] = None   # the user's Elsevier API key (Settings -> Elsevier -> ScienceDirect), added by the Node proxy
    clinvar:  Optional[bool] = False   # the relation's Source is ClinVar: only then are the variant-specific searches (names of the variant and its protein, three phases) used


_FORMAT_TAG = re.compile(r"</?(?:sup|sub|i|b|u|em|strong|span|p|br|italic|bold|underline|sc|small|big|tt|font|mml:[a-z]+|math)\b[^>]*>", re.I)


def _clean_text(t) -> str:
    """text of a title or an abstract as plain text: HTML entities decoded (&gt; &amp; &lt;sup&gt; ...) and the formatting tags (<sup>, <sub>, <i>, ...) removed,
    also when the tags themselves come escaped (CD34&lt;sup&gt;+&lt;/sup&gt; -> CD34+); a real "<" or ">" in the text (p<0.05) stays"""
    t = str(t or "")
    for _ in range(2):                      # twice: some sources escape the entities once more
        t = _html.unescape(t)
    t = _FORMAT_TAG.sub("", t)
    return " ".join(t.split())


def _epmc_phrase_group(names: List[str], field: str = "TITLE_ABS:") -> str:
    cleaned = ncbi_articles.smart_terms(names, 10)
    return "(" + " OR ".join(f'{field}"{n}"' for n in cleaned) + ")" if cleaned else ""


def _epmc_entity_group(own: List[str], extra: Optional[List[str]], field: str = "TITLE_ABS:") -> str:
    """own names OR (protein names AND a variant word): an article on the gene alone is not an article on the variant"""
    g = _epmc_phrase_group(own, field)
    ex = _epmc_phrase_group(extra or [], field)
    if not ex:
        return g
    words = "(" + " OR ".join(f'{field}{w}' for w in ncbi_articles.VARIANT_WORDS) + ")"
    return f"({g} OR ({ex} AND {words}))" if g else f"({ex} AND {words})"


def _epmc_variant_queries(req) -> list:
    """For a relation with a GeneticVariant (ClinVar) the queries, to be run one after the other: the second only when the first finds nothing.
    1. any form of the variant name (rsID, c.4106A>G, p.Gln1369Arg, p.Q1369R, 4106A>G, ...) in the whole text, AND the other entity (names pruned:
       no phrase that a shorter phrase of the group already finds), no condition on the gene;
    2. any form of the variant name AND the protein the variant changes (names, aliases), in the whole text;
    3. the protein AND a general genetics word AND the other entity, in title or abstract.
    [] when the relation has no variant side (or one of the two groups is empty)."""
    se, te = getattr(req, "source_extra", None), getattr(req, "target_extra", None)
    if bool(se) == bool(te):
        return []
    v_own, v_extra, other = (req.source, se, req.target) if se else (req.target, te, req.source)
    st = ncbi_articles.variant_stages(req.source, req.target, se, te)
    other_terms = st["other"]
    grp = lambda field: "(" + " OR ".join(f'{field}"{n}"' for n in other_terms) + ")" if other_terms else ""
    own = "(" + " OR ".join('"' + f + '"' for f in st["forms"]) + ")" if st["forms"] else ""
    queries = []
    ex_terms = st["protein"]
    # phase 1: the variant names AND the other entity AND the gene (its symbol and the names and aliases of its protein): the same change (c.736A>G) exists in every gene
    gene_grp = "(" + " OR ".join('"' + n + '"' for n in ex_terms[:6]) + ")" if ex_terms else ""
    if own and grp(""):
        queries.append(f"({own} AND {grp('')}" + (f" AND {gene_grp}" if gene_grp else "") + ")")
    if own and ex_terms:
        queries.append(f"({own} AND (" + " OR ".join(f'"{n}"' for n in ex_terms) + "))")
    if ex_terms and grp("TITLE_ABS:"):
        ex = "(" + " OR ".join(f'TITLE_ABS:"{n}"' for n in ex_terms) + ")"
        words = "(" + " OR ".join(f"TITLE_ABS:{w}" for w in ncbi_articles.VARIANT_WORDS) + ")"
        queries.append(f"({ex} AND {words} AND {grp('TITLE_ABS:')})")
    return queries


_REFS_ONLY: Dict[int, int] = {}          # id(req) -> number of supporting references: the articles are the most recent of them, no search was run
_EPMC_HITS: Dict[tuple, int] = {}          # (id(req), phase) -> number of articles the Europe PMC query matched (all of them, not only the page that is listed)
_EPMC_QUERY_RAN: Dict[int, int] = {}      # id(req) -> number (1, 2) of the variant query that found the articles, for the note under the heading


def _epmc_pair_query(req) -> str:
    """Europe PMC query for the two entities. When one of them is a GeneticVariant (its protein names come in source_extra / target_extra) the variant's own names
    (rsID...) are searched in the whole text, not only in title and abstract - an article names the variant in its Results - together with the other entity; the
    protein names count only in title or abstract, together with a variant word."""
    se, te = getattr(req, "source_extra", None), getattr(req, "target_extra", None)
    if bool(se) != bool(te):
        v_own, v_extra, other = (req.source, se, req.target) if se else (req.target, te, req.source)
        own_all = ncbi_articles.variant_own_group(v_own, True, 10) or _epmc_phrase_group(v_own, "")
        other_all = _epmc_phrase_group(other, "")
        ex = _epmc_phrase_group(v_extra, "TITLE_ABS:")
        words = "(" + " OR ".join(f"TITLE_ABS:{w}" for w in ncbi_articles.VARIANT_WORDS) + ")"
        other_ta = _epmc_phrase_group(other)
        if own_all and other_all:
            q = f"({own_all} AND {other_all})"
            if ex and other_ta:
                q = f"({q} OR ({ex} AND {words} AND {other_ta}))"
            return q
    a, b = _epmc_entity_group(req.source, se), _epmc_entity_group(req.target, te)
    return f"{a} AND {b}" if a and b else ""


_PDF_MAX_BYTES = 30 * 1024 * 1024
_PDF_MAX_PAGES = 700          # an abstract book (UEG Week: 614 pages) is read to its end


def _pdf_url_ok(url: str) -> bool:
    """an open-access PDF address from a search record: https only, and a host that resolves to public addresses only (no local network)"""
    import urllib.parse, socket, ipaddress
    pu = urllib.parse.urlsplit(url or "")
    if pu.scheme != "https" or not pu.hostname:
        return False
    try:
        for info in socket.getaddrinfo(pu.hostname, pu.port or 443, proto=socket.IPPROTO_TCP):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
    except Exception:
        return False
    return True


_COMMON_WORDS = re.compile(r"\b(the|and|of|in|with|was|were|that|for|from|this|by|to)\b", re.I)


def _unshift_pdf_page(t: str) -> str:
    """Some PDFs (the Journal of Physiological Sciences abstract books) carry fonts whose character codes are the real ones minus 31: 'Contribution' is extracted as
    '$POUSJCVUJPO'. When shifting the codes back makes the page read as English and the page as extracted does not, the shifted text is used."""
    if len(t) < 40:
        return t
    fixed = "".join(c if (c in " \n" or ord(c) > 0x60 or ord(c) < 1) else chr(ord(c) + 31) for c in t)
    return fixed if len(_COMMON_WORDS.findall(fixed)) > 2 * len(_COMMON_WORDS.findall(t)) + 2 else t


def _pdf_to_text(data: bytes) -> str:
    """text of a PDF, one line per paragraph: lines are joined, words hyphenated at a line end are rejoined. Never sent to the LLM; only searched for the variant."""
    import io
    from pypdf import PdfReader
    if not data.startswith(b"%PDF"):
        raise ValueError("not a PDF")
    reader = PdfReader(io.BytesIO(data))
    pages = []
    for pg in reader.pages[:_PDF_MAX_PAGES]:
        t = _unshift_pdf_page(pg.extract_text() or "")
        t = re.sub(r"-\n(?=[a-z])", "", t)
        # the start of an abstract of an abstract book stays a line of its own (the lines of a paragraph are joined below): "MP032" + a title in capitals (UEG), "EP01.086 Title" (ESHG)
        t = re.sub(r"\n(?=[A-Z]{1,4}\d{2,5}[A-Z]?[ \t]*\n[A-Z][A-Z0-9 ,:;'\u2019\-\u2013()/&.+]{10,})", "\n\n", t)
        t = re.sub(r"\n(?=[A-Z]{1,3}\d{1,3}\.\d{1,4}(?:\.[A-Z])?[ \t]+\S)", "\n\n", t)
        pages.append(re.sub(r"(?<!\n)\n(?!\n)", " ", t))
    return "\n".join(pages)


def _pdf_download(url: str) -> bytes:
    import urllib.request, urllib.error
    class _Safe(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if not _pdf_url_ok(newurl):
                raise urllib.error.URLError("redirect to an address that is not allowed")
            return super().redirect_request(req, fp, code, msg, headers, newurl)
    if not _pdf_url_ok(url):
        raise ValueError("PDF address not allowed")
    req = urllib.request.Request(url, headers={"User-Agent": "GraphExplorer", "Accept": "application/pdf"})
    with urllib.request.build_opener(_Safe).open(req, timeout=60) as r:
        data = r.read(_PDF_MAX_BYTES + 1)
    if len(data) > _PDF_MAX_BYTES:
        raise ValueError("PDF too large")
    return data


def _epmc_pdf_bytes(pmcid: str) -> bytes:
    """The PDF of a PMC article from Europe PMC, the way its own page gets it: the file list of the article (api/fulltextRepo?type=METADATA), then a signed
    link for the PDF (api/pdfSignedUrl, valid for a short time) and the download from that link. Europe PMC's public API calls only."""
    import urllib.request, urllib.parse
    if not re.fullmatch(r"PMC\d{4,9}", pmcid or ""):
        raise ValueError("not a PMC id")
    base = "https://europepmc.org"
    hdr = {"User-Agent": "GraphExplorer"}
    with urllib.request.urlopen(urllib.request.Request(f"{base}/api/fulltextRepo?pmcId={pmcid}&type=METADATA", headers=hdr), timeout=30) as r:
        meta = json.loads(r.read(2_000_000))
    pdfs = [f for f in (meta.get("files") or []) if str(f.get("type", "")).lower() == "pdf" and re.fullmatch(r"[A-Za-z0-9._-]{1,150}\.pdf", str(f.get("filename", "")))]
    if not pdfs:
        raise ValueError("no PDF in the article's file list")
    body = json.dumps({"pmcId": pmcid, "fileName": pdfs[0]["filename"], "mimeType": "application/pdf", "type": "FILE", "version": int(float(meta.get("version") or 1)),
                       "pmc_domain": str(meta.get("domain") or ""), "pmc_pageType": "pdf"}).encode()
    req = urllib.request.Request(f"{base}/api/pdfSignedUrl", data=body, method="POST", headers={**hdr, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        link = str(json.loads(r.read(100_000)).get("url") or "")
    if not link.startswith("/api/fulltextRepo?"):
        raise ValueError("unexpected signed link")
    return _pdf_download(base + link)


def _article_pdf_text(x: dict, sd_key: str) -> str:
    """full text from a PDF when no XML is available: the free PDF addresses of the Europe PMC record, then (Elsevier DOI, key) the ScienceDirect PDF.
    A site that answers with a web page (a browser check) instead of a PDF is not worked around: '' is returned"""
    urls = []
    for u in ((x.get("fullTextUrlList") or {}).get("fullTextUrl") or []):
        if str(u.get("documentStyle", "")).lower() == "pdf" and str(u.get("availabilityCode", "")).upper() in ("F", "OA"):
            urls.append(u.get("url", ""))
    if re.fullmatch(r"PMC\d{4,9}", str(x.get("pmcid") or "")):
        try:
            return _pdf_to_text(_epmc_pdf_bytes(x["pmcid"]))
        except Exception as exc:
            log.info("[articles] Europe PMC PDF of %s: %s", x.get("pmcid"), type(exc).__name__)
    for u in urls[:4]:
        try:
            return _pdf_to_text(_pdf_download(u))
        except Exception as exc:
            log.info("[articles] PDF %s: %s", re.sub(r"[?#].*", "", u)[:80], type(exc).__name__)
    doi = str(x.get("doi") or "")
    if sd_key and doi.startswith("10.1016/"):
        try:
            import urllib.parse
            return _pdf_to_text(_sd_call("GET", "/content/article/doi/" + urllib.parse.quote(doi, safe="/"), sd_key, None, 60, "application/pdf"))
        except Exception as exc:
            log.info("[articles] ScienceDirect PDF: %s", type(exc).__name__)
    return ""


_NLP_ID = re.compile(r"ID\{[^=}]*=([^}]*)\}")
_NLP_CONTEXT = re.compile(r"\s*CONTEXT\{[^}]*\}")
_NLP_GLOSSARY = re.compile(r"\s*GLOSSARY\{(?:[^{}]|\{[^{}]*\})*\}")


def _strip_nlp_markup(t) -> str:
    """the sentence of a database reference (msrc) without its NLP markup, exactly as the Sentence column of the References view does it (stripNlpMarkup in app.js):
    ID{12345,678=TNF alpha} -> TNF alpha; the CONTEXT{...} and GLOSSARY{...} markers are removed together with the space before them"""
    t = _NLP_ID.sub(lambda m: m.group(1), str(t or ""))
    t = _NLP_GLOSSARY.sub("", _NLP_CONTEXT.sub("", t))
    return " ".join(_clean_text(t).split())


_BOILERPLATE_SENTENCE = re.compile(r"^\s*(?:Record from (?:ClinVar|dbSNP)\b|ClinVar: public archive of interpretations)", re.I)    # "Record from ClinVar (NCBI) links several phenotypes to this Genetic Variant (SNV)." and the like: the same for every variant


def _ref_sentences(req, x: dict, shown: Optional[set] = None) -> list:
    """the sentences of the database references (Medscan, ClinVar...) of the relation that are references to the article x: [plain sentence, ...]"""
    pmid, doi = str(x.get("pmid") or "").strip(), str(x.get("doi") or "").strip().lower()
    out: list = []
    for r in (req.refs or []):
        if not isinstance(r, dict):
            continue
        if (pmid and str(r.get("pmid") or "").strip() == pmid) or (doi and str(r.get("doi") or "").strip().lower() == doi):
            for m in (r.get("msrc") or []):
                t = _strip_nlp_markup(m)
                if not t or t in out or _BOILERPLATE_SENTENCE.match(t):
                    continue
                if shown is not None:
                    key = re.sub(r"\W+", " ", t).strip().lower()
                    if key in shown:                    # the same sentence was already shown for another article
                        continue
                    shown.add(key)
                out.append(t[:800])
    return out[:3]


def _has_llm_summary_ref(req, x: dict) -> bool:
    """the relation already has a reference to the article x whose Source is "LLM summary" (made earlier with Create reference)"""
    pmid, doi = str(x.get("pmid") or "").strip(), str(x.get("doi") or "").strip().lower()
    for r in (req.refs or []):
        if isinstance(r, dict) and r.get("llm") and ((pmid and str(r.get("pmid") or "").strip() == pmid) or (doi and str(r.get("doi") or "").strip().lower() == doi)):
            return True
    return False


def _variant_patterns(text: str, vm: Dict[str, List[str]]) -> list:
    """regular expressions of the variant's names: an rsID counts always, a piece of the HGVS name (c.736A>G, H939R) only when the text also names the gene"""
    pats = [re.compile(re.escape(t), re.I) for t in vm.get("strong", []) if t]
    if any(re.search(r"\b" + re.escape(g) + r"\b", text or "", re.I) for g in vm.get("genes", [])):
        pats += [re.compile(r"(?<![A-Za-z0-9])" + re.escape(t) + r"(?![A-Za-z0-9])", re.I) for t in vm.get("weak", []) if t]   # whole tokens: H939R is not part of H939RX
    return pats


def _jats_tables(xml_bytes: bytes) -> list:
    """[(label + caption, header cells, [row cells...])] of the tables of a JATS article"""
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    out = []
    try:
        root = ET.fromstring(xml_bytes)
    except Exception:
        return out
    cell = lambda c: " ".join("".join(c.itertext()).split())
    for tw in root.iter():
        if tw.tag.split("}")[-1] != "table-wrap":
            continue
        lab = tw.find("label")
        cap = tw.find("caption")
        title = " ".join(x for x in (cell(lab) if lab is not None else "", cell(cap) if cap is not None else "") if x)
        head, rows = [], []
        for tr in tw.iter():
            if tr.tag.split("}")[-1] != "tr":
                continue
            cells = [cell(c) for c in tr if c.tag.split("}")[-1] in ("td", "th")]
            if any(c.tag.split("}")[-1] == "th" for c in tr) and not head:
                head = cells
            elif any(cells):
                rows.append(cells)
        out.append((title, head, rows))
    return out


def _variant_table_rows(tables: list, vm: Dict[str, List[str]], gene_text: str) -> str:
    """the table rows that name the variant, each with the table's label, legend and column headings"""
    pats = _variant_patterns(gene_text, vm)
    out = []
    for title, head, rows in tables:
        for r in rows:
            row = _clean_text(" | ".join(r))
            hit_pats = [p for p in pats if p.search(row)]
            if not hit_pats:
                continue
            # a table of variants of several genes (Gene column): a row that names the change (c.736A>G) but another gene (TP53) is another variant. An rsID is unique, it needs no gene.
            strong = {t.lower() for t in vm.get("strong", [])}
            if not any(p.pattern.lower().replace("\\", "") in strong for p in hit_pats) and any(re.fullmatch(r"(?i)gene(?: symbol| name)?s?", " ".join(h.split())) for h in head):
                if not any(re.search(r"(?<![A-Za-z0-9])" + re.escape(g) + r"(?![A-Za-z0-9])", row, re.I) for g in vm.get("genes", [])):
                    continue
            out.append("[" + _clean_text(title)[:700] + "]" + (" Columns: " + _clean_text(" | ".join(head)) + "." if head else "") + " Row: " + row[:600])
    return "  ...  ".join(out[:4])


def _variant_sentences(text: str, vm: Dict[str, List[str]], limit: int = 4) -> str:
    """the passages of a text that name the variant (an rsID, or a piece of its HGVS name such as c.736A>G, p.Ile246Val when the text also names the gene):
    each is the sentence that names it with the sentence before and the sentence after it, for context. Passages that touch are joined."""
    paras = [_clean_text(x) for x in (text or "").split("\n")]       # cleaned paragraph by paragraph: _clean_text joins lines
    text = "\n".join(paras)
    pats = _variant_patterns(text, vm)
    if not pats:
        return ""
    # an rsID names the variant wherever it stands. A piece of the HGVS name (c.1018C>T, L340F) is the same in every gene: it counts only where the gene is named
    # close by - in the same paragraph or the two before it, or in the title / abstract (the first paragraphs: the whole article is about that gene).
    # A table flattened into a line of text (a PDF) that happens to hold the change of another gene is not a hit just because the gene is named elsewhere in the article.
    strong_pats = [re.compile(re.escape(t), re.I) for t in vm.get("strong", []) if t]
    weak_pats = [re.compile(r"(?<![A-Za-z0-9])" + re.escape(t) + r"(?![A-Za-z0-9])", re.I) for t in vm.get("weak", []) if t]
    genes = [g for g in vm.get("genes", []) if g]
    gene_rx = re.compile(r"(?<![A-Za-z0-9])(?:" + "|".join(re.escape(g) for g in genes) + r")(?![A-Za-z0-9])", re.I) if genes else None
    sents, sent_para, kept = [], [], []
    for para in paras:
        para = " ".join(para.split())              # a line break inside a word group (Q155 / K) is not a sentence break
        if not para or para.startswith("## "):
            continue
        kept.append(para)
        for x in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9(\[])", para):
            if x.strip():
                sents.append(x.strip())
                sent_para.append(len(kept) - 1)
    has_gene = [bool(gene_rx and gene_rx.search(k)) for k in kept]
    in_head = any(has_gene[:3])                      # title / abstract
    def named(n: int) -> bool:
        if any(p.search(sents[n]) for p in strong_pats):
            return True
        if not any(p.search(sents[n]) for p in weak_pats):
            return False
        k = sent_para[n]
        return in_head or any(has_gene[max(0, k - 2):k + 1])
    hit = [n for n in range(len(sents)) if named(n)]
    hits = set(hit)
    def piece(n: int, side: int) -> str:
        """one sentence of a passage. A 'sentence' with no full stop is usually a flattened table or a list (hundreds of characters): only the part around the name is kept,
        and a sentence that is only context keeps its end next to the hit (before it) or its start (after it)"""
        x = sents[n]
        if n in hits:
            if len(x) <= 500:
                return x
            m = next((mm for mm in (p.search(x) for p in pats) if mm), None)
            at = m.start() if m else 0
            lo, hi = max(0, at - 220), min(len(x), at + 280)
            return ("\u2026 " if lo else "") + x[lo:hi].strip() + (" \u2026" if hi < len(x) else "")
        if len(x) <= 300:
            return x
        return ("\u2026 " + x[-300:].strip()) if side < 0 else (x[:300].strip() + " \u2026")
    runs: list = []
    for n in hit:
        lo, hi = max(0, n - 1), min(len(sents) - 1, n + 1)
        if runs and lo <= runs[-1][1] + 1:
            runs[-1][1] = hi
        else:
            runs.append([lo, hi])
    return " ... ".join(" ".join(piece(k, -1 if k < min([h for h in hit if h >= lo] or [lo]) else (1 if k > max([h for h in hit if h <= hi] or [hi]) else 0)) for k in range(lo, hi + 1))[:1500] for lo, hi in runs[:limit])


_ABSTRACT_START = re.compile(r"^(?:[A-Z]{1,4}\d{2,5}[A-Z]?[ \t]+(?=[A-Z][A-Z0-9 ,:;'\u2019\-\u2013()/&.+]{15,})|[A-Z]{1,3}\d{1,3}\.\d{1,4}(?:\.[A-Z])?[ \t]+(?=\S))", re.M)


def _split_abstracts(text: str) -> list:
    """A conference abstract book / poster list (a PDF of hundreds of abstracts: UEG Week "MP032 TITLE IN CAPITALS", ESHG "EP01.086 Title") is not one article.
    [(code + title, text of the abstract)] when the text holds at least 6 abstract starts, else []"""
    starts = [m.start() for m in _ABSTRACT_START.finditer(text or "")]
    if len(starts) < 6:
        return []
    out = []
    for a, b in zip(starts, starts[1:] + [len(text)]):
        piece = text[a:b]
        head = " ".join(piece[:160].split())
        out.append((head[:90].rsplit(" ", 1)[0] if len(head) > 90 else head, piece))
    return out


def _abstract_book_hits(text: str, vm: Dict[str, List[str]], partner: List[str], need_genes: bool, limit: int = 4) -> Optional[str]:
    """For an abstract book: only an abstract that names the variant AND, in the same abstract, the other entity (the disease; in phase 2 the protein) is a hit.
    Returns the passages of the hits ('' when none), or None when the text is no abstract book"""
    parts = _split_abstracts(text)
    if not parts:
        return None
    terms = [t for t in ncbi_articles.smart_terms(list(partner or []), 10) if t]
    if need_genes:
        terms = [g for g in vm.get("genes", []) if len(g) >= 3]
    rx = re.compile("(?<![A-Za-z0-9])(?:" + "|".join(re.escape(t) for t in terms) + ")(?![A-Za-z0-9])", re.I) if terms else None
    out = []
    for head, piece in parts:
        if rx is not None and not rx.search(piece):
            continue
        sent = _variant_sentences(piece, vm)
        if sent:
            out.append("[Abstract " + head + "] " + sent)
            if len(out) >= limit:
                break
    return "  ...  ".join(out)


snippets_unread: list = []      # numbers [n] of the articles whose full text could not be read
snippets_examined = [0]      # how many full texts the last variant search could read (for the note under the heading)


def _variant_snippets(arts: list, vm: Dict[str, List[str]], sd_key: str = "", partner: Optional[List[str]] = None) -> dict:
    """{index: "sentences of the full text that name the variant"} for the open-access Europe PMC articles and the ScienceDirect articles the key may read in full:
    the variant is usually named in the Results, not in the abstract"""
    from concurrent.futures import ThreadPoolExecutor
    def one(item):
        """every article is examined: its open-access full text from PMC (Europe PMC) when it has a PMC id, else, with a ScienceDirect key,
        its ScienceDirect full text (any Elsevier DOI, not only the articles ScienceDirect found); else its title and abstract only"""
        k, x = item
        text = ""
        tables: list = []
        try:
            doi = str(x.get("doi") or "")
            if x.get("pmcid"):
                try:
                    xml = _pmc_xml(x["pmcid"])
                    text = _jats_to_text(xml)
                    tables = _jats_tables(xml)
                except Exception:               # not open access: the ScienceDirect route below may still read it
                    text = ""
            if not text and sd_key and doi and (x.get("_src") == "ScienceDirect" or doi.startswith("10.1016/")):
                text = _sd_paragraphs(doi, sd_key, tables)
            if not text and x.get("_phase", 3) < 3 and not x.get("_ref"):
                text = _article_pdf_text(x, sd_key)       # found by a mutation search but no XML: its PDF is searched the same way (never sent to the LLM)
        except Exception as exc:
            log.warning("[articles] full text of an article: %s", type(exc).__name__)
        examined[k] = bool(text)
        body = f"{x.get('title', '')}. {x.get('abstractText', '') or ''}\n{text}"
        book = _abstract_book_hits(text, vm, partner or [], x.get("_phase", 1) == 2)     # a book of abstracts: each abstract on its own
        sent = _variant_sentences(body, vm) if book is None else book
        trow = _variant_table_rows(tables, vm, body) if (tables and book is None) else ""
        return k, (sent + ("  ...  " if sent and trow else "") + trow)
    examined: dict = {}
    with ThreadPoolExecutor(max_workers=max(1, min(len(arts), 25))) as pool:   # every article is downloaded at the same time
        found = {k: t for k, t in pool.map(one, list(enumerate(arts))) if t}
    log.info("[articles] variant search: full text read for %d of %d articles, %d name the variant", sum(examined.values()), len(arts), len(found))
    snippets_examined[0] = sum(examined.values())
    snippets_unread[:] = sorted(k + 1 for k, ok in examined.items() if not ok)
    return found


def _fulltext_note(n_arts: int, vids: list) -> str:
    """one line under the heading: the variant names were looked for in the title and abstract of all articles and in the full text of those that are readable"""
    if not vids:
        return ""
    note = f"\n*Variant names searched in the title and abstract of all {n_arts} articles and in the full text of {snippets_examined[0]} of them.*"
    if snippets_unread:
        note += ("\n*Full text not available (not open access, or not readable with your ScienceDirect key): "
                 + ", ".join(f"[{k}]" for k in snippets_unread) + " - the variant could be named in their body.*")
    return note


def _epmc_search_both(req, extra: str, page_size: int, result_type: str, phase: int = 1) -> tuple:
    """One phase of the search on the Europe PMC side: stage `phase` in Europe PMC; when it fails or finds nothing, the same stage in NCBI PubMed/PMC
    (pmc.ncbi.nlm.nih.gov). Returns (rows, found): found = the stage's query found articles (the references of the relation, looked up in phase 1, do not count).
    Rows carry "_src" when from NCBI."""
    epmc_err = None
    rows: list = []
    found = False
    try:
        rows, found = _epmc_search_both_epmc(req, extra, page_size, result_type, phase)
    except Exception as exc:
        epmc_err = exc
        log.warning("[articles] Europe PMC search (phase %d) failed (%s): trying NCBI", phase, type(exc).__name__)
    if found:
        return rows, True
    try:
        # the references are looked up by NCBI only when Europe PMC could not do it (phase 1 failed)
        nrows = ncbi_articles.search_articles(req.source, req.target, req.refs if (epmc_err is not None and phase == 1) else [], page_size,
                                              full_text_only="HAS_FT" in extra, source_extra=getattr(req, "source_extra", None),
                                              target_extra=getattr(req, "target_extra", None), phase=phase)
    except Exception as exc:
        log.warning("[articles] NCBI search (phase %d) failed: %s", phase, type(exc).__name__)
        if epmc_err is not None:
            raise epmc_err
        return rows, False
    if nrows:
        log.info("[articles] phase %d: %d articles from NCBI PubMed/PMC", phase, len(nrows))
    return rows + nrows, bool(ncbi_articles.NCBI_QUERY_RAN.get("n") == phase)


def _epmc_link(x: dict) -> str:
    """links to the pages of an article at the sources that found it: [Europe PMC] and/or [ScienceDirect] (the PMID / DOI links of the line remain as the fallback).
    Which links are present tells where the article was found"""
    found = x.get("_found") or [x.get("_src") or "Europe PMC"]
    out = ""
    if "Europe PMC" in found:
        pmid, pmcid = str(x.get("pmid") or ""), str(x.get("pmcid") or "")
        if pmid.isdigit():
            out += f" [Europe PMC](https://europepmc.org/article/MED/{pmid})"
        elif re.fullmatch(r"PMC\d{4,9}", pmcid):
            out += f" [Europe PMC](https://europepmc.org/article/PMC/{pmcid})"
    if "ScienceDirect" in found:
        pii = str(x.get("pii") or "")
        if re.fullmatch(r"[A-Za-z0-9]{8,30}", pii):
            out += f" [ScienceDirect](https://www.sciencedirect.com/science/article/pii/{pii})"
    return out


def _found_in(x: dict) -> str:
    """where an article was found: Europe PMC, ScienceDirect, both, or NCBI PubMed/PMC"""
    f = x.get("_found") or [x.get("_src") or "Europe PMC"]
    return " [found in " + " + ".join(f) + "]"


def _src_label(rows: list) -> str:
    srcs = {x.get("_src") or "Europe PMC" for x in rows}
    return " + ".join(sorted(srcs)) if srcs else "Europe PMC"


def _epmc_search_both_epmc(req, extra: str, page_size: int, result_type: str, phase: int = 1) -> tuple:
    """The most recent articles about the relation, newest first:
    1. the references that support the relation in the graph (the articles the relation came from; their text often names the entities
       differently from the graph, or only in the body, so a title/abstract search would miss them);
    2. then articles that mention both entities in the title or abstract, until page_size is reached
    One phase only: the references are looked up in phase 1; the query of stage `phase` is run (for a variant relation the stages are run phase by phase, see
    _articles_parallel). Returns (rows, found): found = the query found articles (or the references already fill the page)."""
    import urllib.parse
    out, seen = [], set()
    def key(x):
        return x.get("pmcid") or x.get("pmid") or x.get("doi") or x.get("id")
    def add(rows):
        for x in rows:
            k = key(x)
            if k and k not in seen:
                seen.add(k)
                out.append(x)
    refs = [r for r in (req.refs or []) if isinstance(r, dict)] if phase == 1 else []     # the references are looked up in the first phase only
    ids = []
    for r in refs[:120]:
        p, d = str(r.get("pmid") or "").strip(), str(r.get("doi") or "").strip()
        if p.isdigit():
            ids.append(f"(EXT_ID:{p} AND SRC:MED)")
        elif d and re.match(r"^10\.\d{4,9}/\S+$", d):
            ids.append('DOI:"' + d.replace('"', '') + '"')
    for c in range(0, len(ids), 20):
        query = "(" + " OR ".join(ids[c:c + 20]) + f") AND {extra}"
        url = ("https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=%s&pageSize=100&query=%s"
               % (result_type, urllib.parse.quote(query)))
        try:
            ref_rows = json.loads(_epmc_get(url)).get("resultList", {}).get("result", [])
            for x in ref_rows:
                x["_ref"] = True                 # a reference that supports the relation in the database: ranked before the other articles
            add(ref_rows)
        except Exception as exc:
            log.warning("[epmc] references lookup failed: %s", type(exc).__name__)
    out.sort(key=lambda x: str(x.get("firstPublicationDate") or x.get("pubYear") or ""), reverse=True)
    out.sort(key=lambda x: 0 if x.get("_ref") else 1)
    out = out[:page_size]
    found = False
    if len(out) >= page_size:
        return out, True                         # the references of the relation fill the page: no query needed
    vq = _epmc_variant_queries(req)
    pair = vq[phase - 1] if vq and phase <= len(vq) else (_epmc_pair_query(req) if not vq and phase == 1 else "")
    if pair:
        # the articles found by the mutation phases (1, 2) are read in full by text matching, not by the LLM: an article without abstract (a poster) counts too
        ex_q = "" if (vq and phase < 3 and extra == "HAS_ABSTRACT:y") else extra
        query = f"{pair} AND {ex_q} sort_date:y" if ex_q else f"{pair} sort_date:y"
        url = ("https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=%s&pageSize=%d&query=%s"
               % (result_type, page_size, urllib.parse.quote(query)))
        resp = json.loads(_epmc_get(url))
        got = resp.get("resultList", {}).get("result", [])
        try:
            _EPMC_HITS[(id(req), phase)] = int(resp.get("hitCount") or len(got))
        except (TypeError, ValueError):
            _EPMC_HITS[(id(req), phase)] = len(got)
        log.info("[epmc] phase %d: %d articles (%d matched)", phase, len(got), _EPMC_HITS[(id(req), phase)])
        if got:
            found = True
            _EPMC_QUERY_RAN[id(req)] = phase
            add(got)
    return out[:page_size], found


def _query_note(req, phase: int = 0, engines: Optional[set] = None) -> str:
    """The search terms that were used, shown to the user under the heading of the article summaries (Europe PMC/NCBI query and, when a key is set, ScienceDirect's).
    With `phase` (and `engines`, a set of "Europe PMC" / "ScienceDirect" / "NCBI ..."): only the query of that phase run by those engines - the one that found a group of articles.
    """
    if _REFS_ONLY.get(id(req)) and not phase:
        return f"*The articles are the most recent of the {_REFS_ONLY[id(req)]} supporting references of this relation; no search for additional articles was needed.*"
    def terms(names: List[str], cap: int) -> str:
        cleaned = ncbi_articles.smart_terms(names, cap)
        return "(" + " OR ".join(('"' + c + '"') if " " in c else c for c in cleaned) + ")" if cleaned else ""
    def entity(names, extra, cap, ex_cap, words):
        own = terms(names, cap)
        ex = terms(extra or [], ex_cap)
        return f"({own} OR ({ex} AND ({' OR '.join(words)})))" if ex else own
    w = ncbi_articles.VARIANT_WORDS
    se, te = getattr(req, "source_extra", None), getattr(req, "target_extra", None)
    vq = _epmc_variant_queries(req)
    # the last phase that was run: the phase in which an engine found articles (the later phases were not run, for any engine); 0 = nothing found, all phases ran
    reached = max(_EPMC_QUERY_RAN.get(id(req), 0), _SD_QUERY_RAN.get("n", 0), ncbi_articles.NCBI_QUERY_RAN.get("n", 0))
    if vq:
        ran = _EPMC_QUERY_RAN.get(id(req), 0)
        def shown(q: str) -> str:
            return re.sub(r"TITLE_ABS:", "", q)
        lines = []
        for n, q in enumerate(vq, 1):
            if phase and (n != phase or (engines is not None and "Europe PMC" not in engines)):
                continue
            if reached and n > reached:
                continue                         # a phase that was not run is not shown
            where = "title or abstract" if "TITLE_ABS:" in q else "the whole text"
            hits = _EPMC_HITS.get((id(req), n))
            state = "" if not reached else (f" - found {hits if hits else 'the'} article{'' if hits == 1 else 's'}" if ran == n else " - found nothing")
            head = f"Search query {n} (Europe PMC, {where}" + ("; run only if the queries before it find nothing" if n > 1 else "") + state + "): "
            lines.append(head + shown(q))
    elif phase and (phase != 1 or (engines is not None and "Europe PMC" not in engines)):
        lines = []
    else:
        lines = ["Search query used (Europe PMC, title or abstract): " + entity(req.source, se, 10, 10, w) + " AND " + entity(req.target, te, 10, 10, w)]
    def stage_lines(engine: str, queries: list, ran: int, hit_counts: Optional[dict] = None) -> list:
        """one line per query: when there are two, the second is run only if the first finds nothing; the state tells which one found the articles"""
        if phase and engines is not None and not any((engine.startswith("NCBI") and e.startswith("NCBI")) or e == engine for e in engines):
            return []
        if len(queries) < 2:
            return [f"Search query used ({engine}): " + q for q in queries] if (not phase or phase == 1) else []
        out = []
        for n, q in enumerate(queries, 1):
            if phase and n != phase:
                continue
            if reached and n > reached:
                continue                         # a phase that was not run is not shown
            hits = hit_counts.get(n) if hit_counts else None
            state = "" if not reached else (f" - found {hits if hits else 'the'} article{'' if hits == 1 else 's'}" if ran == n else " - found nothing")
            out.append(f"Search query {n} ({engine}" + ("; run only if the queries before it find nothing" if n > 1 else "") + state + "): " + q)
        return out
    if (getattr(req, "sd_api_key", "") or "").strip():
        lines += stage_lines("ScienceDirect", _sd_queries(req), _SD_QUERY_RAN.get("n", 0), _SD_HITS)
    if ncbi_articles.NCBI_QUERY_RAN.get("n") and (not phase or any(e.startswith("NCBI") for e in (engines or {"NCBI"}))):           # the NCBI fallback was used: its query too
        lines += stage_lines("NCBI PubMed, title or abstract", ncbi_articles.pubmed_queries(req.source, req.target, se, te), ncbi_articles.NCBI_QUERY_RAN["n"])
    return "\n\n".join(lines)


def _header_query(req) -> str:
    """the query lines at the top of the answer: only the note that no search was needed; the queries stand in front of the articles they found (_origin_note)"""
    return (_query_note(req) + "\n") if _REFS_ONLY.get(id(req)) else ""


def _origin_note(req, items: list) -> str:
    """Where the articles of one section of the answer come from, in front of the section: the supporting references of the relation in the database (no search found them),
    or the query (phase and engine) that found them. items = [(number, article row)]"""
    groups: dict = {}
    for i, x in items:
        key = ("ref",) if x.get("_ref") else (x.get("_phase", 1),)
        groups.setdefault(key, []).append(i)
    out = []
    for key, nums in groups.items():
        tag = ", ".join(f"[{n}]" for n in sorted(nums))
        if key == ("ref",):
            out.append(f"*{tag}: supporting references of this relation in the database (not found by a search).*")
        else:
            q = _query_note(req, key[0])             # the queries of that phase of every engine, together
            out.append(f"*{tag} found by:*" + ("\n\n" + q if q else ""))
    return "\n\n".join(out)


_SD_HOST = "api.elsevier.com"
# Elsevier throttles each API key (about 2 search requests and 10 retrievals per second); the calls are spaced with sleep() and a 429 is retried
_SD_MIN_GAP = {"search": 0.55, "retrieval": 0.15}      # seconds between two calls of the same kind, whichever thread makes them
_SD_LAST = {"search": 0.0, "retrieval": 0.0}
_SD_LOCK = threading.Lock()
_SD_MAX_TRIES = 4


def _sd_cred(req) -> str:
    """the API key of the request and its institutional token as one string ("key|token") that is handed down to _sd_call; '' without a key"""
    key = (getattr(req, "sd_api_key", "") or "").strip()
    tok = (getattr(req, "sd_inst_token", "") or "").strip()
    return (key + "|" + tok) if key else ""


def _sd_pace(kind: str) -> None:
    """sleep until this kind of call is allowed again; the slot is reserved under the lock so concurrent threads queue up"""
    with _SD_LOCK:
        now = time.monotonic()
        start = max(now, _SD_LAST[kind] + _SD_MIN_GAP[kind])
        _SD_LAST[kind] = start
    if start > now:
        time.sleep(start - now)


_SD_TOKEN_REJECTED: set = set()      # (institutional token, "search"|"retrieval") pairs that ScienceDirect answered with 401/403


def _sd_call(method: str, path: str, api_key: str, body: Optional[dict] = None, timeout: int = 25, accept: str = "application/json"):
    """One call to the Elsevier API (api.elsevier.com), JSON in and out; the key goes in the X-ELS-APIKey header"""
    import urllib.request, urllib.parse, urllib.error
    url = "https://" + _SD_HOST + path
    pu = urllib.parse.urlsplit(url)
    if pu.scheme != "https" or pu.hostname != _SD_HOST:
        raise ValueError("only api.elsevier.com may be called here")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    api_key, _sep, inst_token = api_key.partition("|")
    headers = {"X-ELS-APIKey": api_key, "Accept": accept, "User-Agent": "GraphExplorer"}
    kind = "search" if path.startswith("/content/search/") else "retrieval"
    if inst_token and kind == "retrieval" and (inst_token, kind) not in _SD_TOKEN_REJECTED:
        # the institutional token belongs to the Article Retrieval API (full text of subscribed articles); the Search API does not accept it (403)
        headers["X-ELS-Insttoken"] = inst_token
    if data is not None:
        headers["Content-Type"] = "application/json"
    for attempt in range(_SD_MAX_TRIES):
        _sd_pace(kind)
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
            return raw if accept != "application/json" else json.loads(raw)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403) and "X-ELS-Insttoken" in headers:
                # Elsevier rejects the institutional token for this kind of call (it is tied to the institution's network or contract): ScienceDirect
                # answers 403 AUTHENTICATION_ERROR, and then even a search the API key alone may do fails. Go on without the token, and do not send it again for this kind of call.
                _SD_TOKEN_REJECTED.add((inst_token, kind))
                del headers["X-ELS-Insttoken"]
                log.warning("[sciencedirect] the institutional token was rejected for %s calls (HTTP %d): using the API key alone", kind, exc.code)
                continue
            if exc.code != 429 or attempt == _SD_MAX_TRIES - 1:
                raise
            try:
                wait = float(exc.headers.get("Retry-After") or 0)
            except (TypeError, ValueError):
                wait = 0.0
            wait = min(max(wait, 1.0 * (2 ** attempt)), 20.0)     # the server's Retry-After, else 1, 2, 4 s
            log.warning("[sciencedirect] rate limit reached (429): waiting %.0f s", wait)
            time.sleep(wait)


def _sd_expr(names: List[str], extra: Optional[List[str]] = None) -> str:
    cleaned = ncbi_articles.smart_terms(names, 2 if extra else 3)     # ScienceDirect allows only a few Boolean connectors per query
    own = "(" + " OR ".join('"' + n + '"' for n in cleaned) + ")" if cleaned else ""
    if extra:                                 # a variant: its rsID and the c. change of its HGVS name
        own = ncbi_articles.variant_own_group(names, False, 2, 4) or own
    ex = ncbi_articles.smart_terms(extra or [], 1 if extra else 2)
    if not ex:
        return own
    g = "(" + " OR ".join('"' + n + '"' for n in ex) + ' AND ("variant" OR "mutation"))'
    return f"({own} OR {g})" if own else g


def _sd_abstract(doi: str, api_key: str) -> str:
    """abstract of a ScienceDirect article (Article Retrieval API, META_ABS view); '' when it is not available to the key"""
    import urllib.parse
    try:
        d = _sd_call("GET", "/content/article/doi/" + urllib.parse.quote(doi, safe="/") + "?view=META_ABS", api_key, None, 20)
        cd = (d.get("full-text-retrieval-response") or {}).get("coredata") or {}
        return _clean_text(cd.get("dc:description"))
    except Exception as exc:
        log.warning("[sciencedirect] an abstract could not be retrieved: %s", type(exc).__name__)
        return ""


_SD_HITS: Dict[int, int] = {}            # phase -> number of articles the ScienceDirect query matched (resultsFound), for the note under the heading
_SD_QUERY_RAN: Dict[str, int] = {}      # {"n": number of the query that found the articles} of the last ScienceDirect search, for the note under the heading


_SD_QS_MAX = 500      # the API refuses a "qs" longer than 500 characters (HTTP 400 "qs must not exceed 500 characters in length")
_SD_MAX_CONNECTORS = 8      # the ScienceDirect website refuses more than 8 Boolean connectors per field ("Use fewer boolean connectors (max 8 per field)"): the queries stay within it so that they also work when pasted into the website


def _sd_fit(groups: List[List[str]], build) -> str:
    """The query build(groups) with as many terms as fit into 500 characters: while it is too long the last term of the longest group goes (the terms of a group
    are ordered by importance: the first ones are the main name and the commonest synonyms); a group keeps at least one term"""
    groups = [list(g) for g in groups]
    q = build(groups)
    while len(q) > _SD_QS_MAX:
        longest = max(groups, key=len)
        if len(longest) <= 1:
            break
        longest.pop()
        q = build(groups)
    return q


def _sd_queries(req) -> list:
    """ScienceDirect queries (field qs: at most 500 characters and 8 Boolean connectors each) for the relation, to be run phase by phase: for a relation with a variant the
    three stages of ncbi_articles.variant_stages, else one query. The 8 connectors are spent as: AND between two groups (1) + OR inside the groups:
      1. variant names (3 terms) AND disease (3 terms) AND gene (2 terms) = 5 OR + 2 AND;   2. variant names (5 terms) AND protein (4 terms);
      3. protein (3 terms) AND (variant OR mutation) AND disease (4 terms): 2 OR + 1 OR + 3 OR + 2 AND = 8."""
    q = lambda terms: "(" + " OR ".join('"' + t + '"' for t in terms) + ")"
    st = ncbi_articles.variant_stages(req.source, req.target, getattr(req, "source_extra", None), getattr(req, "target_extra", None))
    if st:
        out = []
        if st["forms"] and st["other"]:
            if st["protein"]:         # variant names AND disease AND gene: 3 + 3 + 2 terms = 5 OR + 2 AND = 7 connectors
                out.append(_sd_fit([st["forms"][:3], st["other"][:3], st["protein"][:2]], lambda g: f"{q(g[0])} AND {q(g[1])} AND {q(g[2])}"))
            else:
                out.append(_sd_fit([st["forms"][:5], st["other"][:4]], lambda g: f"{q(g[0])} AND {q(g[1])}"))
        if st["forms"] and st["protein"]:
            out.append(_sd_fit([st["forms"][:5], st["protein"][:4]], lambda g: f"{q(g[0])} AND {q(g[1])}"))
        if st["protein"] and st["other"]:
            out.append(_sd_fit([st["protein"][:3], st["other"][:4]], lambda g: f'{q(g[0])} AND ("variant" OR "mutation") AND {q(g[1])}'))
        return out
    a, b = ncbi_articles.smart_terms(req.source, 10), ncbi_articles.smart_terms(req.target, 10)
    return [_sd_fit([a[:5], b[:4]], lambda g: f"{q(g[0])} AND {q(g[1])}")] if a and b else []


def _sd_search_both(req, page_size: int, with_abstracts: bool = True, phase: int = 1) -> list:
    """The most recent ScienceDirect articles that mention both entities (ScienceDirect Search V2:
    PUT /content/search/sciencedirect, sorted by date). Rows are shaped like the Europe PMC ones; the abstracts come from Article Retrieval."""
    from concurrent.futures import ThreadPoolExecutor
    key = _sd_cred(req)
    exprs = _sd_queries(req)
    if not key or phase > len(exprs):
        return []
    res = []
    expr = exprs[phase - 1]                  # one stage per call: the caller runs the phases one after the other (see _articles_parallel)
    try:                                     # "qs" is the field of ScienceDirect Search V2 that answers (a "tak" field returned nothing, even for a plain gene name)
        body = {"qs": expr, "display": {"offset": 0, "show": max(1, min(page_size * 2, 50)), "sortBy": "date"}}
        resp = _sd_call("PUT", "/content/search/sciencedirect", key, body)
        res = resp.get("results") or []
        try:
            _SD_HITS[phase] = int(resp.get("resultsFound") or len(res))
        except (TypeError, ValueError):
            _SD_HITS[phase] = len(res)
    except Exception as exc:
        log.warning("[sciencedirect] search (phase %d) failed: %s", phase, type(exc).__name__)
        res = []
    log.info("[sciencedirect] phase %d of %d: %d articles", phase, len(exprs), len(res))
    if res:
        _SD_QUERY_RAN["n"] = phase
    rows = []
    for x in res:
        doi = str(x.get("doi") or "").strip()
        if not doi:
            continue
        authors = ", ".join(str(au.get("name") or "") for au in (x.get("authors") or [])[:6] if isinstance(au, dict))
        date = str(x.get("publicationDate") or x.get("loadDate") or "")
        rows.append({"title": _clean_text(x.get("title")), "authorString": authors, "doi": doi,
                     "pubYear": date[:4], "firstPublicationDate": date[:10], "_src": "ScienceDirect",
                     "pii": re.sub(r"[^A-Za-z0-9]", "", str(x.get("pii") or ""))})
    if not with_abstracts:
        return rows[:page_size]              # the Methods summary downloads the full text itself
    with ThreadPoolExecutor(max_workers=5) as pool:
        for row, ab in zip(rows, pool.map(lambda r: _sd_abstract(r["doi"], key), rows)):
            row["abstractText"] = ab
    return [r for r in rows if r["abstractText"]][:page_size]


def _sd_tables(root) -> list:
    """[(label + caption, header cells, [row cells...])] of the tables of an Elsevier XML article (CALS rows/entries or HTML tr/td)"""
    loc = lambda el: el.tag.split("}")[-1]
    cell = lambda c: " ".join("".join(c.itertext()).split())
    out = []
    for tb in root.iter():
        if loc(tb) != "table" or not any(loc(c) in ("label", "caption") for c in tb):
            continue                              # the inner CALS/HTML table has no label of its own: the wrapper (ce:table) is the one with the legend
        title = " ".join(cell(c) for c in tb if loc(c) in ("label", "caption") and cell(c))
        head, rows = [], []
        for r in tb.iter():
            if loc(r) not in ("row", "tr"):
                continue
            cells = [cell(c) for c in r if loc(c) in ("entry", "td", "th")]
            in_head = any(loc(a) == "thead" for a in tb.iter() if r in list(a.iter()))
            if (in_head or any(loc(c) == "th" for c in r)) and not head:
                head = cells
            elif any(cells):
                rows.append(cells)
        out.append((title, head, rows))
    return out


def _sd_paragraphs(doi: str, api_key: str, tables: Optional[list] = None) -> str:
    """all paragraph text of a ScienceDirect article (Article Retrieval, Elsevier XML); open-access and licensed articles have it, others come back without a body.
    When a list is given, the article's tables are appended to it (see _sd_tables)"""
    import urllib.parse
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    raw = _sd_call("GET", "/content/article/doi/" + urllib.parse.quote(doi, safe="/"), api_key, None, 40, "text/xml")
    root = ET.fromstring(raw)
    if tables is not None:
        tables += _sd_tables(root)
    out = []
    for el in root.iter():
        if el.tag.split("}")[-1] in ("para", "simple-para"):
            t = " ".join("".join(el.itertext()).split())
            if t:
                out.append(t)
    return "\n".join(out)


def _sd_methods(doi: str, api_key: str) -> str:
    """Materials & Methods text of a ScienceDirect article: the full text (Elsevier XML from Article Retrieval) cut at its Methods sections;
    '' when the key is not entitled to the full text"""
    import urllib.parse
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    raw = _sd_call("GET", "/content/article/doi/" + urllib.parse.quote(doi, safe="/"), api_key, None, 40, "text/xml")   # no view parameter: the full text, when the key may read it (open access or licensed)
    root = ET.fromstring(raw)
    loc = lambda el: el.tag.split("}")[-1]
    def text_of(sec) -> str:
        out = []
        for el in sec.iter():
            if loc(el) == "section-title":
                t = " ".join("".join(el.itertext()).split())
                if t:
                    out.append("\n## " + t)
            elif loc(el) in ("para", "simple-para"):
                t = " ".join("".join(el.itertext()).split())
                if t:
                    out.append(t)
        return "\n".join(out)
    found = []
    for secs in [e for e in root.iter() if loc(e) == "sections"]:
        for sec in [c for c in secs if loc(c) == "section"]:      # top-level sections only
            title = next((" ".join("".join(c.itertext()).split()) for c in sec if loc(c) == "section-title"), "")
            if title and _METHODS_TITLE_RE.search(title) and len(title) < 60:
                found.append(text_of(sec))
    return "\n\n".join(f for f in found if f.strip())


def _articles_parallel(req, extra: str, page_size: int, result_type: str, with_abstracts: bool = True) -> list:
    """Europe PMC (with the NCBI fallback) and ScienceDirect searched at the same time; the union, one row per DOI, newest first.
    The sequential queries of a variant relation run phase by phase: phase 1 in Europe PMC and in ScienceDirect at the same time, phase 2 only when neither found
    articles, phase 3 only when neither found articles in phase 2 (a relation without a variant has one phase)."""
    from concurrent.futures import ThreadPoolExecutor
    _SD_QUERY_RAN.clear()
    _SD_HITS.clear()
    _EPMC_HITS.clear()
    _EPMC_QUERY_RAN.clear()
    ncbi_articles.NCBI_QUERY_RAN.clear()
    has_sd = bool(_sd_cred(req))
    n_phases = max(len(_epmc_variant_queries(req)), len(_sd_queries(req)) if has_sd else 0, len(ncbi_articles.pubmed_queries(
        req.source, req.target, getattr(req, "source_extra", None), getattr(req, "target_extra", None))), 1)
    epmc_rows: list = []
    sd_rows: list = []
    epmc_errors: list = []
    _REFS_ONLY.pop(id(req), None)
    # A relation that is not a ClinVar relation and has enough supporting references needs no search: its page_size most recent references are the articles
    # (their abstracts go to the LLM). The references are looked up first, alone; ScienceDirect is not searched then.
    pre: dict = {}
    refs_only = False
    if not getattr(req, "clinvar", False) and [r for r in (req.refs or []) if isinstance(r, dict)]:
        try:
            pre[1] = _epmc_search_both(req, extra, page_size, result_type, 1)
            if pre[1][1] and pre[1][0] and all(x.get("_ref") for x in pre[1][0][:page_size]):
                refs_only = True
                epmc_rows = pre[1][0]
                _REFS_ONLY[id(req)] = len([r for r in (req.refs or []) if isinstance(r, dict)])
                log.info("[articles] the %d most recent of %d supporting references: no search", page_size, _REFS_ONLY[id(req)])
        except Exception as exc:
            pre.clear()                           # the normal phases below try again and report the failure
            log.warning("[articles] supporting references could not be looked up: %s", type(exc).__name__)
    for phase in ([] if refs_only else range(1, n_phases + 1)):
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_epmc = pool.submit((lambda p=phase: pre.pop(p)) if phase in pre else (lambda: _epmc_search_both(req, extra, page_size, result_type, phase)))
            f_sd = pool.submit(_sd_search_both, req, page_size, with_abstracts, phase)
            try:
                rows, found = f_sd.result(), False
                for x in rows:
                    x.setdefault("_phase", phase)
                sd_rows += rows
                sd_found = bool(rows)
            except Exception as exc:
                log.warning("[articles] ScienceDirect search failed: %s", type(exc).__name__)
                sd_found = False
            try:
                rows, found = f_epmc.result()
                for x in rows:
                    if not x.get("_ref"):
                        x.setdefault("_phase", phase)
                epmc_rows += rows
            except Exception as exc:
                epmc_errors.append(exc)
                found = False
        if found or sd_found:
            break                                # a phase found articles: the later phases are not needed
    if epmc_errors and len(epmc_errors) >= n_phases and not sd_rows and not epmc_rows:
        raise epmc_errors[-1]                    # Europe PMC and NCBI failed in every phase and ScienceDirect found nothing
    out, seen = [], {}
    for x in epmc_rows + sd_rows:            # Europe PMC rows first, so a duplicate keeps the Europe PMC record
        k = str(x.get("doi") or "").lower() or x.get("pmid") or x.get("pmcid") or x.get("id")
        lab = x.get("_src") or "Europe PMC"
        if k and k in seen:
            if lab not in seen[k]["_found"]:                 # the same article found by both searches
                seen[k]["_found"].append(lab)
            if x.get("pii") and not seen[k].get("pii"):
                seen[k]["pii"] = x["pii"]
            continue
        x["_found"] = [lab]
        for fld in ("title", "abstractText"):
            if x.get(fld):
                x[fld] = _clean_text(x[fld])
        if k:
            seen[k] = x
        out.append(x)
    def newest(rows):
        rows = sorted(rows, key=lambda x: str(x.get("firstPublicationDate") or x.get("pubYear") or ""), reverse=True)
        return sorted(rows, key=lambda x: 0 if x.get("_ref") else 1)      # the references that support the relation first, then the newest
    # A fair share of each source: all articles sorted by date would let one source (ScienceDirect returns up to 2 x page_size, all of 2026) push the
    # others out of the first page_size. The sources take turns, the supporting references of the relation first, and the pick is then ordered as before.
    pools = [newest([x for x in out if (x["_found"][0] != "ScienceDirect")]), newest([x for x in out if x["_found"][0] == "ScienceDirect"])]
    picked: list = []
    while len(picked) < page_size and any(pools):
        for pool in pools:
            if pool and len(picked) < page_size:
                picked.append(pool.pop(0))
    return newest(picked)


@app.post("/relation-articles")
def relation_articles(req: RelationArticlesRequest):
    """The most recent articles that mention both entities of a relation (Europe PMC): their abstracts are summarised by the LLM as bullet points"""
    import urllib.parse
    a, b = _epmc_phrase_group(req.source), _epmc_phrase_group(req.target)
    if not a or not b:
        return {"reply": "The relation has no entity names to search for."}
    n = max(1, min(int(req.count or 10), 25))
    try:
        arts = _articles_parallel(req, "HAS_ABSTRACT:y", n, "core")
    except Exception as exc:
        log.warning("[relation-articles] search failed: %s", type(exc).__name__)
        return {"reply": f"The article search failed ({type(exc).__name__}). Neither Europe PMC, NCBI PubMed/PMC nor ScienceDirect could be reached from the agent service."}
    if not arts:
        return {"reply": f"No articles mentioning both {req.source[0]} and {req.target[0]} were found in Europe PMC, NCBI PubMed/PMC or ScienceDirect."}
    blocks, listing = [], []
    if getattr(req, "clinvar", False):       # only a ClinVar relation gets the variant-specific treatment (the variant's names are looked for in the articles' text)
        vm = ncbi_articles.variant_match_terms(list(req.source) + list(req.target))
        ncbi_articles.add_gene_names(vm, list(getattr(req, "source_extra", None) or []) + list(getattr(req, "target_extra", None) or []))
    else:
        vm = {"strong": [], "weak": [], "genes": []}
    vids = vm["strong"] + vm["weak"]
    snips = _variant_snippets(arts, vm, _sd_cred(req), (list(req.target) if ncbi_articles.variant_match_terms(list(req.source))["strong"] + ncbi_articles.variant_match_terms(list(req.source))["weak"] else list(req.source))) if vids else {}
    rel = f"{req.source[0]} -> {req.target[0]}" + (f" ({req.reltype}{', ' + req.effect if req.effect else ''})" if req.reltype else "")
    # An article that names the variant (rsID) in its title, abstract or full text needs no LLM: the sentence that names it is shown as it is
    direct, rest, unconfirmed = [], [], []
    shown_db: set = set()                      # the database sentences already shown: the same sentence is not repeated for the next article
    for i, x in enumerate(arts, 1):
        dbs = _ref_sentences(req, x, shown_db) if x.get("_ref") else []       # the sentence(s) of the relation's own database reference(s) to this article
        abstract = _clean_text(x.get("abstractText"))[:3500]
        ids = " ".join(v for v in (("PMID " + x["pmid"]) if x.get("pmid") else "", ("DOI " + x["doi"]) if x.get("doi") else "") if v)
        head = f"[{i}] {x.get('title', '')} ({x.get('authorString', '')[:80]}; {x.get('pubYear', '')}) {ids}" + _epmc_link(x) + (" [supporting reference of this relation]" if (x.get("_ref") and not dbs) else "") + (" **[this relation has an LLM summary reference to this article]**" if _has_llm_summary_ref(req, x) else "")
        sent = _variant_sentences(f"{x.get('title', '')}. {abstract}", vm) if vids else ""
        if not sent and (i - 1) in snips:
            sent = snips[i - 1]
        if sent or (dbs and vids):
            direct.append((head, sent, dbs, i, x))        # a database reference sentence of a variant relation names the variant itself
        elif vids and x.get("_phase", 3) < 3 and not x.get("_ref"):
            unconfirmed.append((head, i, x))          # found by a mutation search (phase 1/2): not for the LLM, whatever its text offers
        else:
            rest.append((i, head, abstract + ("\nSENTENCE OF THE DATABASE REFERENCE TO THIS ARTICLE: " + " ".join(dbs) if dbs else ""), x))
    for i, head, abstract, _x in rest:
        blocks.append(head + "\nABSTRACT: " + abstract)
        listing.append(head)
    direct_text = ""
    if direct:
        mark = re.compile("(" + "|".join(re.escape(v) for v in vids) + ")", re.I)
        direct_text = (_origin_note(req, [(i, x) for _h, _t, _d, i, x in direct]) + "\n\n"
                       + "**Articles that name " + ", ".join((vm["strong"] + vm["weak"][:2])[:3]) + "** (each passage is quoted from the article, with the sentence before and after it; it is not summarised):\n\n"
                       + "\n\n".join(h
                                      + "".join("\n   **Database reference sentence from this article:** \u201c" + mark.sub(lambda m: "**" + m.group(0) + "**", d) + "\u201d" for d in dbs)
                                      + ("\n   **Relevant sentences from the article:** \u201c" + mark.sub(lambda m: "**" + m.group(0) + "**", t) + "\u201d" if t else "")
                                      for h, t, dbs, _i, _x in direct))
    unread_set = set(snippets_unread)
    unconfirmed_read = [u for u in unconfirmed if u[1] not in unread_set]       # the full text was read and does not name the variant
    unconfirmed = [u for u in unconfirmed if u[1] in unread_set]                # the full text could not be read
    if unconfirmed_read:
        direct_text += ("\n\n" + _origin_note(req, [(i, x) for _h, i, x in unconfirmed_read]) + "\n\n**Found by the search, but the text of the article does not name the variant** (the app read the text: "
                        "the search matched only a piece of the variant name, for example the DNA change c.736A>G, but the article does not name it together with the gene of this variant, "
                        "so it is most likely about another gene or variant):\n\n" + "\n\n".join(h for h, _i, _x in unconfirmed_read))
    if unconfirmed:
        direct_text += ("\n\n" + _origin_note(req, [(i, x) for _h, i, x in unconfirmed]) + "\n\n**Found by the mutation search, but no sentence naming the mutation could be extracted** (the full text is not available to the app; "
                        "open the article to check):\n\n" + "\n\n".join(h for h, _i, _x in unconfirmed))
    if not rest:
        log.info("[relation-articles] %d articles, all found by the mutation search: no LLM call", len(arts))
        return {"reply": f"*{len(arts)} most recent articles for {rel} ({_src_label(arts)})*\n{_header_query(req)}{_fulltext_note(len(arts), vids)}\n\n" + direct_text}
    system_prompt = ("You are a careful biomedical literature analyst. Use only the abstracts and the full-text sentences you are given; do not add facts from memory.")
    prompt = (f"These are {len(rest)} articles that mention both entities of the relation {rel}. Those marked [supporting reference of this relation] are the references "
              f"the database lists as evidence for it.\n\n"
              + "\n\n".join(blocks)
              + "\n\nProvide a short synopsis of the findings of each article as bullet points: one bullet per article, starting with its number [n] and "
                "the year, stating what it found about the two entities (direction and effect if reported, model system if known). "
                "ORDER the bullets by relevance to the relation, the most relevant article first (the ones that report the relation itself, or the variant, before the ones that only "
                "mention the entities), not by date; keep each article's own number [n]. "
                "If an article only mentions them without a finding about their relationship, say so in a few words. "
                "When FULL-TEXT SENTENCES are given, they come from the body of the article: say what they report about the variant. "
                "End with one bullet 'Overall' saying whether these articles support the relation.")
    llm = _effective_llm(req.llm)
    reply, _t = _call_llm_with_retries([{"role": "user", "content": prompt}], llm, system_prompt)
    log.info("[relation-articles] %d articles", len(arts))
    head_txt = f"*{len(arts)} most recent articles for {rel} ({_src_label(arts)})*\n{_header_query(req)}{_fulltext_note(len(arts), vids)}\n\n"
    return {"reply": head_txt + (direct_text + "\n\n---\n\n" if direct_text else "") + _origin_note(req, [(i, x) for i, _h, _a, x in rest]) + "\n\n**LLM summary:**\n" + reply + "\n\n---\n" + "\n".join(listing)}


_METHODS_TITLE_RE = re.compile(r"\b(materials?\s*(and|&)\s*methods?|methods?|experimental (procedures|section|design)|methodology|study design)\b", re.I)
_METHODS_MAX_CHARS = 7000   # per article


def _jats_methods(xml_bytes: bytes) -> str:
    """text of the Materials & Methods section(s) of a JATS full-text article ('' when it has none)"""
    try:
        from defusedxml import ElementTree as ET
    except ImportError:
        import xml.etree.ElementTree as ET
    root = ET.fromstring(xml_bytes)
    body = root.find(".//body")
    if body is None:
        return ""
    def sec_text(sec) -> str:
        out = []
        for el in sec.iter():
            tag = el.tag.split("}")[-1]
            if tag == "title":
                t = " ".join("".join(el.itertext()).split())
                if t:
                    out.append("\n## " + t)
            elif tag == "p":
                t = " ".join("".join(el.itertext()).split())
                if t:
                    out.append(t)
        return "\n".join(out)
    found = []
    for sec in body.findall("sec"):                      # top-level sections only: subsections are inside their parent
        stype = (sec.get("sec-type") or "").lower()
        title_el = sec.find("title")
        title = " ".join("".join(title_el.itertext()).split()) if title_el is not None else ""
        if "method" in stype or "materials" in stype or (title and _METHODS_TITLE_RE.search(title) and len(title) < 60):
            found.append(sec_text(sec))
    return "\n\n".join(f for f in found if f.strip())


@app.post("/relation-methods")
def relation_methods(req: RelationArticlesRequest):
    """Materials & Methods sections of the most recent open-access full-text articles that mention both entities of a relation, summarised by the LLM"""
    import urllib.parse
    a, b = _epmc_phrase_group(req.source), _epmc_phrase_group(req.target)
    if not a or not b:
        return {"reply": "The relation has no entity names to search for."}
    n = max(1, min(int(req.count or 10), 15))
    # Europe PMC has no request for a single section: the whole JATS full text is downloaded and the Methods section cut out of it
    try:
        cand = [x for x in _articles_parallel(req, "OPEN_ACCESS:y AND HAS_FT:y", min(n * 2, 30), "lite", False) if x.get("pmcid") or x.get("_src") == "ScienceDirect"]
    except Exception as exc:
        log.warning("[relation-methods] search failed: %s", type(exc).__name__)
        return {"reply": f"The article search failed ({type(exc).__name__}). Neither Europe PMC, NCBI PubMed/PMC nor ScienceDirect could be reached from the agent service."}
    if not cand:
        return {"reply": f"No open-access full-text articles mentioning both {req.source[0]} and {req.target[0]} were found in Europe PMC, NCBI PubMed/PMC or ScienceDirect."}

    sd_key = _sd_cred(req)
    def one(x):
        if x.get("_src") == "ScienceDirect":
            try:
                return _sd_methods(x["doi"], sd_key)
            except Exception as exc:
                log.warning("[relation-methods] ScienceDirect full text: %s", type(exc).__name__)
                return ""
        for src in (("ncbi",) if x.get("_src") else ("epmc", "ncbi")):
            try:
                if src == "epmc":
                    t = _jats_methods(_pmc_xml(x["pmcid"]))
                else:
                    t = _jats_methods(ncbi_articles.fetch_full_text_xml(x["pmcid"]))
                if t.strip():
                    return t
            except Exception as exc:
                log.warning("[relation-methods] %s from %s: %s", x.get("pmcid"), src, type(exc).__name__)
        return ""
    with ThreadPoolExecutor(max_workers=6, thread_name_prefix="methods") as ex:
        texts = list(ex.map(one, cand[:n * 2]))
    picked = [(x, t) for x, t in zip(cand, texts) if t.strip()][:n]
    picked_rows = [x for x, _t in picked]
    skipped = min(len(cand), n * 2) - len([1 for t in texts if t.strip()])
    if not picked:
        return {"reply": "None of the found articles has a recognisable Materials & Methods section."}
    blocks, listing = [], []
    for i, (x, t) in enumerate(picked, 1):
        head = f"[{i}] {x.get('title', '')} ({x.get('authorString', '')[:80]}; {x.get('pubYear', '')}) {x.get('pmcid') or ('DOI ' + str(x.get('doi', '')))}" + (f" PMID {x['pmid']}" if x.get("pmid") else "") + _found_in(x)
        blocks.append(head + "\nMATERIALS & METHODS:\n" + t[:_METHODS_MAX_CHARS])
        listing.append(head)
    rel = f"{req.source[0]} -> {req.target[0]}" + (f" ({req.reltype}{', ' + req.effect if req.effect else ''})" if req.reltype else "")
    system_prompt = "You are a careful biomedical methods reviewer. Use only the Methods text you are given; do not add facts from memory."
    prompt = (f"These are the Materials & Methods sections of {len(picked)} recent full-text articles that mention both entities of the relation {rel}.\n\n"
              + "\n\n".join(blocks)
              + "\n\nSummarize the methods of each article as bullet points: one bullet per article, starting with its number [n] and the title in a few words, "
                "then the experimental system (species, cell lines, patients), the key interventions or perturbations (doses, knockdown/overexpression, drugs), "
                "the main assays and readouts, and the sample size and statistics if given. "
                "End with one bullet 'Common approaches' that lists the methods shared by several articles.")
    llm = _effective_llm(req.llm)
    reply, _t = _call_llm_with_retries([{"role": "user", "content": prompt}], llm, system_prompt)
    log.info("[relation-methods] %d articles", len(picked))
    note = f" ({skipped} more had no Methods section or could not be downloaded)" if skipped > 0 else ""
    return {"reply": f"*Methods of {len(picked)} most recent full-text articles for {rel} ({_src_label(picked_rows)}){note}*\n{_query_note(req)}\n\n" + reply + "\n\n---\n" + "\n".join(listing)}


class ArticleReferenceRequest(BaseModel):
    pmid:    Optional[str] = ""
    doi:     Optional[str] = ""
    pmcid:   Optional[str] = ""
    variant: Optional[List[str]] = None     # names of the mutation of the relation (name first, then aliases)
    disease: Optional[List[str]] = None     # names of the other entity of the relation
    llm:     Optional[Dict[str, Any]] = None
    sd_api_key: Optional[str] = None        # added by the Node proxy
    sd_inst_token: Optional[str] = None


@app.post("/article-reference")
def article_reference(req: ArticleReferenceRequest):
    """A new database reference made from one article: its bibliographic data (Europe PMC / NCBI) and a summary of at most 3 sentences that names the mutation and the
    disease, written by the LLM from the full text (open access, else ScienceDirect when the key may read it) or from the abstract. Nothing is saved here:
    the user approves the reference in the relation dialog."""
    pmid, doi, pmcid = (req.pmid or "").strip(), (req.doi or "").strip(), (req.pmcid or "").strip().upper()
    if re.fullmatch(r"\d{5,9}", pmid):
        kind, ident = "pmid", pmid
    elif re.fullmatch(r"10\.\d{4,9}/\S{1,200}", doi):
        kind, ident = "doi", doi
    elif re.fullmatch(r"PMC\d{4,9}", pmcid):
        kind, ident = "pmcid", pmcid
    else:
        return {"ok": False, "error": "the link has no PMID, DOI or PMC id"}
    a = fetch_article(kind, ident)
    if not a.get("ok"):
        return {"ok": False, "error": a.get("error") or "the article could not be downloaded"}
    text, basis = a.get("text", ""), ("the full text" if a.get("full_text") else "the abstract only")
    sd_key = _sd_cred(req)
    if not a.get("full_text") and a.get("doi") and sd_key:
        try:
            t = _sd_paragraphs(a["doi"], sd_key)
            if t and t.strip():
                text, basis = t[:_ART_MAX_CHARS], "the full text (ScienceDirect)"
        except Exception as exc:
            log.warning("[article-reference] ScienceDirect full text: %s", type(exc).__name__)
    var, dis = ", ".join((req.variant or [])[:6]), ", ".join((req.disease or [])[:6])
    # the application's own text search: the passages of the full text (and the table rows) that name the mutation. The article text is cut at _ART_MAX_CHARS and
    # leaves the tables out, so the mutation is often not in what the model reads; these passages are handed to it first
    passages = ""
    if req.variant:
        try:
            vm = ncbi_articles.variant_match_terms(list(req.variant))
            ncbi_articles.add_gene_names(vm, [])
            if vm["strong"] or vm["weak"]:
                row = {"title": a.get("title", ""), "abstractText": "", "pmcid": a.get("pmcid") or "", "doi": a.get("doi") or "", "_phase": 1}
                passages = (_variant_snippets([row], vm, sd_key) or {}).get(0, "")
        except Exception as exc:
            log.warning("[article-reference] variant passages: %s", type(exc).__name__)
    hint = ("PASSAGES OF THE ARTICLE THAT NAME THE MUTATION (found by the application in the full text, tables included; \"Row:\" is a table row with its column headings). "
            "Base the summary on them:\n" + passages[:6000] + "\n\n") if passages else ""
    system_prompt = "You are a careful biomedical literature curator. Use only the article text you are given; do not add facts from memory."
    prompt = (f"ARTICLE: {a.get('title', '')} ({a.get('authors', '')[:120]}; {a.get('year', '')})\n\n{hint}ARTICLE TEXT:\n{text}\n\n"
              "Write a summary of this article in NO MORE THAN 3 sentences. The summary must name the mutation (genetic variant) and the disease"
              + (f" the article reports about. The mutation of interest is the variant record {var}: these are alternative names, and possibly alternative alleles, of ONE record, "
                 "and an article usually reports only one of them. Name the change exactly as THIS article writes it (for example p.Thr253Asn) and say nothing about the listed names the article does not mention" if var else "")
              + (f", the disease of interest is {dis}" if dis else "")
              + ", and say what the article found about them (association, effect, patients or model system). If the article does not report them, say so in one sentence. "
                "Answer with the summary only: plain text, no heading, no bullets, no quotation marks.")
    reply, _t = _call_llm_with_retries([{"role": "user", "content": prompt}], _effective_llm(req.llm), system_prompt)
    summary = " ".join(str(reply or "").split()).strip(' "\u201c\u201d')
    sents = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9(\[])", summary)
    summary = " ".join(sents[:3])[:1200]
    if not summary:
        return {"ok": False, "error": "the LLM returned no summary"}
    log.info("[article-reference] %s %s: %d characters from %s", kind, ident, len(text), basis)
    ref = {"pmid": a.get("pmid") or "", "doi": a.get("doi") or "", "pubyear": str(a.get("year") or ""), "title": _clean_text(a.get("title")),
           "authors": a.get("authors") or "", "msrc": summary, "source": "LLM summary"}
    return {"ok": True, "reference": {k: v for k, v in ref.items() if v}, "basis": basis}


@app.post("/llm-chat")
def llm_chat(req: LLMChatRequest, request: Request):
    """General-purpose LLM chat with no graph/pathway restrictions.
    Accepts a plain message + conversation history, forwards to the configured
    LLM, and returns the raw reply.  No supporting sentences, no Neo4j schema,
    no cypher — just open-ended LLM access."""
    username = _current_username.get()
    llm = _effective_llm(req.llm)

    system_prompt = (
        "You are a knowledgeable scientific assistant with broad expertise in "
        "biology, chemistry, medicine, and related fields. "
        "Answer the user's questions clearly and accurately using your general knowledge. "
        "When relevant, you may reference biological pathways, molecular mechanisms, "
        "drugs, diseases, or other scientific concepts. "
        "If you are uncertain about something, say so."
    )

    # Build message list from history + new message
    messages = []
    for h in (req.history or []):
        role = h.get("role", "user")
        content = h.get("content", "")
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": content})
    # DOIs / PMIDs / PMC ids in the message: the app downloads the articles (Europe PMC) and gives their text to the model
    art_ctx, art_note = '', ''
    try:
        art_ctx, art_note = articles_context(req.message)
    except Exception as exc:
        log.warning("[llm-chat] article download failed: %s", type(exc).__name__)
    if art_ctx:
        messages.append({"role": "user", "content": art_ctx + "\n\n=== USER MESSAGE ===\n" + req.message})
    else:
        messages.append({"role": "user", "content": req.message})

    if req.system:
        system_prompt = str(req.system)[:4000]
    reply, _was_truncated = _call_llm_with_retries(messages, llm, system_prompt)
    # some providers occasionally answer with an empty text: ask again (twice at most) before giving up
    for _try in range(2):
        if (reply or "").strip():
            break
        log.warning("[llm-chat] empty reply from the model, retrying (%d/2)", _try + 1)
        time.sleep(1.0)
        reply, _was_truncated = _call_llm_with_retries(messages, llm, system_prompt)
    if art_note:
        reply = f"*Articles loaded - {art_note}*\n\n" + reply
    log.info("[llm-chat] user=%r truncated=%s", username, _was_truncated)  # %r escapes CR/LF (log injection)
    return {"reply": reply}


@app.post("/schema")
def update_schema(payload: SchemaPayload):
    # Identity comes ONLY from the trusted x-ge-username header (set exclusively
    # by server.js's proxy, never from the request body) — never trust a
    # username the client might embed in the JSON payload. A push with no
    # identified user (e.g. the pre-login system/admin seed push) is kept
    # separate under "" and is never used as another user's fallback.
    username = _current_username.get()
    _schema_by_user[username] = {
        "neo4j":            payload.neo4j,
        "schema_text":      payload.schema_text,
        "schema_labels":    payload.labels,
        "schema_rel_types": payload.rel_types,
    }
    if payload.llm:
        _state["llm"].update({k: v for k, v in payload.llm.items() if v is not None})
    if payload.postgres:
        _state["postgres"] = payload.postgres
        # Sanitized fully inline, directly as the log.info() arguments — no
        # intermediate variable, even one line above, since CodeQL's
        # py/log-injection check does not reliably trace a sanitizing
        # transformation across a statement boundary; it needs the literal
        # .replace() chain visible within the sink call's own arguments.
        log.info(
            "PostgreSQL config received: host=%s db=%s",
            str(payload.postgres.get("host") or "").replace("\r\n", " ").replace("\n", " ").replace("\r", " "),
            str(payload.postgres.get("database") or "").replace("\r\n", " ").replace("\n", " ").replace("\r", " "),
        )
    log.info("Schema updated — %d chars", len(payload.schema_text))
    return {"ok": True}

@app.post("/llm-config")
def update_llm_config(payload: LLMConfigPayload):
    data = payload.dict(exclude_none=True)
    _state["llm"].update(data)
    log.info("LLM config updated: model=%s", _state["llm"].get("model_name"))
    return {"ok": True}

# /chat route (Text2Cypher agentic loop) now lives in text2cypher_agent.py —
# see the register_text2cypher_routes(...) call further down this file.


def _call_llm_with_retries(messages: List[Dict], llm: Dict, system_prompt: str, attempts: int = 3) -> tuple:
    """Same short-backoff retry _chat() already applies inline around its own
    _call_llm() calls, factored out so /summarize-chat (which needs it for
    TWO separate calls -- the initial reply and, on a resummarize action, the
    follow-up reply) doesn't duplicate that loop twice."""
    last_exc = None
    for attempt in range(attempts):
        try:
            return _call_llm(messages, llm, system_prompt)
        except Exception as exc:
            last_exc = exc
            if attempt < attempts - 1:
                log.warning("LLM call failed (attempt %d/%d): %s — retrying", attempt + 1, attempts, exc)
                time.sleep(1.5 * (attempt + 1))
    log.error("LLM call failed after %d attempts: %s", attempts, last_exc)
    raise HTTPException(
        status_code=502,
        detail=(f"The AI provider didn't respond after {attempts} attempts ({last_exc}). "
                "This is usually a temporary network or provider issue — please try again in a moment.")
    )


# Lazy import of summarize routes — deferred to improve startup speed
try:
    from summarize_agent import register_summarize_routes
    register_summarize_routes(
        app,
        {
            "effective_llm": _effective_llm,
            "call_llm_with_retries": _call_llm_with_retries,
            "skills_prompt_section": _skills_prompt_section,
            "run_postgres": run_postgres,
            "run_cypher": run_cypher,
            "run_ontology_lookup": run_ontology_lookup,
            "resolve_pg_cfg": _resolve_pg_cfg,
            "current_username": _current_username,
            "log": log,
            "neo4j_node_types": lambda: list(_state.get("schema_labels") or []),
            "neo4j_relation_types": lambda: list(_state.get("schema_rel_types") or []),
        },
    )
    log.info("Summarize routes registered successfully")
except Exception as e:
    log.warning("Failed to register summarize routes: %s", e)


# Text2Cypher (/chat) routes — a core, non-optional feature (unlike the summarize
# routes above), so registered directly rather than deferred/best-effort.
register_text2cypher_routes(
    app,
    {
        "effective_llm": _effective_llm,
        "call_llm": _call_llm,
        "run_cypher_analyzed": _run_cypher_analyzed,
        "safe_exc_str": _safe_exc_str,
        "run_postgres": run_postgres,
        "run_ontology_lookup": run_ontology_lookup,
        "upsert_vocabulary": _upsert_vocabulary,
        "run_pubmed_search": run_pubmed_search,
        "calc_relation_id": calc_relation_id,
        "state": _state,
        "resolve_llm_cfg": _resolve_llm_cfg,
        "resolve_schema_cfg": _resolve_schema_cfg,
        "current_username": _current_username,
        "load_vocabulary": _load_vocabulary,
        "examples_prompt_section": _examples_prompt_section,
        "skills_prompt_section": _skills_prompt_section,
        "vocabulary_prompt_section": _vocabulary_prompt_section,
        "resolve_pg_cfg": _resolve_pg_cfg,
        "cypher_query_timeout_seconds": CYPHER_QUERY_TIMEOUT_SECONDS,
        "log": log,
    },
)
log.info("Text2Cypher routes registered successfully")


# ─────────────────────────────────────────────────────────────────────────────
#  Route — list available models from a provider
# ─────────────────────────────────────────────────────────────────────────────

class ListModelsRequest(BaseModel):
    url:    str
    apikey: str = ""

def _resolve_allowlisted_provider_url(base_url: str) -> str:
    """Match base_url against the admin-configured provider list
    (_state['llm']['providers'] — the same list shown in the Settings ->
    Agentic AI / LLM dropdown) and return the exact, trusted URL string from
    that list, or raise ValueError.

    This is the CodeQL-recognized-safe SSRF pattern (per Copilot Autofix's
    suggestion on this exact finding): compare a request-supplied value
    against a maintained allowlist and use ONLY the matched allowlist literal
    for the actual outbound request, rather than trusting the request-
    supplied string itself even after other validation. It replaces relying
    solely on _assert_safe_external_url()'s DNS/IP-range check, which is
    real protection but — being a hand-written function — isn't something
    CodeQL's static analysis can verify as a sanitizer.

    This costs nothing functionally: the legitimate UI never sends a URL
    outside this admin-managed list in the first place (users pick a
    provider from a dropdown populated by it, they don't type a free-form
    URL) — this only closes the gap where a raw API call bypassing that UI
    could have sent an arbitrary URL the backend would previously have
    accepted at face value. Admins can still add any custom/self-hosted
    OpenAI-compatible endpoint they want via POST /api/settings/llm; nothing
    about "any OpenAI-compatible provider" as a feature is removed, only
    where that trust decision is enforced (admin-managed list, not a
    per-request client-supplied string).
    """
    normalized = (base_url or "").rstrip("/").lower()
    if not normalized:
        raise ValueError("No URL provided")
    
    # Combine default_providers and custom_providers into a single list
    llm_config = _state.get("llm", {})
    default_providers = llm_config.get("default_providers") or []
    custom_providers = llm_config.get("custom_providers") or []
    all_providers = list(default_providers) + list(custom_providers)
    
    for p in all_providers:
        allowed = (p.get("url") or "").rstrip("/").lower()
        if allowed and allowed == normalized:
            # Return the CONFIGURED literal (p["url"]), not `normalized` —
            # `normalized` is still derived from the request, even though it
            # matched. Only a value sourced from _state['llm']['providers']
            # itself counts as trusted configuration for this function's
            # contract: outbound URL must come from configuration, never
            # request data, full stop, with no exceptions for "but it matched
            # a known hostname." No fallback exists for Gemini/Anthropic
            # hostnames anymore — if a provider isn't in this list, admins add
            # it via POST /api/settings/llm (including Gemini/Anthropic, if
            # not already present); there is no other path to a valid result.
            return (p.get("url") or "").rstrip("/")
    raise ValueError(
        "This provider URL is not in the configured provider list — ask an "
        "admin to add it under Settings -> Agentic AI / LLM first."
    )

@app.post("/list-models")
def list_models(req: ListModelsRequest):
    """Return model IDs available on the given provider URL."""
    import urllib.request as _urllib_req
    import urllib.error   as _urllib_err

    apikey = req.apikey or ""

    try:
        # base_url is now the ALLOWLISTED literal (see
        # _resolve_allowlisted_provider_url) — every branch below, including
        # the open-ended OpenAI-compatible one, builds its request from this
        # value, never from req.url directly.
        base_url = _resolve_allowlisted_provider_url(req.url)
        host = _assert_safe_external_url(base_url)
    except ValueError as exc:
        log.exception("Invalid provider URL in /list-models: %s", _safe_exc_str(exc))
        return {"models": [], "error": "Invalid provider configuration"}

    # ── Gemini native REST ─────────────────────────────────────────────────────
    # Exact hostname match — NOT a substring check — so a URL merely containing
    # "generativelanguage.googleapis.com" somewhere (e.g. as a query parameter
    # on an attacker-controlled host) can no longer be mistaken for the real
    # provider host (CodeQL: py/incomplete-url-substring-sanitization).
    if host == "generativelanguage.googleapis.com":
        if not apikey:
            return {"models": [], "error": "API key required for Gemini"}
        try:
            # The API key travels in the x-goog-api-key HEADER, not the URL
            # (Gemini's REST API supports both; the header form is used here
            # deliberately). Fixes CodeQL: py/partial-ssrf — "part of the URL
            # depends on a user-provided value" — by removing tainted data
            # from the URL string entirely, rather than just escaping it.
            # The URL is now a fixed literal with no interpolation at all.
            murl = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100"
            gemini_req = _urllib_req.Request(murl, headers={"x-goog-api-key": apikey})
            with _urllib_req.urlopen(gemini_req, timeout=10) as r:
                data = json.loads(r.read())
            models = sorted([
                m["name"].split("/")[-1]
                for m in data.get("models", [])
                if "generateContent" in m.get("supportedGenerationMethods", [])
            ])
            return {"models": models}
        except _urllib_err.HTTPError as he:
            # Full detail (status + response body) goes to the server log
            # only — the client gets a fixed, generic string. CodeQL
            # (py/stack-trace-exposure, "Information exposure through an
            # exception") flags ANY exception-derived text reaching the
            # response, even redacted/truncated text from _safe_http_error_str
            # — only a message with NO connection to the exception at all
            # satisfies it.
            log.exception("Gemini /list-models HTTP error: %s", _safe_http_error_str(he, 500))
            return {"models": [], "error": "Internal error while listing models"}
        except Exception as e:
            log.exception("Gemini /list-models unexpected error: %s", _safe_exc_str(e))
            return {"models": [], "error": "Internal error while listing models"}

    # ── Anthropic ──────────────────────────────────────────────────────────────
    if host == "api.anthropic.com" or host.endswith(".anthropic.com"):
        try:
            http_req = _urllib_req.Request(
                "https://api.anthropic.com/v1/models",
                headers={"x-api-key": apikey, "anthropic-version": "2023-06-01"}
            )
            with _urllib_req.urlopen(http_req, timeout=10) as r:
                data = json.loads(r.read())
            models = sorted([m["id"] for m in data.get("data", [])], reverse=True)
            return {"models": models}
        except _urllib_err.HTTPError as he:
            log.exception("Anthropic /list-models HTTP error: %s", _safe_http_error_str(he, 500))
            return {"models": [], "error": "Internal error while listing models"}
        except Exception as e:
            log.exception("Anthropic /list-models unexpected error: %s", _safe_exc_str(e))
            return {"models": [], "error": "Internal error while listing models"}

    # ── OpenAI-compatible /models ──────────────────────────────────────────────
    # base_url here is the ALLOWLISTED literal returned by
    # _resolve_allowlisted_provider_url() above — matched against the
    # admin-configured provider list, not req.url directly — plus it has
    # separately passed the DNS/IP-range check in _assert_safe_external_url().
    # Two layers: the allowlist match is the CodeQL-recognized-safe SSRF
    # pattern (a literal-collection comparison), the DNS check is defense in
    # depth in case the allowlist itself is ever misconfigured with a
    # hostname that later re-resolves somewhere unsafe.
    try:
        # Key falls back to the user's saved one when the dialog sent none (or the mask).
        if not apikey or apikey == _MASKED_KEY_PLACEHOLDER:
            apikey = _resolve_llm_cfg(_current_username.get()).get("apikey", "") or ""
        # Optional per-provider auth header (admin setting "Auth Header (optional)"),
        # e.g. x-portkey-api-key; default is the standard Authorization: Bearer.
        auth_header = ""
        _llm_cfg = _state.get("llm", {})
        for _p in list(_llm_cfg.get("default_providers") or []) + list(_llm_cfg.get("custom_providers") or []):
            if (_p.get("url") or "").rstrip("/").lower() == base_url.lower():
                auth_header = (_p.get("auth_header") or "").strip()
                break
        headers = {auth_header: apikey} if auth_header else {"Authorization": f"Bearer {apikey}"}
        http_req = _urllib_req.Request(base_url + "/models", headers=headers)
        with _urllib_req.urlopen(http_req, timeout=10) as r:
            data = json.loads(r.read())
        models = sorted([m["id"] for m in data.get("data", [])])
        return {"models": models}
    except _urllib_err.HTTPError as he:
        log.exception("OpenAI-compatible /list-models HTTP error: %s", _safe_http_error_str(he, 500))
        return {"models": [], "error": "The provider did not return a model list (HTTP %d) - type the model name directly." % int(he.code)}
    except Exception as e:
        log.exception("OpenAI-compatible /list-models unexpected error: %s", _safe_exc_str(e))
        return {"models": [], "error": "Internal error while listing models"}


# ─────────────────────────────────────────────────────────────────────────────
#  Routes — library (local .json files in agent_library/)
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/library")
def list_library():
    files = []
    for p in sorted(LIBRARY_DIR.glob("*.json")):
        try:
            data = json.loads(p.read_text("utf-8"))
            files.append({
                "id":          p.stem,
                "name":        data.get("name", p.stem),
                "description": data.get("description", ""),
                "created":     data.get("created", ""),
                "steps":       len(data.get("workflow", [])),
            })
        except Exception:
            pass
    return {"files": files}

_LIBRARY_FILE_ID_RE = re.compile(r'^[a-zA-Z0-9_\-]{1,64}$')

def _safe_library_path(file_id: str) -> Optional[Path]:
    """Look up file_id against the files ALREADY PRESENT in LIBRARY_DIR,
    rather than constructing a path by joining LIBRARY_DIR with file_id.
    Returns the matching Path, or None if there is no match.

    This is a deliberately different approach from a validate-then-join
    pattern (regex-check file_id, then build LIBRARY_DIR / f"{file_id}.json"):
    CodeQL's py/path-injection query kept flagging every downstream use of a
    path built that way, because it cannot verify that a hand-written Python
    validation function actually neutralizes the tainted string used to build
    it. Here, file_id NEVER flows into a path-construction expression at all —
    it is only compared against dict keys derived from LIBRARY_DIR.glob(),
    which enumerates the real filesystem and is not influenced by the
    request. There is no path expression for tainted data to reach, so
    there is nothing for a path-injection sink to flag."""
    if not _LIBRARY_FILE_ID_RE.match(file_id or ""):
        return None
    existing = {p.stem: p for p in LIBRARY_DIR.glob("*.json")}
    return existing.get(file_id)

@app.get("/library/{file_id}")
def load_library_file(file_id: str):
    p = _safe_library_path(file_id)
    if p is None:
        raise HTTPException(404, "File not found")
    return json.loads(p.read_text("utf-8"))

@app.post("/library")
def save_library_file(payload: LibraryFile):
    file_id = str(uuid.uuid4())[:8]
    data = payload.dict()
    data["id"]      = file_id
    data["created"] = datetime.utcnow().isoformat() + "Z"
    p = LIBRARY_DIR / f"{file_id}.json"
    p.write_text(json.dumps(data, indent=2, ensure_ascii=False), "utf-8")
    # file_id is server-generated (uuid4, line ~3369) — not user input, but
    # sanitized the same way regardless for consistency. Both values are
    # fully inline, directly as the log.info() arguments — no intermediate
    # variable and no call to the separately-defined _log_safe() helper,
    # since CodeQL's py/log-injection check only reliably recognizes a
    # literal .replace() chain self-contained within the sink call itself.
    log.info(
        "Library file saved: %s (%s)",
        str(file_id).replace("\r\n", " ").replace("\r", " ").replace("\n", " "),
        (payload.name or "").replace("\r\n", " ").replace("\r", " ").replace("\n", " "),
    )
    return {"id": file_id, "ok": True}

@app.put("/library/{file_id}")
def update_library_file(file_id: str, payload: LibraryFile):
    p = _safe_library_path(file_id)
    if p is None:
        raise HTTPException(404, "File not found")
    existing = json.loads(p.read_text("utf-8"))
    existing.update(payload.dict())
    existing["id"] = file_id
    p.write_text(json.dumps(existing, indent=2, ensure_ascii=False), "utf-8")
    return {"ok": True}

@app.delete("/library/{file_id}")
def delete_library_file(file_id: str):
    p = _safe_library_path(file_id)
    if p is None:
        raise HTTPException(404, "File not found")
    p.unlink()
    return {"ok": True}

# ─────────────────────────────────────────────────────────────────────────────
#  Routes — workflow execution (multi-step)
# ─────────────────────────────────────────────────────────────────────────────

@app.post("/workflow/execute")
async def execute_workflow(req: ExecuteWorkflowRequest):
    llm = _effective_llm(req.llm)
    context: Dict[str, Any] = {"input": req.input}
    step_results = []

    for step in req.workflow:
        step_num  = step.get("step", len(step_results) + 1)
        step_type = step.get("type", "llm")
        step_res  = {"step": step_num, "type": step_type}

        try:
            if step_type == "text2cypher":
                # Ask LLM to translate the prompt into Cypher, then execute
                template = step.get("prompt_template", "{input}")
                prompt   = template.format(**context)
                messages = [{"role": "user",
                             "content": f"Generate a Cypher query to answer: {prompt}"}]
                reply, _ = _call_llm(messages, llm)
                action   = _extract_cypher_action(reply)
                if action and action.get("query"):
                    cypher = action["query"]
                    if is_write_cypher(cypher):      # an AI-written statement that changes data is never run here
                        step_res.update({"cypher": cypher, "status": "blocked",
                                         "reply": "The statement changes the database, so the AI agent did not run it. Review it and run it yourself from the Cypher editor."})
                        step_results.append(step_res)
                        continue
                    rows   = run_cypher(cypher)
                    context.update({"last_cypher": cypher, "last_results": rows})
                    step_res.update({"cypher": cypher, "rows": rows[:100],
                                     "row_count": len(rows), "status": "ok"})
                else:
                    step_res.update({"reply": reply, "status": "no_cypher_generated"})

            elif step_type == "write_back":
                # Execute a pre-written Cypher template (may reference context vars)
                template = step.get("cypher_template", "")
                cypher   = template.format(**context)
                rows     = run_cypher(cypher)
                context.update({"last_cypher": cypher, "last_results": rows})
                step_res.update({"cypher": cypher, "rows": rows[:20], "status": "ok"})

            elif step_type == "postgres":
                # Execute a SQL query against the PostgreSQL reference database
                template = step.get("sql_template", "")
                sql      = template.format(**context)
                rows     = run_postgres(sql)
                context.update({"last_sql": sql, "last_pg_results": rows})
                step_res.update({"sql": sql, "rows": rows[:100],
                                 "row_count": len(rows), "status": "ok"})

            elif step_type == "llm":
                # Pure LLM reasoning step (no DB call)
                template = step.get("prompt_template", "{input}")
                prompt   = template.format(**context)
                messages = [{"role": "user", "content": prompt}]
                reply, _ = _call_llm(messages, llm)
                context["last_reply"] = reply
                step_res.update({"reply": reply, "status": "ok"})

            else:
                step_res.update({"status": "unknown_step_type"})

        except Exception as exc:
            step_res.update({"status": "error", "error": _safe_exc_str(exc)})

        step_results.append(step_res)

    safe_context = {k: v for k, v in context.items() if k not in ("last_results", "last_pg_results")}
    return {"steps": step_results, "context": safe_context}

@app.get("/vocabulary")
def list_vocabulary():
    mappings = _load_vocabulary()
    return {"mappings": mappings}

@app.post("/vocabulary")
def add_vocabulary(entry: VocabEntry):
    _upsert_vocabulary(entry.user_term, entry.neo4j_name, entry.neo4j_label, confirmed=entry.confirmed)
    return {"ok": True}

@app.put("/vocabulary/confirm")
def confirm_vocabulary(entry: VocabEntry):
    mappings = _load_vocabulary()
    for m in mappings:
        if m["user_term"].lower() == entry.user_term.lower() and m["neo4j_name"] == entry.neo4j_name:
            m["confirmed"] = True
            m["use_count"] = m.get("use_count", 0) + 1
            _save_vocabulary(mappings)
            return {"ok": True, "updated": True}
    _upsert_vocabulary(entry.user_term, entry.neo4j_name, entry.neo4j_label, confirmed=True)
    return {"ok": True, "created": True}

@app.delete("/vocabulary")
def delete_vocabulary(user_term: str):
    mappings = _load_vocabulary()
    new_mappings = [m for m in mappings if m["user_term"].lower() != user_term.lower()]
    _save_vocabulary(new_mappings)
    return {"ok": True, "deleted": len(mappings) - len(new_mappings)}

# ─────────────────────────────────────────────────────────────────────────────
#  Route — batch property write (chat checkbox-card "Apply selected" action)
#  The agent only ever PROPOSES a batch_update (see system prompt); it never
#  writes bulk property changes itself. The frontend renders one checkbox per
#  proposed edge, and this endpoint is called with just the subset the user
#  left checked. One parameterized query, real Neo4j param binding (unlike the
#  Postgres helper, run_cypher's session.run() genuinely uses $params), and the
#  same type-safe RelationID (string-or-list) match used everywhere else so
#  merged relations are matched correctly.
# ─────────────────────────────────────────────────────────────────────────────

_BATCH_WRITABLE_PROPERTIES = frozenset({"Effect", "Mechanism", "Ontology", "Relationship"})
_REL_TYPE_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')

# Shared WHERE fragment: safely resolves RelationID (integer or list-of-integers)
# to a list of integers, then checks membership.
_RELID_MATCH_CYPHER = """
        WITH r, u,
             CASE WHEN apoc.meta.cypher.type(r.RelationID) CONTAINS 'LIST'
                  THEN [x IN r.RelationID | toString(toInteger(x))]
                  ELSE [toString(toInteger(r.RelationID))]
             END AS relIdList
        WHERE u.relationId IN relIdList
"""

@app.post("/batch-write")
def batch_write(req: BatchWriteRequest):
    prop = req.property.strip()
    if prop not in _BATCH_WRITABLE_PROPERTIES:
        raise HTTPException(400, f"Property '{prop}' is not writable via batch-write "
                                  f"(allowed: {', '.join(sorted(_BATCH_WRITABLE_PROPERTIES))})")
    clean = [{"relationId": str(u.relationId), "value": u.value, "relationType": (u.relationType or "").strip()}
              for u in req.updates if u.value is not None and str(u.value).strip() != ""]
    if not clean:
        return {"ok": True, "updatedCount": 0}

    # Group by relation type so each query can MATCH ()-[r:Type]->() instead of
    # scanning every relationship in the database — with only a handful of
    # updates per batch, an untyped scan was the dominant cost on large graphs.
    # Updates with no (or an unsafe) relationType fall back to one untyped group.
    groups: Dict[str, List[Dict[str, str]]] = {}
    for u in clean:
        key = u["relationType"] if _REL_TYPE_RE.match(u["relationType"] or "") else ""
        groups.setdefault(key, []).append({"relationId": u["relationId"], "value": u["value"]})

    # prop is validated against a fixed allow-list above, so this f-string
    # interpolation of the property name (not the values) is safe.
    total_updated = 0
    try:
        for rel_type, group_updates in groups.items():
            match_clause = f"MATCH ()-[r:`{rel_type}`]->()" if rel_type else "MATCH ()-[r]->()"
            cypher = f"""
                UNWIND $updates AS u
                {match_clause}
                WHERE r.RelationID IS NOT NULL
                {_RELID_MATCH_CYPHER}
                SET r.{prop} = u.value,
                    r.updatedAt = timestamp(),
                    r.updatedBy = $username
                RETURN count(r) AS updatedCount
            """
            # Prefer the trusted x-ge-username context (set by server.js's proxy)
            # over the client-supplied body field, which is kept only as a fallback.
            updated_by = _current_username.get() or req.username or "agent"
            rows = run_cypher(cypher, {"updates": group_updates, "username": updated_by})
            total_updated += rows[0]["updatedCount"] if rows else 0
        # Log a deterministic, trusted boolean derived from the existing
        # allow-list check (line ~3527) instead of the value itself — prop is
        # already guaranteed to be one of a fixed 4-string set by this point,
        # but logging it directly (even sanitized via _log_safe) still counts
        # as "user-controlled data reaching a log call" from CodeQL's
        # perspective, since the check happens earlier in a separate
        # statement, not right here. A boolean carries no injectable content
        # at all and needs no sanitization to be safe. Same treatment applied
        # to `groups.keys()`, which are relation-type strings sourced from
        # user-supplied update requests, not from a fixed set the way `prop`
        # is — kept as a count instead of the actual values.
        log.info("batch_write: propertyAllowed=%s requested=%d matched=%s groupCount=%d",
                  prop in _BATCH_WRITABLE_PROPERTIES, len(clean), total_updated,
                  len(groups))
        return {"ok": True, "updatedCount": total_updated, "requestedCount": len(clean)}
    except Exception as exc:
        log.warning("batch_write failed: %s", exc)
        raise HTTPException(500, f"Batch write failed: {_safe_exc_str(exc)}")

# ─────────────────────────────────────────────────────────────────────────────
#  Routes — Cypher examples (cypher_examples.json)
#  Exposes the file that seeds the "## Cypher Query Examples" system-prompt
#  section, so users can see and grow it from the app instead of hand-editing
#  a file on disk. Saved as a full replace (the frontend edits a local copy of
#  the list and PUTs it back whole) — simplest correct semantics for a small,
#  single-user-curated list with no need for per-row concurrency control.
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/examples")
def list_examples():
    return {"examples": _load_examples()}

@app.put("/examples")
def save_examples(payload: ExamplesPayload):
    cleaned = [e.dict() for e in payload.examples if e.cypher.strip()]
    _save_examples(cleaned)
    log.info("Cypher examples updated: %d example(s) saved", len(cleaned))
    return {"ok": True, "count": len(cleaned)}

if __name__ == "__main__":
    port = int(os.environ.get("AGENT_PORT", 3001))
    log.info("Graph Explorer Agent Service starting on port %d", port)

    # Kill any stale process holding the port before binding.
    # This avoids the "address already in use" error when restarting under
    # a debugger or after an unclean shutdown, since the previous process
    # may still be running (e.g. auto-restarted by server.js).
    import subprocess, sys as _sys
    # No shell is used: the port is an int and commands are passed as argument lists.
    try:
        _pids = set()
        if _sys.platform == "win32":
            _out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True, timeout=30).stdout
            for _line in _out.splitlines():
                _cols = _line.split()
                if len(_cols) >= 5 and _cols[3] == "LISTENING" and _cols[1].endswith(f":{port}"):
                    _pids.add(_cols[4])
            for _pid in _pids:
                if _pid.isdigit() and int(_pid) != os.getpid():
                    subprocess.call(["taskkill", "/F", "/PID", _pid],
                                    stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        else:
            _out = subprocess.run(["lsof", "-ti", f"tcp:{port}"], capture_output=True, text=True, timeout=30).stdout
            for _pid in _out.split():
                if _pid.isdigit() and int(_pid) != os.getpid():
                    subprocess.call(["kill", "-9", _pid],
                                    stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        pass
    import time as _time; _time.sleep(0.5)  # brief pause after kill

    # 127.0.0.1 only — this service is an internal sidecar for server.js's own
    # reverse proxy (which always connects via 127.0.0.1; see server.js's
    # AGENT_PORT usage). It has no independent auth of its own beyond trusting
    # the x-ge-username header that ONLY server.js's proxy sets, so it must
    # never be reachable from outside localhost — binding to 0.0.0.0 would let
    # any other process/user on the host (or the network, depending on the
    # firewall) impersonate any Graph Explorer user and run arbitrary
    # Cypher/SQL with that user's stored database credentials.
    uvicorn.run(app, host="127.0.0.1", port=port)
