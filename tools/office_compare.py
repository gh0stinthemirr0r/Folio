"""Folio's PDF of an Office file beside real Office's: pages, words, and a picture to look at.

Usage: office_compare.py <folder of files> <output folder> [--render]

Needs Microsoft Office, and pdfminer.six, pikepdf and Pillow where Python can find them (FOLIO_PYDEPS adds a
folder). With --render, Ghostscript draws both, so that neither is judged by its own renderer, and each file
gets a picture with Office on the left of each pair. Only use this on files you made or trust, since Office
opens them, though with macros off.
"""
import os
import re
import subprocess
import sys
from collections import Counter

if os.environ.get("FOLIO_PYDEPS"):
    sys.path.insert(0, os.environ["FOLIO_PYDEPS"])
sys.stdout.reconfigure(encoding="utf8", errors="replace")

from pdfminer.high_level import extract_text  # noqa: E402
import pikepdf  # noqa: E402
from PIL import Image  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def folio_pdf(source: str, target: str) -> None:
    r = subprocess.run(["node", os.path.join(ROOT, "packages/cli/dist/folio.mjs"), "create", "from-file", "--file", source, "--file-name", os.path.basename(source), "-o", target], capture_output=True, text=True, encoding="utf8", errors="replace", timeout=600)
    if r.returncode:
        print("Folio failed on", os.path.basename(source), (r.stderr or r.stdout)[-300:])


def office_pdf(source: str, folder: str) -> None:
    r = subprocess.run([sys.executable, os.path.join(ROOT, "tools/office_open.py"), source, "--pdf", folder], capture_output=True, text=True, encoding="utf8", errors="replace", timeout=600)
    if '"opened": false' in r.stdout:
        print("Office failed on", os.path.basename(source), r.stdout[:300])


def words(path: str) -> Counter:
    return Counter(re.findall(r"[\w$%.,-]+", extract_text(path).lower()))


def placed_words(path: str) -> list:
    """Each word with its page and where its first letter sits, in points from the page's bottom left."""
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LTChar, LTTextContainer, LTTextLine
    out = []
    for page_no, page in enumerate(extract_pages(path)):
        def walk(node):
            for child in node:
                if isinstance(child, LTTextLine):
                    word, start = "", None
                    for ch in child:
                        if isinstance(ch, LTChar) and ch.get_text().strip():
                            if start is None:
                                start = (ch.x0, ch.y0)
                            word += ch.get_text()
                        else:
                            if word:
                                out.append((page_no, word.lower(), start))
                            word, start = "", None
                    if word:
                        out.append((page_no, word.lower(), start))
                elif isinstance(child, LTTextContainer) or hasattr(child, "__iter__"):
                    try:
                        walk(child)
                    except TypeError:
                        pass
        walk(page)
    return out


def positions(a: str, b: str) -> dict:
    """For each word in Office's file, how far the same word nearest it on the same page in Folio's lies."""
    wa, wb = placed_words(a), placed_words(b)
    where = {}
    for p, w, at in wb:
        where.setdefault((p, w), []).append(at)
    d = []
    for p, w, at in wa:
        near = where.get((p, w))
        if not near:
            continue
        d.append(min(max(abs(at[0] - x), abs(at[1] - y)) for x, y in near))
    if not d:
        return {"matched": 0}
    d.sort()
    return {"matched": len(d), "of": len(wa), "median": round(d[len(d) // 2], 2), "within1pt": round(sum(1 for x in d if x <= 1) / len(d) * 100, 1), "within3pt": round(sum(1 for x in d if x <= 3) / len(d) * 100, 1)}


def side_by_side(a: str, b: str, out: str, gs: str, dpi: int = 40, limit: int = 8) -> None:
    def pages(path: str, tag: str) -> list:
        base = out[:-4] + tag
        subprocess.run([gs, "-q", "-dNOPAUSE", "-dBATCH", "-sDEVICE=png16m", f"-r{dpi}", f"-dLastPage={limit}", "-dTextAlphaBits=4", "-dGraphicsAlphaBits=4", f"-sOutputFile={base}-%03d.png", path], capture_output=True, timeout=300)
        folder = os.path.dirname(out)
        return sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.startswith(os.path.basename(base) + "-"))

    first, second = pages(a, "-o"), pages(b, "-f")
    count = max(len(first), len(second))
    if not count:
        return
    pairs = [(Image.open(x).convert("RGB") if x else None, Image.open(y).convert("RGB") if y else None) for x, y in zip(first + [None] * (count - len(first)), second + [None] * (count - len(second)))]
    w = max(i.width for p in pairs for i in p if i)
    h = max(i.height for p in pairs for i in p if i)
    across = 3 if h > w else 2
    sheet = Image.new("RGB", (across * (2 * w + 16), ((count + across - 1) // across) * (h + 8)), (120, 120, 120))
    for i, (x, y) in enumerate(pairs):
        ox, oy = (i % across) * (2 * w + 16), (i // across) * (h + 8)
        if x:
            sheet.paste(x, (ox, oy))
        if y:
            sheet.paste(y, (ox + w + 4, oy))
    sheet.save(out)
    for f in first + second:
        os.remove(f)


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) < 2:
        print(__doc__)
        return 2
    source, out = args[0], args[1]
    render = "--render" in sys.argv
    gs = os.environ.get("FOLIO_GS", "gswin64c" if sys.platform == "win32" else "gs")
    office_dir, folio_dir, picture_dir = [os.path.join(out, n) for n in ("office", "folio", "compare")]
    for d in (office_dir, folio_dir, picture_dir):
        os.makedirs(d, exist_ok=True)
    pages_same = total = 0
    for name in sorted(os.listdir(source)):
        if not re.search(r"\.(docx|dotx|xlsx|xltx|pptx|potx)$", name, re.I):
            continue
        stem = os.path.splitext(name)[0]
        path = os.path.join(source, name)
        a, b = os.path.join(office_dir, stem + ".pdf"), os.path.join(folio_dir, stem + ".pdf")
        if not os.path.exists(a):
            office_pdf(path, office_dir)
        folio_pdf(path, b)
        if not (os.path.exists(a) and os.path.exists(b)):
            continue
        pa, pb = len(pikepdf.open(a).pages), len(pikepdf.open(b).pages)
        ca, cb = words(a), words(b)
        shared = sum((ca & cb).values())
        total += 1
        pages_same += pa == pb
        line = f"{stem}: pages Office {pa}, Folio {pb}; words Office {sum(ca.values())}, Folio {sum(cb.values())}; shared {shared / max(1, sum(ca.values())):.1%}"
        if "--positions" in sys.argv:
            pos = positions(a, b)
            line += f"; placed {pos}"
        print(line)
        if render:
            side_by_side(a, b, os.path.join(picture_dir, stem + ".png"), gs)
    print(f"{pages_same} of {total} files came out at the same number of pages")
    return 0


if __name__ == "__main__":
    sys.exit(main())
