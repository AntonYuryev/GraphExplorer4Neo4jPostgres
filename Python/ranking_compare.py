"""
Compares the results of two ranking runs (the result.json files written by ranking_runner.py), e.g. the sequential run
(max_workers=1) and the multithreaded run. Acceptance criterion: identical results.

  python ranking_compare.py <result_a.json or its folder> <result_b.json or its folder> [--strict]

"identical" = the same sheets with the same columns and the same rows. Rows are matched as a SET of rows, so the order of
the rows does not matter, unless --strict. A cell that is a list written as text ("a, b, c" / "a;b;c") is compared as a set of its
items, because the order of the members of a Python set can differ between two processes (set PYTHONHASHSEED=0 in
both runs to make even that identical). Exit code 0 = identical, 1 = different.
"""
import json
import os
import re
import sys


def load(path: str) -> dict:
    if os.path.isdir(path):
        path = os.path.join(path, 'result.json')
    with open(path, encoding='utf-8') as f:
        return json.load(f)['sheets']


def norm_cell(v, loose: bool):
    if not loose or not isinstance(v, str):
        return v
    if ';' in v or ', ' in v:
        return tuple(sorted(x.strip() for x in re.split(r';|, ', v) if x.strip()))
    return v


def rows_of(sheet: dict, loose: bool):
    return [tuple(norm_cell(v, loose) for v in row) for row in sheet['rows']]


def compare(a: dict, b: dict, strict=False) -> list:
    problems = []
    if list(a.keys()) != list(b.keys()):
        problems.append(f'sheets differ: {list(a.keys())} vs {list(b.keys())}')
    for name in a.keys() & b.keys():
        sa, sb = a[name], b[name]
        if sa['columns'] != sb['columns']:
            problems.append(f'[{name}] columns differ: {sa["columns"]} vs {sb["columns"]}')
            continue
        ra, rb = rows_of(sa, not strict), rows_of(sb, not strict)
        if len(ra) != len(rb):
            problems.append(f'[{name}] row count {len(ra)} vs {len(rb)}')
        if strict:
            diff = [i for i, (x, y) in enumerate(zip(ra, rb)) if x != y]
            if diff:
                problems.append(f'[{name}] {len(diff)} rows differ, first at row {diff[0]}')
        else:
            sa_set, sb_set = {repr(r) for r in ra}, {repr(r) for r in rb}
            only_a, only_b = sa_set - sb_set, sb_set - sa_set
            if only_a or only_b:
                problems.append(f'[{name}] {len(only_a)} rows only in A, {len(only_b)} rows only in B; e.g. A: {sorted(only_a)[:1]} B: {sorted(only_b)[:1]}')
    return problems


def main() -> int:
    args = [x for x in sys.argv[1:] if not x.startswith('--')]
    if len(args) != 2:
        print(__doc__)
        return 2
    a, b = load(args[0]), load(args[1])
    problems = compare(a, b, strict='--strict' in sys.argv)
    total = sum(len(s['rows']) for s in a.values())
    if problems:
        print('DIFFERENT:')
        for p in problems:
            print('  ' + p[:600])
        return 1
    print(f'IDENTICAL: {len(a)} sheets, {total} rows')
    return 0


if __name__ == '__main__':
    sys.exit(main())
