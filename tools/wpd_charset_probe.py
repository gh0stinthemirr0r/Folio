"""Asks LibreOffice's WordPerfect import what each WordPerfect character is: writes a WordPerfect 6 document holding
every character of each character set, one to a line with its set and number before it, has LibreOffice turn it into
plain text, and reads back which Unicode character each became. Folio's WordPerfect export writes characters by the
table this makes, so that what it writes reads back as it was meant.

Usage: python -I tools/wpd_charset_probe.py <soffice.exe> <work folder> [--json <out.json>]

Prints how many characters each set has, and with --json writes {"set.char": "text"} for every one that came back as
something.
"""
import json
import os
import struct
import subprocess
import sys

soffice, work = sys.argv[1], os.path.abspath(sys.argv[2])
out_json = sys.argv[sys.argv.index('--json') + 1] if '--json' in sys.argv else None
os.makedirs(work, exist_ok=True)

SOFT_SPACE, HARD_EOL = 0x80, 0xCC


def ascii_text(s):
    return bytes(SOFT_SPACE if c == ' ' else ord(c) for c in s)


body = bytearray()
for charset in range(1, 15):
    for char in range(0, 256):
        body += ascii_text(f'[{charset}.{char}]')
        body += bytes([0xF0, char, charset, 0xF0])
        body += ascii_text('|')
        body.append(HARD_EOL)

# The file header, an index header with no packets, then the text.
index_at = 16
doc_at = index_at + 14
header = b'\xffWPC' + struct.pack('<I', doc_at) + bytes([1, 10, 2, 1]) + struct.pack('<H', 0) + struct.pack('<H', index_at)
index = bytes([2, 0]) + struct.pack('<H', 1) + struct.pack('<I', doc_at + len(body)) + bytes(6)
path = os.path.join(work, 'charsets.wpd')
with open(path, 'wb') as f:
    f.write(header + index + body)

profile = 'file:///' + os.path.join(work, 'lo-profile').replace('\\', '/')
subprocess.run([soffice, f'-env:UserInstallation={profile}', '--headless', '--norestore', '--convert-to', 'txt:Text (encoded):UTF8', '--outdir', work, path], capture_output=True, timeout=600)
with open(os.path.join(work, 'charsets.txt'), encoding='utf-8-sig') as f:
    text = f.read()

table = {}
for line in text.splitlines():
    if not line.startswith('[') or ']' not in line or not line.endswith('|'):
        continue
    key, value = line[1:line.index(']')], line[line.index(']') + 1:-1]
    if value and value != '�':
        table[key] = value
counts = {}
for key in table:
    counts[key.split('.')[0]] = counts.get(key.split('.')[0], 0) + 1
print(json.dumps({'characters': len(table), 'bySet': counts}))
if out_json:
    with open(out_json, 'w', encoding='utf-8') as f:
        json.dump(table, f, ensure_ascii=False, indent=0, sort_keys=True)
