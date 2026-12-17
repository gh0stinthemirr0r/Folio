"""Independent structural validation with qpdf (via pikepdf). Usage: qpdf_check.py <pydeps> <dir-or-file>..."""
import os, sys
sys.path.insert(0, sys.argv[1])
import pikepdf

targets = []
for arg in sys.argv[2:]:
    if os.path.isdir(arg):
        for dp, _, fs in os.walk(arg):
            targets += [os.path.join(dp, f) for f in fs if f.lower().endswith(".pdf")]
    else:
        targets.append(arg)

bad = 0
for t in sorted(targets):
    try:
        with pikepdf.open(t) as pdf:
            problems = pdf.check_pdf_syntax() if hasattr(pdf, "check_pdf_syntax") else pdf.check()
            n = len(pdf.pages)
        real = [str(p) for p in problems]
        if real:
            bad += 1
            print(f"PROBLEMS {os.path.basename(t)} pages={n}: {real[:3]}")
    except Exception as e:
        bad += 1
        print(f"FAIL {os.path.basename(t)}: {e}")
print(f"checked {len(targets)} files, {bad} with problems")
sys.exit(1 if bad else 0)
