"""
Database -> Node citation count. Started by the App (server.js, /api/node-citation/start) as:

  python node_citation_runner.py <job.json>

job.json (written by the App, deleted here as soon as it has been read since it contains database credentials):
  { "APIconfig": { ... current user's Neo4j/Postgres settings ... }, "relTypes": ["Binding", "Regulation", ...] }

For every relation type: collects the NodeIDs of the nodes that have at least one relation of that type and passes
them to neo4j_nx.node_citation_count(). Nodes that already have "Citation density (<type>)" are skipped unless job.json has "refreshAll": true. Everything printed here is streamed into the run's messages. The last lines are
a report: nodes updated and minutes per relation type.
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
    from ResnetGraph.ElsevierAPI.api.EmbioPSG_API.cypher import Cypher

    neo4j = neo4j_nx(APIconfig)
    report = []
    total_start = time.time()
    for i, rel_type in enumerate(rel_types, 1):
        start = time.time()
        print(f'[{i}/{len(rel_types)}] {rel_type}: looking for nodes with {rel_type} relations...', flush=True)
        cypher = f'MATCH (n)-[r:{Cypher.ident(rel_type)}]-() WHERE n.NodeID IS NOT NULL RETURN DISTINCT n.NodeID AS id'
        records, _ = neo4j.run_cypher(cypher, {'request_name': f'{rel_type}_nodeids'})
        node_ids = [r['id'] for r in records]
        print(f'{rel_type}: {len(node_ids)} nodes have {rel_type} relations', flush=True)
        updated = neo4j.node_citation_count(node_ids, rel_type, skip_existing=not refresh_all) if node_ids else 0
        minutes = (time.time() - start) / 60
        report.append((rel_type, updated, minutes))
        print(f'\033[94m{rel_type}: {updated} nodes updated in {minutes:.1f} min\033[0m', flush=True)

    print('\n\033[92mNode citation count report\033[0m', flush=True)
    for rel_type, updated, minutes in report:
        print(f'  {rel_type}: {updated} nodes updated in {minutes:.1f} min', flush=True)
    print(f'\033[94mTotal: {sum(r[1] for r in report)} node updates in {(time.time() - total_start) / 60:.1f} min\033[0m', flush=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except AttributeError:
            pass
    if len(sys.argv) != 2:
        print('Usage: python node_citation_runner.py <job.json>')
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
        print('Node citation count FAILED - see the traceback above.', flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
