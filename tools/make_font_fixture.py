"""Writes packages/render/test/fixtures/postscript/fontkinds.ps: the kinds of font a PostScript program can hold, all with the same few
glyphs drawn here, so that nothing in the fixture belongs to anyone else. Needs fontTools.
Usage: python tools/make_font_fixture.py <pydeps> <output>
"""
import io, sys

sys.path.insert(0, sys.argv[1])
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

GLYPHS = {
    '.notdef': (600, [[(50, 0), (550, 0), (550, 700), (50, 700)], [(100, 50), (100, 650), (500, 650), (500, 50)]]),
    'space': (300, []),
    'A': (700, [[(50, 0), (650, 0), (650, 600), (50, 600)]]),
    'B': (600, [[(50, 0), (550, 0), (300, 700)]]),
    'C': (800, [[(400, 0), (750, 350), (400, 700), (50, 350)]]),
    'D': (500, [[(50, 0), (450, 0), (450, 300), (50, 300)], [(50, 400), (450, 400), (450, 700), (50, 700)]]),
}
ORDER = list(GLYPHS)


def build_ttf():
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(ORDER)
    fb.setupCharacterMap({32: 'space', 65: 'A', 66: 'B', 67: 'C', 68: 'D'})
    glyphs = {}
    for name, (_, contours) in GLYPHS.items():
        pen = TTGlyphPen(None)
        for c in contours:
            # TrueType fills to the right of the direction of travel.
            pen.moveTo(c[0])
            for p in c[1:]:
                pen.lineTo(p)
            pen.closePath()
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({n: (GLYPHS[n][0], 0) for n in ORDER})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({'familyName': 'Folio Test', 'styleName': 'Regular'})
    fb.setupOS2()
    fb.setupPost()
    out = io.BytesIO()
    fb.save(out)
    return out.getvalue()


def build_cff():
    fb = FontBuilder(1000, isTTF=False)
    fb.setupGlyphOrder(ORDER)
    fb.setupCharacterMap({32: 'space', 65: 'A', 66: 'B', 67: 'C', 68: 'D'})
    charstrings = {}
    for name, (width, contours) in GLYPHS.items():
        pen = T2CharStringPen(width, None)
        for c in contours:
            pen.moveTo(c[0])
            for p in c[1:]:
                pen.lineTo(p)
            pen.closePath()
        charstrings[name] = pen.getCharString()
    fb.setupCFF('FolioTestCFF', {'FullName': 'Folio Test CFF'}, charstrings, {})
    fb.setupHorizontalMetrics({n: (GLYPHS[n][0], 0) for n in ORDER})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({'familyName': 'Folio Test CFF', 'styleName': 'Regular'})
    fb.setupOS2()
    fb.setupPost()
    out = io.BytesIO()
    fb.save(out)
    # What a FontSet holds is the table alone.
    data = out.getvalue()
    tables = int.from_bytes(data[4:6], 'big')
    for i in range(tables):
        at = 12 + i * 16
        if data[at:at + 4] == b'CFF ':
            offset = int.from_bytes(data[at + 8:at + 12], 'big')
            length = int.from_bytes(data[at + 12:at + 16], 'big')
            return data[offset:offset + length]
    raise SystemExit('no CFF table')


def num(v):
    """A number in a Type 1 charstring."""
    if -107 <= v <= 107:
        return bytes([v + 139])
    if 108 <= v <= 1131:
        x = v - 108
        return bytes([(x >> 8) + 247, x & 255])
    if -1131 <= v <= -108:
        x = -v - 108
        return bytes([(x >> 8) + 251, x & 255])
    return bytes([255]) + v.to_bytes(4, 'big', signed=True)


def type1_charstring(width, contours):
    out = num(0) + num(width) + bytes([13])
    x, y = 0, 0
    for c in contours:
        out += num(c[0][0] - x) + num(c[0][1] - y) + bytes([21])
        x, y = c[0]
        for p in c[1:]:
            out += num(p[0] - x) + num(p[1] - y) + bytes([5])
            x, y = p
        out += bytes([9])
    return out + bytes([14])


def encrypt(data, key, lead=4):
    r = key
    out = bytearray()
    for b in bytes(lead) + data:
        c = b ^ (r >> 8)
        out.append(c)
        r = ((c + r) * 52845 + 22719) & 0xffff
    return bytes(out)


def hexed(b, width=72):
    h = b.hex()
    return '\n'.join(h[i:i + width] for i in range(0, len(h), width))


def sfnts(ttf):
    # A string of the sfnts holds an even number of bytes, with the odd one out as padding.
    parts = []
    for i in range(0, len(ttf), 30000):
        part = ttf[i:i + 30000]
        parts.append('<' + hexed(part) + ('00' if len(part) % 2 else '') + '>')
    return '[\n' + '\n'.join(parts) + '\n]'


def type1_font():
    private = (b'dup /Private 16 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n'
               b'/BlueValues [] def\n/MinFeature {16 16} def\n/password 5839 def\n/lenIV 4 def\n'
               b'/OtherSubrs [{} {} {} {}] def\n/Subrs 1 array\ndup 0 ')
    sub = encrypt(bytes([11]), 4330)
    private += str(len(sub)).encode() + b' RD ' + sub + b' NP\nND\n'
    private += b'2 index /CharStrings ' + str(len(GLYPHS)).encode() + b' dict dup begin\n'
    for name, (width, contours) in GLYPHS.items():
        cs = encrypt(type1_charstring(width, contours), 4330)
        private += b'/' + name.encode() + b' ' + str(len(cs)).encode() + b' RD ' + cs + b' ND\n'
    private += b'end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n'
    clear = (b'%!PS-AdobeFont-1.0: FolioTestT1 1.0\n12 dict begin\n/FontInfo 2 dict dup begin /FullName (Folio Test) readonly def end readonly def\n/FontName /FolioTestT1 def\n/PaintType 0 def\n/FontType 1 def\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n'
             b'/Encoding StandardEncoding def\n/FontBBox {0 0 1000 1000} readonly def\ncurrentdict end\ncurrentfile eexec\n')
    # Binary here, and hexadecimal below.
    return clear + encrypt(private, 55665) + b'\n' + (b'0' * 64 + b'\n') * 8 + b'cleartomark\n', clear + hexed(encrypt(private, 55665)).encode() + b'\n' + (b'0' * 64 + b'\n') * 8 + b'cleartomark\n'


def cid0_font():
    """A CID font of the first kind: a table of where each glyph is, then the charstrings, all in one block."""
    cids = ['.notdef', 'A', 'B', 'C', 'D']
    fd_bytes, gd_bytes = 1, 3
    strings = [encrypt(type1_charstring(*GLYPHS[n]), 4330) for n in cids]
    table_size = (len(cids) + 1) * (fd_bytes + gd_bytes)
    block = bytearray()
    offset = table_size
    for i, s in enumerate(strings):
        block += bytes([0]) + offset.to_bytes(gd_bytes, 'big')
        offset += len(s)
    block += bytes([0]) + offset.to_bytes(gd_bytes, 'big')
    for s in strings:
        block += s
    head = (f'/CIDInit /ProcSet findresource begin\n20 dict begin\n/CIDFontName /FolioTestCID0 def\n/CIDFontVersion 1 def\n/CIDFontType 0 def\n'
            f'/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Identity) def /Supplement 0 def end def\n'
            f'/FontBBox [0 0 1000 1000] def\n/FontMatrix [1 0 0 1 0 0] def\n/FontInfo 1 dict dup begin /FullName (Folio Test) def end def\n/UIDBase 1 def\n'
            f'/CIDMapOffset 0 def\n/FDBytes {fd_bytes} def\n/GDBytes {gd_bytes} def\n/CIDCount {len(cids)} def\n'
            f'/FDArray 1 array dup 0\n 12 dict begin /FontName /FolioTestCID0-Part def /FontType 1 def /FontMatrix [0.001 0 0 0.001 0 0] def /PaintType 0 def\n'
            f' /Private 8 dict dup begin /BlueValues [] def /lenIV 4 def /SubrCount 0 def /SDBytes 0 def /SubrMapOffset 0 def end def\n currentdict end put def\n')
    return head.encode() + b'(Binary) ' + str(len(block)).encode() + b' StartData ' + bytes(block) + b'\n'


def cid0_hex_font():
    plain = cid0_font()
    at = plain.index(b'(Binary) ')
    head = plain[:at].replace(b'FolioTestCID0', b'FolioTestCID0x')
    start = plain.index(b'StartData ') + len(b'StartData ')
    block = plain[start:-1]
    return head + b'(Hex) ' + str(len(block)).encode() + b' StartData\n' + hexed(block).encode() + b'>\n'


def cid2_font(ttf):
    cidmap = b''.join(i.to_bytes(2, 'big') for i in [0, 2, 3, 4, 5])
    return (f'/CIDInit /ProcSet findresource begin\n20 dict begin\n/CIDFontName /FolioTestCID2 def\n/CIDFontType 2 def\n'
            f'/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Identity) def /Supplement 0 def end def\n'
            f'/FontBBox [0 0 1 1] def\n/FontMatrix [1 0 0 1 0 0] def\n/FontType 42 def\n/PaintType 0 def\n/CIDCount 5 def\n/GDBytes 2 def\n/CIDMap <{cidmap.hex()}> def\n'
            f'/Encoding 256 array 0 1 255 {{1 index exch /.notdef put}} for def\n/CharStrings 1 dict dup begin /.notdef 0 def end def\n'
            f'/sfnts {sfnts(ttf)} def\nCIDFontName currentdict end /CIDFont defineresource pop\nend\n').encode()


def type42_font(ttf):
    return (f'11 dict begin\n/FontName /FolioTestT42 def\n/FontType 42 def\n/PaintType 0 def\n/FontMatrix [1 0 0 1 0 0] def\n/FontBBox [0 0 1 1] def\n'
            f'/Encoding StandardEncoding def\n/CharStrings 6 dict dup begin /.notdef 0 def /space 1 def /A 2 def /B 3 def /C 4 def /D 5 def end def\n'
            f'/sfnts {sfnts(ttf)} def\nFontName currentdict end definefont pop\n').encode()


def cff_font(cff):
    return b'/FontSetInit /ProcSet findresource begin\n/FolioTestCFF ' + str(len(cff)).encode() + b' StartData ' + cff + b'\n'


BODY = r"""
/row { /yy exch def } def
/at { moveto } def
/rule { gsave 0.5 setlinewidth 0.7 setgray 30 yy 8 sub moveto 580 yy 8 sub lineto stroke grestore } def
/title { /Helvetica 9 selectfont 30 yy 18 add moveto show } def
/kind { % font name
  /yy yy 62 sub def rule
  title dup /fn exch def
  0 setgray 24 selectfont 30 yy moveto (ABCD) show
  fn findfont [24 0 8 24 0 0] makefont setfont 180 yy moveto (ABCD) show
  0.2 0.4 0.8 setrgbcolor fn 12 selectfont 330 yy moveto (ABCD) show 0 setgray
  gsave fn 24 selectfont 400 yy moveto (AB) false charpath 0.8 0.2 0.2 setrgbcolor fill grestore
  gsave fn 24 selectfont 470 yy moveto (AB) false charpath 0.5 setlinewidth stroke grestore
  fn 24 selectfont 530 yy moveto (A) stringwidth pop 0.05 add 10 mul round 10 div 6 string cvs /Helvetica 9 selectfont show
} def
/kindcomposite { % font name: its codes are of its own, and show what its CMap says
  /yy yy 62 sub def rule
  title /fn exch def
  /codes exch def
  0 setgray fn 24 selectfont 30 yy moveto codes show
  fn findfont [24 0 8 24 0 0] makefont setfont 180 yy moveto codes show
  0.2 0.4 0.8 setrgbcolor fn 12 selectfont 330 yy moveto codes show 0 setgray
  gsave fn 24 selectfont 400 yy moveto codes false charpath 0.8 0.2 0.2 setrgbcolor fill grestore
  fn 24 selectfont 530 yy moveto codes stringwidth pop 0.05 add 10 mul round 10 div 6 string cvs /Helvetica 9 selectfont show
} def
/yy 790 def
/FolioTestT1 (Type 1, in binary) kind
/FolioTestT1x (Type 1, in hexadecimal) kind
/FolioTestT42 (Type 42) kind
/FolioTestCFF (CFF in a font set) kind

% A CMap of one's own.
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Identity) def /Supplement 0 def end def
/CMapName /FolioOneByte def
/CMapType 1 def
1 begincodespacerange
<00> <FF>
endcodespacerange
2 begincidrange
<41> <44> 1
<61> <64> 1
endcidrange
1 begincidchar
<5A> 3
endcidchar
1 beginnotdefrange
<00> <1F> 0
endnotdefrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end
% One built on another.
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/FolioOneByte usecmap
/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Identity) def /Supplement 0 def end def
/CMapName /FolioOnTop def
/CMapType 1 def
1 begincidchar
<41> 4
endcidchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end
/Comp0 /FolioOneByte [/FolioTestCID0] composefont pop
/Comp0x /FolioOneByte [/FolioTestCID0x] composefont pop
/Comp2 /FolioOneByte [/FolioTestCID2] composefont pop
/CompTop /FolioOnTop [/FolioTestCID0] composefont pop
/CompId /Identity-H [/FolioTestCID0] composefont pop
/CompId2 /Identity-H [/FolioTestCID2] composefont pop
(ABCD) /Comp0 (CID font of the first kind, through a CMap) kindcomposite
(ABCZab) /Comp0x (The same, its data in hexadecimal) kindcomposite
(ABCD) /Comp2 (CID font over TrueType, with a map of its own) kindcomposite
(ABCD) /CompTop (A CMap built on another) kindcomposite
<0001000200030004> /CompId (Identity, from the first kind) kindcomposite
<0001000200030004> /CompId2 (Identity, from TrueType) kindcomposite
showpage

/yy 790 def
% Vertical writing.
/CompV /Identity-V [/FolioTestCID0] composefont pop
/CompV2 /Identity-V [/FolioTestCID2] composefont pop
/CompV 24 selectfont 60 760 moveto <0001000200030004> show
/CompV2 24 selectfont 160 760 moveto <0001000200030004> show
0.5 setlinewidth 60 600 moveto 60 780 lineto stroke 160 600 moveto 160 780 lineto stroke
% One font chosen by the program by CID, by glyph, and by name.
/FolioTestT1 20 selectfont 260 760 moveto /B glyphshow /C glyphshow
/FolioTestT42 20 selectfont 260 730 moveto /B glyphshow /C glyphshow
/FolioTestCFF 20 selectfont 260 700 moveto /B glyphshow /C glyphshow
/FolioTestCID0 /CIDFont findresource [20 0 0 20 0 0] makefont setfont 260 670 moveto 2 glyphshow 3 glyphshow
% A composite font of Type 1 fonts, of the older kind.
/Older << /FontType 0 /FMapType 2 /FontMatrix [1 0 0 1 0 0] /Encoding [0 1] /FDepVector [/FolioTestT1 findfont /FolioTestT42 findfont] /FontName /Older >> definefont pop
/Older 20 selectfont 400 760 moveto <00 41 00 42 01 43 01 44> show
% Show with extras.
/Comp0 20 selectfont 400 730 moveto 3 0 (ABCD) ashow
400 700 moveto (ABCD) [30 0 30 0 30 0 30 0] xyshow
/Helvetica 10 selectfont 400 650 moveto countdictstack 4 string cvs show ( ) show count 4 string cvs show
showpage
"""


def main():
    ttf = build_ttf()
    cff = build_cff()
    t1, t1hex = type1_font()
    out = bytearray()
    out += b'%!PS-Adobe-3.0\n%%Title: The kinds of font\n%%BoundingBox: 0 0 612 792\n%%EndComments\n'
    out += t1 + b'\n'
    out += t1hex.replace(b'FolioTestT1 1.0', b'FolioTestT1x 1.0') + b'\n'
    out += b'% The second copy under its own name.\n/FolioTestT1x /FolioTestT1 findfont definefont pop\n'
    out += type42_font(ttf)
    out += cff_font(cff)
    out += cid0_font()
    out += cid0_hex_font()
    out += cid2_font(ttf)
    out += BODY.encode('latin1')
    out += b'%%EOF\n'
    with open(sys.argv[2], 'wb') as f:
        f.write(out)
    print('wrote', len(out), 'bytes')


main()
