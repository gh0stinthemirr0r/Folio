"""Reads PDF/X files with pikepdf, which shares nothing with Folio, against the main rules of PDF/X-1a and PDF/X-3.

There is no reference validator for PDF/X at hand, so this is a second reading of the rules, not a verdict on conformance.
It follows what each page really draws, as a validator does, so what merely lies unused in a file does not count.
Usage: pdfx_check.py <pydeps> <file-or-folder>... [--x3]
Prints one line for each file that breaks a rule, and a count at the end.
"""
import os
import sys

args = [a for a in sys.argv[1:] if a != "--x3"]
x3 = "--x3" in sys.argv
sys.path.insert(0, args[0])
import pikepdf  # noqa: E402

RGB = {"/DeviceRGB", "/CalRGB", "/Lab", "/ICCBased"}
ABBREVIATED = {"/RGB": "/DeviceRGB", "/G": "/DeviceGray", "/CMYK": "/DeviceCMYK", "/I": "/Indexed"}
FILL = {"f", "F", "f*", "B", "B*", "b", "b*", "Tj", "TJ", "'", '"'}
STROKE = {"S", "s", "B", "B*", "b", "b*"}


def family_of(space):
    if isinstance(space, pikepdf.Name):
        return ABBREVIATED.get(str(space), str(space))
    if isinstance(space, pikepdf.Array) and len(space):
        return ABBREVIATED.get(str(space[0]), str(space[0]))
    return None


def not_for_press(space, res=None, depth=0):
    """The family of a color space that is not CMYK, gray or an ink, or None."""
    if isinstance(space, pikepdf.Name) and res is not None:
        named = res.get("/ColorSpace")
        if named is not None and str(space) in named:
            return not_for_press(named[str(space)], None, depth + 1)
    family = family_of(space)
    if family is None or depth > 4:
        return None
    if family == "/ICCBased":
        # A profile for inks or gray is still one the standard does not allow here.
        return family
    if family in RGB:
        return family
    if family in ("/Indexed", "/Pattern") and isinstance(space, pikepdf.Array) and len(space) > 1:
        return not_for_press(space[1], None, depth + 1)
    return None


class Check:
    def __init__(self, pdf):
        self.pdf = pdf
        self.broken = set()
        self.seen = set()

    def note(self, what):
        self.broken.add(what)

    def color(self, space, res, where):
        if x3:
            return
        family = not_for_press(space, res)
        if family:
            self.note(f"{where} in {family}")

    def font(self, f):
        if not isinstance(f, pikepdf.Dictionary) or "/Subtype" not in f or str(f.Subtype) == "/Type3":
            return
        target = f.DescendantFonts[0] if "/DescendantFonts" in f else f
        if not isinstance(target, pikepdf.Dictionary):
            return
        fd = target.get("/FontDescriptor")
        if fd is None or not any(k in fd for k in ("/FontFile", "/FontFile2", "/FontFile3")):
            self.note("font not embedded: " + str(f.get("/BaseFont")))

    def state(self, g):
        if not isinstance(g, pikepdf.Dictionary):
            return
        for key in ("/ca", "/CA"):
            if key in g and float(g[key]) != 1:
                self.note("transparency: " + key)
        if "/BM" in g and str(g.BM) not in ("/Normal", "/Compatible"):
            self.note("transparency: blend mode")
        if "/SMask" in g and str(g.SMask) != "/None":
            self.note("transparency: soft mask")

    def picture(self, x, res):
        if x.objgen != (0, 0):
            if x.objgen in self.seen:
                return
            self.seen.add(x.objgen)
        if "/OC" in x:
            self.note("layers: on a picture or form")
        if str(x.get("/Subtype")) == "/Image":
            if "/SMask" in x:
                self.note("transparency: picture with a soft mask")
            filters = x.get("/Filter")
            names = [str(n) for n in filters] if isinstance(filters, pikepdf.Array) else [str(filters)]
            if "/JPXDecode" in names:
                self.note("JPEG 2000")
            if "/LZWDecode" in names:
                self.note("LZW")
            if "/ColorSpace" in x:
                self.color(x.ColorSpace, res, "picture")
        elif str(x.get("/Subtype")) == "/Form":
            if "/Group" in x and str(x.Group.get("/S")) == "/Transparency":
                self.note("transparency: group on a form")
            self.draw(x, x.get("/Resources", res))

    def draw(self, owner, res):
        try:
            ops = pikepdf.parse_content_stream(owner)
        except Exception:
            return
        fill = stroke = None
        stack = []
        for ins in ops:
            name = str(ins.operator)
            operands = list(ins.operands) if hasattr(ins, "operands") else []
            if name == "q":
                stack.append((fill, stroke))
            elif name == "Q":
                if stack:
                    fill, stroke = stack.pop()
            elif name == "rg":
                fill = "/DeviceRGB"
            elif name == "RG":
                stroke = "/DeviceRGB"
            elif name in ("g", "k"):
                fill = None
            elif name in ("G", "K"):
                stroke = None
            elif name == "cs" and operands:
                fill = not_for_press(operands[0], res)
            elif name == "CS" and operands:
                stroke = not_for_press(operands[0], res)
            elif name == "gs" and operands and res is not None:
                states = res.get("/ExtGState")
                if states is not None and str(operands[0]) in states:
                    self.state(states[str(operands[0])])
            elif name == "Tf" and operands and res is not None:
                fonts = res.get("/Font")
                if fonts is not None and str(operands[0]) in fonts:
                    self.current_font = fonts[str(operands[0])]
            elif name == "sh" and operands and res is not None:
                shadings = res.get("/Shading")
                if shadings is not None and str(operands[0]) in shadings and "/ColorSpace" in shadings[str(operands[0])]:
                    self.color(shadings[str(operands[0])].ColorSpace, res, "shading")
            elif name == "Do" and operands and res is not None:
                xobjects = res.get("/XObject")
                if xobjects is not None and str(operands[0]) in xobjects:
                    self.picture(xobjects[str(operands[0])], res)
            elif name == "INLINE IMAGE":
                image = ins.iimage
                try:
                    space = image.obj.get("/CS", image.obj.get("/ColorSpace"))
                except Exception:
                    space = None
                if space is not None:
                    self.color(space, res, "picture")
            if not x3 and name in FILL and fill:
                self.note(f"color in {fill}")
            if not x3 and name in STROKE and stroke:
                self.note(f"color in {stroke}")
            if name in ("Tj", "TJ", "'", '"') and getattr(self, "current_font", None) is not None:
                self.font(self.current_font)

    def file(self):
        pdf = self.pdf
        root = pdf.Root
        if pdf.is_encrypted:
            self.note("encrypted")
        if "/OCProperties" in root:
            self.note("layers")
        names = root.get("/Names")
        if names is not None and "/JavaScript" in names:
            self.note("JavaScript")
        intents = root.get("/OutputIntents")
        if intents is None or not len(intents) or str(intents[0].get("/S")) != "/GTS_PDFX" or "/OutputConditionIdentifier" not in intents[0]:
            self.note("no output intent for PDF/X")
        info = pdf.trailer.get("/Info")
        version = str(info.get("/GTS_PDFXVersion", "")) if info is not None else ""
        if not version.startswith("PDF/X-"):
            self.note("no version stated")
        if info is None or "/Trapped" not in info or str(info.Trapped) not in ("/True", "/False"):
            self.note("trapping not stated")
        if "/ID" not in pdf.trailer:
            self.note("no file identifier")
        if pdf.pdf_version > "1.3":
            self.note("version " + pdf.pdf_version)
        for page in pdf.pages:
            if "/Group" in page and str(page.Group.get("/S")) == "/Transparency":
                self.note("transparency: group on a page")
            trim = page.get("/TrimBox")
            art = page.get("/ArtBox")
            if trim is None and art is None:
                self.note("neither trim nor art box")
            if trim is not None and art is not None:
                self.note("both trim and art box")
            media = page.MediaBox
            box = trim if trim is not None else art
            if box is not None and (float(box[0]) < float(media[0]) - 0.01 or float(box[1]) < float(media[1]) - 0.01 or float(box[2]) > float(media[2]) + 0.01 or float(box[3]) > float(media[3]) + 0.01):
                self.note("trim box outside the media box")
            self.draw(page, page.get("/Resources"))
            for a in page.get("/Annots", []):
                if isinstance(a, pikepdf.Dictionary) and str(a.get("/Subtype")) not in ("/PrinterMark", "/TrapNet") and box is not None and "/Rect" in a:
                    r = [float(v) for v in a.Rect]
                    if min(r[0], r[2]) < float(box[2]) and max(r[0], r[2]) > float(box[0]) and min(r[1], r[3]) < float(box[3]) and max(r[1], r[3]) > float(box[1]):
                        self.note("annotation on the page")
                if isinstance(a, pikepdf.Dictionary) and "/A" in a and str(a.A.get("/S")) in ("/JavaScript", "/Launch", "/Sound", "/Movie", "/ResetForm", "/ImportData", "/Hide", "/Rendition", "/Trans"):
                    self.note("action " + str(a.A.get("/S")))
        return self.broken


def main():
    files = []
    for target in args[1:]:
        if os.path.isdir(target):
            files += [os.path.join(target, f) for f in sorted(os.listdir(target)) if f.lower().endswith(".pdf")]
        else:
            files.append(target)
    clean = 0
    tally = {}
    for path in files:
        try:
            with pikepdf.open(path) as pdf:
                broken = Check(pdf).file()
        except Exception as e:
            broken = {"could not be read: " + repr(e)[-90:]}
        if broken:
            print(os.path.basename(path), sorted(broken))
            for b in broken:
                key = b.split(":")[0]
                tally[key] = tally.get(key, 0) + 1
        else:
            clean += 1
    print(f"{clean} of {len(files)} break none of these rules")
    print(sorted(tally.items(), key=lambda kv: -kv[1]))


main()
