"""What other PDF readers make of a folder of PDFs. Usage: third_opinion.py <pydeps> <folder>

qpdf (through pikepdf) checks the file structure, pypdf reads pages and text, and pdfminer.six reads text its own way.
None of them shares code with Folio. Prints one JSON object per file, then a summary.
"""
import glob, json, os, sys, warnings

sys.path.insert(0, sys.argv[1])
warnings.filterwarnings("ignore")
import logging
logging.disable(logging.CRITICAL)
import pikepdf
from pdfminer.high_level import extract_text
from pypdf import PdfReader

summary = {"files": 0, "qpdf_errors": 0, "qpdf_warnings": 0, "pypdf_failed": 0, "pdfminer_failed": 0, "page_count_disagreements": 0}
for path in sorted(glob.glob(os.path.join(sys.argv[2], "*.pdf"))):
    row = {"file": os.path.basename(path)}
    summary["files"] += 1
    pages = None
    try:
        with pikepdf.open(path) as pdf:
            pages = len(pdf.pages)
            problems = pdf.check_pdf_syntax() if hasattr(pdf, "check_pdf_syntax") else pdf.check()
            row["qpdf_pages"] = pages
            row["qpdf_warnings"] = len(problems)
            summary["qpdf_warnings"] += 1 if problems else 0
            if problems:
                row["qpdf_first"] = str(problems[0])[:160]
    except Exception as e:
        row["qpdf_error"] = str(e)[:160]
        summary["qpdf_errors"] += 1
    try:
        r = PdfReader(path)
        row["pypdf_pages"] = len(r.pages)
        row["pypdf_chars"] = sum(len(p.extract_text() or "") for p in r.pages[:20])
        if pages is not None and len(r.pages) != pages:
            summary["page_count_disagreements"] += 1
    except Exception as e:
        row["pypdf_error"] = str(e)[:160]
        summary["pypdf_failed"] += 1
    try:
        row["pdfminer_chars"] = len(extract_text(path, maxpages=20))
    except Exception as e:
        row["pdfminer_error"] = str(e)[:160]
        summary["pdfminer_failed"] += 1
    print(json.dumps(row))
print(json.dumps({"summary": summary}))
