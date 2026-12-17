import { TrueTypeFont } from './truetype';
// Text in Chinese, Japanese and Korean needs a font Folio does not carry, because those fonts are large. Each system has
// its own, in known places. This names them, and a host with access to the disk reads the first one it finds.

export type FallbackScript = 'han' | 'kana' | 'hangul';

/** Which kind of font this text needs, if it needs one the bundled font does not cover. */
export function scriptNeeded(text: string): FallbackScript | null {
  let han = false;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x31f0 && c <= 0x31ff)) return 'kana';
    if ((c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff) || (c >= 0x3130 && c <= 0x318f)) return 'hangul';
    if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) || (c >= 0x20000 && c <= 0x2ffff)) han = true;
  }
  return han ? 'han' : null;
}

const WINDOWS_FONTS = 'C:/Windows/Fonts';

/** Fixed places, so that nothing in a document or a request can choose which file gets read. */
export const SYSTEM_FONT_PATHS: Record<string, Record<FallbackScript, string[]>> = {
  win32: {
    han: [`${WINDOWS_FONTS}/msyh.ttc`, `${WINDOWS_FONTS}/simsun.ttc`, `${WINDOWS_FONTS}/simhei.ttf`, `${WINDOWS_FONTS}/mingliub.ttc`],
    kana: [`${WINDOWS_FONTS}/YuGothM.ttc`, `${WINDOWS_FONTS}/msgothic.ttc`, `${WINDOWS_FONTS}/meiryo.ttc`],
    hangul: [`${WINDOWS_FONTS}/malgun.ttf`, `${WINDOWS_FONTS}/gulim.ttc`],
  },
  darwin: {
    han: ['/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Light.ttc'],
    kana: ['/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc'],
    hangul: ['/System/Library/Fonts/AppleSDGothicNeo.ttc'],
  },
  linux: {
    han: ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', '/usr/share/fonts/wqy-microhei/wqy-microhei.ttc'],
    kana: ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/fonts-japanese-gothic.ttf'],
    hangul: ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/nanum/NanumGothic.ttf'],
  },
};

/** How a host reads its disk. Passed in so that this works wherever the engine runs. */
export interface FontFolderAccess {
  /** Names in a folder, with folders marked. Empty when it cannot be read. */
  list(dir: string): Array<{ name: string; folder: boolean }>;
  read(path: string, offset: number, length: number): Uint8Array;
  size(path: string): number;
  readAll(path: string): Uint8Array;
}

export function fontFolders(platform: string, env: Record<string, string | undefined>): string[] {
  // Office keeps the fonts it fetches, such as Aptos, in a cache of its own.
  if (platform === 'win32') return [`${env.WINDIR ?? 'C:/Windows'}/Fonts`, ...(env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}/Microsoft/Windows/Fonts`, `${env.LOCALAPPDATA}/Microsoft/FontCache/4/CloudFonts`] : [])];
  if (platform === 'darwin') return ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', ...(env.HOME ? [`${env.HOME}/Library/Fonts`] : [])];
  return ['/usr/share/fonts', '/usr/local/share/fonts', ...(env.HOME ? [`${env.HOME}/.fonts`, `${env.HOME}/.local/share/fonts`] : [])];
}

interface InstalledFace {
  path: string;
  index: number;
  bold: boolean;
  italic: boolean;
  weight: number;
  /** Whether more than one font shares the file. */
  collection: boolean;
}

const asciiOf = (b: Uint8Array): string => String.fromCharCode(...b);

/** The fonts on a machine, by family. Only what is needed of each file is read, and only once. */
export class InstalledFonts {
  private families: Map<string, InstalledFace[]> | null = null;
  private loaded = new Map<string, Uint8Array | null>();

  constructor(
    private readonly access: FontFolderAccess,
    private readonly folders: string[],
  ) {}

  private scanFile(path: string, into: Map<string, InstalledFace[]>): void {
    const a = this.access;
    const head = a.read(path, 0, 12);
    if (head.length < 12) return;
    const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
    const tag = asciiOf(head.subarray(0, 4));
    let offsets = [0];
    if (tag === 'ttcf') {
      const count = Math.min(64, view(head).getUint32(8));
      const table = view(a.read(path, 12, count * 4));
      offsets = Array.from({ length: count }, (_, i) => table.getUint32(i * 4));
    } else if (tag !== '\0\x01\0\0' && tag !== 'true' && tag !== 'OTTO') return;
    offsets.forEach((base, index) => {
      const dir = view(a.read(path, base, 12));
      const numTables = dir.getUint16(4);
      const records = a.read(path, base + 12, numTables * 16);
      const tables = new Map<string, { offset: number; length: number }>();
      const rv = view(records);
      for (let i = 0; i < numTables; i++) tables.set(asciiOf(records.subarray(i * 16, i * 16 + 4)), { offset: rv.getUint32(i * 16 + 8), length: rv.getUint32(i * 16 + 12) });
      const name = tables.get('name');
      const os2 = tables.get('OS/2');
      // TrueType outlines, or CFF ones in an OpenType file.
      if (!name || (!tables.has('glyf') && !tables.has('CFF '))) return;
      let bold = false;
      let italic = false;
      let weight = 400;
      if (os2 && os2.length >= 64) {
        const o = view(a.read(path, os2.offset, 64));
        weight = o.getUint16(4);
        const fsType = o.getUint16(8);
        // A font's maker can say it may not be embedded, or not cut down to the letters used.
        if ((fsType & 0x000f) === 0x0002 || fsType & 0x0100 || fsType & 0x0200) return;
        const selection = o.getUint16(62);
        italic = !!(selection & 1);
        bold = !!(selection & 32);
      }
      const nameBytes = a.read(path, name.offset, Math.min(name.length, 65536));
      const nv = view(nameBytes);
      const count = nv.getUint16(2);
      const storage = nv.getUint16(4);
      const names = new Set<string>();
      for (let i = 0; i < count; i++) {
        const r = 6 + i * 12;
        if (r + 12 > nameBytes.length) break;
        const platform = nv.getUint16(r);
        const nameId = nv.getUint16(r + 6);
        if (nameId !== 1 && nameId !== 16) continue;
        const start = storage + nv.getUint16(r + 10);
        const length = nv.getUint16(r + 8);
        let text = '';
        if (platform === 3 || platform === 0) for (let k = 0; k + 1 < length; k += 2) text += String.fromCharCode((nameBytes[start + k] << 8) | nameBytes[start + k + 1]);
        else if (platform === 1) text = asciiOf(nameBytes.subarray(start, start + length));
        if (text) names.add(text.toLowerCase());
      }
      for (const family of names) {
        const list = into.get(family) ?? [];
        if (!list.some((f) => f.path === path && f.index === index)) list.push({ path, index, bold, italic, weight, collection: offsets.length > 1 });
        into.set(family, list);
      }
    });
  }

  private scan(): Map<string, InstalledFace[]> {
    if (this.families) return this.families;
    const found = new Map<string, InstalledFace[]>();
    const walk = (dir: string, depth: number): void => {
      for (const item of this.access.list(dir)) {
        const path = `${dir}/${item.name}`;
        if (item.folder) {
          if (depth < 4) walk(path, depth + 1);
        } else if (/\.(ttf|ttc|otf)$/i.test(item.name)) {
          try {
            this.scanFile(path, found);
          } catch {
            // A damaged file is passed over.
          }
        }
      }
    };
    for (const dir of this.folders) walk(dir, 0);
    this.families = found;
    return found;
  }

  /** The family's face nearest the style asked for, as a file of its own. Null when the machine does not have it. */
  find(family: string, o: { bold?: boolean; italic?: boolean } = {}): Uint8Array | null {
    const faces = this.scan().get(family.toLowerCase());
    if (!faces?.length) return null;
    const score = (f: InstalledFace): number => (f.bold === !!o.bold ? 4 : 0) + (f.italic === !!o.italic ? 2 : 0) + (f.weight === (o.bold ? 700 : 400) ? 1 : 0);
    const best = faces.reduce((a, b) => (score(b) > score(a) ? b : a));
    const key = `${best.path}#${best.index}`;
    if (!this.loaded.has(key)) {
      let bytes: Uint8Array | null = null;
      try {
        const file = this.access.readAll(best.path);
        bytes = best.collection ? TrueTypeFont.singleByIndex(file, best.index) : file;
      } catch {
        bytes = null;
      }
      this.loaded.set(key, bytes);
    }
    return this.loaded.get(key)!;
  }
}
