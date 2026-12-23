"""Write guard for Cypher that an AI agent produced.

An AI agent must never run a statement that changes the database without the user's approval. The agent's own executors call
is_write_cypher() and refuse such a statement; the user reviews it in the Cypher editor and runs it themselves (the Run button is the approval).

The check is textual and deliberately conservative: it looks at the statement with its string literals, comments and `quoted identifiers` removed,
and treats any clause or procedure that can change data, the schema or the server as a write. A statement it cannot tell is read-only is refused
(false alarms cost the user one click; a missed write costs data).
"""
import re

_WRITE_CLAUSE = re.compile(
    r"(?<![\w.$])(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|FOREACH|LOAD\s+CSV|START\s+DATABASE|STOP\s+DATABASE|GRANT|DENY|REVOKE|RENAME|ALTER|TERMINATE|ENABLE|DENY)(?![\w$])"
    r"|IN\s+(?:\d+\s+)?(?:CONCURRENT\s+)?TRANSACTIONS", re.I)
# procedures that write, run other statements, or administer the server; plain reads (db.labels, apoc.meta.*, apoc.text.*, apoc.coll.*, ...) are allowed
_WRITE_PROC = re.compile(
    r"\bCALL\b[^;{]*?\b(apoc\s*\.\s*(?:create|merge|refactor|periodic|cypher|do|when|trigger|export|import|load|schema|nodes\s*\.\s*(?:delete|collapse)|lock|systemdb|"
    r"atomic|index|log|static|util\s*\.\s*sleep|custom|ttl|bolt|mongodb|couchbase|es|jdbc|neighbors\s*\.\s*(?:tohop|byhop))|dbms\s*\.|db\s*\.\s*(?:create|drop|index|constraint|clearquerycaches|resamplein)|gds\s*\.[\w.]*(?:write|mutate|drop|delete|create)|"
    r"internal\s*\.|n10s\s*\.)", re.I)


def _strip(q: str) -> str:
    """the statement without comments, string literals and `quoted identifiers`"""
    q = re.sub(r"/\*.*?\*/", " ", q, flags=re.S)
    q = re.sub(r"//[^\n]*", " ", q)
    q = re.sub(r"--[^\n]*", " ", q)
    q = re.sub(r"'(?:[^'\\]|\\.)*'", "''", q)
    q = re.sub(r'"(?:[^"\\]|\\.)*"', '""', q)
    q = re.sub(r"`[^`]*`", "``", q)
    return q


def is_write_cypher(cypher: str) -> bool:
    """True when the statement may change data, schema or the server (or cannot be told to be read-only)"""
    if not isinstance(cypher, str):
        return True
    q = _strip(cypher)
    return bool(_WRITE_CLAUSE.search(q) or _WRITE_PROC.search(q))


WRITE_REFUSED_FOR_MODEL = (
    "NOT EXECUTED: this statement changes the database (it contains a write clause such as CREATE, MERGE, SET, DELETE or REMOVE, or a write procedure). "
    "An AI agent is never allowed to run a write statement; only the user may run it. Do NOT try to run it again, in this form or rewritten. "
    "Show the user the complete statement in a ```cypher code block (the chat lets them load it into the Cypher editor with one click), say in plain words what it would change, "
    "and tell them to review it and run it themselves with the Run button. You may offer a read-only MATCH ... RETURN count(...) query that shows how many items it would affect."
)
