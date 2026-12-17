// JPEG 2000 output, using OpenJPEG compiled to WebAssembly. The encoder gives a raw codestream,
// which is wrapped here in the JP2 file boxes that image programs expect.
import { createRequire } from 'node:module';
import type { RasterPage } from '@folio/commands';

const require = createRequire(import.meta.url);

interface J2kEncoder {
  getDecodedBuffer(info: { width: number; height: number; bitsPerSample: number; componentCount: number; isSigned: boolean; isUsingColorSpace?: boolean }): Uint8Array;
  setQuality(lossless: boolean, compressionRatio: number): void;
  encode(): void;
  getEncodedBuffer(): Uint8Array;
  delete?(): void;
}

let codec: Promise<{ J2KEncoder: new () => J2kEncoder }> | null = null;

function load(): Promise<{ J2KEncoder: new () => J2kEncoder }> {
  codec ??= (async () => {
    const factory = require('@cornerstonejs/codec-openjpeg/wasmjs') as (o?: unknown) => Promise<{ J2KEncoder: new () => J2kEncoder }>;
    return factory();
  })();
  return codec;
}

const box = (type: string, ...parts: Uint8Array[]): Uint8Array => {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Wraps a J2K codestream in a JP2 file: signature, file type, header, then the codestream. */
export function wrapJp2(codestream: Uint8Array, width: number, height: number, components: number): Uint8Array {
  const signature = box('jP  ', Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a));
  const ftyp = box('ftyp', new TextEncoder().encode('jp2 '), new Uint8Array(4), new TextEncoder().encode('jp2 '));
  const ihdr = new Uint8Array(14);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, height);
  dv.setUint32(4, width);
  dv.setUint16(8, components);
  ihdr[10] = 7; // 8 bits per sample
  ihdr[11] = 7; // JPEG 2000 compression
  // Enumerated colourspace: 16 is sRGB, 17 is grayscale.
  const colr = new Uint8Array(7);
  colr[0] = 1;
  new DataView(colr.buffer).setUint32(3, components === 1 ? 17 : 16);
  const jp2h = box('jp2h', box('ihdr', ihdr), box('colr', colr));
  const parts = [signature, ftyp, jp2h, box('jp2c', codestream)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function encodeJp2(page: RasterPage): Promise<Uint8Array> {
  const { J2KEncoder } = await load();
  const encoder = new J2KEncoder();
  try {
    const rgb = new Uint8Array(page.width * page.height * 3);
    for (let i = 0, j = 0; i < page.data.length; i += 4, j += 3) {
      rgb[j] = page.data[i];
      rgb[j + 1] = page.data[i + 1];
      rgb[j + 2] = page.data[i + 2];
    }
    encoder.getDecodedBuffer({ width: page.width, height: page.height, bitsPerSample: 8, componentCount: 3, isSigned: false, isUsingColorSpace: false }).set(rgb);
    encoder.setQuality(true, 0);
    encoder.encode();
    return wrapJp2(new Uint8Array(encoder.getEncodedBuffer()), page.width, page.height, 3);
  } finally {
    encoder.delete?.();
  }
}
