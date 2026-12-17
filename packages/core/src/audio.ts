/** WAV files, as far as joining spoken parts into one calls for, and scripts split up by who speaks. */

export interface WavInfo {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  /** Where the samples are in the file. */
  dataOffset: number;
  dataLength: number;
}

const tag = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

export function readWavInfo(bytes: Uint8Array): WavInfo {
  if (bytes.length < 12 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') throw new Error('This is not a WAV file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  let format: Omit<WavInfo, 'dataOffset' | 'dataLength'> | null = null;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    const name = tag(bytes, at);
    if (name === 'fmt ') format = { channels: view.getUint16(at + 10, true), sampleRate: view.getUint32(at + 12, true), bitsPerSample: view.getUint16(at + 22, true) };
    if (name === 'data') {
      if (!format) break;
      return { ...format, dataOffset: at + 8, dataLength: Math.min(size, bytes.length - at - 8) };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error('This WAV file has no audio in it');
}

function wavFile(info: Pick<WavInfo, 'channels' | 'sampleRate' | 'bitsPerSample'>, chunks: Uint8Array[]): Uint8Array {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(44 + length);
  const view = new DataView(out.buffer);
  const write = (at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + length, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, info.channels, true);
  view.setUint32(24, info.sampleRate, true);
  const blockAlign = (info.channels * info.bitsPerSample) / 8;
  view.setUint32(28, info.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, info.bitsPerSample, true);
  write(36, 'data');
  view.setUint32(40, length, true);
  let at = 44;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Joins WAV files of the same format end to end, with a pause between them. */
export function joinWav(parts: Uint8Array[], pauseSeconds = 0.35): Uint8Array {
  if (!parts.length) throw new Error('There is nothing to join');
  const infos = parts.map(readWavInfo);
  const first = infos[0];
  for (const i of infos) {
    if (i.channels !== first.channels || i.sampleRate !== first.sampleRate || i.bitsPerSample !== first.bitsPerSample) throw new Error('These sound files are in different formats and cannot be joined');
  }
  const blockAlign = (first.channels * first.bitsPerSample) / 8;
  const pause = new Uint8Array(Math.round(pauseSeconds * first.sampleRate) * blockAlign);
  const chunks: Uint8Array[] = [];
  parts.forEach((p, i) => {
    if (i) chunks.push(pause);
    chunks.push(p.subarray(infos[i].dataOffset, infos[i].dataOffset + infos[i].dataLength));
  });
  return wavFile(first, chunks);
}

export interface ScriptTurn {
  speaker: string;
  text: string;
}

/** Splits a script of lines like "Alex: Hello" into turns. Lines without a name carry on the turn before them. */
export function splitScript(script: string): ScriptTurn[] {
  const turns: ScriptTurn[] = [];
  for (const raw of script.split(/\r?\n/)) {
    // Scripts from a model often mark names as **Alex:**, which is not for saying aloud.
    const line = raw.replace(/\*\*/g, '').replace(/^#+\s*/, '').trim();
    if (!line) continue;
    const named = /^([A-Z][\w .'-]{0,30}):\s*(.*)$/.exec(line);
    if (named) turns.push({ speaker: named[1].trim(), text: named[2] });
    else if (turns.length) turns[turns.length - 1].text += ` ${line}`;
    else turns.push({ speaker: '', text: line });
  }
  // Stage directions in parentheses or brackets are not said.
  return turns.map((t) => ({ ...t, text: t.text.replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim() })).filter((t) => t.text);
}

export interface PdfSound {
  samples: Uint8Array;
  rate: number;
  channels: number;
  bits: number;
  /** As PDF names them: Raw is unsigned, Signed is signed, and muLaw and ALaw are the telephone encodings. */
  encoding: string;
}

/** A WAV file as a PDF sound, whose samples are stored with the high byte first. */
export function wavToSound(bytes: Uint8Array): PdfSound {
  const info = readWavInfo(bytes);
  if (info.bitsPerSample !== 8 && info.bitsPerSample !== 16) throw new Error('A sound comment needs audio of 8 or 16 bits');
  const data = bytes.subarray(info.dataOffset, info.dataOffset + info.dataLength);
  if (info.bitsPerSample === 8) return { samples: data.slice(), rate: info.sampleRate, channels: info.channels, bits: 8, encoding: 'Raw' };
  const samples = new Uint8Array(data.length & ~1);
  for (let i = 0; i + 1 < data.length; i += 2) {
    samples[i] = data[i + 1];
    samples[i + 1] = data[i];
  }
  return { samples, rate: info.sampleRate, channels: info.channels, bits: 16, encoding: 'Signed' };
}

const MU_BIAS = 0x84;

function muLaw(v: number): number {
  const u = ~v & 0xff;
  const t = ((u & 0x0f) << 3) + MU_BIAS;
  const magnitude = t << ((u & 0x70) >> 4);
  return u & 0x80 ? MU_BIAS - magnitude : magnitude - MU_BIAS;
}

function aLaw(v: number): number {
  const a = v ^ 0x55;
  const segment = (a & 0x70) >> 4;
  let t = (a & 0x0f) << 4;
  t = segment === 0 ? t + 8 : (t + 0x108) << (segment - 1);
  return a & 0x80 ? t : -t;
}

/** A PDF sound as a WAV file, to play. */
export function soundToWav(s: PdfSound): Uint8Array {
  const info = { channels: s.channels, sampleRate: s.rate };
  if (s.encoding === 'muLaw' || s.encoding === 'ALaw') {
    const decode = s.encoding === 'muLaw' ? muLaw : aLaw;
    const out = new Uint8Array(s.samples.length * 2);
    const view = new DataView(out.buffer);
    s.samples.forEach((v, i) => view.setInt16(i * 2, decode(v), true));
    return wavFile({ ...info, bitsPerSample: 16 }, [out]);
  }
  if (s.bits === 8) {
    // WAV holds eight-bit samples unsigned, and Raw is too.
    return wavFile({ ...info, bitsPerSample: 8 }, [s.encoding === 'Signed' ? s.samples.map((v) => (v + 128) & 255) : s.samples]);
  }
  if (s.bits === 16) {
    const out = new Uint8Array(s.samples.length & ~1);
    for (let i = 0; i + 1 < s.samples.length; i += 2) {
      out[i] = s.samples[i + 1];
      // WAV holds sixteen-bit samples signed, so unsigned ones shift down by half.
      out[i + 1] = s.encoding === 'Signed' ? s.samples[i] : s.samples[i] ^ 0x80;
    }
    return wavFile({ ...info, bitsPerSample: 16 }, [out]);
  }
  throw new Error(`Sound of ${s.bits} bits cannot be played here`);
}
