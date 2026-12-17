import { EOF, Keyword, Lexer, isWhitespace } from './lexer';
import {
  N,
  PasswordError,
  RightsServerError,
  PdfArray,
  PdfDict,
  PdfError,
  PdfObject,
  PdfRef,
  PdfStream,
  PdfString,
  isArr,
  isDict,
  isName,
  isRef,
  isStream,
  latin1Bytes,
  latin1String,
} from './objects';
import { decodeStreamData, newStream, setStreamData, streamBytes } from './filters';
import { SecurityHandler } from './crypto/security';
import { serializeObject } from './writer';

export interface XrefEntry {
  type: 'free' | 'offset' | 'compressed';
  offset: number; // Byte offset, or the container object number when compressed.
  gen: number; // Generation, or the index in the object stream when compressed.
}

export interface LoadOptions {
  password?: string;
  /** Opens certificate-secured files: tried against each recipient record. */
  certificateKey?: (handler: SecurityHandler, resolve: (o: unknown) => unknown) => boolean;
  /** Skips cross-reference parsing and reconstructs from an object scan. */
  forceRecovery?: boolean;
}

export interface LoadReport {
  recovered: boolean;
  warnings: string[];
  pdfVersion: string;
  linearized: boolean;
  revisions: number;
}

interface LoadedObject {
  obj: PdfObject;
  gen: number;
  /** Serialized form at load time, used to detect in-place edits for incremental saves. */
  snapshot: string | null;
  streamRev: number;
}

/** Encryption run by a service, as against a password or a certificate. The key is the service's to give. */
const RIGHTS_MANAGERS: Record<string, string> = {
  MicrosoftIRMServices: 'Microsoft Information Protection',
  'Adobe.APS': 'Adobe Experience Manager rights management',
  'Adobe.APS.1': 'Adobe Experience Manager rights management',
  EBX_HANDLER: 'Adobe digital rights management',
  FOPN_fLock: 'FileOpen rights management',
  FOPN_foweb: 'FileOpen rights management',
  LockLizard: 'Locklizard rights management',
  'Vitrium.Security': 'Vitrium rights management',
};

export class PdfDocument {
  bytes: Uint8Array;
  trailer: PdfDict = new PdfDict();
  xref = new Map<number, XrefEntry>();
  private cache = new Map<number, LoadedObject>();
  private objStmCache = new Map<number, Map<number, PdfObject>>();
  private deleted = new Set<number>();
  private created = new Set<number>();
  private nextObjNum = 1;
  security: SecurityHandler | null = null;
  /** Non-null after a user changes encryption; applied on the next full save. */
  pendingSecurity: SecurityHandler | null | undefined = undefined;
  report: LoadReport = { recovered: false, warnings: [], pdfVersion: '1.7', linearized: false, revisions: 1 };
  /** Set by operations whose old data must not survive, such as redaction: incremental saves become full. */
  forceFullSave = false;
  /** Hooks run just before serialization: e.g. finalizing font subsets. */
  readonly beforeSave: Array<() => void> = [];

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  static create(version = '1.7'): PdfDocument {
    const doc = new PdfDocument(new Uint8Array(0));
    doc.report.pdfVersion = version;
    const pages = doc.alloc(new PdfDict({ Type: N('Pages'), Kids: [], Count: 0 }));
    const root = doc.alloc(new PdfDict({ Type: N('Catalog'), Pages: pages }));
    doc.trailer.set('Root', root);
    return doc;
  }

  static load(bytes: Uint8Array, opts: LoadOptions = {}): PdfDocument {
    const doc = new PdfDocument(bytes);
    doc.readHeader();
    let ok = false;
    if (!opts.forceRecovery) {
      try {
        doc.readXrefChain();
        doc.setupEncryption(opts.password ?? '', opts.certificateKey);
        ok = doc.validateRoot();
      } catch (e) {
        if (e instanceof PasswordError || (e instanceof PdfError && (e.code === 'CERTIFICATE_REQUIRED' || e.code === 'RIGHTS_SERVER'))) throw e;
        doc.report.warnings.push(`xref parse failed: ${(e as Error).message}`);
      }
    }
    if (!ok) {
      doc.report.recovered = true;
      doc.cache.clear();
      doc.objStmCache.clear();
      doc.security = null;
      doc.rebuildXref();
      doc.setupEncryption(opts.password ?? '', opts.certificateKey);
      if (!doc.validateRoot()) throw new PdfError('Could not find a valid document catalog', 'NO_CATALOG');
    }
    doc.computeNextObjNum();
    doc.detectLinearized();
    return doc;
  }

  // ------------------------------------------------------------------ header / xref

  private readHeader(): void {
    const head = latin1String(this.bytes, 0, Math.min(1024, this.bytes.length));
    const m = /%PDF-(\d+\.\d+)/.exec(head);
    if (m) {
      this.report.pdfVersion = m[1];
      if (m.index > 0) this.report.warnings.push(`${m.index} bytes of junk before the header`);
    } else this.report.warnings.push('Missing %PDF header');
    this.headerOffset = m ? m.index : 0;
  }
  private headerOffset = 0;
  private hybridOverride = false;

  private findStartXref(): number {
    const b = this.bytes;
    const start = Math.max(0, b.length - 2048);
    const tail = latin1String(b, start, b.length);
    const idx = tail.lastIndexOf('startxref');
    if (idx < 0) throw new PdfError('startxref not found', 'NO_STARTXREF');
    const m = /startxref\s*(\d+)/.exec(tail.slice(idx));
    if (!m) throw new PdfError('Malformed startxref', 'BAD_STARTXREF');
    return parseInt(m[1], 10);
  }

  private readXrefChain(): void {
    const seen = new Set<number>();
    let offset: number | null = this.findStartXref();
    let first = true;
    const queue: number[] = [];
    let revisions = 0;
    while (offset !== null || queue.length) {
      if (offset === null) offset = queue.shift()!;
      if (seen.has(offset)) {
        offset = null;
        continue;
      }
      seen.add(offset);
      revisions++;
      const sect: { trailer: PdfDict } = this.readXrefSection(offset + this.headerOffset);
      if (first) {
        this.trailer = sect.trailer;
        first = false;
      }
      const hyb = sect.trailer.get('XRefStm');
      if (typeof hyb === 'number' && !seen.has(hyb)) {
        // Hybrid-reference files: the stream section takes precedence over /Prev.
        seen.add(hyb);
        try {
          this.hybridOverride = true;
          this.readXrefSection(hyb + this.headerOffset);
        } catch (e) {
          this.report.warnings.push(`Bad /XRefStm: ${(e as Error).message}`);
        } finally {
          this.hybridOverride = false;
        }
      }
      const prev = sect.trailer.get('Prev');
      offset = typeof prev === 'number' ? prev : null;
    }
    this.report.revisions = revisions;
  }

  private readXrefSection(pos: number): { trailer: PdfDict } {
    const lex = new Lexer(this.bytes, pos);
    lex.skipWs();
    if (latin1String(this.bytes, lex.pos, lex.pos + 4) === 'xref') {
      lex.pos += 4;
      return { trailer: this.readXrefTable(lex) };
    }
    return { trailer: this.readXrefStream(lex.pos) };
  }

  private readXrefTable(lex: Lexer): PdfDict {
    const b = this.bytes;
    for (;;) {
      lex.skipWs();
      const save = lex.pos;
      const t = lex.nextToken();
      if (t instanceof Keyword && t.value === 'trailer') break;
      if (typeof t !== 'number') {
        lex.pos = save;
        throw new PdfError('Malformed xref table', 'BAD_XREF');
      }
      let first = t;
      const count = lex.nextToken();
      if (typeof count !== 'number') throw new PdfError('Malformed xref subsection', 'BAD_XREF');
      for (let i = 0; i < count; i++) {
        lex.skipWs();
        // Entries are nominally fixed-width, but malformed spacing is common: tokenise.
        const off = lex.nextToken();
        const gen = lex.nextToken();
        const kind = lex.nextToken();
        if (typeof off !== 'number' || typeof gen !== 'number' || !(kind instanceof Keyword)) {
          throw new PdfError('Malformed xref entry', 'BAD_XREF');
        }
        // A common defect: subsections that start at 1 while the first entry is the free-list head.
        if (i === 0 && first === 1 && kind.value === 'f' && gen === 65535) first = 0;
        const num = first + i;
        if (this.xref.has(num)) continue; // Newer sections are read first and win.
        if (kind.value === 'n') this.xref.set(num, { type: 'offset', offset: off + this.headerOffset, gen });
        else this.xref.set(num, { type: 'free', offset: 0, gen });
      }
    }
    void b;
    const dict = lex.parseObject();
    if (!isDict(dict)) throw new PdfError('Missing trailer dictionary', 'BAD_XREF');
    return dict;
  }

  private readXrefStream(pos: number): PdfDict {
    const parsed = this.parseIndirectAt(pos, false);
    if (!parsed || !isStream(parsed.obj)) throw new PdfError('Expected a cross-reference stream', 'BAD_XREF');
    const s = parsed.obj;
    const d = s.dict;
    const w = d.get('W');
    if (!isArr(w)) throw new PdfError('Xref stream without /W', 'BAD_XREF');
    const [w0, w1, w2] = w as number[];
    const size = d.get('Size') as number;
    const index = isArr(d.get('Index')) ? (d.get('Index') as number[]) : [0, size];
    const data = streamBytes(s, (o) => o);
    const stride = w0 + w1 + w2;
    let p = 0;
    const read = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + data[p++];
      return v;
    };
    for (let i = 0; i + 1 < index.length; i += 2) {
      const start = index[i];
      const count = index[i + 1];
      for (let j = 0; j < count; j++) {
        if (p + stride > data.length) {
          this.report.warnings.push(`Cross-reference stream ends before entry ${start + j}`);
          break;
        }
        const type = w0 === 0 ? 1 : read(w0);
        const f1 = read(w1);
        const f2 = w2 === 0 ? 0 : read(w2);
        const num = start + j;
        // In a hybrid file the table marks stream-resident objects as free; the stream section reveals them.
        const existing = this.xref.get(num);
        if (existing && !(this.hybridOverride && existing.type === 'free')) continue;
        if (type === 0) this.xref.set(num, { type: 'free', offset: 0, gen: f2 });
        else if (type === 1) this.xref.set(num, { type: 'offset', offset: f1 + this.headerOffset, gen: f2 });
        else if (type === 2) this.xref.set(num, { type: 'compressed', offset: f1, gen: f2 });
      }
    }
    return d;
  }

  private validateRoot(): boolean {
    const root = this.resolve(this.trailer.get('Root'));
    if (!isDict(root)) return false;
    const pages = this.resolve(root.get('Pages'));
    return isDict(pages);
  }

  /** Scan-based reconstruction for damaged files. */
  private rebuildXref(): void {
    this.xref.clear();
    const b = this.bytes;
    const n = b.length;
    let lastTrailer: PdfDict | null = null;
    let rootCandidate: PdfRef | null = null;
    const objRe = (p: number): { num: number; gen: number; after: number } | null => {
      // Matches "<num> <gen> obj" with p at the first digit.
      let i = p;
      let num = 0;
      let d = 0;
      while (i < n && b[i] >= 0x30 && b[i] <= 0x39 && d < 10) {
        num = num * 10 + b[i++] - 0x30;
        d++;
      }
      if (d === 0 || !isWhitespace(b[i])) return null;
      while (isWhitespace(b[i])) i++;
      let gen = 0;
      d = 0;
      while (i < n && b[i] >= 0x30 && b[i] <= 0x39 && d < 6) {
        gen = gen * 10 + b[i++] - 0x30;
        d++;
      }
      if (d === 0 || !isWhitespace(b[i])) return null;
      while (isWhitespace(b[i])) i++;
      if (b[i] === 0x6f && b[i + 1] === 0x62 && b[i + 2] === 0x6a) return { num, gen, after: i + 3 };
      return null;
    };
    let i = 0;
    const objStms: number[] = [];
    while (i < n) {
      const c = b[i];
      const prevWs = i === 0 || isWhitespace(b[i - 1]) || b[i - 1] === 0x3e || b[i - 1] === 0x6a /* j of endobj */;
      if (c >= 0x30 && c <= 0x39 && prevWs) {
        const m = objRe(i);
        if (m) {
          this.xref.set(m.num, { type: 'offset', offset: i, gen: m.gen });
          i = m.after;
          // Skip stream bodies to avoid false positives inside binary data.
          const look = latin1String(b, i, Math.min(n, i + 4096));
          const streamAt = look.indexOf('stream');
          const endobjAt = look.indexOf('endobj');
          // Files can omit endobj, so the next object's stream must not be mistaken for this one's.
          const nextObj = /\d+\s+\d+\s+obj/.exec(look);
          const ownsStream = streamAt >= 0 && (endobjAt < 0 || streamAt < endobjAt) && (!nextObj || streamAt < nextObj.index) && look.slice(Math.max(0, streamAt - 3), streamAt) !== 'end';
          if (ownsStream) {
            if (/\/Type\s*\/ObjStm/.test(look.slice(0, streamAt))) objStms.push(m.num);
            const end = indexOfBytes(b, ENDSTREAM, i + streamAt);
            if (end > 0) i = end + 9;
          }
          continue;
        }
      } else if (c === 0x74 && b[i + 1] === 0x72 && latin1String(b, i, i + 7) === 'trailer') {
        const lex = new Lexer(b, i + 7);
        try {
          const d = lex.parseObject();
          if (isDict(d)) {
            if (d.has('Root') || !lastTrailer) lastTrailer = lastTrailer && !d.has('Root') ? lastTrailer : d;
            i = lex.pos;
            continue;
          }
        } catch {
          /* keep scanning */
        }
      }
      i++;
    }
    // Objects inside object streams, then xref-stream trailers, then a catalog hunt.
    for (const num of objStms) {
      try {
        const entries = this.objStmEntries(num);
        let idx = 0;
        for (const objNum of entries.order) {
          if (!this.xref.has(objNum)) this.xref.set(objNum, { type: 'compressed', offset: num, gen: idx });
          idx++;
        }
      } catch {
        /* a broken object stream only loses its own members */
      }
    }
    const all = [...this.xref.keys()].sort((a, b2) => a - b2);
    for (const num of all) {
      let o: PdfObject | undefined;
      try {
        o = this.getObject(num);
      } catch {
        continue;
      }
      const d = isStream(o) ? o.dict : o;
      if (isDict(d)) {
        const t = d.get('Type');
        if (isName(t, 'Catalog')) rootCandidate = new PdfRef(num, this.xref.get(num)!.gen);
        if (isName(t, 'XRef') && d.has('Root') && !lastTrailer) lastTrailer = d;
      }
    }
    const trailer = lastTrailer ? lastTrailer.clone() : new PdfDict();
    // A trailer whose /Root points at some other dictionary loses to a real catalog.
    const declared = this.dictOf(trailer.get('Root'));
    if (rootCandidate && (!declared || !isDict(this.resolve(declared.get('Pages'))))) trailer.set('Root', rootCandidate);
    trailer.delete('Prev');
    trailer.delete('XRefStm');
    this.trailer = trailer;
    this.report.warnings.push(`Rebuilt cross-reference table from ${this.xref.size} objects`);
  }

  private computeNextObjNum(): void {
    let max = 0;
    for (const k of this.xref.keys()) if (k > max) max = k;
    const size = this.trailer.get('Size');
    if (typeof size === 'number' && size - 1 > max) max = size - 1;
    this.nextObjNum = max + 1;
  }

  private detectLinearized(): void {
    const lex = new Lexer(this.bytes, 0, Math.min(this.bytes.length, 2048));
    try {
      for (let i = 0; i < 4; i++) {
        const t = lex.parseObject();
        if (isDict(t)) {
          this.report.linearized = t.has('Linearized');
          return;
        }
      }
    } catch {
      /* not linearized */
    }
  }

  // ------------------------------------------------------------------ encryption

  private setupEncryption(password: string, certificateKey?: LoadOptions['certificateKey']): void {
    const enc = this.trailer.get('Encrypt');
    if (enc === undefined || enc === null) return;
    const encDict = this.resolveNoDecrypt(enc);
    if (!isDict(encDict)) return;
    const idArr = this.resolve(this.trailer.get('ID'));
    const id0 = isArr(idArr) && idArr[0] instanceof PdfString ? (idArr[0] as PdfString).bytes : new Uint8Array(0);
    const handler = SecurityHandler.fromDict(encDict, id0, (o) => this.resolveNoDecrypt(o));
    if (isRef(enc)) handler.encryptDictObjNum = enc.num;
    const managed = RIGHTS_MANAGERS[handler.filterName];
    if (managed) throw new PdfError(`This document is protected by ${managed}. It opens only in an application signed in to that service, which Folio cannot do.`, 'RIGHTS_MANAGED');
    if (handler.filterName !== 'Standard') {
      // Recipients unwrap the key with their private key; no key means no access.
      if (!certificateKey || !certificateKey(handler, (o) => this.resolveNoDecrypt(o as PdfObject))) {
        throw new PdfError('This document is secured for specific recipients', 'CERTIFICATE_REQUIRED');
      }
    } else if (!handler.authenticate(password)) {
      if (handler.rights) throw new RightsServerError(handler.rights.server, handler.rights.id);
      throw new PasswordError();
    }
    this.security = handler;
    // Anything parsed before the key was known may hold undecrypted strings.
    this.cache.clear();
    this.objStmCache.clear();
  }

  private resolveNoDecrypt(o: PdfObject | undefined): PdfObject | undefined {
    return isRef(o) ? this.getObject(o.num) : o;
  }

  // ------------------------------------------------------------------ object access

  private parseIndirectAt(offset: number, decrypt: boolean): { obj: PdfObject; num: number; gen: number } | null {
    const lex = new Lexer(this.bytes, offset);
    const numT = lex.nextToken();
    const genT = lex.nextToken();
    const kw = lex.nextToken();
    if (typeof numT !== 'number' || typeof genT !== 'number' || !(kw instanceof Keyword) || kw.value !== 'obj') {
      return null;
    }
    const sec = decrypt && this.security && this.security.encryptDictObjNum !== numT ? this.security : null;
    if (sec) lex.stringFilter = (b) => sec.decryptString(b, numT, genT);
    const value = lex.parseObject();
    if (value === EOF || value instanceof Keyword) return { obj: null, num: numT, gen: genT };
    if (isDict(value)) {
      lex.skipWs();
      const save = lex.pos;
      const t = lex.nextToken();
      if (t instanceof Keyword && t.value === 'stream') {
        return { obj: this.readStreamBody(lex, value, numT, genT, sec), num: numT, gen: genT };
      }
      lex.pos = save;
    }
    return { obj: value as PdfObject, num: numT, gen: genT };
  }

  private readStreamBody(lex: Lexer, dict: PdfDict, num: number, gen: number, sec: SecurityHandler | null): PdfStream {
    const b = this.bytes;
    let p = lex.pos;
    // Exactly one EOL follows the keyword; tolerate a lone CR or stray spaces.
    while (b[p] === 0x20) p++;
    if (b[p] === 13) {
      p++;
      if (b[p] === 10) p++;
    } else if (b[p] === 10) p++;
    let len = dict.get('Length');
    if (isRef(len)) {
      try {
        len = this.resolve(len);
      } catch {
        len = undefined;
      }
    }
    let end = -1;
    if (typeof len === 'number' && len >= 0 && p + len <= b.length) {
      // Verify "endstream" appears where the declared length says it does.
      let q = p + len;
      let tries = 0;
      while (q < b.length && isWhitespace(b[q]) && tries++ < 4) q++;
      if (matchAt(b, q, ENDSTREAM)) end = p + len;
    }
    if (end < 0) {
      const es = indexOfBytes(b, ENDSTREAM, p);
      if (es >= 0) {
        end = es;
        if (end > p && b[end - 1] === 10) end--;
        if (end > p && b[end - 1] === 13) end--;
      } else {
        const eo = indexOfBytes(b, ENDOBJ, p);
        end = eo >= 0 ? eo : b.length;
      }
    }
    const raw = b.subarray(p, end);
    const type = dict.get('Type');
    const isXref = isName(type, 'XRef');
    if (sec && !isXref && !(isName(type, 'Metadata') && !sec.encryptMetadata)) {
      const crypt = cryptFilterName(dict);
      if (crypt === 'Identity') return new PdfStream(dict, raw);
      const embedded = isName(type, 'EmbeddedFile');
      return new PdfStream(dict, () => (crypt ? sec.decryptNamed(crypt, raw, num, gen) : embedded ? sec.decryptEmbedded(raw, num, gen) : sec.decryptStream(raw, num, gen)));
    }
    return new PdfStream(dict, raw);
  }

  private objStmEntries(containerNum: number): { order: number[]; objects: Map<number, PdfObject> } {
    const stm = this.getObject(containerNum);
    if (!isStream(stm)) throw new PdfError(`Object ${containerNum} is not an object stream`, 'BAD_OBJSTM');
    const n = this.resolve(stm.dict.get('N')) as number;
    const first = this.resolve(stm.dict.get('First')) as number;
    const data = decodeStreamData(stm.raw, stm.dict, (o) => this.resolve(o)).data;
    const lex = new Lexer(data);
    const nums: number[] = [];
    const offs: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = lex.nextToken();
      const c = lex.nextToken();
      if (typeof a !== 'number' || typeof c !== 'number') break;
      nums.push(a);
      offs.push(c);
    }
    const objects = new Map<number, PdfObject>();
    for (let i = 0; i < nums.length; i++) {
      const l2 = new Lexer(data, first + offs[i]);
      const v = l2.parseObject();
      if (v !== EOF && !(v instanceof Keyword)) objects.set(nums[i], v as PdfObject);
    }
    return { order: nums, objects };
  }

  getObject(num: number): PdfObject {
    const c = this.cache.get(num);
    if (c) return c.obj;
    if (this.deleted.has(num)) return null;
    const e = this.xref.get(num);
    if (!e || e.type === 'free') return null;
    let obj: PdfObject = null;
    let gen = e.gen;
    if (e.type === 'offset') {
      let parsed = this.parseIndirectAt(e.offset, true);
      if (!parsed || parsed.num !== num) {
        // Offsets are often off by a few bytes in damaged files: search nearby.
        parsed = this.findObjectNear(e.offset, num);
      }
      if (parsed) obj = parsed.obj;
    } else {
      gen = 0;
      let members = this.objStmCache.get(e.offset);
      if (!members) {
        members = this.objStmEntries(e.offset).objects;
        this.objStmCache.set(e.offset, members);
      }
      obj = members.get(num) ?? null;
    }
    this.cache.set(num, this.track(obj, gen));
    return obj;
  }

  private findObjectNear(offset: number, num: number): { obj: PdfObject; num: number; gen: number } | null {
    const needle = latin1Bytes(`${num} `);
    const start = Math.max(0, offset - 64);
    const end = Math.min(this.bytes.length, offset + 64);
    for (let p = start; p < end; p++) {
      if (matchAt(this.bytes, p, needle) && (p === 0 || !(this.bytes[p - 1] >= 0x30 && this.bytes[p - 1] <= 0x39))) {
        const r = this.parseIndirectAt(p, true);
        if (r && r.num === num) return r;
      }
    }
    return null;
  }

  private track(obj: PdfObject, gen: number): LoadedObject {
    return { obj, gen, snapshot: snapshotOf(obj), streamRev: isStream(obj) ? obj.revision : 0 };
  }

  /** Follows indirect references until a direct object, with cycle protection. */
  resolve<T extends PdfObject = PdfObject>(o: PdfObject | undefined): T | undefined {
    let cur = o;
    let hops = 0;
    while (cur instanceof PdfRef) {
      if (++hops > 64) return undefined;
      cur = this.getObject(cur.num);
    }
    return (cur as T) ?? undefined;
  }

  dictOf(o: PdfObject | undefined): PdfDict | undefined {
    const r = this.resolve(o);
    if (isDict(r)) return r;
    if (isStream(r)) return r.dict;
    return undefined;
  }
  arrayOf(o: PdfObject | undefined): PdfArray | undefined {
    const r = this.resolve(o);
    return isArr(r) ? r : undefined;
  }
  numberOf(o: PdfObject | undefined, fallback: number): number;
  numberOf(o: PdfObject | undefined): number | undefined;
  numberOf(o: PdfObject | undefined, fallback?: number): number | undefined {
    const r = this.resolve(o);
    return typeof r === 'number' ? r : fallback;
  }
  nameOf(o: PdfObject | undefined): string | undefined {
    const r = this.resolve(o);
    return isName(r) ? r.name : undefined;
  }
  textOf(o: PdfObject | undefined): string | undefined {
    const r = this.resolve(o);
    if (r instanceof PdfString) return r.toText();
    if (isName(r)) return r.name;
    return undefined;
  }

  // ------------------------------------------------------------------ mutation

  alloc(obj: PdfObject): PdfRef {
    const num = this.nextObjNum++;
    this.cache.set(num, { obj, gen: 0, snapshot: null, streamRev: -1 });
    this.created.add(num);
    return new PdfRef(num, 0);
  }

  /** Replaces the object behind a reference. In-place edits to dicts are detected automatically at save. */
  put(ref: PdfRef, obj: PdfObject): void {
    const cur = this.cache.get(ref.num);
    if (cur) {
      cur.obj = obj;
      cur.snapshot = null;
    } else {
      this.getObject(ref.num);
      const again = this.cache.get(ref.num);
      if (again) {
        again.obj = obj;
        again.snapshot = null;
      } else this.cache.set(ref.num, { obj, gen: ref.gen, snapshot: null, streamRev: -1 });
    }
    this.deleted.delete(ref.num);
  }

  free(ref: PdfRef): void {
    this.deleted.add(ref.num);
    this.cache.delete(ref.num);
  }

  get catalog(): PdfDict {
    const r = this.dictOf(this.trailer.get('Root'));
    if (!r) throw new PdfError('Document has no catalog', 'NO_CATALOG');
    return r;
  }

  /** The dictionary at a catalog key, created when missing. */
  catalogDict(key: string): PdfDict {
    let d = this.dictOf(this.catalog.get(key));
    if (!d) {
      d = new PdfDict();
      this.catalog.set(key, this.alloc(d));
    }
    return d;
  }

  get info(): PdfDict {
    let d = this.dictOf(this.trailer.get('Info'));
    if (!d) {
      d = new PdfDict();
      this.trailer.set('Info', this.alloc(d));
    }
    return d;
  }

  streamData(s: PdfStream): Uint8Array {
    return decodeStreamData(s.raw, s.dict, (o) => this.resolve(o)).data;
  }

  /** Forces every known object to be parsed: used by full saves and analysis passes. */
  loadAll(): void {
    for (const num of this.xref.keys()) {
      try {
        this.getObject(num);
      } catch (e) {
        this.report.warnings.push(`Object ${num}: ${(e as Error).message}`);
      }
    }
  }

  /** Numbers of all live objects. */
  objectNumbers(): number[] {
    const set = new Set<number>();
    for (const [n, e] of this.xref) if (e.type !== 'free' && !this.deleted.has(n)) set.add(n);
    for (const n of this.cache.keys()) if (!this.deleted.has(n)) set.add(n);
    return [...set].sort((a, b) => a - b);
  }

  generationOf(num: number): number {
    return this.cache.get(num)?.gen ?? this.xref.get(num)?.gen ?? 0;
  }

  /** Objects changed since load: new, replaced, edited in place, or with new stream data. */
  dirtyObjects(): { num: number; gen: number; obj: PdfObject }[] {
    const out: { num: number; gen: number; obj: PdfObject }[] = [];
    for (const [num, c] of this.cache) {
      if (this.deleted.has(num)) continue;
      const changed =
        c.snapshot === null ||
        (isStream(c.obj) && c.obj.revision !== c.streamRev) ||
        snapshotOf(c.obj) !== c.snapshot;
      if (changed) out.push({ num, gen: c.gen, obj: c.obj });
    }
    return out.sort((a, b) => a.num - b.num);
  }

  deletedObjects(): number[] {
    return [...this.deleted].filter((n) => this.xref.has(n)).sort((a, b) => a - b);
  }

  /** Marks everything clean after a save re-bases the document on new bytes. */
  rebaseAfterSave(bytes: Uint8Array): void {
    this.bytes = bytes;
    for (const [, c] of this.cache) {
      c.snapshot = snapshotOf(c.obj);
      c.streamRev = isStream(c.obj) ? c.obj.revision : 0;
    }
    this.created.clear();
  }

  get maxObjectNumber(): number {
    return this.nextObjNum - 1;
  }
  reserveObjectNumbers(upTo: number): void {
    if (upTo >= this.nextObjNum) this.nextObjNum = upTo + 1;
  }

  newStream(data: Uint8Array, dict?: PdfDict, opts?: { compress?: boolean }): PdfRef {
    return this.alloc(newStream(data, dict, opts));
  }

  setStreamData(s: PdfStream, data: Uint8Array, opts?: { compress?: boolean }): void {
    setStreamData(s, data, opts);
  }
}

/** The crypt filter a stream asks for by name, if it carries one (ISO 32000 7.4.10). */
export function cryptFilterName(dict: PdfDict): string | null {
  const f = dict.get('Filter');
  const first = isArr(f) ? f[0] : f;
  if (!isName(first, 'Crypt')) return null;
  const dp = dict.get('DecodeParms');
  const p = isArr(dp) ? dp[0] : dp;
  const name = isDict(p) ? p.get('Name') : null;
  return isName(name) ? name.name : 'Identity';
}

const ENDSTREAM = latin1Bytes('endstream');
const ENDOBJ = latin1Bytes('endobj');

function snapshotOf(o: PdfObject): string {
  return serializeObject(isStream(o) ? o.dict : o);
}

export function matchAt(b: Uint8Array, p: number, needle: Uint8Array): boolean {
  if (p < 0 || p + needle.length > b.length) return false;
  for (let i = 0; i < needle.length; i++) if (b[p + i] !== needle[i]) return false;
  return true;
}

export function indexOfBytes(b: Uint8Array, needle: Uint8Array, from = 0): number {
  const first = needle[0];
  const last = b.length - needle.length;
  let p = from;
  while (p <= last) {
    p = b.indexOf(first, p);
    if (p < 0 || p > last) return -1;
    if (matchAt(b, p, needle)) return p;
    p++;
  }
  return -1;
}

export function lastIndexOfBytes(b: Uint8Array, needle: Uint8Array, from = b.length - needle.length): number {
  for (let p = Math.min(from, b.length - needle.length); p >= 0; p--) if (matchAt(b, p, needle)) return p;
  return -1;
}

/** The Folio server that holds a document's key, read without the key. Null for a document that is not protected that way. */
export function rightsServerOf(bytes: Uint8Array): { server: string; id: string } | null {
  try {
    PdfDocument.load(bytes);
    return null;
  } catch (e) {
    return e instanceof RightsServerError ? { server: e.server, id: e.rightsId } : null;
  }
}
