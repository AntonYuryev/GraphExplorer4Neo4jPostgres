"""
Database -> Relation confidence. Started by the App (server.js, /api/relation-confidence/start) as:

  python relation_confidence_runner.py <job.json>

job.json (written by the App, deleted here as soon as it has been read since it contains database credentials):
  { "APIconfig": { ... current user's Neo4j/Postgres settings ... }, "relTypes": ["Binding", "Regulation", ...] }

For every relation type calls neo4j_nx.relation_confidence(): the distribution of the Neo4j relationship property
CitationEnrichement over all relations of the type (written by Database -> Relation Citation enrichment) gives every relation
its empirical p-value (the share of the relations of the type with a lower score; relations tied at the bottom get 0); 100 * p-value, rounded to 2 digits, is written to the relation as "Assertion confidence"
(the higher the Citation enrichment, the higher the confidence). Everything printed here is streamed into the run's messages.
The last lines are a report: relations updated and minutes per relation type.
"""
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def run(APIconfig: dict, rel_types: list):
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.PSnx2Neo4j import neo4j_nx

    neo4j = neo4j_nx(APIconfig, connect_postgres=False)   # reads and writes Neo4j only
    report = []
    total_start = time.time()
    for i, rel_type in enumerate(rel_types, 1):
        start = time.time()
        print(f'[{i}/{len(rel_types)}] {rel_type}: confidence of {rel_type} relations...', flush=True)
        updated, without_score = neo4j.relation_confidence(rel_type)
        minutes = (time.time() - start) / 60
        report.append((rel_type, updated, without_score, minutes))
        print(f'\033[94m{rel_type}: {updated} relations updated in {minutes:.1f} min\033[0m', flush=True)

    print('\n\033[92mRelation confidence report\033[0m', flush=True)
    for rel_type, updated, without_score, minutes in report:
        skipped = f', {without_score} without Citation enrichment (no confidence)' if without_score else ''
        print(f'  {rel_type}: {updated} relations updated in {minutes:.1f} min{skipped}', flush=True)
    print(f'\033[94mTotal: {sum(r[1] for r in report)} relation updates in {(time.time() - total_start) / 60:.1f} min\033[0m', flush=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except AttributeError:
            pass
    if len(sys.argv) != 2:
        print('Usage: python relation_confidence_runner.py <job.json>')
        return 2
    job_path = sys.argv[1]
    with open(job_path, 'r', encoding='utf-8') as f:
        job = json.load(f)
    try:
        os.remove(job_path)          # credentials: don't leave the file behind
    except OSError:
        pass
    sys.stderr = sys.stdout
    try:
        run(job['APIconfig'], list(job['relTypes']))
        return 0
    except BaseException:
        traceback.print_exc(file=sys.stdout)
        print('Relation confidence FAILED - see the traceback above.', flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
