import { cryptFilterName, type PdfDocument } from './document';
import { deflate } from './filters';
import {
  ByteWriter,
  N,
  PdfArray,
  PdfDict,
  PdfName,
  PdfObject,
  PdfRef,
  PdfStream,
  PdfString,
  bytesToHex,
  concatBytes,
  formatNumber,
  isArr,
  isDict,
  isName,
  isRef,
  isStream,
  latin1Bytes,
} from './objects';
import { randomBytes, md5 } from './crypto/primitives';
import type { SecurityHandler } from './crypto/security';

const NAME_SAFE = new Uint8Array(256);
for (let c = 0x21; c < 0x7f; c++) NAME_SAFE[c] = 1;
for (const c of '()<>[]{}/%#') NAME_SAFE[c.charCodeAt(0)] = 0;

function escapeName(name: string): string {
  let needs = false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c > 255 || !NAME_SAFE[c]) {
      needs = true;
      break;
    }
  }
  if (!needs) return name;
  const bytes = new TextEncoder().encode(name);
  let s = '';
  for (const c of bytes) {
    s += c < 256 && NAME_SAFE[c] ? String.fromCharCode(c) : '#' + c.toString(16).padStart(2, '0');
  }
  return s;
}

function literalString(bytes: Uint8Array): string {
  let s = '(';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    switch (c) {
      case 0x28:
        s += '\\(';
        break;
      case 0x29:
        s += '\\)';
        break;
      case 0x5c:
        s += '\\\\';
        break;
      case 10:
        s += '\\n';
        break;
      case 13:
        s += '\\r';
        break;
      default:
        s += String.fromCharCode(c);
    }
  }
  return s + ')';
}

export interface SerializeCtx {
  encryptString?: (b: Uint8Array) => Uint8Array;
}

/** Serializes to a latin-1 string where each char is one output byte. */
export function serializeObject(o: PdfObject | undefined, ctx?: SerializeCtx): string {
  if (o === null || o === undefined) return 'null';
  switch (typeof o) {
    case 'boolean':
      return o ? 'true' : 'false';
    case 'number':
      return formatNumber(o);
  }
  if (o instanceof PdfName) return '/' + escapeName(o.name);
  if (o instanceof PdfRef) return `${o.num} ${o.gen} R`;
  if (o instanceof PdfString) {
    const b = ctx?.encryptString ? ctx.encryptString(o.bytes) : o.bytes;
    return o.hex || ctx?.encryptString ? '<' + bytesToHex(b) + '>' : literalString(b);
  }
  if (Array.isArray(o)) {
    let s = '[';
    for (let i = 0; i < o.length; i++) {
      if (i) s += ' ';
      s += serializeObject(o[i], ctx);
    }
    return s + ']';
  }
  if (o instanceof PdfDict) {
    let s = '<<';
    const isSignature = ctx?.encryptString && (isName(o.get('Type'), 'Sig') || isName(o.get('Type'), 'DocTimeStamp'));
    for (const [k, v] of o.map) {
      if (v === undefined) continue;
      // A signature's value is excluded from encryption, or its byte range could never verify.
      s += '/' + escapeName(k) + ' ' + serializeObject(v, isSignature && k === 'Contents' ? undefined : ctx);
    }
    return s + '>>';
  }
  if (o instanceof PdfStream) return serializeObject(o.dict, ctx);
  return 'null';
}

export interface SaveOptions {
  /** Append-only update that leaves prior bytes untouched; required once a document is signed. */
  incremental?: boolean;
  /** Pack non-stream objects into object streams with a cross-reference stream (PDF 1.5+). */
  objectStreams?: boolean;
  /** Recompress plain/uncompressed streams on save. */
  compressStreams?: boolean;
  /** Drops objects unreachable from the trailer on a full save. */
  garbageCollect?: boolean;
  /** Stable output for tests: fixed /ID. */
  deterministic?: boolean;
}

function writeHeader(w: ByteWriter, version: string): void {
  w.write(`%PDF-${version}\n%\xE2\xE3\xCF\xD3\n`);
}

function fileId(doc: PdfDocument, deterministic: boolean, sizeHint: number): PdfArray {
  const prevId = doc.resolve(doc.trailer.get('ID'));
  const orig =
    Array.isArray(prevId) && prevId[0] instanceof PdfString
      ? (prevId[0] as PdfString).bytes
      : deterministic
        ? md5(latin1Bytes(`folio-${sizeHint}`))
        : randomBytes(16);
  const next = deterministic ? md5(concatBytes([orig, latin1Bytes(String(sizeHint))])) : randomBytes(16);
  return [PdfString.hexOf(orig), PdfString.hexOf(next)];
}

/** Walks references from the trailer to find objects that are still reachable. */
export function reachableObjects(doc: PdfDocument): Set<number> {
  const seen = new Set<number>();
  const stack: PdfObject[] = [];
  for (const key of ['Root', 'Info', 'Encrypt']) {
    const v = doc.trailer.get(key);
    if (v !== undefined) stack.push(v);
  }
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur instanceof PdfRef) {
      if (seen.has(cur.num)) continue;
      seen.add(cur.num);
      let o: PdfObject = null;
      try {
        o = doc.getObject(cur.num);
      } catch {
        continue;
      }
      if (o !== null) stack.push(o);
    } else if (Array.isArray(cur)) {
      for (const x of cur) if (x !== null && typeof x === 'object') stack.push(x);
    } else if (cur instanceof PdfDict) {
      for (const v of cur.map.values()) if (v !== null && typeof v === 'object') stack.push(v);
    } else if (cur instanceof PdfStream) {
      stack.push(cur.dict);
    }
  }
  return seen;
}

function compressible(s: PdfStream): boolean {
  return !s.dict.has('Filter') && !s.dict.has('F');
}

function writeIndirect(
  w: ByteWriter,
  num: number,
  gen: number,
  obj: PdfObject,
  sec: SecurityHandler | null,
  encryptDictNum: number | null,
  compress: boolean,
): void {
  const skipCrypt = !sec || num === encryptDictNum;
  const ctx: SerializeCtx | undefined = skipCrypt ? undefined : { encryptString: (b) => sec!.encryptString(b, num, gen) };
  w.write(`${num} ${gen} obj\n`);
  if (obj instanceof PdfStream) {
    let raw = obj.raw;
    const dict = obj.dict;
    if (compress && compressible(obj) && raw.length > 128 && !isName(dict.get('Type'), 'Metadata')) {
      const z = deflate(raw);
      if (z.length < raw.length) {
        raw = z;
        dict.set('Filter', N('FlateDecode'));
        obj.setRaw(z);
      }
    }
    const isXrefStream = isName(dict.get('Type'), 'XRef');
    const isPlainMetadata = isName(dict.get('Type'), 'Metadata') && sec && !sec.encryptMetadata;
    if (!skipCrypt && !isXrefStream && !isPlainMetadata) {
      const crypt = cryptFilterName(dict);
      if (crypt !== 'Identity') {
        raw = crypt ? sec!.encryptNamed(crypt, raw, num, gen) : isName(dict.get('Type'), 'EmbeddedFile') ? sec!.encryptEmbedded(raw, num, gen) : sec!.encryptStream(raw, num, gen);
      }
    }
    dict.set('Length', raw.length);
    w.write(serializeObject(dict, ctx));
    w.write('\nstream\n');
    w.writeBytes(raw);
    w.write('\nendstream');
  } else {
    w.write(serializeObject(obj, ctx));
  }
  w.write('\nendobj\n');
}

interface XrefRow {
  num: number;
  offset: number;
  gen: number;
  free?: boolean;
  /** Object stream container and index, for compressed entries. */
  stm?: { container: number; index: number };
}

function writeClassicXref(w: ByteWriter, rows: XrefRow[], trailer: PdfDict): void {
  const xrefPos = w.length;
  const sorted = [...rows].sort((a, b) => a.num - b.num);
  w.write('xref\n');
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].num === sorted[j].num + 1) j++;
    w.write(`${sorted[i].num} ${j - i + 1}\n`);
    for (let k = i; k <= j; k++) {
      const r = sorted[k];
      const off = String(r.offset).padStart(10, '0');
      const gen = String(r.gen).padStart(5, '0');
      w.write(`${off} ${gen} ${r.free ? 'f' : 'n'} \n`);
    }
    i = j + 1;
  }
  w.write('trailer\n');
  w.write(serializeObject(trailer));
  w.write(`\nstartxref\n${xrefPos}\n%%EOF\n`);
}

function writeXrefStream(w: ByteWriter, rows: XrefRow[], trailer: PdfDict, selfNum: number): void {
  const pos = w.length;
  const all: XrefRow[] = [...rows, { num: selfNum, offset: pos, gen: 0 }];
  const sorted = all.sort((a, b) => a.num - b.num);
  const maxOff = Math.max(...sorted.map((r) => (r.stm ? r.stm.container : r.offset)), 1);
  const w1 = Math.ceil(Math.log2(maxOff + 1) / 8) || 1;
  const maxG = Math.max(...sorted.map((r) => (r.stm ? r.stm.index : r.gen)), 1);
  const w2 = Math.ceil(Math.log2(maxG + 1) / 8) || 1;
  const index: number[] = [];
  const data = new Uint8Array(sorted.length * (1 + w1 + w2));
  let p = 0;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].num === sorted[j].num + 1) j++;
    index.push(sorted[i].num, j - i + 1);
    for (let k = i; k <= j; k++) {
      const r = sorted[k];
      const type = r.free ? 0 : r.stm ? 2 : 1;
      const f1 = r.stm ? r.stm.container : r.offset;
      const f2 = r.stm ? r.stm.index : r.gen;
      data[p++] = type;
      for (let b = w1 - 1; b >= 0; b--) data[p++] = Math.floor(f1 / Math.pow(256, b)) & 0xff;
      for (let b = w2 - 1; b >= 0; b--) data[p++] = (f2 >> (b * 8)) & 0xff;
    }
    i = j + 1;
  }
  const dict = trailer.clone();
  dict.set('Type', N('XRef'));
  dict.set('W', [1, w1, w2]);
  dict.set('Index', index);
  const z = deflate(data);
  dict.set('Filter', N('FlateDecode'));
  dict.set('Length', z.length);
  w.write(`${selfNum} 0 obj\n`);
  w.write(serializeObject(dict));
  w.write('\nstream\n');
  w.writeBytes(z);
  w.write(`\nendstream\nendobj\nstartxref\n${pos}\n%%EOF\n`);
}

function versionAtLeast(version: string, min: string): boolean {
  const [a, b] = version.split('.').map(Number);
  const [c, d] = min.split('.').map(Number);
  return a > c || (a === c && b >= d);
}

/** Saves a document, returning complete file bytes. Rebases the document so later incremental saves chain. */
export function saveDocument(doc: PdfDocument, opts: SaveOptions = {}): Uint8Array {
  for (const hook of doc.beforeSave) hook();
  // Redaction-class operations must leave no earlier revision behind, whatever the caller asked for.
  if (opts.incremental && !doc.forceFullSave) return saveIncremental(doc, opts);
  return saveFull(doc, { ...opts, garbageCollect: doc.forceFullSave ? true : opts.garbageCollect });
}

function saveIncremental(doc: PdfDocument, opts: SaveOptions): Uint8Array {
  if (doc.bytes.length === 0) return saveFull(doc, opts);
  if (doc.pendingSecurity !== undefined) {
    throw new Error('Changing encryption requires a full save, not an incremental update');
  }
  const dirty = doc.dirtyObjects();
  const deleted = doc.deletedObjects();
  const w = new ByteWriter(doc.bytes.length + 65536);
  w.writeBytes(doc.bytes);
  if (doc.bytes[doc.bytes.length - 1] !== 10) w.write('\n');
  const rows: XrefRow[] = [];
  const enc = doc.trailer.get('Encrypt');
  const encNum = isRef(enc) ? enc.num : null;
  for (const { num, gen, obj } of dirty) {
    rows.push({ num, offset: w.length, gen });
    writeIndirect(w, num, gen, obj, doc.security, encNum, opts.compressStreams !== false);
  }
  for (const num of deleted) rows.push({ num, offset: 0, gen: (doc.generationOf(num) + 1) & 0xffff, free: true });
  const prev = lastStartXref(doc.bytes);
  const trailer = new PdfDict();
  for (const key of ['Root', 'Info', 'Encrypt', 'ID']) {
    const v = doc.trailer.get(key);
    if (v !== undefined) trailer.set(key, v);
  }
  trailer.set('Size', doc.maxObjectNumber + 1);
  trailer.set('Prev', prev);
  trailer.set('ID', fileId(doc, !!opts.deterministic, w.length));
  // Follow the original file's cross-reference flavour: readers must accept either, but
  // mixing is a common source of validator complaints.
  const usesStream = !!opts.objectStreams || usesXrefStream(doc.bytes, prev);
  if (usesStream) {
    const self = doc.maxObjectNumber + 1;
    doc.reserveObjectNumbers(self);
    trailer.set('Size', self + 1);
    if (!rows.some((r) => r.free)) rows.push({ num: 0, offset: 0, gen: 65535, free: true });
    writeXrefStream(w, rows, trailer, self);
  } else {
    if (!rows.some((r) => r.num === 0)) rows.push({ num: 0, offset: 0, gen: 65535, free: true });
    writeClassicXref(w, rows, trailer);
  }
  const bytes = w.toBytes();
  doc.rebaseAfterSave(bytes);
  return bytes;
}

function usesXrefStream(b: Uint8Array, pos: number): boolean {
  let p = pos;
  while (p < b.length && (b[p] === 32 || b[p] === 10 || b[p] === 13 || b[p] === 9)) p++;
  return !(b[p] === 0x78 && b[p + 1] === 0x72 && b[p + 2] === 0x65 && b[p + 3] === 0x66);
}

function lastStartXref(b: Uint8Array): number {
  const start = Math.max(0, b.length - 2048);
  let s = '';
  for (let i = start; i < b.length; i++) s += String.fromCharCode(b[i]);
  const i = s.lastIndexOf('startxref');
  if (i < 0) return 0;
  const m = /startxref\s*(\d+)/.exec(s.slice(i));
  return m ? parseInt(m[1], 10) : 0;
}

function saveFull(doc: PdfDocument, opts: SaveOptions): Uint8Array {
  const gc = opts.garbageCollect !== false;
  let numbers: number[];
  if (gc) numbers = [...reachableObjects(doc)].sort((a, b) => a - b);
  else {
    doc.loadAll();
    numbers = doc.objectNumbers();
  }
  const sec = doc.pendingSecurity !== undefined ? doc.pendingSecurity : doc.security;
  const trailer = new PdfDict();
  for (const key of ['Root', 'Info']) {
    const v = doc.trailer.get(key);
    if (v !== undefined) trailer.set(key, v);
  }
  const id = fileId(doc, !!opts.deterministic, numbers.length);
  if (sec && doc.pendingSecurity) sec.bindFileId((id[0] as PdfString).bytes);
  trailer.set('ID', id);
  let encRef: PdfRef | null = null;
  if (doc.pendingSecurity === null) {
    // Removing security: drop the old encryption dictionary from the output.
    const old = doc.trailer.get('Encrypt');
    if (isRef(old)) numbers = numbers.filter((n) => n !== old.num);
  } else if (sec) {
    const encObj = sec.toDict();
    const existing = doc.trailer.get('Encrypt');
    if (doc.pendingSecurity === undefined && isRef(existing)) {
      encRef = existing;
    } else {
      if (isRef(existing)) numbers = numbers.filter((n) => n !== existing.num);
      encRef = doc.alloc(encObj);
      numbers.push(encRef.num);
    }
    trailer.set('Encrypt', encRef);
  }
  const needsStreams = !!opts.objectStreams;
  let version = doc.report.pdfVersion;
  if (needsStreams && !versionAtLeast(version, '1.5')) version = '1.5';
  if (sec && !versionAtLeast(version, sec.minPdfVersion())) version = sec.minPdfVersion();
  const catalogVersion = doc.nameOf(doc.catalog.get('Version'));
  if (catalogVersion && versionAtLeast(catalogVersion, version)) version = catalogVersion;

  const w = new ByteWriter(Math.max(1 << 16, doc.bytes.length));
  writeHeader(w, version);
  const rows: XrefRow[] = [{ num: 0, offset: 0, gen: 65535, free: true }];
  const encNum = encRef ? encRef.num : null;
  const compress = opts.compressStreams !== false;
  // Rewrites never keep stale generation numbers: readers tolerate both, tools prefer zero.
  const genOf = (n: number): number => doc.generationOf(n);

  if (needsStreams) {
    const packable: { num: number; obj: PdfObject }[] = [];
    for (const num of numbers) {
      const obj = doc.getObject(num);
      if (num === encNum || isStream(obj) || genOf(num) !== 0) {
        rows.push({ num, offset: w.length, gen: genOf(num) });
        writeIndirect(w, num, genOf(num), obj, sec, encNum, compress);
      } else packable.push({ num, obj });
    }
    const CHUNK = 200;
    for (let i = 0; i < packable.length; i += CHUNK) {
      const group = packable.slice(i, i + CHUNK);
      const container = doc.maxObjectNumber + 1;
      doc.reserveObjectNumbers(container);
      let head = '';
      let body = '';
      group.forEach((g, idx) => {
        head += `${g.num} ${body.length} `;
        // Strings inside object streams are protected by the stream's own encryption.
        body += serializeObject(g.obj) + '\n';
        rows.push({ num: g.num, offset: 0, gen: 0, stm: { container, index: idx } });
      });
      const payload = latin1Bytes(head + body);
      const z = deflate(payload);
      const stm = new PdfStream(
        new PdfDict({ Type: N('ObjStm'), N: group.length, First: head.length, Filter: N('FlateDecode'), Length: z.length }),
        z,
      );
      rows.push({ num: container, offset: w.length, gen: 0 });
      writeIndirect(w, container, 0, stm, sec, encNum, false);
    }
    const self = doc.maxObjectNumber + 1;
    doc.reserveObjectNumbers(self);
    trailer.set('Size', self + 1);
    writeXrefStream(w, rows, trailer, self);
  } else {
    for (const num of numbers) {
      const obj = doc.getObject(num);
      rows.push({ num, offset: w.length, gen: genOf(num) });
      writeIndirect(w, num, genOf(num), obj, sec, encNum, compress);
    }
    trailer.set('Size', numbers.reduce((a, b) => Math.max(a, b), 0) + 1);
    writeClassicXref(w, rows, trailer);
  }
  return w.toBytes();
}

export function isPdfArray(o: unknown): o is PdfArray {
  return isArr(o);
}
export const isPdfDict = isDict;
