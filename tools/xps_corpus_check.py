"""Converts a folder of PDFs to XPS with Folio's command line, then has Windows' own WPF open every page of each, and
counts what it could not open. A file Folio refuses to read is counted apart. Windows only.

Usage: python -I tools/xps_corpus_check.py <pdf folder> <folio cli> <work folder> [how many]
"""
import json, os, subprocess, sys

folder, cli, work = sys.argv[1:4]
limit = int(sys.argv[4]) if len(sys.argv) > 4 else 100
os.makedirs(work, exist_ok=True)
names = sorted(n for n in os.listdir(folder) if n.lower().endswith('.pdf'))[:limit]
results = {'files': 0, 'converted': 0, 'refusedByFolio': 0, 'wpfOpenedAllPages': 0, 'wpfFailed': [], 'timeouts': []}
ps = os.path.join(work, 'open.ps1')
with open(ps, 'w', encoding='utf-8') as f:
    f.write("""param([string]$Path)
Add-Type -AssemblyName ReachFramework, PresentationCore, PresentationFramework, WindowsBase
$d = New-Object System.Windows.Xps.Packaging.XpsDocument($Path, [System.IO.FileAccess]::Read)
try { $p = $d.GetFixedDocumentSequence().DocumentPaginator; $n = $p.PageCount; for ($i = 0; $i -lt $n; $i++) { [void]$p.GetPage($i) }; Write-Output "ok $n" } finally { $d.Close() }
""")
for name in names:
    results['files'] += 1
    src = os.path.join(folder, name)
    out = os.path.join(work, name[:-4] + '.xps')
    try:
        r = subprocess.run(['node', cli, 'export', 'xps', src, '-o', out], capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        results['timeouts'].append(name)
        continue
    if r.returncode != 0 or not os.path.exists(out):
        results['refusedByFolio'] += 1
        continue
    results['converted'] += 1
    try:
        w = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Path', os.path.abspath(out)], capture_output=True, text=True, timeout=180)
        if w.returncode == 0 and w.stdout.strip().startswith('ok'):
            results['wpfOpenedAllPages'] += 1
        else:
            results['wpfFailed'].append({'file': name, 'error': (w.stderr or w.stdout).strip().splitlines()[0][:200] if (w.stderr or w.stdout).strip() else 'no output'})
    except subprocess.TimeoutExpired:
        results['wpfFailed'].append({'file': name, 'error': 'WPF timed out'})
    try:
        os.remove(out)
    except OSError:
        pass
print(json.dumps(results, indent=1))
