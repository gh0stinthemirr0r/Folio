import { EOF, Keyword, Lexer, isWhitespace } from '../lexer';
import { ByteWriter, N, PdfDict, PdfName, PdfObject, latin1Bytes } from '../objects';
import { serializeObject } from '../writer';

export interface InlineImage {
  dict: PdfDict;
  data: Uint8Array;
}

export interface ContentOp {
  op: string;
  args: PdfObject[];
  inline?: InlineImage;
}

const INLINE_KEYS: Record<string, string> = {
  BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', H: 'Height', IM: 'ImageMask', I: 'Interpolate', W: 'Width',
};
const INLINE_CS: Record<string, string> = { G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', I: 'Indexed' };

function normalizeInlineDict(d: PdfDict): PdfDict {
  const out = new PdfDict();
  for (const [k, v] of d.map) out.set(INLINE_KEYS[k] ?? k, v);
  const cs = out.get('ColorSpace');
  if (cs instanceof PdfName && INLINE_CS[cs.name]) out.set('ColorSpace', N(INLINE_CS[cs.name]));
  return out;
}

const componentsOf = (cs: PdfObject | undefined): number => {
  if (cs instanceof PdfName) {
    if (cs.name === 'DeviceRGB') return 3;
    if (cs.name === 'DeviceCMYK') return 4;
    return 1;
  }
  return 1;
};

function readInlineImage(lex: Lexer): InlineImage {
  const dict0 = new PdfDict();
  for (;;) {
    const k = lex.nextToken();
    if (k === EOF) break;
    if (k instanceof Keyword && k.value === 'ID') break;
    if (!(k instanceof PdfName)) continue;
    const v = lex.parseObject();
    if (v !== EOF && !(v instanceof Keyword)) dict0.set(k.name, v as PdfObject);
  }
  const dict = normalizeInlineDict(dict0);
  const buf = lex.buf;
  let p = lex.pos;
  if (isWhitespace(buf[p])) p++;
  const start = p;
  let end = -1;
  const hasFilter = dict.has('Filter');
  if (!hasFilter) {
    // Unfiltered data has a computable length, which avoids false "EI" matches in image bytes.
    const w = dict.get('Width') as number;
    const h = dict.get('Height') as number;
    const mask = dict.get('ImageMask') === true;
    const bpc = mask ? 1 : ((dict.get('BitsPerComponent') as number) ?? 8);
    const comps = mask ? 1 : componentsOf(dict.get('ColorSpace'));
    if (typeof w === 'number' && typeof h === 'number') {
      const len = (((w * bpc * comps + 7) >> 3) * h) | 0;
      let q = start + len;
      while (q < buf.length && isWhitespace(buf[q])) q++;
      if (buf[q] === 0x45 && buf[q + 1] === 0x49) {
        end = start + len;
        lex.pos = q + 2;
      }
    }
  }
  if (end < 0) {
    // Scan for "EI" delimited by whitespace, followed by something that looks like content.
    let q = start;
    for (; q < buf.length - 1; q++) {
      if (buf[q] === 0x45 && buf[q + 1] === 0x49 && (q === start || isWhitespace(buf[q - 1])) && (q + 2 >= buf.length || isWhitespace(buf[q + 2]))) {
        let plausible = true;
        for (let i = q + 3; i < Math.min(buf.length, q + 13); i++) {
          const c = buf[i];
          if (c > 0x7e || (c < 0x20 && !isWhitespace(c))) {
            plausible = false;
            break;
          }
        }
        if (plausible) break;
      }
    }
    end = q > start && isWhitespace(buf[q - 1]) ? q - 1 : q;
    lex.pos = Math.min(buf.length, q + 2);
  }
  return { dict, data: buf.subarray(start, end) };
}

/** Tokenizes a content stream into operators with their operands (§7.8.2). */
export function parseContentStream(bytes: Uint8Array, opts: { maxOps?: number } = {}): ContentOp[] {
  const lex = new Lexer(bytes);
  lex.allowRefs = false;
  const ops: ContentOp[] = [];
  let args: PdfObject[] = [];
  const maxOps = opts.maxOps ?? 20_000_000;
  for (;;) {
    const before = lex.pos;
    let t: PdfObject | Keyword | typeof EOF;
    try {
      t = lex.parseObject();
    } catch {
      break;
    }
    if (t === EOF) break;
    if (t instanceof Keyword) {
      const op = t.value;
      if (op === 'BI') {
        const inline = readInlineImage(lex);
        ops.push({ op: 'BI', args: [], inline });
      } else if (op === '[' || op === ']' || op === '<<' || op === '>>' || op === '{' || op === '}') {
        // Stray delimiters: ignore.
      } else {
        ops.push({ op, args });
      }
      args = [];
      if (ops.length >= maxOps) break;
      continue;
    }
    args.push(t as PdfObject);
    if (args.length > 8192) args = [];
    if (lex.pos === before) lex.pos++;
  }
  return ops;
}

export function serializeOp(w: ByteWriter, o: ContentOp): void {
  if (o.inline) {
    w.write('BI');
    for (const [k, v] of o.inline.dict.map) w.write(` /${k} ${serializeObject(v)}`);
    w.write('\nID ');
    w.writeBytes(o.inline.data);
    w.write('\nEI\n');
    return;
  }
  for (const a of o.args) {
    w.write(serializeObject(a));
    w.write(' ');
  }
  w.write(o.op);
  w.write('\n');
}

export function serializeContent(ops: ContentOp[]): Uint8Array {
  const w = new ByteWriter(Math.max(1024, ops.length * 16));
  for (const o of ops) serializeOp(w, o);
  return w.toBytes();
}

export const op = (name: string, ...args: PdfObject[]): ContentOp => ({ op: name, args });

export function cmdBytes(s: string): Uint8Array {
  return latin1Bytes(s);
}

