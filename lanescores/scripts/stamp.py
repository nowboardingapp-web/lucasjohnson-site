#!/usr/bin/env python3
"""Stamp a new release version into public/index.html and public/version.json.
Tablets compare the two and reload themselves when they're idle. Run before every commit."""
import re, json, time, pathlib
root = pathlib.Path(__file__).resolve().parent.parent / 'public'
v = time.strftime('%Y%m%d-%H%M%S')
p = root / 'index.html'
s = p.read_text()
s, n = re.subn(r"const APP_VER = '[^']*';", f"const APP_VER = '{v}';", s)
assert n == 1, 'APP_VER line not found'
p.write_text(s)
(root / 'version.json').write_text(json.dumps({'v': v}) + '\n')
print('stamped', v)
