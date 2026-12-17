// Writes small old-format Office files for tests, record by record from the published formats.
// Real files from Word, Excel and PowerPoint are checked separately: see docs/verification.md.

const le16 = (v: number): number[] => [v & 255, (v >> 8) & 255];
const le32 = (v: number): number[] => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const utf16 = (s: string): number[] => [...s].flatMap((c) => le16(c.charCodeAt(0)));
const latin = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const concat = (...parts: Array<Uint8Array | number[]>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const pad = (b: Uint8Array, unit: number): Uint8Array => (b.length % unit ? concat(b, new Array(unit - (b.length % unit)).fill(0)) : b);

/** A compound file, with small streams in the mini stream and large ones in sectors, as Office writes them. */
export function compoundFile(streams: Record<string, Uint8Array>): Uint8Array {
  const S = 512;
  const names = Object.keys(streams);
  const small = names.filter((n) => streams[n].length < 4096);
  const big = names.filter((n) => streams[n].length >= 4096);
  const END = 0xfffffffe;
  const FREE = 0xffffffff;
  const FATSECT = 0xfffffffd;

  const miniFat: number[] = [];
  const miniStart = new Map<string, number>();
  const miniParts: Uint8Array[] = [];
  for (const n of small) {
    const data = pad(streams[n], 64);
    miniStart.set(n, miniFat.length);
    const count = data.length / 64;
    for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? END : miniFat.length + 1);
    miniParts.push(data);
  }
  const mini = pad(concat(...miniParts), S);
  const miniFatBytes = pad(concat(...miniFat.map((v) => le32(v))), S);
  const dirBytes = new Uint8Array(Math.ceil(((names.length + 1) * 128) / S) * S);

  const sectorsOf = (b: Uint8Array): number => Math.ceil(b.length / S);
  const bigData = big.map((n) => pad(streams[n], S));
  const body = sectorsOf(dirBytes) + sectorsOf(miniFatBytes) + sectorsOf(mini) + bigData.reduce((a, d) => a + sectorsOf(d), 0);
  let fatSectors = 1;
  while (fatSectors * (S / 4) < body + fatSectors) fatSectors++;

  const fat: number[] = [];
  const claim = (count: number): number => {
    const first = fat.length;
    for (let i = 0; i < count; i++) fat.push(i === count - 1 ? END : fat.length + 1);
    return count ? first : END;
  };
  for (let i = 0; i < fatSectors; i++) fat.push(FATSECT);
  const dirStart = claim(sectorsOf(dirBytes));
  const miniFatStart = claim(sectorsOf(miniFatBytes));
  const miniDataStart = claim(sectorsOf(mini));
  const bigStart = bigData.map((d) => claim(sectorsOf(d)));
  while (fat.length % (S / 4)) fat.push(FREE);

  const entry = (i: number, name: string, type: number, child: number, right: number, start: number, size: number): void => {
    const e = new DataView(dirBytes.buffer, i * 128, 128);
    utf16(name).forEach((b, k) => e.setUint8(k, b));
    e.setUint16(64, (name.length + 1) * 2, true);
    e.setUint8(66, type);
    e.setUint32(68, FREE, true);
    e.setUint32(72, right, true);
    e.setUint32(76, child, true);
    e.setUint32(116, start, true);
    e.setUint32(120, size, true);
  };
  entry(0, 'Root Entry', 5, names.length ? 1 : FREE, FREE, miniDataStart, mini.length);
  names.forEach((n, i) => {
    const isSmall = streams[n].length < 4096;
    entry(i + 1, n, 2, FREE, i + 1 < names.length ? i + 2 : FREE, isSmall ? miniStart.get(n)! : bigStart[big.indexOf(n)], streams[n].length);
  });

  const header = new Uint8Array(S);
  const h = new DataView(header.buffer);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  h.setUint16(0x18, 0x3e, true);
  h.setUint16(0x1a, 3, true);
  h.setUint16(0x1c, 0xfffe, true);
  h.setUint16(0x1e, 9, true);
  h.setUint16(0x20, 6, true);
  h.setUint32(0x2c, fatSectors, true);
  h.setUint32(0x30, dirStart, true);
  h.setUint32(0x38, 4096, true);
  h.setUint32(0x3c, miniFatStart, true);
  h.setUint32(0x40, sectorsOf(miniFatBytes), true);
  h.setUint32(0x44, END, true);
  for (let i = 0; i < 109; i++) h.setUint32(0x4c + i * 4, i < fatSectors ? i : FREE, true);
  return concat(header, concat(...fat.map((v) => le32(v))), dirBytes, miniFatBytes, mini, ...bigData);
}

// ------------------------------------------------------------------ Excel

const rec = (id: number, ...data: Array<number[] | Uint8Array>): Uint8Array => {
  const body = concat(...data);
  return concat(le16(id), le16(body.length), body);
};
const double = (v: number): Uint8Array => new Uint8Array(new Float64Array([v]).buffer);
const rkInt = (v: number): number[] => le32(((v << 2) | 2) >>> 0);
const BOF = (kind: number): Uint8Array => rec(0x0809, le16(0x0600), le16(kind), le16(0x1fbc), le16(1997), le32(0), le32(6));
const EOF = rec(0x000a);
const XF = (format: number): Uint8Array => rec(0x00e0, le16(0), le16(format), new Array(16).fill(0));
const shortString = (s: string): number[] => [s.length, 0, ...latin(s)];

/** A workbook with shared strings, number formats, each kind of cell, a chart in a sheet, and a hidden sheet. */
export function sampleXls(o: { password?: boolean } = {}): Uint8Array {
  const long = 'a string that is split ';
  const wide = 'и продолжается широко';
  // The shared string table runs over into a continuation, which changes to two-byte characters part way along.
  const sst = rec(0x00fc, le32(3), le32(3), le16(4), [0], latin('Item'), le16(long.length + wide.length), [0], latin(long));
  const sstMore = rec(0x003c, [1], utf16(wide), le16(5), [1], utf16('Résumé'.slice(0, 5)));
  const sheet = (name: string, hidden: boolean, at: number): Uint8Array => rec(0x0085, le32(at), [hidden ? 1 : 0, 0], shortString(name));
  const front = (first: number, second: number): Uint8Array => concat(
    BOF(5),
    o.password ? rec(0x002f, le16(0), le16(0), le16(0)) : [],
    rec(0x0022, le16(0)),
    rec(0x041e, le16(164), le16(6), [0], latin('0.00%;')),
    XF(0), XF(14), XF(164), XF(4),
    sheet('Figures', false, first),
    sheet('Secret', true, second),
    sst, sstMore,
    EOF,
  );
  const cell = (row: number, col: number, xf = 0): number[] => [...le16(row), ...le16(col), ...le16(xf)];
  const first = concat(
    BOF(16),
    rec(0x007d, le16(0), le16(0), le16(20 * 256), le16(0), le16(0), le16(0)),
    rec(0x00fd, cell(0, 0), le32(0)),
    rec(0x00fd, cell(0, 1), le32(1)),
    rec(0x0203, cell(1, 0, 2), double(0.125)),
    rec(0x027e, cell(1, 1), rkInt(42)),
    rec(0x00bd, le16(2), le16(0), le16(0), rkInt(7), le16(3), rkInt(1234567), le16(1)),
    rec(0x0203, cell(3, 0, 1), double(39304)),
    // A formula with text for its result, with a shared formula coming between them.
    rec(0x0006, cell(4, 0), [0, 0, 0, 0, 0, 0, 0xff, 0xff], le16(0), le32(0), le16(0)),
    rec(0x04bc, new Array(8).fill(0)),
    rec(0x0207, le16(6), [0], latin('Result')),
    rec(0x0006, cell(4, 1), [1, 0, 1, 0, 0, 0, 0xff, 0xff], le16(0), le32(0), le16(0)),
    rec(0x0006, cell(5, 0), [2, 0, 7, 0, 0, 0, 0xff, 0xff], le16(0), le32(0), le16(0)),
    rec(0x0205, cell(5, 1), [1, 0]),
    // A chart's records use the same numbers as cells, and are not cells.
    BOF(32),
    rec(0x0203, cell(9, 9), double(999)),
    EOF,
    rec(0x00fd, cell(6, 0), le32(2)),
    EOF,
  );
  const second = concat(BOF(16), rec(0x0204, cell(0, 0), le16(6), [0], latin('hidden')), EOF);
  const size = front(0, 0).length;
  return compoundFile({ Workbook: concat(front(size, size + first.length), first, second) });
}

// ------------------------------------------------------------------ Word

const sprm = (op: number, ...v: number[]): number[] => [...le16(op), ...v];

/**
 * A Word document of one page: a heading, bold text, a link, a numbered list, a table, a footnote and hidden text,
 * in a piece of one-byte characters and a piece of two-byte characters.
 */
export function sampleDoc(o: { password?: boolean; old?: boolean; headers?: boolean } = {}): Uint8Array {
  if (o.old) {
    const word = new Uint8Array(0x400 + 64);
    const text = latin('Old Word text.\rAnd a cell\u0007here.\r');
    word.set(le16(0xa5ec), 0);
    word.set(le16(101), 2);
    word.set(le32(0x400), 0x18);
    word.set(le32(0x400 + text.length), 0x1c);
    word.set(le32(text.length), 0x34);
    word.set(text, 0x400);
    return compoundFile({ WordDocument: word });
  }
  // Each paragraph, with the sprms that say what it is. The table's row end has its own paragraph.
  interface Para { text: string; istd?: number; pap?: number[] }
  const paragraphs: Para[] = [
    { text: 'The heading', istd: 1 },
    { text: 'Plain then bold words.' },
    { text: '\u0013HYPERLINK "https://example.com/a"\u0014the link\u0015 and a note\u0002.', pap: [] },
    { text: 'First item', pap: [...sprm(0x460b, ...le16(1)), ...sprm(0x260a, 0)] },
    { text: 'Second item', pap: [...sprm(0x460b, ...le16(1)), ...sprm(0x260a, 0)] },
    { text: 'kept out\u0007'.slice(0, 0) + 'A1\u0007', pap: sprm(0x2416, 1) },
    { text: 'B1\u0007', pap: sprm(0x2416, 1) },
    { text: '\u0007', pap: [...sprm(0x2416, 1), ...sprm(0x2417, 1)] },
    { text: 'A2\u0007', pap: sprm(0x2416, 1) },
    { text: 'B2\u0007', pap: sprm(0x2416, 1) },
    { text: '\u0007', pap: [...sprm(0x2416, 1), ...sprm(0x2417, 1)] },
    { text: 'Centered Привет €', pap: sprm(0x2403, 1) },
    { text: 'Before\u0001 after' },
  ];
  const noteText = '\u0002 The note.\r';
  // Each header and footer story ends with a mark after its last paragraph, as Word writes them.
  const headerText = o.headers ? 'Top of each page\r\r' : '';
  const footerText = o.headers ? 'Foot of each page\r\r' : '';
  const main = paragraphs.map((p) => (p.text.endsWith('\u0007') ? p.text : `${p.text}\r`)).join('');
  // The text before the Cyrillic is one byte each, and from there on two bytes each.
  const split = main.indexOf('Centered');
  const narrow = main.slice(0, split);
  const widePart = main.slice(split) + noteText + headerText + footerText;
  const FIRST = 0x800;
  const fcWide = FIRST + narrow.length + (narrow.length % 2);
  const fcOf = (cp: number): number => (cp < split ? FIRST + cp : fcWide + (cp - split) * 2);
  const ccpText = main.length;
  const ccpFtn = noteText.length;

  const word = new Uint8Array(0x1400);
  word.set(le16(0xa5ec), 0);
  word.set(le16(0xc1), 2);
  word.set(le16(0x200 | (o.password ? 0x100 : 0)), 0x0a);
  word.set(le32(ccpText), 0x4c);
  word.set(le32(ccpFtn), 0x50);
  word.set(le32(headerText.length + footerText.length), 0x54);
  word.set(latin(narrow), FIRST);
  word.set(utf16(widePart), fcWide);

  // Paragraph formatting: one page of runs, each pointing at its properties further along the page.
  const papPage = new Uint8Array(512);
  let papTop = 510;
  let cp = 0;
  let count = 0;
  const rgfc: number[] = [];
  paragraphs.forEach((p) => {
    const len = p.text.endsWith('\u0007') ? p.text.length : p.text.length + 1;
    rgfc.push(fcOf(cp));
    cp += len;
    count++;
  });
  rgfc.push(fcOf(cp - 1) + (cp - 1 < split ? 1 : 2));
  rgfc.forEach((fc, i) => papPage.set(le32(fc), i * 4));
  paragraphs.forEach((p, i) => {
    const body = [...le16(p.istd ?? 0), ...(p.pap ?? [])];
    if (body.length % 2 === 0) body.push(0);
    const cb = (body.length + 1) / 2;
    papTop -= body.length + 1;
    if (papTop % 2) papTop--;
    papPage.set([cb, ...body], papTop);
    papPage[(count + 1) * 4 + i * 13] = papTop / 2;
  });
  papPage[511] = count;
  word.set(papPage, 0x1000);

  // Character formatting: bold over one word, hidden text, and a picture marker that has no data, all in the first piece.
  const chpPage = new Uint8Array(512);
  const bold = narrow.indexOf('bold');
  const special = main.indexOf('\u0002');
  const runs: Array<[number, number, number[]]> = [
    [0, bold, []],
    [bold, bold + 4, sprm(0x0835, 1)],
    [bold + 4, special, []],
    [special, special + 1, sprm(0x0855, 1)],
    [special + 1, split, []],
  ];
  let chpTop = 510;
  runs.forEach(([from, , g], i) => {
    chpPage.set(le32(fcOf(from)), i * 4);
    if (g.length) {
      chpTop -= g.length + 1;
      if (chpTop % 2) chpTop--;
      chpPage.set([g.length, ...g], chpTop);
      chpPage[(runs.length + 1) * 4 + i] = chpTop / 2;
    }
  });
  chpPage.set(le32(fcOf(split - 1) + 1), runs.length * 4);
  chpPage[511] = runs.length;
  word.set(chpPage, 0x1200);

  // The table stream: the piece table, the style sheet, and the list definitions, one after another.
  const pieces = [[0, split, ((FIRST * 2) | 0x40000000) >>> 0], [split, ccpText + ccpFtn + headerText.length + footerText.length, fcWide]] as const;
  const plc = concat(...pieces.map((p) => le32(p[0])), le32(ccpText + ccpFtn + headerText.length + footerText.length), ...pieces.map((p) => concat(le16(0), le32(p[2]), le16(0))));
  const clx = concat([2], le32(plc.length), plc);

  const style = (sti: number, base: number, name: string, chp: number[]): Uint8Array => {
    const head = [...le16(sti), ...le16((base << 4) | 1), ...le16((1 << 4) | 2), ...le16(0)];
    let std = [...head, ...new Array(18 - head.length).fill(0), ...le16(name.length), ...utf16(name), 0, 0];
    if (std.length % 2) std.push(0);
    const papx = le16(0);
    std = [...std, ...le16(papx.length), ...papx];
    std = [...std, ...le16(chp.length), ...chp];
    if (std.length % 2) std.push(0);
    return concat(le16(std.length), std);
  };
  const stshi = concat(le16(4), le16(2), le16(18));
  const stsh = concat(stshi, style(0, 0xfff, 'Normal', sprm(0x4a43, ...le16(22))), style(1, 0, 'heading 1', [...sprm(0x0835, 1), ...sprm(0x4a43, ...le16(40))]));

  const lst = concat(le16(1), le32(77), le32(0), new Array(18).fill(0), [1, 0], le32(1), [0], [0], new Array(9).fill(0), [0], le32(0), le32(0), [0, 0, 0, 0], le16(2), [0, 0, ...le16(46)]);
  const lfo = concat(le32(1), le32(77), le32(0), le32(0), [0, 0, 0, 0]);

  // Page and margins for the one section.
  const sepx = [...sprm(0xb01f, ...le16(11906)), ...sprm(0xb020, ...le16(16838)), ...sprm(0xb021, ...le16(1000)), ...sprm(0xb022, ...le16(1000))];
  word.set(concat(le16(sepx.length), sepx), 0x700);
  const sed = concat(le32(0), le32(ccpText), le16(0), le32(0x700), le16(0), le32(0));

  const plcBte = (from: number, to: number, pn: number): Uint8Array => concat(le32(from), le32(to), le32(pn));
  // Six stories for the document's separators, then six for the section: even and odd headers and footers, and the first page's.
  const h = headerText.length;
  const f = h + footerText.length;
  const stories = concat(...[0, 0, 0, 0, 0, 0, 0, 0, h, h, f, f, f, f].map((v) => le32(v)));
  const parts: Record<number, Uint8Array> = {
    1: stsh,
    6: sed,
    12: plcBte(fcOf(0), fcOf(split - 1) + 1, 0x1200 / 512),
    13: plcBte(fcOf(0), fcOf(ccpText - 1) + 2, 0x1000 / 512),
    33: clx,
    73: lst,
    74: lfo,
  };
  if (o.headers) parts[11] = stories;
  let at = 0;
  const pieceList: Uint8Array[] = [];
  for (const [i, part] of Object.entries(parts)) {
    word.set(le32(at), 0x9a + Number(i) * 8);
    word.set(le32(part.length), 0x9e + Number(i) * 8);
    pieceList.push(part);
    at += part.length;
  }
  const summary = concat(le16(0xfffe), le16(0), le32(0), new Array(16).fill(0), le32(1), new Array(16).fill(0), le32(48), le32(40), le32(1), le32(2), le32(16), le32(0x1e), le32(12), latin('A Word Title'));
  return compoundFile({ WordDocument: word, '1Table': concat(...pieceList), '\u0005SummaryInformation': summary });
}

// ------------------------------------------------------------------ PowerPoint

const atom = (type: number, inst: number, body: Array<number[] | Uint8Array>): Uint8Array => {
  const data = concat(...body);
  return concat(le16(inst << 4), le16(type), le32(data.length), data);
};
const box = (type: number, inst: number, ...children: Uint8Array[]): Uint8Array => {
  const data = concat(...children);
  return concat(le16((inst << 4) | 15), le16(type), le32(data.length), data);
};

/** A presentation with an edit: one slide with text from the outline, its own text, a group, and styled runs. */
export function samplePpt(o: { password?: boolean } = {}): Uint8Array {
  const anchor8 = (top: number, left: number, right: number, bottom: number): Uint8Array => atom(0xf010, 0, [le16(top), le16(left), le16(right), le16(bottom)]);
  const fsp = (flags: number): Uint8Array => atom(0xf00a, 0, [le32(1024), le32(flags)]);
  const header = (type: number): Uint8Array => atom(0x0f9f, 0, [le32(type)]);
  const chars = (s: string): Uint8Array => atom(0x0fa0, 0, [utf16(s)]);
  const bytes = (s: string): Uint8Array => atom(0x0fa8, 0, [latin(s)]);
  // Paragraph run, then a character run with a size and color, then one with bold.
  const body = 'Body line one\rBody line two';
  const styled = atom(0x0fa1, 0, [
    le32(body.length + 1), le16(0), le32(0x800), le16(2),
    le32(9), le32(0x60000), le16(20), [255, 0, 0, 0xfe],
    le32(body.length - 8), le32(1), le16(1),
  ]);
  const shapes = box(0xf003, 0,
    box(0xf004, 0, atom(0xf009, 0, [le32(0), le32(0), le32(0), le32(0)]), fsp(5)),
    box(0xf004, 0, fsp(0), anchor8(400, 400, 5360, 1200), box(0xf00d, 0, atom(0x0f9e, 0, [le32(0)]))),
    box(0xf004, 0, fsp(0), atom(0xf010, 0, [le32(1600), le32(400), le32(5360), le32(3200)]), box(0xf00d, 0, header(1), bytes(body), styled)),
    box(0xf003, 0,
      box(0xf004, 0, atom(0xf009, 0, [le32(0), le32(0), le32(1000), le32(1000)]), fsp(3), anchor8(3400, 2000, 4000, 4000)),
      box(0xf004, 0, fsp(2), atom(0xf00f, 0, [le32(0), le32(0), le32(1000), le32(1000)]), box(0xf00d, 0, header(4), chars('In a group')))),
  );
  const drawing = box(0x040c, 0, box(0xf002, 0, atom(0xf008, 0, [le32(3), le32(1025)]), shapes));
  const slide = box(0x03ee, 0, atom(0x03ef, 0, new Array(24).fill(0).map(() => [0])), drawing);
  const stale = box(0x03ee, 0, atom(0x03ef, 0, new Array(24).fill(0).map(() => [0])), box(0x040c, 0, box(0xf002, 0, box(0xf003, 0, box(0xf004, 0, fsp(0), anchor8(100, 100, 5000, 900), box(0xf00d, 0, header(4), chars('Text from before the edit')))))));
  const list = box(0x0ff0, 0, atom(0x03f3, 0, [le32(2), le32(0), le32(1), le32(256), le32(0)]), header(0), chars('The outline title'));
  const documentAtom = atom(0x03e9, 1, [le32(5760), le32(4320), le32(0), le32(0), le32(0), le32(0), new Array(16).fill(0)]);
  const document = box(0x03e8, 0, documentAtom, list);

  // First the slide as it was, in an edit that a later one replaces.
  let at = 0;
  const parts: Uint8Array[] = [];
  const add = (b: Uint8Array): number => {
    const start = at;
    parts.push(b);
    at += b.length;
    return start;
  };
  const docAt = add(document);
  const staleAt = add(stale);
  const dir1 = atom(0x1772, 0, [le32(1 | (2 << 20)), le32(docAt), le32(staleAt)]);
  const dir1At = add(dir1);
  const edit = (last: number, dir: number): Uint8Array => atom(0x0ff5, 0, [le32(256), le16(0), [3, 3], le32(last), le32(dir), le32(1), le32(3), le16(1), le16(0)]);
  const edit1At = add(edit(0, dir1At));
  const slideAt = add(slide);
  const dir2At = add(atom(0x1772, 0, [le32(2 | (1 << 20)), le32(slideAt)]));
  const edit2At = add(edit(edit1At, dir2At));

  const current = atom(0x0ff6, 0, [le32(20), le32(o.password ? 0xf3d1c4df : 0xe391c05f), le32(edit2At), le16(0), le16(0), le16(1012), [3, 0], le16(0), le16(0)]);
  return compoundFile({ 'PowerPoint Document': concat(...parts), 'Current User': current });
}

// ------------------------------------------------------------------ Looks that come through the newer formats

/** A workbook with its own fonts and fills, a true color over a palette color, a merged cell, and a chart in a drawing. */
export function styledXls(): Uint8Array {
  const font = (height: number, weight: number, color: number, name: string): Uint8Array =>
    rec(0x0031, le16(height), le16(0), le16(color), le16(weight), le16(0), [0, 0, 0, 0], [name.length, 0], latin(name));
  const filled = (ifnt: number, fore: number): Uint8Array =>
    rec(0x00e0, le16(ifnt), le16(0), le16(0), [0, 0, 0, 0], le32(0), le32(1 << 26), le16(fore | (65 << 7)));
  const trueFill = rec(0x087d, le16(0x087d), new Array(10).fill(0), le16(0), le16(2), le16(0), le16(1), le16(4), le16(20), le16(2), le16(0), [0x20, 0x60, 0xc0, 0xff], new Array(8).fill(0));
  const stringCell = (row: number, col: number, xf: number, s: string): Uint8Array => rec(0x0204, le16(row), le16(col), le16(xf), le16(s.length), [0], latin(s));
  const area = (r0: number, r1: number, c0: number, c1: number): number[] => [0x3b, ...le16(0), ...le16(r0), ...le16(r1), ...le16(c0), ...le16(c1)];
  const reference = (id: number, ptg: number[]): Uint8Array => rec(0x1051, [id, 2], le16(0), le16(0), le16(ptg.length), ptg);
  const chart = concat(
    BOF(32),
    rec(0x1002, new Array(16).fill(0)),
    rec(0x1033),
    rec(0x1003, le16(1), le16(1), le16(2), le16(2), le16(1), le16(0)),
    rec(0x1033),
    reference(1, area(0, 1, 2, 2)),
    reference(2, area(0, 1, 0, 0)),
    rec(0x1034),
    rec(0x1014, new Array(20).fill(0)),
    rec(0x1033),
    rec(0x1017, le16(0), le16(100), le16(0)),
    rec(0x1034),
    rec(0x1034),
    EOF,
  );
  const shape = box(0xf004, 0, atom(0xf00a, 0xc9, [le32(1025), le32(0xa00)]), atom(0xf010, 0, [le16(0), le16(3), le16(0), le16(0), le16(0), le16(6), le16(0), le16(9), le16(0)]), atom(0xf011, 0, []));
  const group = box(0xf003, 0, box(0xf004, 0, atom(0xf009, 0, [le32(0), le32(0), le32(0), le32(0)]), atom(0xf00a, 0, [le32(1024), le32(5)])), shape);
  const object = rec(0x005d, le16(0x15), le16(18), le16(5), le16(1), le16(0x6011), new Array(12).fill(0), le32(0));
  const sheet = concat(
    BOF(16),
    rec(0x007d, le16(0), le16(0), le16(12 * 256), le16(0), le16(0), le16(0)),
    stringCell(0, 0, 1, 'Palette'),
    stringCell(1, 0, 2, 'True'),
    rec(0x0203, le16(0), le16(2), le16(0), double(3)),
    rec(0x0203, le16(1), le16(2), le16(0), double(5)),
    stringCell(11, 6, 0, 'Together'),
    rec(0x00e5, le16(1), le16(11), le16(12), le16(6), le16(7)),
    rec(0x00ec, box(0xf002, 0, atom(0xf008, 0, [le32(2), le32(1025)]), group)),
    object,
    chart,
    EOF,
  );
  const front = (at: number): Uint8Array => concat(
    BOF(5),
    rec(0x0022, le16(0)),
    font(200, 400, 8, 'Arial'),
    font(360, 700, 10, 'Arial'),
    XF(0),
    filled(1, 13),
    filled(0, 10),
    trueFill,
    rec(0x0017, le16(1), le16(0), le16(0), le16(0)),
    rec(0x0085, le32(at), [0, 0], shortString('Figures')),
    EOF,
  );
  return compoundFile({ Workbook: concat(front(front(0).length), sheet) });
}

/** A presentation with a master: a background, and a shape drawn on it, under a slide's own drawn shape. */
export function drawnPpt(): Uint8Array {
  const options = (pairs: Array<[number, number]>): Uint8Array => atom(0xf00b, pairs.length, [pairs.flatMap(([id, v]) => [...le16(id), ...le32(v)])]);
  const anchor = (top: number, left: number, right: number, bottom: number): Uint8Array => atom(0xf010, 0, [le16(top), le16(left), le16(right), le16(bottom)]);
  const rect = (id: number, at: [number, number, number, number], color: number): Uint8Array => box(0xf004, 0, atom(0xf00a, 1, [le32(id), le32(0xa00)]), options([[0x181, color], [0x1ff, 0x80000]]), anchor(...at));
  const patriarch = box(0xf004, 0, atom(0xf009, 0, [le32(0), le32(0), le32(0), le32(0)]), atom(0xf00a, 0, [le32(1024), le32(5)]));
  const background = box(0xf004, 0, atom(0xf00a, 1, [le32(1030), le32(0xc00)]), options([[0x181, 0xe0f0d0]]));
  const drawing = (shapes: Uint8Array[], back: Uint8Array[] = []): Uint8Array => box(0x040c, 0, box(0xf002, 0, atom(0xf008, 0, [le32(shapes.length + 1), le32(1031)]), box(0xf003, 0, patriarch, ...shapes), ...back));
  const master = box(0x03f8, 0, atom(0x03ef, 0, new Array(24).fill(0).map(() => [0])), drawing([rect(1026, [0, 0, 1440, 720], 0x0000ff)], [background]));
  const slideAtom = atom(0x03ef, 0, [new Array(12).fill(0), le32(0x80000001), le32(0), le16(1), le16(0)]);
  const slide = box(0x03ee, 0, slideAtom, drawing([rect(1027, [2160, 2880, 3600, 4320], 0xff0000)]));
  const persist = (ref: number, id: number): Uint8Array => atom(0x03f3, 0, [le32(ref), le32(0), le32(0), le32(id), le32(0)]);
  const documentAtom = atom(0x03e9, 1, [le32(5760), le32(4320), le32(0), le32(0), le32(0), le32(0), new Array(16).fill(0)]);
  const document = box(0x03e8, 0, documentAtom, box(0x0ff0, 1, persist(2, 0x80000001)), box(0x0ff0, 0, persist(3, 256)));
  let at = 0;
  const parts: Uint8Array[] = [];
  const add = (b: Uint8Array): number => {
    const start = at;
    parts.push(b);
    at += b.length;
    return start;
  };
  const docAt = add(document);
  const masterAt = add(master);
  const slideAt = add(slide);
  const dirAt = add(atom(0x1772, 0, [le32(1 | (3 << 20)), le32(docAt), le32(masterAt), le32(slideAt)]));
  const editAt = add(atom(0x0ff5, 0, [le32(256), le16(0), [3, 3], le32(0), le32(dirAt), le32(1), le32(3), le16(1), le16(0)]));
  const current = atom(0x0ff6, 0, [le32(20), le32(0xe391c05f), le32(editAt), le16(0), le16(0), le16(1012), [3, 0], le16(0), le16(0)]);
  return compoundFile({ 'PowerPoint Document': concat(...parts), 'Current User': current });
}
