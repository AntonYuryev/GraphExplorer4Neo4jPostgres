"""
Stores a big ranking sheet so the results viewer can read any page (and any sorted order) without loading the whole sheet.

  sheets/<name>.pages/rows.jsonl    one row per line (compact JSON), the WEIGHTS row excluded
  sheets/<name>.pages/offsets.bin   float64 little-endian: byte offset of every row, plus the end of the file
  sheets/<name>.pages/index.json    {"columns": [...], "total": N, "pageSize": 1000, "pages": P, "pinned": [rows], "format": 2}

The "WEIGHTS:" row is not a data row: it goes to "pinned" (the viewer shows it above every page, like a header).
Usage:  python ranking_paginate.py <result_dir> <sheet name>
        converts sheets/<name>.json (older runs) or the 0001.json ... pages written by an earlier version of this file
"""
import glob
import json
import os
import struct
import sys

PAGE_SIZE = 1000
PAGE_THRESHOLD = 5000       # sheets with more rows than this are paged (smaller ones are sent whole)


def is_weights_row(row) -> bool:
    return any(isinstance(v, str) and v.strip() == 'WEIGHTS:' for v in row)


def write_pages(sheets_dir: str, name: str, columns: list, rows: list) -> None:
    pdir = os.path.join(sheets_dir, name + '.pages')
    os.makedirs(pdir, exist_ok=True)
    pinned = [r for r in rows if is_weights_row(r)]
    data = [r for r in rows if not is_weights_row(r)]
    offsets = []
    pos = 0
    with open(os.path.join(pdir, 'rows.jsonl'), 'wb') as f:
        for r in data:
            line = json.dumps(r, ensure_ascii=False, default=str, separators=(',', ':')).replace('\u2028', '\\u2028').replace('\u2029', '\\u2029').encode('utf-8') + b'\n'
            offsets.append(pos)
            f.write(line)
            pos += len(line)
    offsets.append(pos)
    with open(os.path.join(pdir, 'offsets.bin'), 'wb') as f:
        f.write(struct.pack('<%dd' % len(offsets), *offsets))
    pages = max(1, (len(data) + PAGE_SIZE - 1) // PAGE_SIZE)
    for old in glob.glob(os.path.join(pdir, '[0-9][0-9][0-9][0-9].json')):   # pages of the earlier format
        os.remove(old)
    with open(os.path.join(pdir, 'index.json'), 'w', encoding='utf-8') as f:     # written last: its presence = complete
        json.dump({'columns': columns, 'total': len(data), 'pageSize': PAGE_SIZE, 'pages': pages, 'pinned': pinned, 'format': 2},
                  f, ensure_ascii=False, default=str, separators=(',', ':'))


def paginate_file(result_dir: str, name: str) -> None:
    sheets_dir = os.path.join(result_dir, 'sheets')
    name = os.path.basename(name)
    jfile = os.path.join(sheets_dir, name + '.json')
    pdir = os.path.join(sheets_dir, name + '.pages')
    if os.path.exists(jfile):
        with open(jfile, 'r', encoding='utf-8') as f:
            sheet = json.load(f)
        write_pages(sheets_dir, name, sheet['columns'], sheet['rows'])
        return
    with open(os.path.join(pdir, 'index.json'), 'r', encoding='utf-8') as f:     # format 1: pages 0001.json ...
        idx = json.load(f)
    rows = list(idx.get('pinned') or [])
    for pf in sorted(glob.glob(os.path.join(pdir, '[0-9][0-9][0-9][0-9].json'))):
        with open(pf, 'r', encoding='utf-8') as f:
            rows.extend(json.load(f)['rows'])
    write_pages(sheets_dir, name, idx['columns'], rows)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    paginate_file(sys.argv[1], sys.argv[2])
