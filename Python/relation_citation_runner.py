"""
Database -> Relation citation enrichment. Started by the App (server.js, /api/relation-citation/start) as:

  python relation_citation_runner.py <job.json>

job.json (written by the App, deleted here as soon as it has been read since it contains database credentials):
  { "APIconfig": { ... current user's Neo4j/Postgres settings ... }, "relTypes": ["Binding", "Regulation", ...] }

For every relation type calls neo4j_nx.relation_citation_enrichment(), which writes the Neo4j relationship property
CitationEnrichement = 2 * RelationReferenceCount / (Node1CitationDensity + Node2CitationDensity) to every relation.
Relations that already have the property are skipped unless job.json has "refreshAll": true. The node densities come from Database -> Node citation count. Everything printed here is streamed into the run's messages.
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


def run(APIconfig: dict, rel_types: list, refresh_all: bool = False):
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.PSnx2Neo4j import neo4j_nx

    neo4j = neo4j_nx(APIconfig)
    report = []
    total_start = time.time()
    for i, rel_type in enumerate(rel_types, 1):
        start = time.time()
        print(f'[{i}/{len(rel_types)}] {rel_type}: citation enrichment of {rel_type} relations...', flush=True)
        updated, no_density, zero_sum = neo4j.relation_citation_enrichment(rel_type, skip_existing=not refresh_all)
        minutes = (time.time() - start) / 60
        report.append((rel_type, updated, no_density, zero_sum, minutes))
        print(f'\033[94m{rel_type}: {updated} relations updated in {minutes:.1f} min\033[0m', flush=True)

    print('\n\033[92mRelation citation enrichment report\033[0m', flush=True)
    for rel_type, updated, no_density, zero_sum, minutes in report:
        skipped = f', skipped: {no_density} without node citation density, {zero_sum} with zero density' if (no_density or zero_sum) else ''
        print(f'  {rel_type}: {updated} relations updated in {minutes:.1f} min{skipped}', flush=True)
    print(f'\033[94mTotal: {sum(r[1] for r in report)} relation updates in {(time.time() - total_start) / 60:.1f} min\033[0m', flush=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except AttributeError:
            pass
    if len(sys.argv) != 2:
        print('Usage: python relation_citation_runner.py <job.json>')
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
        run(job['APIconfig'], list(job['relTypes']), bool(job.get('refreshAll', False)))
        return 0
    except BaseException:
        traceback.print_exc(file=sys.stdout)
        print('Relation citation enrichment FAILED - see the traceback above.', flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
