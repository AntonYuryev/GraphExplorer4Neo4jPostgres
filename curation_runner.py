"""
Database -> Curate, first row ("Update RelationNumberOfReferences and RelationNumberOfSentences from Postgres"): refreshes RelationNumberOfSentences / RelationNumberOfReferences of the Neo4j
relations from Postgres (neo4j_nx.update_refcount). Started by the App (server.js, _curateStepUpdateRefcount) as:

  python curation_runner.py <job.json>

job.json (written by the App, deleted here as soon as it has been read since it
contains database credentials):
  {
    "APIconfig": { ... built by the App from the current user's Neo4j/Postgres settings ... },
    "only_greater": true      (optional, default true)
  }

Every line printed here is streamed by the App into the Curate run's messages, which it also writes to
logs/curation_logs, so this runner has no log file of its own.
"""
import json
import logging
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)   # makes the `ResnetGraph...` package importable


def update_refcount(APIconfig: dict, only_greater: bool = True, update_props: bool = False):
    """APIconfig: connection settings built by the App from the current user's Neo4j/Postgres settings.
    only_greater: True (Database -> Curate) updates only the relations whose sentence count in Postgres exceeds
    RelationNumberOfSentences in Neo4j; False (Database -> Refresh Reference count) updates every relation whose count differs."""
    # imported here (not at module level) so a missing/broken dependency is raised
    # inside main()'s try block and lands in the run's messages
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.PSnx2Neo4j import neo4j_nx
    from ResnetGraph.ElsevierAPI.utils.utils import execution_time

    start = time.time()
    neo4j = neo4j_nx(APIconfig)
    print(f"update_refcount(only_greater={only_greater}, update_props={update_props})", flush=True)
    neo4j.update_refcount(only_greater=only_greater, update_props=update_props)
    print(f"\033[94mTotal execution time: {execution_time(start)}\033[0m", flush=True)


def bibliometric_credibility(APIconfig: dict):
    """Database -> Update relations, "Bibliometric credibility": scopus_data.relation_score -> relation property in Neo4j"""
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.PSnx2Neo4j import neo4j_nx
    from ResnetGraph.ElsevierAPI.utils.utils import execution_time

    start = time.time()
    neo4j = neo4j_nx(APIconfig)
    print("update_bibliometric_credibility()", flush=True)
    neo4j.update_bibliometric_credibility()
    print(f"\033[94mTotal execution time: {execution_time(start)}\033[0m", flush=True)


class _HidePropertyMissing(logging.Filter):
    """The neo4j driver logs a warning for every query that names a property no relation has yet (for example the first run of
    "Bibliometric credibility" reads the property it is about to create). It is expected and only clutters the run's messages;
    other notifications from the server are still shown."""
    def filter(self, record: logging.LogRecord) -> bool:
        return 'property key does not exist' not in record.getMessage()


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except AttributeError:
            pass

    if len(sys.argv) != 2:
        print('Usage: python curation_runner.py <job.json>')
        return 2

    job_path = sys.argv[1]
    with open(job_path, 'r', encoding='utf-8') as f:
        job = json.load(f)
    try:
        os.remove(job_path)          # credentials: don't leave the file behind
    except OSError:
        pass

    logging.getLogger('neo4j.notifications').addFilter(_HidePropertyMissing())
    sys.stderr = sys.stdout          # library warnings/tracebacks also reach the run's messages
    try:
        if job.get('operation') == 'bibliometric':
            bibliometric_credibility(job['APIconfig'])
            return 0
        update_refcount(job['APIconfig'], only_greater=bool(job.get('only_greater', True)), update_props=bool(job.get('update_props', False)))
        return 0
    except BaseException:
        traceback.print_exc(file=sys.stdout)
        print('update_refcount FAILED — see the traceback above.', flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
