import { CcittParams, decodeCcittRaw } from './ccitt';

export function ccittTiffParams(compression: number, width: number, rows: number, t4Options: number, t6Options: number, fillOrder: number): CcittParams & { fillOrder: number } {
  void t6Options;
  let k = -1;
  if (compression === 2) k = 0;
  else if (compression === 3) k = t4Options & 1 ? 1 : 0;
  return { k, columns: width, rows, blackIs1: false, byteAlign: compression === 2, endOfBlock: false, fillOrder };
}

const REVERSE = new Uint8Array(256).map((_, i) => {
  let v = 0;
  for (let b = 0; b < 8; b++) if (i & (1 << b)) v |= 1 << (7 - b);
  return v;
});

export function decodeCcittRawForTiff(data: Uint8Array, p: CcittParams & { fillOrder: number }): Uint8Array {
  const d = p.fillOrder === 2 ? data.map((v) => REVERSE[v]) : data;
  return decodeCcittRaw(d, p);
}
