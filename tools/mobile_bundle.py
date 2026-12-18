#!/usr/bin/env python3
"""Unpack / repack the HTML template inside mobile.html (a Claude Design bundle).

  python3 tools/mobile_bundle.py unpack   # mobile.html -> tools/mobile-template.html
  python3 tools/mobile_bundle.py pack     # tools/mobile-template.html -> mobile.html

Only the __bundler/template block is touched; the manifest (React, fonts,
runtime) and the unpacker script are kept byte-for-byte.
"""
import json, re, sys, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
BUNDLE = ROOT / 'mobile.html'
TEMPLATE = ROOT / 'tools' / 'mobile-template.html'
RX = re.compile(r'(<script type="__bundler/template">)(.*?)(</script>)', re.S)

def read():
    s = BUNDLE.read_text(encoding='utf-8')
    m = RX.search(s)
    if not m: sys.exit('template block not found in mobile.html')
    return s, m

def unpack():
    _, m = read()
    TEMPLATE.write_text(json.loads(m.group(2)), encoding='utf-8')
    print(f'wrote {TEMPLATE.relative_to(ROOT)}')

def pack():
    s, m = read()
    tpl = TEMPLATE.read_text(encoding='utf-8')
    # Escape every "</" so nothing inside can close the <script> block.
    enc = json.dumps(tpl, ensure_ascii=False).replace('</', '<\\u002F')
    assert json.loads(enc) == tpl
    out = s[:m.start(2)] + '\n' + enc + '\n  ' + s[m.end(2):]
    BUNDLE.write_text(out, encoding='utf-8')
    print(f'packed into {BUNDLE.relative_to(ROOT)}')

if __name__ == '__main__':
    {'unpack': unpack, 'pack': pack}.get(sys.argv[1] if len(sys.argv) > 1 else '', lambda: sys.exit(__doc__))()
