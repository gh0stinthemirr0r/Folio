import { PdfDict } from '../objects';
import type { Resolver } from '../filters';

/**
 * CCITT Group 3 / Group 4 decoder per ITU-T T.4 / T.6, as parameterized by ISO 32000 §7.4.6.
 * Output is 1 bit per pixel, packed, MSB first. BlackIs1=false means 0 is black, matching PDF's default.
 */

// White terminating + make-up, black terminating + make-up, extended make-up (T.4 tables 2/3).
const WHITE: Array<[string, number]> = [
  ['00110101', 0], ['000111', 1], ['0111', 2], ['1000', 3], ['1011', 4], ['1100', 5], ['1110', 6], ['1111', 7],
  ['10011', 8], ['10100', 9], ['00111', 10], ['01000', 11], ['001000', 12], ['000011', 13], ['110100', 14], ['110101', 15],
  ['101010', 16], ['101011', 17], ['0100111', 18], ['0001100', 19], ['0001000', 20], ['0010111', 21], ['0000011', 22], ['0000100', 23],
  ['0101000', 24], ['0101011', 25], ['0010011', 26], ['0100100', 27], ['0011000', 28], ['00000010', 29], ['00000011', 30], ['00011010', 31],
  ['00011011', 32], ['00010010', 33], ['00010011', 34], ['00010100', 35], ['00010101', 36], ['00010110', 37], ['00010111', 38], ['00101000', 39],
  ['00101001', 40], ['00101010', 41], ['00101011', 42], ['00101100', 43], ['00101101', 44], ['00000100', 45], ['00000101', 46], ['00001010', 47],
  ['00001011', 48], ['01010010', 49], ['01010011', 50], ['01010100', 51], ['01010101', 52], ['00100100', 53], ['00100101', 54], ['01011000', 55],
  ['01011001', 56], ['01011010', 57], ['01011011', 58], ['01001010', 59], ['01001011', 60], ['00110010', 61], ['00110011', 62], ['00110100', 63],
  ['11011', 64], ['10010', 128], ['010111', 192], ['0110111', 256], ['00110110', 320], ['00110111', 384], ['01100100', 448], ['01100101', 512],
  ['01101000', 576], ['01100111', 640], ['011001100', 704], ['011001101', 768], ['011010010', 832], ['011010011', 896], ['011010100', 960], ['011010101', 1024],
  ['011010110', 1088], ['011010111', 1152], ['011011000', 1216], ['011011001', 1280], ['011011010', 1344], ['011011011', 1408], ['010011000', 1472], ['010011001', 1536],
  ['010011010', 1600], ['011000', 1664], ['010011011', 1728],
];
const BLACK: Array<[string, number]> = [
  ['0000110111', 0], ['010', 1], ['11', 2], ['10', 3], ['011', 4], ['0011', 5], ['0010', 6], ['00011', 7],
  ['000101', 8], ['000100', 9], ['0000100', 10], ['0000101', 11], ['0000111', 12], ['00000100', 13], ['00000111', 14], ['000011000', 15],
  ['0000010111', 16], ['0000011000', 17], ['0000001000', 18], ['00001100111', 19], ['00001101000', 20], ['00001101100', 21], ['00000110111', 22], ['00000101000', 23],
  ['00000010111', 24], ['00000011000', 25], ['000011001010', 26], ['000011001011', 27], ['000011001100', 28], ['000011001101', 29], ['000001101000', 30], ['000001101001', 31],
  ['000001101010', 32], ['000001101011', 33], ['000011010010', 34], ['000011010011', 35], ['000011010100', 36], ['000011010101', 37], ['000011010110', 38], ['000011010111', 39],
  ['000001101100', 40], ['000001101101', 41], ['000011011010', 42], ['000011011011', 43], ['000001010100', 44], ['000001010101', 45], ['000001010110', 46], ['000001010111', 47],
  ['000001100100', 48], ['000001100101', 49], ['000001010010', 50], ['000001010011', 51], ['000000100100', 52], ['000000110111', 53], ['000000111000', 54], ['000000100111', 55],
  ['000000101000', 56], ['000001011000', 57], ['000001011001', 58], ['000000101011', 59], ['000000101100', 60], ['000001011010', 61], ['000001100110', 62], ['000001100111', 63],
  ['0000001111', 64], ['000011001000', 128], ['000011001001', 192], ['000001011011', 256], ['000000110011', 320], ['000000110100', 384], ['000000110101', 448], ['0000001101100', 512],
  ['0000001101101', 576], ['0000001001010', 640], ['0000001001011', 704], ['0000001001100', 768], ['0000001001101', 832], ['0000001110010', 896], ['0000001110011', 960], ['0000001110100', 1024],
  ['0000001110101', 1088], ['0000001110110', 1152], ['0000001110111', 1216], ['0000001010010', 1280], ['0000001010011', 1344], ['0000001010100', 1408], ['0000001010101', 1472], ['0000001011010', 1536],
  ['0000001011011', 1600], ['0000001100100', 1664], ['0000001100101', 1728],
];
const EXT: Array<[string, number]> = [
  ['00000001000', 1792], ['00000001100', 1856], ['00000001101', 1920], ['000000010010', 1984], ['000000010011', 2048], ['000000010100', 2112], ['000000010101', 2176],
  ['000000010110', 2240], ['000000010111', 2304], ['000000011100', 2368], ['000000011101', 2432], ['000000011110', 2496], ['000000011111', 2560],
];

function buildTable(rows: Array<[string, number]>): Map<number, number> {
  const m = new Map<number, number>();
  for (const [s, run] of [...rows, ...EXT]) m.set((s.length << 16) | parseInt(s, 2), run);
  return m;
}
const WHITE_T = buildTable(WHITE);
const BLACK_T = buildTable(BLACK);

const enum Mode { Pass, Horiz, V0, VR1, VR2, VR3, VL1, VL2, VL3, Ext, EOL, Err }

class BitReader {
  private byte = 0;
  private bit = 0;
  constructor(private readonly d: Uint8Array) {}
  get eof(): boolean {
    return this.byte >= this.d.length;
  }
  peek(n: number): number {
    let v = 0;
    let b = this.byte;
    let k = this.bit;
    for (let i = 0; i < n; i++) {
      const bv = b < this.d.length ? (this.d[b] >> (7 - k)) & 1 : 0;
      v = (v << 1) | bv;
      if (++k === 8) {
        k = 0;
        b++;
      }
    }
    return v;
  }
  skip(n: number): void {
    const t = this.bit + n;
    this.byte += t >> 3;
    this.bit = t & 7;
  }
  align(): void {
    if (this.bit) {
      this.bit = 0;
      this.byte++;
    }
  }
}

function readRun(r: BitReader, table: Map<number, number>): number {
  let total = 0;
  for (;;) {
    let found = -1;
    for (let len = 1; len <= 13; len++) {
      const run = table.get((len << 16) | r.peek(len));
      if (run !== undefined) {
        found = run;
        r.skip(len);
        break;
      }
    }
    if (found < 0) return total > 0 ? total : -1;
    total += found;
    if (found < 64) return total;
  }
}

function readMode(r: BitReader): Mode {
  if (r.peek(1) === 1) { r.skip(1); return Mode.V0; }
  const b3 = r.peek(3);
  if (b3 === 0b011) { r.skip(3); return Mode.VR1; }
  if (b3 === 0b010) { r.skip(3); return Mode.VL1; }
  if (b3 === 0b001) { r.skip(3); return Mode.Horiz; }
  if (r.peek(4) === 0b0001) { r.skip(4); return Mode.Pass; }
  const b6 = r.peek(6);
  if (b6 === 0b000011) { r.skip(6); return Mode.VR2; }
  if (b6 === 0b000010) { r.skip(6); return Mode.VL2; }
  const b7 = r.peek(7);
  if (b7 === 0b0000011) { r.skip(7); return Mode.VR3; }
  if (b7 === 0b0000010) { r.skip(7); return Mode.VL3; }
  if (b7 === 0b0000001) { r.skip(7); return Mode.Ext; }
  if (r.peek(12) === 1) return Mode.EOL;
  return Mode.Err;
}

export interface CcittParams {
  k: number;
  columns: number;
  rows: number;
  blackIs1: boolean;
  byteAlign: boolean;
  endOfBlock: boolean;
}

export function decodeCcittRaw(data: Uint8Array, p: CcittParams): Uint8Array {
  const { k, columns, byteAlign } = p;
  const rowBytes = (columns + 7) >> 3;
  const r = new BitReader(data);
  const rows: Uint8Array[] = [];
  // Changing elements of the reference line; a sentinel terminates each list.
  let ref: number[] = [columns, columns];
  const maxRows = p.rows > 0 ? p.rows : 1 << 20;

  const skipEol = (): boolean => {
    let found = false;
    for (;;) {
      let z = 0;
      while (z < 64 && r.peek(z + 1) === 0 && !r.eof) z++;
      if (z >= 11 && r.peek(z + 1) === 1) {
        r.skip(z + 1);
        found = true;
        continue;
      }
      return found;
    }
  };

  while (rows.length < maxRows && !r.eof) {
    if (byteAlign) r.align();
    let twoD = k < 0;
    if (k >= 0) {
      skipEol();
      if (k > 0) {
        twoD = r.peek(1) === 0;
        r.skip(1);
      }
    } else if (r.peek(24) === 0x001001) break; // EOFB
    if (r.eof) break;

    const cur: number[] = [];
    let a0 = -1;
    let color = 0; // 0 = white
    let ok = true;
    if (twoD) {
      while (a0 < columns) {
        // b1: first changing element right of a0 whose new colour is opposite the current one.
        // Even indices change white->black, odd indices black->white, so parity equals the colour.
        let bi = color;
        while (bi < ref.length && ref[bi] <= a0) bi += 2;
        const b1 = bi < ref.length ? ref[bi] : columns;
        const b2 = bi + 1 < ref.length ? ref[bi + 1] : columns;
        const mode = readMode(r);
        if (mode === Mode.Pass) {
          a0 = b2;
        } else if (mode === Mode.Horiz) {
          const r1 = readRun(r, color === 0 ? WHITE_T : BLACK_T);
          const r2 = readRun(r, color === 0 ? BLACK_T : WHITE_T);
          if (r1 < 0 || r2 < 0) { ok = false; break; }
          const start = a0 < 0 ? 0 : a0;
          cur.push(Math.min(columns, start + r1), Math.min(columns, start + r1 + r2));
          a0 = start + r1 + r2;
        } else if (mode >= Mode.V0 && mode <= Mode.VL3) {
          const delta = [0, 1, 2, 3, -1, -2, -3][mode - Mode.V0];
          const a1 = Math.max(0, Math.min(columns, b1 + delta));
          cur.push(a1);
          a0 = a1;
          color ^= 1;
        } else {
          ok = false;
          break;
        }
      }
    } else {
      let x = 0;
      while (x < columns) {
        const run = readRun(r, color === 0 ? WHITE_T : BLACK_T);
        if (run < 0) { ok = false; break; }
        x += run;
        cur.push(Math.min(columns, x));
        color ^= 1;
      }
    }
    if (!ok && cur.length === 0) break;

    const row = new Uint8Array(rowBytes);
    let pos = 0;
    let black = false;
    for (const change of [...cur, columns]) {
      if (black) {
        for (let x = pos; x < change; x++) row[x >> 3] |= 0x80 >> (x & 7);
      }
      pos = Math.max(pos, change);
      black = !black;
    }
    rows.push(row);
    ref = [...cur, columns, columns];
    if (!ok) break;
  }

  const height = p.rows > 0 ? p.rows : rows.length;
  const out = new Uint8Array(height * rowBytes);
  rows.forEach((row, y) => {
    if (y < height) out.set(row, y * rowBytes);
  });
  if (!p.blackIs1) for (let i = 0; i < out.length; i++) out[i] ^= 0xff;
  return out;
}

export function decodeCcitt(data: Uint8Array, parms: PdfDict | null, streamDict: PdfDict, resolve: Resolver): Uint8Array {
  const g = (k: string): unknown => (parms ? resolve(parms.get(k)) : undefined);
  const h = resolve(streamDict.get('Height') ?? streamDict.get('H'));
  return decodeCcittRaw(data, {
    k: (g('K') as number) ?? 0,
    columns: (g('Columns') as number) ?? 1728,
    rows: ((g('Rows') as number) ?? (typeof h === 'number' ? h : 0)) || 0,
    blackIs1: (g('BlackIs1') as boolean) ?? false,
    byteAlign: (g('EncodedByteAlign') as boolean) ?? false,
    endOfBlock: (g('EndOfBlock') as boolean) ?? true,
  });
}
