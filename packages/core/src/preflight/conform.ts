/**
 * What PDF/A and PDF/UA actually ask of a file, as one pass that either reports a violation or repairs
 * it. Reports and repairs come from the same code, so the two cannot drift apart. The rules follow
 * ISO 19005 and ISO 14289, as veraPDF, the reference validator, applies them, and results are checked
 * against veraPDF in tests.
 */
import type { PdfDocument } from '../document';
import { N, PdfArray, PdfDict, PdfName, PdfObject, PdfRef, PdfStream, PdfString, Str, isArr, isDict, isName, isNum, isRef, isStream } from '../objects';
import { ContentOp, op as makeOp, parseContentStream, serializeContent } from '../content/parser';
import { serializeObject } from '../writer';
import { buildFunction } from '../content/functions';
import { newStream, setStreamData } from '../filters';
import { pagesOf } from '../pages';
import { CMap } from '../fonts/cmap';
import { flattenLayers } from '../layers';
import { LoadedFont, forgetFont } from '../fonts/loaded';
import { getDefaultFontProvider, getStandardFontProvider, fontsOf, FontHandle } from '../fonts/embed';
import { StandardFontName, standardAscent, standardCapHeight, standardDescent } from '../fonts/standard14';
import { TrueTypeFont } from '../fonts/truetype';
import { CffProgram, Type1Program, cffBytesOf, readJp2Header, rebuildSfnt, stripPfb, type1Lengths, wrapJpeg2000 } from '../fonts/programs';
import { glyphNameToUnicode, macRomanTable, unicodeToGlyphName, winAnsiTable } from '../fonts/encodings';
import { cmykIccProfile, iccHeaderInfo, srgbIccProfile } from './icc';
import { buildAppearance, colorOp, ellipsePath, polyPath, textBlockOps, defaultFont } from '../annots/appearance';
import { regenerateWidgetAppearance } from '../forms/fields';
import { decodeImageStream, writeImagePixels } from '../images/xobject';
import { readXmp } from '../meta';

export interface ConformTarget {
  /** ISO 19005 part. Absent when only PDF/UA is wanted. */
  part?: 1 | 2 | 3 | 4;
  conformance?: 'A' | 'B' | 'U';
  ua?: boolean;
}

export interface ConformFinding {
  ruleId: string;
  message: string;
  pageIndex?: number;
  fixable?: boolean;
}

export interface ConformResult {
  applied: string[];
  findings: ConformFinding[];
}

const FORBIDDEN_ACTIONS = new Set(['Launch', 'Sound', 'Movie', 'ResetForm', 'ImportData', 'JavaScript', 'SetState', 'Hide', 'SetOCGState', 'Rendition', 'Trans', 'GoTo3DView']);
const NAMED_ALLOWED = new Set(['NextPage', 'PrevPage', 'FirstPage', 'LastPage']);
const KNOWN_OPS = new Set(['b', 'B', 'b*', 'B*', 'BDC', 'BI', 'BMC', 'BT', 'BX', 'c', 'cm', 'CS', 'cs', 'd', 'd0', 'd1', 'Do', 'DP', 'EMC', 'ET', 'EX', 'f', 'F', 'f*', 'G', 'g', 'gs', 'h', 'i', 'j', 'J', 'K', 'k', 'l', 'm', 'M', 'MP', 'n', 'q', 'Q', 're', 'RG', 'rg', 'ri', 's', 'S', 'SC', 'sc', 'SCN', 'scn', 'sh', 'T*', 'Tc', 'Td', 'TD', 'Tf', 'Tj', 'TJ', 'TL', 'Tm', 'Tr', 'Ts', 'Tw', 'Tz', 'v', 'w', 'W', 'W*', 'y', "'", '"']);
const RENDER_INTENTS = new Set(['RelativeColorimetric', 'AbsoluteColorimetric', 'Perceptual', 'Saturation']);
const BLEND_MODES = new Set(['Normal', 'Compatible', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn', 'HardLight', 'SoftLight', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity']);
const ANNOT_TYPES = new Set(['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'Popup', 'FileAttachment', 'Sound', 'Movie', 'Widget', 'Screen', 'PrinterMark', 'TrapNet', 'Watermark', '3D', 'Redact']);
const INT_MAX = 2147483647;
const FILTER_NAMES: Record<string, string> = { A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode', Fl: 'FlateDecode', LZW: 'LZWDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };

interface ContentHost {
  kind: 'page' | 'form' | 'pattern' | 'charproc' | 'appearance' | 'softmask';
  resources: PdfDict;
  read(): Uint8Array;
  write(bytes: Uint8Array): void;
  pageIndex?: number;
  ops?: ContentOp[];
}

interface TextState {
  font?: PdfDict;
  size: number;
  charSpace: number;
  wordSpace: number;
  mode: number;
}

interface FontUse {
  dict: PdfDict;
  font: LoadedFont;
  /** Code to the number of bytes it takes in a string. */
  codes: Map<number, number>;
  visible: boolean;
  pageIndex?: number;
}

interface GlyphChange {
  /** New bytes for the glyph. Absent keeps its bytes. Empty removes it. */
  bytes?: Uint8Array;
  /** Added after the glyph, in the units of TJ, so that what follows stays where it was. */
  adjust: number;
}

/** Where a font's codes lead in its program. Undefined means this reader cannot tell, and leaves the code alone. */
type ProgramLookup = (code: number) => { present: boolean; width?: number; isNotdef?: boolean; gid?: number } | undefined;

const num = (v: number): number => (Math.abs(v - Math.round(v)) < 1e-6 ? Math.round(v) : Math.round(v * 1000) / 1000);

export class Conformance {
  readonly applied = new Set<string>();
  readonly findings: ConformFinding[] = [];
  private readonly seenFindings = new Set<string>();
  private hosts: ContentHost[] = [];
  private resourceDicts = new Set<PdfDict>();
  private uses = new Map<PdfDict, FontUse>();
  private changes = new Map<PdfDict, Map<number, GlyphChange>>();
  private replaced = new Map<PdfDict, PdfRef>();
  private iccCmyk: PdfArray | null = null;
  private iccRgb: PdfArray | null = null;
  private separations = new Map<string, PdfArray>();
  private needCmyk = true;
  private needRgb = true;

  constructor(
    readonly doc: PdfDocument,
    readonly target: ConformTarget,
    /** False only reports. */
    readonly repair: boolean,
  ) {}

  private get isA(): boolean {
    return this.target.part !== undefined;
  }
  private get needsUnicode(): boolean {
    return !!this.target.ua || this.target.conformance === 'A' || this.target.conformance === 'U';
  }

  private note(ruleId: string, message: string, pageIndex?: number, fixable = true): void {
    const key = `${ruleId}|${message}|${pageIndex ?? ''}`;
    if (this.seenFindings.has(key)) return;
    this.seenFindings.add(key);
    this.findings.push({ ruleId, message, pageIndex, fixable });
  }

  /** One violation: repaired by `fix` when repairing and when there is a fix, otherwise reported. */
  private rule(ruleId: string, message: string, applied: string | null, fix: (() => void) | null, pageIndex?: number): void {
    if (this.repair && fix) {
      fix();
      if (applied) this.applied.add(applied);
    } else this.note(ruleId, message, pageIndex, !!fix);
  }

  run(): ConformResult {
    this.header();
    this.pageTree();
    if (this.isA) this.structure();
    this.optionalContent();
    if (this.isA) this.actions();
    if (this.isA) this.embeddedFiles();
    if (this.isA) this.annotations();
    if (this.isA) this.intent();
    this.collectHosts();
    if (this.target.part === 1) this.dropUnused();
    if (this.isA) this.resources();
    this.collectFontUse();
    this.fonts();
    this.content();
    if (this.isA) this.limits();
    if (this.isA) this.streams();
    if (this.isA) this.metadata();
    if (this.target.ua || this.target.conformance === 'A') this.structureTree();
    if (this.target.ua) this.annotationsUA();
    return { applied: [...this.applied], findings: this.findings };
  }

  // ---------------------------------------------------------------- the file

  private header(): void {
    const { doc } = this;
    const max = this.target.part === 1 ? '1.4' : '1.7';
    const catalogVersion = doc.nameOf(doc.catalog.get('Version'));
    const declared = Math.max(parseFloat(doc.report.pdfVersion) || 1.4, catalogVersion ? parseFloat(catalogVersion) || 0 : 0);
    // PDF/A-1 only limits the features, which the rest of this enforces. The number follows.
    if (declared > parseFloat(max)) {
      this.rule('file.version', `PDF ${declared.toFixed(1)} is newer than the ${max} this standard is based on`, `set the file to PDF ${max}`, () => {
        doc.report.pdfVersion = max;
        doc.catalog.delete('Version');
      });
    }
  }

  private pageTree(): void {
    const { doc } = this;
    const c = doc.catalog;
    const tree = pagesOf(doc);
    if (!tree.list().length) this.note('file.no-pages', 'The document has no pages', undefined, false);
    tree.list().forEach((p, i) => {
      if (!isDict(doc.resolve(p.dict.get('Resources')))) {
        this.rule('page.resources', 'A page takes its resources from further up the page tree', 'gave pages their own resources', () => tree.pushDownInherited(p.dict), i);
      }
    });
    // A tree with nodes that are neither Pages nor Page can be read, but validators refuse it.
    const bad = (() => {
      const walk = (o: PdfObject | undefined, depth: number, seen: Set<number>): boolean => {
        if (isRef(o)) {
          if (seen.has(o.num)) return true;
          seen.add(o.num);
        }
        const d = doc.dictOf(o);
        if (!d || depth > 200) return true;
        const t = doc.nameOf(d.get('Type'));
        const kids = doc.arrayOf(d.get('Kids'));
        if (t === 'Page') return kids !== undefined;
        if (t !== 'Pages' || !kids || typeof doc.resolve(d.get('Count')) !== 'number') return true;
        return kids.some((k) => walk(k, depth + 1, seen));
      };
      // The root has to be a node. Some files point straight at their one page.
      return doc.nameOf(doc.dictOf(c.get('Pages'))?.get('Type')) !== 'Pages' || walk(c.get('Pages'), 0, new Set());
    })();
    if (bad) {
      this.rule('file.page-tree', 'The page tree has nodes that are not pages', 'rebuilt the page tree', () => {
        const pages = tree.list();
        for (const p of pages) {
          p.dict.set('Type', N('Page'));
          p.dict.delete('Kids');
          tree.pushDownInherited(p.dict);
        }
        c.set('Pages', doc.alloc(new PdfDict({ Type: N('Pages') })));
        tree.rebuild(pages);
      });
    }
  }

  private structure(): void {
    const { doc } = this;
    const c = doc.catalog;
    if (doc.trailer.has('Encrypt') || doc.security) {
      this.rule('security.encrypted', 'The document is encrypted', 'removed encryption', () => {
        doc.pendingSecurity = null;
      });
    }
    const tree = pagesOf(doc);
    tree.list().forEach((p, i) => this.pageBoxes(p.dict, i));
    // Conversion breaks any signature, and a signature that no longer covers the file breaks the standard.
    const fields = new Set<PdfDict>();
    const walkField = (o: PdfObject | undefined, depth: number): void => {
      const d = doc.dictOf(o);
      if (!d || fields.has(d) || depth > 32) return;
      fields.add(d);
      if (doc.nameOf(d.get('FT')) === 'Sig' && d.has('V')) {
        const v = doc.dictOf(d.get('V'));
        const range = (doc.arrayOf(v?.get('ByteRange')) ?? []).map((x) => doc.numberOf(x, 0));
        const covers = range.length === 4 && range[0] === 0 && range[2] + range[3] === doc.bytes.length;
        if (this.repair || !covers) this.rule('sign.byte-range', 'A signature does not cover the whole file', 'removed signatures, which conversion would have broken anyway', () => d.delete('V'));
      }
      for (const k of doc.arrayOf(d.get('Kids')) ?? []) walkField(k, depth + 1);
    };
    for (const f of doc.arrayOf(doc.dictOf(c.get('AcroForm'))?.get('Fields')) ?? []) walkField(f, 0);
    const form = doc.dictOf(c.get('AcroForm'));
    if (form?.has('XFA')) {
      this.rule('form.xfa', 'The document contains an XFA form', 'removed XFA form data, keeping the AcroForm', () => form.delete('XFA'));
    }
    if (form && doc.resolve(form.get('NeedAppearances')) === true) {
      this.rule('form.need-appearances', 'Form fields rely on viewers to generate appearances', 'cleared the NeedAppearances flag', () => form.delete('NeedAppearances'));
    }
    for (const k of ['Perms', 'Requirements', 'Collection', 'NeedsRendering']) {
      if (c.has(k)) this.rule('catalog.key', `The catalog has ${k}, which this standard does not allow`, `removed ${k} from the catalog`, () => c.delete(k));
    }
  }

  private pageBoxes(page: PdfDict, i: number): void {
    const { doc } = this;
    const tree = pagesOf(doc);
    for (const k of ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'] as const) {
      const a = doc.arrayOf(k === 'MediaBox' || k === 'CropBox' ? tree.inherited(page, k) : page.get(k));
      if (!a) continue;
      const v = a.map((x) => doc.numberOf(x, 0));
      const w = Math.abs(v[2] - v[0]);
      const h = Math.abs(v[3] - v[1]);
      if (v.length === 4 && w >= 3 && h >= 3 && w <= 14400 && h <= 14400) continue;
      if (w > 14400 || h > 14400) {
        this.note('page.size', `The ${k} of a page is larger than the standard allows`, i, false);
        continue;
      }
      this.rule('page.size', `The ${k} of a page is too small to be one`, 'replaced page boxes too small to be real', () => {
        if (k === 'MediaBox') page.set(k, [0, 0, 612, 792]);
        else page.delete(k);
      }, i);
    }
  }

  private optionalContent(): void {
    const { doc } = this;
    const c = doc.catalog;
    const oc = doc.dictOf(c.get('OCProperties'));
    if (!oc) return;
    if (this.target.part === 1) {
      this.rule('layers.present', 'Optional content (layers) is not allowed', 'merged layers into the page, without what was hidden (not allowed in PDF/A-1)', () => flattenLayers(doc));
      return;
    }
    const used = new Set<string>();
    const fixConfig = (cfg: PdfDict | undefined, fallback: string): void => {
      if (!cfg) return;
      const name = doc.textOf(cfg.get('Name'));
      if (!name || used.has(name)) {
        let unique = fallback;
        for (let i = 2; used.has(unique); i++) unique = `${fallback} ${i}`;
        this.rule('layers.config-name', 'A layer configuration has no name of its own', 'named the layer configurations', () => cfg.set('Name', Str(unique)));
        used.add(unique);
      } else used.add(name);
      if (cfg.has('AS')) this.rule('layers.config-as', 'A layer configuration has automatic state changes', 'removed automatic layer state changes', () => cfg.delete('AS'));
      // Every layer has to be listed where people choose them.
      const listed = new Set<PdfDict>();
      const walk = (x: PdfObject | undefined, depth: number): void => {
        const v = doc.resolve(x);
        if (isArr(v) && depth < 16) for (const y of v) walk(y, depth + 1);
        else if (isDict(v)) listed.add(v);
      };
      walk(cfg.get('Order'), 0);
      const missing = (doc.arrayOf(oc.get('OCGs')) ?? []).filter((g) => {
        const d = doc.dictOf(g);
        return d && !listed.has(d);
      });
      if (missing.length) {
        this.rule('layers.order', 'A layer is not listed in the layer order', 'listed every layer in the layer order', () => cfg.set('Order', [...(doc.arrayOf(cfg.get('Order')) ?? []), ...missing]));
      }
    };
    fixConfig(doc.dictOf(oc.get('D')), 'Default');
    (doc.arrayOf(oc.get('Configs')) ?? []).forEach((x, i) => fixConfig(doc.dictOf(x), `Configuration ${i + 1}`));
  }

  private actionIsAllowed(a: PdfDict): boolean {
    const s = this.doc.nameOf(a.get('S'));
    if (!s) return true;
    if (FORBIDDEN_ACTIONS.has(s)) return false;
    if (this.target.part === 1 && !['GoTo', 'GoToR', 'Thread', 'URI', 'Named', 'SubmitForm'].includes(s)) return false;
    if (s === 'Named') return NAMED_ALLOWED.has(this.doc.nameOf(a.get('N')) ?? '');
    return true;
  }

  private cleanAction(owner: PdfDict, key: string, pageIndex?: number): void {
    const { doc } = this;
    const a = doc.dictOf(owner.get(key));
    if (!a) return;
    if (!this.actionIsAllowed(a)) {
      this.rule('action.forbidden', `An action of type ${doc.nameOf(a.get('S'))} is not allowed`, 'removed actions this standard does not allow', () => owner.delete(key), pageIndex);
      return;
    }
    // Actions chain through Next, as one action or a list.
    const next = doc.resolve(a.get('Next'));
    if (isDict(next)) this.cleanAction(a, 'Next', pageIndex);
    else if (isArr(next)) {
      const bad = next.some((x) => {
        const d = doc.dictOf(x);
        return d && !this.actionIsAllowed(d);
      });
      if (bad) this.rule('action.forbidden', 'A chained action is not allowed', 'removed actions this standard does not allow', () => a.delete('Next'), pageIndex);
    }
  }

  private actions(): void {
    const { doc } = this;
    const c = doc.catalog;
    const names = doc.dictOf(c.get('Names'));
    if (names?.has('JavaScript')) this.rule('action.javascript', 'The document contains JavaScript', 'removed JavaScript', () => names.delete('JavaScript'));
    if (c.has('AA')) this.rule('action.additional', 'The catalog has additional actions', 'removed document additional actions', () => c.delete('AA'));
    const open = doc.resolve(c.get('OpenAction'));
    if (isDict(open)) this.cleanAction(c, 'OpenAction');
    // Outline items can each carry an action.
    const seen = new Set<PdfDict>();
    const outline = (o: PdfObject | undefined, depth: number): void => {
      for (let cur = doc.dictOf(o), hops = 0; cur && !seen.has(cur) && hops < 100000 && depth < 64; cur = doc.dictOf(cur.get('Next')), hops++) {
        seen.add(cur);
        this.cleanAction(cur, 'A');
        outline(cur.get('First'), depth + 1);
      }
    };
    outline(doc.dictOf(c.get('Outlines'))?.get('First'), 0);
    // Fields can too, and a field need not be on any page.
    const fields = new Set<PdfDict>();
    const walkField = (o: PdfObject | undefined, depth: number): void => {
      const d = doc.dictOf(o);
      if (!d || fields.has(d) || depth > 32) return;
      fields.add(d);
      this.cleanAction(d, 'A');
      if (d.has('AA')) this.rule('action.field-additional', 'A form field has additional actions', 'removed additional actions from fields', () => d.delete('AA'));
      for (const k of doc.arrayOf(d.get('Kids')) ?? []) walkField(k, depth + 1);
    };
    for (const f of doc.arrayOf(doc.dictOf(c.get('AcroForm'))?.get('Fields')) ?? []) walkField(f, 0);
    pagesOf(doc).list().forEach((p, i) => {
      if (p.dict.has('AA')) this.rule('action.page-additional', 'A page has additional actions', 'removed additional actions from pages', () => p.dict.delete('AA'), i);
    });
  }

  private forEachObject(visit: (d: PdfDict, owner: PdfObject) => void): void {
    const { doc } = this;
    const seen = new Set<object>();
    const walk = (o: PdfObject | undefined, depth: number): void => {
      if (depth > 24 || o === null || typeof o !== 'object' || isRef(o)) return;
      if (seen.has(o)) return;
      seen.add(o);
      if (isStream(o)) {
        visit(o.dict, o);
        for (const v of o.dict.map.values()) walk(v, depth + 1);
      } else if (isDict(o)) {
        visit(o, o);
        for (const v of o.map.values()) walk(v, depth + 1);
      } else if (isArr(o)) for (const v of o) walk(v, depth + 1);
    };
    for (const n of doc.objectNumbers()) {
      try {
        walk(doc.getObject(n), 0);
      } catch {
        /* An object that cannot be read is not part of what gets written. */
      }
    }
    walk(doc.trailer, 0);
  }

  private embeddedFiles(): void {
    const { doc } = this;
    const part = this.target.part!;
    const specs: PdfDict[] = [];
    this.forEachObject((d) => {
      if (d.has('EF')) specs.push(d);
    });
    if (part >= 3) {
      if (!specs.length) return;
      const c = doc.catalog;
      const af = [...(doc.arrayOf(c.get('AF')) ?? [])];
      const listed = new Set(af.map((x) => doc.dictOf(x)));
      for (const spec of specs) {
        const ef = doc.dictOf(spec.get('EF'));
        const body = ef ? doc.resolve(ef.get('F') ?? ef.get('UF')) : undefined;
        if (!spec.has('AFRelationship')) this.rule('file.af-relationship', 'An attached file does not say how it relates to the document', 'described how attached files relate to the document', () => spec.set('AFRelationship', N('Unspecified')));
        const name = doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F')) ?? 'attachment';
        if (!spec.has('F') || !spec.has('UF')) {
          this.rule('file.names', 'An attached file lacks one of its two names', 'gave attached files both forms of their name', () => {
            spec.set('F', PdfString.fromLatin1(name.replace(/[^\x20-\x7e]/g, '_')));
            spec.set('UF', Str(name));
          });
        }
        if (isStream(body) && !body.dict.has('Subtype')) this.rule('file.mime', 'An attached file has no media type', 'gave attached files a media type', () => body.dict.set('Subtype', N('application/octet-stream')));
        if (isStream(body)) {
          const params = doc.dictOf(body.dict.get('Params'));
          if (!params?.has('ModDate')) {
            const now = new Date();
            const pad = (n: number): string => String(n).padStart(2, '0');
            const stamp = `D:${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
            this.rule('file.mod-date', 'An attached file has no modification date', 'gave attached files a modification date', () => {
              const p = params ?? new PdfDict();
              p.set('ModDate', PdfString.fromLatin1(stamp));
              body.dict.set('Params', p);
            });
          }
        }
        if (!listed.has(spec)) {
          this.rule('file.af', 'An attached file is not listed as associated with the document', 'listed attached files as associated with the document', () => {
            // By the reference it already has: validators compare the objects.
            const num = doc.objectNumbers().find((n) => doc.getObject(n) === spec);
            af.push(num !== undefined ? new PdfRef(num, doc.generationOf(num)) : doc.alloc(spec));
            listed.add(spec);
          });
        }
      }
      if (this.repair && af.length) c.set('AF', af);
      return;
    }
    // Only other archival PDFs may be attached to a PDF/A-2 file, and nothing to a PDF/A-1 file.
    const keeps = (spec: PdfDict): boolean => {
      if (part === 1) return false;
      const ef = doc.dictOf(spec.get('EF'));
      const body = ef ? doc.resolve(ef.get('F') ?? ef.get('UF')) : undefined;
      if (!isStream(body)) return false;
      try {
        const data = doc.streamData(body);
        const text = new TextDecoder('latin1').decode(data);
        return /^%PDF-/.test(text.slice(0, 1024)) && /pdfaid:part(>|=")[123]/.test(text);
      } catch {
        return false;
      }
    };
    const names = doc.dictOf(doc.catalog.get('Names'));
    for (const spec of specs) {
      if (keeps(spec)) continue;
      this.rule('file.embedded-files', 'The document attaches files this standard does not allow', part === 1 ? 'removed attached files (not allowed in PDF/A-1)' : 'removed attached files that are not themselves archival PDFs (only those are allowed in PDF/A-2)', () => {
        spec.delete('EF');
        names?.delete('EmbeddedFiles');
        doc.catalog.delete('AF');
      });
    }
  }

  // ---------------------------------------------------------------- annotations

  private annotations(): void {
    const { doc } = this;
    const part = this.target.part!;
    const forbidden = part === 1 ? new Set(['Sound', 'Movie', 'Screen', 'RichMedia', '3D', 'FileAttachment', 'Projection']) : new Set(['Sound', 'Movie', 'Screen', 'RichMedia', '3D', 'Projection']);
    const tree = pagesOf(doc);
    tree.list().forEach((p, i) => {
      const annots = doc.arrayOf(p.dict.get('Annots'));
      if (!annots) return;
      const kept: PdfObject[] = [];
      for (const a of annots) {
        const d = doc.dictOf(a);
        if (!d) continue;
        const sub = doc.nameOf(d.get('Subtype')) ?? '';
        if (forbidden.has(sub) || !ANNOT_TYPES.has(sub)) {
          if (this.repair) this.applied.add(`removed ${sub || 'unknown'} annotations`);
          else this.note('annot.forbidden-type', `${sub || 'Unknown'} annotations are not allowed`, i);
          continue;
        }
        kept.push(a);
        this.cleanAction(d, 'A', i);
        if (d.has('AA')) this.rule('action.annot-additional', 'An annotation has additional actions', 'removed additional actions from annotations', () => d.delete('AA'), i);
        this.annotationFlags(d, sub, i);
        if (part === 1 && d.has('CA') && doc.numberOf(d.get('CA'), 1) !== 1) {
          this.rule('annot.opacity', 'A comment has its own opacity, which PDF/A-1 does not allow', 'removed comment opacity', () => d.delete('CA'), i);
        }
        this.annotationAppearance(d, sub, i);
      }
      if (this.repair) {
        if (kept.length) p.dict.set('Annots', kept);
        else p.dict.delete('Annots');
      }
    });
  }

  private annotationFlags(d: PdfDict, sub: string, i: number): void {
    const { doc } = this;
    const f = doc.numberOf(d.get('F'), 0);
    let want = (f | 4) & ~(1 | 2 | 32);
    if (sub === 'Text') want |= 8 | 16;
    if (want !== f || !d.has('F')) {
      this.rule('annot.flags', `A ${sub} annotation has flags that violate the printing rules`, 'set annotations to print, and to show', () => d.set('F', want), i);
    }
  }

  private fieldType(d: PdfDict): string | undefined {
    const { doc } = this;
    let cur: PdfDict | undefined = d;
    for (let hops = 0; cur && hops < 32; hops++) {
      const ft = doc.nameOf(cur.get('FT'));
      if (ft) return ft;
      cur = doc.dictOf(cur.get('Parent'));
    }
    return undefined;
  }

  private annotationAppearance(d: PdfDict, sub: string, i: number): void {
    const { doc } = this;
    const rect = (doc.arrayOf(d.get('Rect')) ?? []).map((x) => doc.numberOf(x, 0));
    const empty = rect.length === 4 && rect[0] === rect[2] && rect[1] === rect[3];
    let ap = doc.dictOf(d.get('AP'));
    if (!ap || !doc.resolve(ap.get('N'))) {
      if (sub === 'Popup' || sub === 'Link' || empty) return;
      this.rule('annot.no-appearance', `A ${sub} annotation has no appearance`, 'gave annotations appearances where they had none', () => this.makeAppearance(d, sub), i);
      ap = doc.dictOf(d.get('AP'));
      if (!ap) return;
    }
    for (const k of ap.keys()) {
      if (k !== 'N') this.rule('annot.ap-keys', 'An appearance has down or rollover states', 'removed down and rollover appearances', () => ap!.delete(k), i);
    }
    const n = doc.resolve(ap.get('N'));
    const isButton = sub === 'Widget' && this.fieldType(d) === 'Btn';
    if (isButton && isStream(n)) {
      this.rule('annot.button-states', 'A button’s appearance is not given by state', 'gave buttons appearances by state', () => {
        const state = doc.nameOf(d.get('AS')) ?? 'Default';
        ap!.set('N', new PdfDict({ [state]: ap!.get('N')! }));
        d.set('AS', N(state));
      }, i);
    } else if (!isButton && isDict(n) && !isStream(n)) {
      const state = doc.nameOf(d.get('AS'));
      const chosen = state ? n.get(state) : undefined;
      this.rule('annot.ap-states', 'An appearance is given by state on something with no states', 'simplified appearances that had states for no reason', () => {
        if (isStream(doc.resolve(chosen))) ap!.set('N', chosen!);
        else {
          const first = [...n.map.values()].find((v) => isStream(doc.resolve(v)));
          if (first) ap!.set('N', first);
          else this.makeAppearance(d, sub);
        }
      }, i);
    }
  }

  private makeAppearance(d: PdfDict, sub: string): void {
    const { doc } = this;
    const rect = (doc.arrayOf(d.get('Rect')) ?? []).map((x) => doc.numberOf(x, 0));
    const [x0, y0, x1, y1] = rect.length === 4 ? [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])] : [0, 0, 0, 0];
    const bbox = { x0, y0, x1, y1 };
    const color = (doc.arrayOf(d.get('C')) ?? []).map((x) => doc.numberOf(x, 0));
    const inner = (doc.arrayOf(d.get('IC')) ?? []).map((x) => doc.numberOf(x, 0));
    const width = doc.numberOf(doc.dictOf(d.get('BS'))?.get('W'), doc.numberOf(doc.arrayOf(d.get('Border'))?.[2], 1));
    const numbers = (k: string): number[] => (doc.arrayOf(d.get(k)) ?? []).map((x) => doc.numberOf(x, 0));
    let content = '';
    let opacity: number | undefined;
    let blend: string | undefined;
    const setAp = (ref: PdfRef): void => {
      d.set('AP', new PdfDict({ N: ref }));
    };
    const stroke = `${colorOp(color.length ? color : [0], true)} ${width} w`;
    const fill = inner.length ? colorOp(inner, false) : '';
    switch (sub) {
      case 'Widget': {
        const field = d;
        try {
          if (this.fieldType(d) !== 'Btn') {
            regenerateWidgetAppearance(doc, field, d);
            return;
          }
        } catch {
          /* A blank appearance is what remains. */
        }
        if (this.fieldType(d) === 'Btn') {
          const state = doc.nameOf(d.get('AS')) ?? 'Off';
          setAp(buildAppearance(doc, { bbox: { x0: 0, y0: 0, x1: x1 - x0, y1: y1 - y0 }, content: '' }));
          const ap = doc.dictOf(d.get('AP'))!;
          ap.set('N', new PdfDict({ [state]: ap.get('N')! }));
          d.set('AS', N(state));
          return;
        }
        break;
      }
      case 'Square':
        content = `q ${stroke} ${fill} ${x0 + width / 2} ${y0 + width / 2} ${x1 - x0 - width} ${y1 - y0 - width} re ${inner.length ? 'B' : 'S'} Q\n`;
        break;
      case 'Circle':
        content = `q ${stroke} ${fill} ${ellipsePath(x0 + width / 2, y0 + width / 2, x1 - width / 2, y1 - width / 2)} ${inner.length ? 'B' : 'S'} Q\n`;
        break;
      case 'Line': {
        const l = numbers('L');
        if (l.length === 4) content = `q ${stroke} ${l[0]} ${l[1]} m ${l[2]} ${l[3]} l S Q\n`;
        break;
      }
      case 'Polygon':
      case 'PolyLine': {
        const v = numbers('Vertices');
        if (v.length >= 4) content = `q ${stroke} ${fill} ${polyPath(v, sub === 'Polygon')} ${sub === 'Polygon' && inner.length ? 'B' : 'S'} Q\n`;
        break;
      }
      case 'Ink': {
        const lists = doc.arrayOf(d.get('InkList')) ?? [];
        let path = '';
        for (const l of lists) {
          const v = (doc.arrayOf(l) ?? []).map((x) => doc.numberOf(x, 0));
          if (v.length >= 2) path += `${polyPath(v, false)} S `;
        }
        if (path) content = `q ${stroke} ${path}Q\n`;
        break;
      }
      case 'Highlight':
      case 'Underline':
      case 'StrikeOut':
      case 'Squiggly': {
        const q = numbers('QuadPoints');
        const c = color.length ? color : [1, 1, 0];
        for (let k = 0; k + 8 <= q.length; k += 8) {
          const xs = [q[k], q[k + 2], q[k + 4], q[k + 6]];
          const ys = [q[k + 1], q[k + 3], q[k + 5], q[k + 7]];
          const [a, b, e, f] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          // PDF/A-1 has no blending, so a highlight there marks the line under the text instead of covering it.
          if (sub === 'Highlight' && this.target.part !== 1) content += `${colorOp(c, false)} ${a} ${b} ${e - a} ${f - b} re f\n`;
          else if (sub === 'StrikeOut') content += `${colorOp(c, true)} 1 w ${a} ${(b + f) / 2} m ${e} ${(b + f) / 2} l S\n`;
          else content += `${colorOp(c, true)} 1 w ${a} ${b + 1} m ${e} ${b + 1} l S\n`;
        }
        if (sub === 'Highlight' && this.target.part !== 1) blend = 'Multiply';
        break;
      }
      case 'FreeText':
      case 'Stamp':
      case 'Text':
      case 'Caret': {
        const text = doc.textOf(d.get('Contents')) ?? '';
        if (sub === 'FreeText' && text) {
          const font = defaultFont(doc, 'Helvetica', text);
          content = textBlockOps({ text, font, fontResName: 'F0', size: 10, rect: { x0: 0, y0: 0, x1: x1 - x0, y1: y1 - y0 }, valign: 'top' });
          setAp(buildAppearance(doc, { bbox: { x0: 0, y0: 0, x1: x1 - x0, y1: y1 - y0 }, content, fonts: { F0: font.ref } }));
          return;
        }
        break;
      }
      default:
        break;
    }
    setAp(buildAppearance(doc, { bbox, content, opacity, blendMode: blend as never }));
  }

  /** PDF/UA wants every comment described, and in the structure tree. */
  private annotationsUA(): void {
    const { doc } = this;
    const LABELS: Record<string, string> = { Text: 'Note', FreeText: 'Text box', Line: 'Line', Square: 'Rectangle', Circle: 'Ellipse', Polygon: 'Polygon', PolyLine: 'Connected lines', Highlight: 'Highlighted text', Underline: 'Underlined text', Squiggly: 'Squiggly underlined text', StrikeOut: 'Crossed out text', Stamp: 'Stamp', Caret: 'Insertion mark', Ink: 'Freehand drawing', FileAttachment: 'Attached file', Watermark: 'Watermark', Redact: 'Area marked for redaction' };
    pagesOf(doc).list().forEach((p, i) => {
      for (const a of doc.arrayOf(p.dict.get('Annots')) ?? []) {
        const d = doc.dictOf(a);
        if (!d) continue;
        const sub = doc.nameOf(d.get('Subtype')) ?? '';
        const f = doc.numberOf(d.get('F'), 0);
        if (sub === 'Popup' && !(f & 2)) {
          this.rule('ua.annot-no-description', 'A popup is shown, with no description of its own', 'hid popups, which are only part of the comment they open from', () => d.set('F', f | 2), i);
          continue;
        }
        if (sub === 'Popup' || sub === 'Widget' || sub === 'PrinterMark') continue;
        if (f & 2) continue;
        if (['Screen', 'Movie', 'Sound', '3D', 'RichMedia'].includes(sub)) {
          this.note('ua.media', `A ${sub} annotation needs a description written by a person, and this check does not look at whether it has one`, i, false);
        }
        if (sub !== 'Link' && !doc.textOf(d.get('Contents'))) {
          this.rule('ua.annot-no-description', `A ${sub} annotation has no description`, 'described comments that had no text, by their kind', () => d.set('Contents', Str(LABELS[sub] ?? 'Annotation')), i);
        }
      }
    });
  }

  // ---------------------------------------------------------------- content

  private collectHosts(): void {
    const { doc } = this;
    const tree = pagesOf(doc);
    const seen = new Set<PdfStream>();
    const addForm = (s: PdfStream, kind: ContentHost['kind'], fallback: PdfDict, pageIndex?: number): void => {
      if (seen.has(s)) return;
      seen.add(s);
      let res = doc.dictOf(s.dict.get('Resources'));
      if (!res) {
        if (this.isA) this.rule('content.no-resources', 'A form uses resources of whatever draws it, instead of its own', 'gave forms their own resources', () => s.dict.set('Resources', fallback), pageIndex);
        res = fallback;
      }
      this.hosts.push({ kind, resources: res, pageIndex, read: () => doc.streamData(s), write: (b) => setStreamData(s, b) });
      visitResources(res, pageIndex);
    };
    const visitResources = (res: PdfDict, pageIndex?: number): void => {
      if (this.resourceDicts.has(res)) return;
      this.resourceDicts.add(res);
      const xo = doc.dictOf(res.get('XObject'));
      for (const k of xo?.keys() ?? []) {
        const s = doc.resolve(xo!.get(k));
        if (isStream(s) && doc.nameOf(s.dict.get('Subtype')) === 'Form') addForm(s, 'form', res, pageIndex);
      }
      const pats = doc.dictOf(res.get('Pattern'));
      for (const k of pats?.keys() ?? []) {
        const s = doc.resolve(pats!.get(k));
        if (isStream(s)) addForm(s, 'pattern', res, pageIndex);
      }
      const gs = doc.dictOf(res.get('ExtGState'));
      for (const k of gs?.keys() ?? []) {
        const g = doc.dictOf(gs!.get(k));
        const mask = doc.dictOf(g?.get('SMask'));
        const form = mask ? doc.resolve(mask.get('G')) : undefined;
        if (isStream(form)) addForm(form, 'softmask', res, pageIndex);
      }
      const fonts = doc.dictOf(res.get('Font'));
      for (const k of fonts?.keys() ?? []) {
        const f = doc.dictOf(fonts!.get(k));
        if (!f || doc.nameOf(f.get('Subtype')) !== 'Type3') continue;
        const procs = doc.dictOf(f.get('CharProcs'));
        let own = doc.dictOf(f.get('Resources'));
        if (!own && this.isA) {
          // A copy without this font, so that it does not end up inside its own resources.
          const copy = res.clone();
          const others = fonts!.clone();
          others.delete(k);
          copy.set('Font', others);
          this.rule('content.no-resources', 'A Type 3 font uses resources of whatever draws it, instead of its own', 'gave forms their own resources', () => f.set('Resources', copy), pageIndex);
          own = copy;
        }
        for (const c of procs?.keys() ?? []) {
          const s = doc.resolve(procs!.get(c));
          if (isStream(s) && !seen.has(s)) {
            seen.add(s);
            this.hosts.push({ kind: 'charproc', resources: own ?? res, pageIndex, read: () => doc.streamData(s), write: (b) => setStreamData(s, b) });
          }
        }
        if (own) visitResources(own, pageIndex);
      }
    };
    tree.list().forEach((p, i) => {
      let res = doc.dictOf(tree.inherited(p.dict, 'Resources'));
      if (!res) {
        res = new PdfDict();
        // The standards want the key, even for a page that draws nothing.
        if (this.repair) p.dict.set('Resources', res);
      }
      this.hosts.push({ kind: 'page', resources: res, pageIndex: i, read: () => tree.contentBytes(p.dict), write: (b) => tree.setContentBytes(p.dict, b) });
      visitResources(res, i);
      for (const a of doc.arrayOf(p.dict.get('Annots')) ?? []) {
        const ap = doc.dictOf(doc.dictOf(a)?.get('AP'));
        if (!ap) continue;
        for (const k of ap.keys()) {
          const n = doc.resolve(ap.get(k));
          if (isStream(n)) addForm(n, 'appearance', res, i);
          else if (isDict(n)) for (const state of n.keys()) {
            const s = doc.resolve(n.get(state));
            if (isStream(s)) addForm(s, 'appearance', res, i);
          }
        }
      }
    });
  }

  /** PDF/A-1 forbids transparency even in resources nothing draws, so what nothing draws goes. */
  private dropUnused(): void {
    const { doc } = this;
    const used = new Map<PdfDict, Set<string>>();
    for (const h of this.hosts) {
      const names = used.get(h.resources) ?? new Set<string>();
      used.set(h.resources, names);
      let ops: ContentOp[];
      try {
        ops = parseContentStream(h.read());
      } catch {
        return;
      }
      for (const o of ops) {
        if ((o.op === 'gs' || o.op === 'Do') && isName(o.args[0])) names.add(o.args[0].name);
      }
    }
    for (const [res, names] of used) {
      for (const kind of ['ExtGState', 'XObject']) {
        const d = doc.dictOf(res.get(kind));
        if (!d) continue;
        const unused = d.keys().filter((k) => !names.has(k));
        if (!unused.length || !this.repair) continue;
        const copy = d.clone();
        for (const k of unused) copy.delete(k);
        res.set(kind, copy);
      }
    }
    this.resourceDicts = new Set(this.resourceDicts);
  }

  private opsOf(h: ContentHost): ContentOp[] {
    if (!h.ops) {
      try {
        h.ops = parseContentStream(h.read());
      } catch {
        h.ops = [];
      }
    }
    return h.ops;
  }

  private walkText(h: ContentHost, visit: (o: ContentOp, i: number, st: TextState) => void): void {
    const { doc } = this;
    const fonts = doc.dictOf(h.resources.get('Font'));
    const gs = doc.dictOf(h.resources.get('ExtGState'));
    let st: TextState = { size: 0, charSpace: 0, wordSpace: 0, mode: 0 };
    const stack: TextState[] = [];
    this.opsOf(h).forEach((o, i) => {
      switch (o.op) {
        case 'q':
          stack.push({ ...st });
          break;
        case 'Q':
          st = stack.pop() ?? st;
          break;
        case 'Tf': {
          const name = o.args[0];
          if (isName(name)) st.font = doc.dictOf(fonts?.get(name.name));
          if (isNum(o.args[1])) st.size = o.args[1] as number;
          break;
        }
        case 'gs': {
          const name = o.args[0];
          const g = isName(name) ? doc.dictOf(gs?.get(name.name)) : undefined;
          const f = doc.arrayOf(g?.get('Font'));
          if (f && f.length >= 2) {
            st.font = doc.dictOf(f[0]);
            st.size = doc.numberOf(f[1], st.size);
          }
          break;
        }
        case 'Tc':
          st.charSpace = isNum(o.args[0]) ? (o.args[0] as number) : st.charSpace;
          break;
        case 'Tw':
          st.wordSpace = isNum(o.args[0]) ? (o.args[0] as number) : st.wordSpace;
          break;
        case 'Tr':
          st.mode = isNum(o.args[0]) ? (o.args[0] as number) : st.mode;
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"':
          visit(o, i, st);
          if (o.op === '"') {
            if (isNum(o.args[0])) st.wordSpace = o.args[0] as number;
            if (isNum(o.args[1])) st.charSpace = o.args[1] as number;
          }
          break;
        default:
          break;
      }
    });
  }

  private stringsOf(o: ContentOp): Array<PdfString | number> {
    if (o.op === 'TJ') return ((o.args[0] as PdfArray | undefined) ?? []).filter((x) => x instanceof PdfString || typeof x === 'number') as Array<PdfString | number>;
    const s = o.op === '"' ? o.args[2] : o.args[0];
    return s instanceof PdfString ? [s] : [];
  }

  private collectFontUse(): void {
    for (const h of this.hosts) {
      this.walkText(h, (o, _i, st) => {
        if (!st.font) return;
        let u = this.uses.get(st.font);
        if (!u) {
          const font = new LoadedFont(this.doc, st.font);
          u = { dict: st.font, font, codes: new Map(), visible: false, pageIndex: h.pageIndex };
          this.uses.set(st.font, u);
        }
        if (st.mode !== 3) u.visible = true;
        for (const s of this.stringsOf(o)) {
          if (typeof s === 'number') continue;
          for (const g of u.font.decode(s.bytes)) u.codes.set(g.code, g.byteLen);
        }
      });
    }
  }

  private content(): void {
    const { doc } = this;
    for (const h of this.hosts) {
      const ops = this.opsOf(h);
      const out: ContentOp[] = [];
      let changed = false;
      // Writing every stream afresh also clears what readers tolerate and validators do not: comments
      // glued to operators, numbers that are only a minus sign.
      if (this.isA && this.repair && ops.length) changed = true;
      const textEdits = new Map<number, ContentOp[]>();
      this.walkText(h, (o, i, st) => {
        const rep = this.rewriteText(o, st);
        if (rep) textEdits.set(i, rep);
      });
      let bx = 0;
      ops.forEach((o, i) => {
        const text = textEdits.get(i);
        if (text) {
          for (const t of text) this.clampOperands(t);
          out.push(...text);
          changed = true;
          return;
        }
        if (!this.isA) {
          out.push(o);
          return;
        }
        if (o.op === 'BX' || o.op === 'EX') {
          bx += o.op === 'BX' ? 1 : -1;
          this.rule('content.compat', 'Content uses compatibility sections for operators outside the standard', 'removed operators outside the standard', () => undefined, h.pageIndex);
          changed = true;
          return;
        }
        if (!o.inline && !KNOWN_OPS.has(o.op)) {
          this.rule('content.operator', `Content uses the operator "${o.op.slice(0, 16)}", which is outside the standard`, 'removed operators outside the standard', () => undefined, h.pageIndex);
          changed = true;
          return;
        }
        const color = this.rewriteColorOp(o, h);
        if (color) {
          out.push(...color);
          changed = true;
          return;
        }
        if (o.op === 'ri' && !(isName(o.args[0]) && RENDER_INTENTS.has(o.args[0].name))) {
          this.rule('content.intent', 'Content names an unknown rendering intent', 'corrected rendering intents', () => undefined, h.pageIndex);
          out.push(makeOp('ri', N('RelativeColorimetric')));
          changed = true;
          return;
        }
        if (o.inline) {
          changed = this.fixInlineImage(o, h) || changed;
        }
        changed = this.clampOperands(o) || changed;
        out.push(o);
      });
      void bx;
      if (changed && this.repair) h.write(serializeContent(out));
      void doc;
    }
  }

  private clampOperands(o: ContentOp): boolean {
    let changed = false;
    const limit = this.target.part === 1 ? 32767 : Infinity;
    const scan = (list: PdfObject[]): void => {
      list.forEach((a, i) => {
        if (isArr(a)) scan(a);
        if (typeof a !== 'number') return;
        const max = Number.isInteger(a) ? INT_MAX : limit;
        if (Math.abs(a) > max) {
          this.rule('file.limits', 'Content holds a number beyond what the standard allows', 'brought numbers within the limits of the standard', () => {
            list[i] = a > 0 ? max : -max;
          });
          changed = true;
        }
      });
    };
    scan(o.args);
    return changed;
  }

  private fixInlineImage(o: ContentOp, h: ContentHost): boolean {
    let changed = false;
    const d = o.inline!.dict;
    if (d.get('Interpolate') === true) {
      this.rule('image.interpolate', 'An image asks to be interpolated', 'turned off image interpolation', () => d.set('Interpolate', false), h.pageIndex);
      changed = true;
    }
    const f = d.get('Filter');
    const names = isArr(f) ? f.map((x) => this.doc.nameOf(x)) : [this.doc.nameOf(f)];
    if (names.some((x) => x === 'LZW' || x === 'LZWDecode')) this.note('stream.lzw', 'An inline image uses LZW compression, which is not allowed', h.pageIndex, false);
    const cs = d.get('ColorSpace');
    if (isName(cs)) {
      const swap = cs.name === 'DeviceCMYK' && this.needCmyk ? 'FolioCMYK' : cs.name === 'DeviceRGB' && this.needRgb ? 'FolioRGB' : null;
      if (swap) {
        this.rule('color.device', `An image uses ${cs.name}, which does not match the output intent`, 'gave device colors a defined meaning', () => {
          this.spaceInResources(h.resources, swap);
          d.set('ColorSpace', N(swap));
        }, h.pageIndex);
        changed = true;
      }
    }
    return changed;
  }

  private spaceInResources(res: PdfDict, name: 'FolioCMYK' | 'FolioRGB'): void {
    const { doc } = this;
    let spaces = doc.dictOf(res.get('ColorSpace'));
    if (!spaces) {
      spaces = new PdfDict();
      res.set('ColorSpace', spaces);
    } else if (isRef(res.get('ColorSpace'))) {
      // Another dictionary may share this one, and it can only gain from the addition.
    }
    if (!spaces.has(name)) spaces.set(name, name === 'FolioCMYK' ? this.cmykSpace() : this.rgbSpace());
  }

  private cmykSpace(): PdfArray {
    if (!this.iccCmyk) {
      const stream = newStream(cmykIccProfile(), new PdfDict({ N: 4 }));
      this.iccCmyk = [N('ICCBased'), this.doc.alloc(stream)];
    }
    return this.iccCmyk;
  }

  private rgbSpace(): PdfArray {
    if (!this.iccRgb) {
      const stream = newStream(srgbIccProfile(), new PdfDict({ N: 3 }));
      this.iccRgb = [N('ICCBased'), this.doc.alloc(stream)];
    }
    return this.iccRgb;
  }

  private rewriteColorOp(o: ContentOp, h: ContentHost): ContentOp[] | null {
    if (!this.isA) return null;
    const device = (space: 'FolioCMYK' | 'FolioRGB', stroke: boolean, args: PdfObject[]): ContentOp[] => {
      this.rule('color.device', `${space === 'FolioCMYK' ? 'DeviceCMYK' : 'DeviceRGB'} is used, but the output intent is ${this.needCmyk && this.needRgb ? 'neither' : space === 'FolioCMYK' ? 'not CMYK' : 'not RGB'}`, 'gave device colors a defined meaning', () => this.spaceInResources(h.resources, space), h.pageIndex);
      return [makeOp(stroke ? 'CS' : 'cs', N(space)), makeOp(stroke ? 'SC' : 'sc', ...args)];
    };
    switch (o.op) {
      case 'k':
      case 'K':
        return this.needCmyk ? device('FolioCMYK', o.op === 'K', o.args) : null;
      case 'rg':
      case 'RG':
        return this.needRgb ? device('FolioRGB', o.op === 'RG', o.args) : null;
      case 'cs':
      case 'CS': {
        const a = o.args[0];
        if (!isName(a)) return null;
        if (a.name === 'DeviceCMYK' && this.needCmyk) {
          this.rule('color.device', 'DeviceCMYK is used, but the output intent is not CMYK', 'gave device colors a defined meaning', () => this.spaceInResources(h.resources, 'FolioCMYK'), h.pageIndex);
          return [makeOp(o.op, N('FolioCMYK'))];
        }
        if (a.name === 'DeviceRGB' && this.needRgb) {
          this.rule('color.device', 'DeviceRGB is used, but the output intent is not RGB', 'gave device colors a defined meaning', () => this.spaceInResources(h.resources, 'FolioRGB'), h.pageIndex);
          return [makeOp(o.op, N('FolioRGB'))];
        }
        return null;
      }
      default:
        return null;
    }
  }

  private rewriteText(o: ContentOp, st: TextState): ContentOp[] | null {
    if (!st.font) return null;
    const changes = this.changes.get(st.font);
    if (!changes || !this.repair) return null;
    const use = this.uses.get(st.font);
    if (!use) return null;
    const items: Array<PdfString | number> = [];
    const push = (n: number): void => {
      if (!n) return;
      const last = items[items.length - 1];
      if (typeof last === 'number') items[items.length - 1] = last + n;
      else items.push(n);
    };
    let any = false;
    const fs = Math.abs(st.size) > 1e-9 ? st.size : 1;
    for (const entry of this.stringsOf(o)) {
      if (typeof entry === 'number') {
        push(entry);
        continue;
      }
      let chunk: number[] = [];
      let at = 0;
      const flush = (): void => {
        if (chunk.length) items.push(new PdfString(Uint8Array.from(chunk), true));
        chunk = [];
      };
      for (const g of use.font.decode(entry.bytes)) {
        const c = changes.get(g.code);
        const old = entry.bytes.subarray(at, at + g.byteLen);
        at += g.byteLen;
        if (!c) {
          chunk.push(...old);
          continue;
        }
        any = true;
        let adjust = c.adjust;
        if (c.bytes && c.bytes.length === 0) {
          // Removing a glyph also removes the spacing that came with it.
          adjust -= ((st.charSpace + (g.isSpace ? st.wordSpace : 0)) * 1000) / fs;
        } else {
          chunk.push(...(c.bytes ?? old));
          // Word spacing applies only to the single-byte space, which a new encoding may no longer use.
          if (g.isSpace && c.bytes && c.bytes.length !== 1) adjust -= (st.wordSpace * 1000) / fs;
        }
        if (Math.abs(adjust) > 1e-6) {
          flush();
          push(num(adjust));
        }
      }
      flush();
    }
    if (!any) return null;
    const tj = makeOp('TJ', items.map((x) => x) as PdfArray);
    if (o.op === "'") return [makeOp('T*'), tj];
    if (o.op === '"') return [makeOp('Tw', o.args[0]), makeOp('Tc', o.args[1]), makeOp('T*'), tj];
    return [tj];
  }

  // ---------------------------------------------------------------- output intent and color

  private intent(): void {
    const { doc } = this;
    const c = doc.catalog;
    const intents = doc.arrayOf(c.get('OutputIntents')) ?? [];
    const valid = (): { dict: PdfDict; space?: string } | null => {
      for (const o of intents) {
        const d = doc.dictOf(o);
        const prof = d ? doc.resolve(d.get('DestOutputProfile')) : undefined;
        if (!d || !isStream(prof)) continue;
        try {
          const info = iccHeaderInfo(doc.streamData(prof));
          if (info && ['mntr', 'prtr'].includes(info.deviceClass) && ['RGB', 'CMYK', 'GRAY'].includes(info.colorSpace) && !(this.target.part === 1 && (info.version ?? 2) >= 3)) return { dict: d, space: info.colorSpace };
        } catch {
          /* Falls through to the next. */
        }
      }
      return null;
    };
    const found = valid();
    if (found) {
      const right = doc.nameOf(found.dict.get('S')) === 'GTS_PDFA1' && intents.length === 1 && found.dict.has('OutputConditionIdentifier');
      if (!right) {
        this.rule('color.output-intent-id', 'The output intent does not name itself for PDF/A', 'set the output intent for PDF/A', () => {
          found.dict.set('S', N('GTS_PDFA1'));
          if (!found.dict.has('OutputConditionIdentifier')) found.dict.set('OutputConditionIdentifier', Str('Custom'));
          c.set('OutputIntents', [found.dict]);
        });
      }
    } else {
      this.rule('color.output-intent-missing', 'No usable output intent is defined', 'added an sRGB output intent', () => {
        const stream = newStream(srgbIccProfile(), new PdfDict({ N: 3 }));
        c.set('OutputIntents', [new PdfDict({ Type: N('OutputIntent'), S: N('GTS_PDFA1'), OutputConditionIdentifier: Str('sRGB IEC61966-2.1'), Info: Str('sRGB IEC61966-2.1'), DestOutputProfile: doc.alloc(stream) })]);
      });
    }
    const space = found?.space ?? 'RGB';
    this.needCmyk = space !== 'CMYK';
    this.needRgb = space !== 'RGB';
  }

  /** Replaces device spaces that do not match the output intent. Returns what to use in its place, if anything. */
  private fixSpace(o: PdfObject | undefined, pageIndex: number | undefined, depth = 0): PdfObject | undefined {
    const { doc } = this;
    if (depth > 8) return undefined;
    const value = doc.resolve(o);
    if (isName(value)) {
      if (value.name === 'DeviceCMYK' && this.needCmyk) {
        this.rule('color.device', 'DeviceCMYK is used, but the output intent is not CMYK', 'gave device colors a defined meaning', () => undefined, pageIndex);
        return this.repair ? this.cmykSpace() : undefined;
      }
      if (value.name === 'DeviceRGB' && this.needRgb) {
        this.rule('color.device', 'DeviceRGB is used, but the output intent is not RGB', 'gave device colors a defined meaning', () => undefined, pageIndex);
        return this.repair ? this.rgbSpace() : undefined;
      }
      return undefined;
    }
    if (!isArr(value) || !value.length) return undefined;
    const family = doc.nameOf(value[0]);
    const slot = family === 'Indexed' || family === 'Pattern' ? 1 : family === 'Separation' || family === 'DeviceN' ? 2 : -1;
    if (family === 'ICCBased') return this.fixIcc(value, pageIndex);
    if (slot > 0 && value.length > slot) {
      const rep = this.fixSpace(value[slot], pageIndex, depth + 1);
      if (rep) value[slot] = rep;
    }
    if (family === 'Separation') this.fixSeparation(value, pageIndex);
    if (family === 'DeviceN' && this.target.part !== 1) this.fixColorants(value, pageIndex);
    if (family === 'DeviceN') {
      // Device spaces can also hide in what a DeviceN space says about its process colors and spots.
      const attrs = doc.dictOf(value[4]);
      const process = doc.dictOf(attrs?.get('Process'));
      if (process?.has('ColorSpace')) {
        const rep = this.fixSpace(process.get('ColorSpace'), pageIndex, depth + 1);
        if (rep) process.set('ColorSpace', rep);
      }
      const colorants = doc.dictOf(attrs?.get('Colorants'));
      for (const k of colorants?.keys() ?? []) {
        const rep = this.fixSpace(colorants!.get(k), pageIndex, depth + 1);
        if (rep) colorants!.set(k, rep);
      }
    }
    if (family === 'DeviceN' && this.target.part === 1 && (doc.arrayOf(value[1])?.length ?? 0) > 8) {
      this.note('file.limits', 'A color space has more than the 8 colorants PDF/A-1 allows', pageIndex, false);
    }
    return undefined;
  }

  /** Every use of a named spot color must define it the same way. The first one decides. */
  private fixSeparation(value: PdfArray, pageIndex: number | undefined): void {
    const { doc } = this;
    const name = doc.nameOf(value[1]);
    if (!name || name === 'All' || name === 'None') return;
    const first = this.separations.get(name);
    if (!first) {
      this.separations.set(name, value);
      return;
    }
    if (first === value) return;
    const same = (a: PdfObject | undefined, b: PdfObject | undefined): boolean => {
      if (isRef(a) && isRef(b)) return a.num === b.num;
      return false;
    };
    const describe = (o: PdfObject | undefined): string => {
      const v = doc.resolve(o);
      if (isStream(v)) {
        try {
          return `${serializeObject(v.dict)}:${new TextDecoder('latin1').decode(doc.streamData(v))}`;
        } catch {
          return 'unreadable';
        }
      }
      return serializeObject(v);
    };
    if ((same(first[2], value[2]) || describe(first[2]) === describe(value[2])) && (same(first[3], value[3]) || describe(first[3]) === describe(value[3]))) return;
    this.rule('color.spot-consistency', `The spot color "${name}" is defined in more than one way`, 'gave each spot color one definition', () => {
      value[2] = first[2];
      value[3] = first[3];
    }, pageIndex);
  }

  private fixIcc(value: PdfArray, pageIndex: number | undefined): PdfObject | undefined {
    const { doc } = this;
    const stream = doc.resolve(value[1]);
    if (!isStream(stream)) return undefined;
    const n = doc.numberOf(stream.dict.get('N'), 0);
    let ok = false;
    try {
      const info = iccHeaderInfo(doc.streamData(stream));
      const comps: Record<string, number> = { GRAY: 1, RGB: 3, CMYK: 4, Lab: 3 };
      ok = !!info && comps[info.colorSpace] === n && ['mntr', 'prtr', 'scnr', 'spac'].includes(info.deviceClass) && !(this.target.part === 1 && (info.version ?? 2) >= 3);
    } catch {
      ok = false;
    }
    if (ok) return undefined;
    this.rule('color.icc', 'A color profile is damaged, or newer than this standard allows', 'replaced color profiles that were damaged or too new', () => undefined, pageIndex);
    if (!this.repair) return undefined;
    if (n === 4) return this.cmykSpace();
    if (n === 3) return this.rgbSpace();
    return N('DeviceGray');
  }

  private fixColorants(value: PdfArray, pageIndex: number | undefined): void {
    const { doc } = this;
    const names = (doc.arrayOf(value[1]) ?? []).map((x) => doc.nameOf(x) ?? '');
    const attrs = doc.dictOf(value[4]);
    const colorants = doc.dictOf(attrs?.get('Colorants'));
    const missing = names.filter((x) => x !== 'None' && x !== 'Cyan' && x !== 'Magenta' && x !== 'Yellow' && x !== 'Black' && !colorants?.has(x));
    if (!missing.length) return;
    this.rule('color.colorants', 'A color space does not define its spot colors', 'defined the spot colors in color spaces', () => {
      const tint = buildFunction(doc, value[3]);
      const out = colorants ?? new PdfDict();
      for (const name of missing) {
        const i = names.indexOf(name);
        const at = (t: number): number[] => {
          const input = names.map((_, k) => (k === i ? t : 0));
          try {
            return tint ? tint(input) : [];
          } catch {
            return [];
          }
        };
        const c0 = at(0);
        const c1 = at(1);
        if (!c0.length || c0.length !== c1.length) continue;
        out.set(name, [N('Separation'), N(name), value[2], new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: c0.map(num), C1: c1.map(num) })]);
      }
      const a = attrs ?? new PdfDict();
      a.set('Colorants', out);
      value[4] = a;
    }, pageIndex);
  }

  private resources(): void {
    const { doc } = this;
    const part = this.target.part!;
    const seenStreams = new Set<PdfStream>();
    const seenGroups = new Set<PdfDict>();
    const checkGroup = (owner: PdfDict, pageIndex: number | undefined): void => {
      const group = doc.dictOf(owner.get('Group'));
      if (!group || seenGroups.has(group)) return;
      seenGroups.add(group);
      if (part === 1) {
        // A group does nothing without transparency inside it. Real transparency is found by its own marks.
        this.rule('graphics.group', 'A transparency group is present, which PDF/A-1 does not allow', 'removed transparency groups, which nothing here needed', () => owner.delete('Group'), pageIndex);
        return;
      }
      const cs = group.get('CS');
      if (cs !== undefined) {
        const rep = this.fixSpace(cs, pageIndex);
        if (rep) group.set('CS', rep);
      }
    };
    const fixImage = (s: PdfStream, pageIndex: number | undefined): void => {
      if (seenStreams.has(s)) return;
      seenStreams.add(s);
      const d = s.dict;
      if (doc.resolve(d.get('Interpolate')) === true) this.rule('image.interpolate', 'An image asks to be interpolated', 'turned off image interpolation', () => d.set('Interpolate', false), pageIndex);
      if (d.has('Alternates')) this.rule('image.alternates', 'An image has alternates', 'removed image alternates', () => d.delete('Alternates'), pageIndex);
      if (d.has('OPI')) this.rule('image.opi', 'An image has OPI data', 'removed OPI data', () => d.delete('OPI'), pageIndex);
      if (part === 1 && doc.numberOf(d.get('BitsPerComponent'), 8) > 8) {
        this.rule('image.depth', 'An image has more than 8 bits per component, which PDF/A-1 does not allow', 'reduced images to 8 bits per component', () => {
          const data = doc.streamData(s);
          const out = new Uint8Array(data.length >> 1);
          for (let i = 0; i < out.length; i++) out[i] = data[i * 2];
          setStreamData(s, out);
          d.set('BitsPerComponent', 8);
        }, pageIndex);
      }
      const filter = doc.resolve(d.get('Filter'));
      const onlyFilter = isName(filter) ? filter.name : isArr(filter) && filter.length === 1 ? doc.nameOf(filter[0]) : undefined;
      if (onlyFilter === 'JPXDecode') this.fixJpeg2000(s, pageIndex);
      const intent = doc.nameOf(d.get('Intent'));
      if (d.has('Intent') && !(intent && RENDER_INTENTS.has(intent))) this.rule('content.intent', 'An image names an unknown rendering intent', 'corrected rendering intents', () => d.delete('Intent'), pageIndex);
      if (part === 1 && d.has('SMask')) this.note('graphics.transparency', 'An image has a soft mask, which PDF/A-1 does not allow', pageIndex, false);
      const cs = d.get('ColorSpace');
      if (cs !== undefined) {
        const rep = this.fixSpace(cs, pageIndex);
        if (rep) d.set('ColorSpace', rep);
      }
      for (const k of ['SMask', 'Mask']) {
        const m = doc.resolve(d.get(k));
        if (isStream(m)) fixImage(m, pageIndex);
      }
    };
    const fixShading = (o: PdfObject | undefined, pageIndex: number | undefined): void => {
      const value = doc.resolve(o);
      const d = isStream(value) ? value.dict : isDict(value) ? value : undefined;
      if (!d) return;
      const rep = this.fixSpace(d.get('ColorSpace'), pageIndex);
      if (rep) d.set('ColorSpace', rep);
    };
    const pageOf = new Map<PdfDict, number | undefined>();
    for (const h of this.hosts) if (!pageOf.has(h.resources)) pageOf.set(h.resources, h.pageIndex);
    for (const res of this.resourceDicts) {
      const pageIndex = pageOf.get(res);
      const gs = doc.dictOf(res.get('ExtGState'));
      for (const k of gs?.keys() ?? []) {
        const g = doc.dictOf(gs!.get(k));
        if (g) this.fixExtGState(g, pageIndex);
      }
      const spaces = doc.dictOf(res.get('ColorSpace'));
      for (const k of spaces?.keys() ?? []) {
        const rep = this.fixSpace(spaces!.get(k), pageIndex);
        if (rep) spaces!.set(k, rep);
      }
      const shadings = doc.dictOf(res.get('Shading'));
      for (const k of shadings?.keys() ?? []) fixShading(shadings!.get(k), pageIndex);
      const patterns = doc.dictOf(res.get('Pattern'));
      for (const k of patterns?.keys() ?? []) {
        const v = doc.resolve(patterns!.get(k));
        const d = isStream(v) ? v.dict : isDict(v) ? v : undefined;
        if (!d) continue;
        fixShading(d.get('Shading'), pageIndex);
        const eg = doc.dictOf(d.get('ExtGState'));
        if (eg) this.fixExtGState(eg, pageIndex);
      }
      const xo = doc.dictOf(res.get('XObject'));
      for (const k of xo?.keys() ?? []) {
        const s = doc.resolve(xo!.get(k));
        if (!isStream(s)) continue;
        const sub = doc.nameOf(s.dict.get('Subtype'));
        if (sub === 'Image') fixImage(s, pageIndex);
        else if (sub === 'Form') {
          checkGroup(s.dict, pageIndex);
          for (const key of ['OPI', 'Ref', 'PS', 'Subtype2']) {
            if (s.dict.has(key)) this.rule('form.key', `A form has ${key}, which this standard does not allow`, 'removed form keys this standard does not allow', () => s.dict.delete(key), pageIndex);
          }
        } else {
          this.rule('form.postscript', 'A PostScript object is present, which this standard does not allow', 'removed PostScript objects', () => xo!.delete(k), pageIndex);
        }
      }
    }
    pagesOf(doc).list().forEach((p, i) => checkGroup(p.dict, i));
  }

  private fixJpeg2000(s: PdfStream, pageIndex: number | undefined): void {
    const data = s.raw;
    const head = readJp2Header(data);
    if (head) {
      const fine = (head.channels === 1 || head.channels === 3 || head.channels === 4) && head.sameDepths && head.bitDepth >= 1 && head.bitDepth <= 38 && !head.jab;
      if (!fine) this.note('image.jpx', 'A JPEG 2000 image has channels or depths the standard does not allow', pageIndex, false);
      return;
    }
    const wrapped = wrapJpeg2000(data);
    if (wrapped) this.rule('image.jpx', 'A JPEG 2000 image is a bare codestream, without the file format the standard asks for', 'wrapped bare JPEG 2000 images in their file format', () => s.setRaw(wrapped), pageIndex);
    else this.note('image.jpx', 'A JPEG 2000 image cannot be read', pageIndex, false);
  }

  private fixExtGState(g: PdfDict, pageIndex: number | undefined): void {
    const { doc } = this;
    const part = this.target.part!;
    if (g.has('TR')) this.rule('graphics.transfer', 'A graphics state has a transfer function', 'removed transfer functions', () => g.delete('TR'), pageIndex);
    const tr2 = g.get('TR2');
    if (tr2 !== undefined && doc.nameOf(tr2) !== 'Default') this.rule('graphics.transfer', 'A graphics state has a transfer function', 'removed transfer functions', () => g.delete('TR2'), pageIndex);
    if (g.has('HTP')) this.rule('graphics.halftone', 'A graphics state has a halftone phase', 'removed halftone settings', () => g.delete('HTP'), pageIndex);
    const ht = doc.resolve(g.get('HT'));
    if (ht !== undefined && !isName(ht, 'Default')) {
      const d = isStream(ht) ? ht.dict : isDict(ht) ? ht : undefined;
      const type = d ? doc.numberOf(d.get('HalftoneType'), 0) : 0;
      if (!d || (type !== 1 && type !== 5) || d.has('HalftoneName') || d.has('TransferFunction')) {
        this.rule('graphics.halftone', 'A graphics state has a halftone this standard does not allow', 'removed halftone settings', () => g.delete('HT'), pageIndex);
      }
    }
    // With overprint on, mode 1 means nothing for ICC CMYK, which is what device CMYK may have become.
    if (doc.numberOf(g.get('OPM'), 0) === 1 && (doc.resolve(g.get('OP')) === true || doc.resolve(g.get('op')) === true)) {
      this.rule('graphics.overprint', 'A graphics state sets overprint mode 1, which is not allowed for profiled CMYK', 'set overprint mode to the one allowed for profiled CMYK', () => g.set('OPM', 0), pageIndex);
    }
    const ri = doc.nameOf(g.get('RI'));
    if (g.has('RI') && !(ri && RENDER_INTENTS.has(ri))) this.rule('content.intent', 'A graphics state names an unknown rendering intent', 'corrected rendering intents', () => g.delete('RI'), pageIndex);
    const bm = doc.resolve(g.get('BM'));
    const blends = isArr(bm) ? bm.map((x) => doc.nameOf(x)) : isName(bm) ? [bm.name] : [];
    if (blends.some((x) => x && !BLEND_MODES.has(x))) this.rule('graphics.blend', 'A graphics state names an unknown blend mode', 'corrected unknown blend modes', () => g.set('BM', N('Normal')), pageIndex);
    if (part === 1) {
      if (blends.some((x) => x && x !== 'Normal' && x !== 'Compatible')) this.note('graphics.transparency', 'A blend mode is used, which PDF/A-1 does not allow', pageIndex, false);
      const mask = doc.resolve(g.get('SMask'));
      if (mask !== undefined && !isName(mask, 'None')) this.note('graphics.transparency', 'A soft mask is used, which PDF/A-1 does not allow', pageIndex, false);
      for (const k of ['CA', 'ca']) {
        if (g.has(k) && doc.numberOf(g.get(k), 1) !== 1) this.note('graphics.transparency', 'Transparency is used, which PDF/A-1 does not allow', pageIndex, false);
      }
    }
  }

  // ---------------------------------------------------------------- fonts

  private programLookup(u: FontUse): ProgramLookup | null {
    const { doc } = this;
    const { font, dict } = u;
    const owner = font.isType0 ? doc.dictOf(doc.arrayOf(dict.get('DescendantFonts'))?.[0]) : dict;
    const fd = doc.dictOf(owner?.get('FontDescriptor'));
    if (!fd) return null;
    const bytesOf = (k: string): Uint8Array | null => {
      const s = doc.resolve(fd.get(k));
      if (!isStream(s)) return null;
      try {
        const b = doc.streamData(s);
        return b.length ? b : null;
      } catch {
        return null;
      }
    };
    const f1 = bytesOf('FontFile');
    const f2 = bytesOf('FontFile2');
    const f3 = bytesOf('FontFile3');
    try {
      if (f2 && f2[0] === 0x74 && f2[1] === 0x74 && f2[2] === 0x63 && f2[3] === 0x66) {
        const wanted = font.displayName;
        const single = TrueTypeFont.singleFromCollection(f2, wanted);
        const stream = doc.resolve(fd.get('FontFile2')) as PdfStream;
        this.rule('font.collection', `Font "${wanted}" is embedded as a whole font collection`, 'kept only the font in use from embedded font collections', () => {
          setStreamData(stream, single);
          stream.dict.set('Length1', single.length);
        }, u.pageIndex);
        const ttf = new TrueTypeFont(single);
        if (!font.isType0) return this.trueTypeLookup(u, ttf);
        const map = doc.resolve(owner?.get('CIDToGIDMap'));
        const table = isStream(map) ? doc.streamData(map) : null;
        return (code) => {
          const cid = font.cidOfCode(code);
          const gid = table ? (cid * 2 + 1 < table.length ? (table[cid * 2] << 8) | table[cid * 2 + 1] : 0) : cid;
          if (gid >= ttf.numGlyphs) return { present: false, isNotdef: true };
          return { present: true, width: ttf.scale(ttf.advance(gid)), isNotdef: gid === 0 };
        };
      }
      if (font.isType0) {
        if (f2 ?? (f3 && f3[0] === 0x4f)) {
          const ttf = new TrueTypeFont((f2 ?? f3)!);
          // An OpenType font under the TrueType key is still read by glyph id, like TrueType.
          if (!ttf.isCff || f2) {
            const map = doc.resolve(owner?.get('CIDToGIDMap'));
            const table = isStream(map) ? doc.streamData(map) : null;
            return (code) => {
              const cid = font.cidOfCode(code);
              const gid = table ? (cid * 2 + 1 < table.length ? (table[cid * 2] << 8) | table[cid * 2 + 1] : 0) : cid;
              if (gid >= ttf.numGlyphs) return { present: false, isNotdef: true };
              return { present: true, width: ttf.scale(ttf.advance(gid)), isNotdef: gid === 0 || cid === 0 };
            };
          }
        }
        const raw = f3 ?? f2;
        if (raw) {
          const cff = new CffProgram(cffBytesOf(raw));
          return (code) => {
            const cid = font.cidOfCode(code);
            const gid = cff.gidOfCid(cid);
            if (gid === undefined) return { present: false, isNotdef: true };
            return { present: true, width: cff.widthOfGid(gid), isNotdef: gid === 0 };
          };
        }
        return null;
      }
      if (f2) {
        const ttf = new TrueTypeFont(f2);
        return this.trueTypeLookup(u, ttf);
      }
      if (f1) {
        const t1 = new Type1Program(f1);
        const standard = (code: number): string | undefined => {
          const std = font.glyphNameOf(code);
          return std;
        };
        return (code) => {
          const name = font.namedByDictionary(code) ?? t1.encoding.get(code) ?? (t1.usesStandardEncoding ? standard(code) : standard(code));
          if (!name) return undefined;
          const width = t1.widths.get(name);
          if (width === undefined) return { present: false, isNotdef: true };
          return { present: true, width, isNotdef: name === '.notdef' };
        };
      }
      if (f3) {
        if (f3[0] === 0x4f && !new TrueTypeFont(f3).isCff) return this.trueTypeLookup(u, new TrueTypeFont(f3));
        const cff = new CffProgram(cffBytesOf(f3));
        return (code) => {
          const name = font.namedByDictionary(code);
          let gid = name !== undefined ? cff.gidOfName(name) : undefined;
          if (name === undefined) gid = cff.encoding.get(code);
          if (cff.isCid) gid = cff.gidOfCid(code);
          if (gid === undefined) {
            if (name === undefined && !cff.encoding.size) return undefined;
            return { present: false, isNotdef: true };
          }
          return { present: true, width: cff.widthOfGid(gid), isNotdef: gid === 0 };
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  private trueTypeLookup(u: FontUse, ttf: TrueTypeFont): ProgramLookup {
    const { font } = u;
    const t31 = ttf.cmapTable(3, 1);
    const t30 = ttf.cmapTable(3, 0);
    const t10 = ttf.cmapTable(1, 0);
    const mac = macRomanTable();
    const symbolic = font.isSymbolic && !this.doc.resolve(u.dict.get('Encoding'));
    const result = (gid: number): { present: boolean; width?: number; isNotdef?: boolean; gid?: number } => ({ present: gid < ttf.numGlyphs, width: gid < ttf.numGlyphs ? ttf.scale(ttf.advance(gid)) : undefined, isNotdef: gid === 0, gid });
    const hasMap = !!(t31 || t30 || t10);
    return (code) => {
      const byCode = (): number => {
        if (t30) {
          for (const base of [0xf000, 0, 0xf100, 0xf200]) {
            const g = t30(base + code);
            if (g) return g;
          }
        }
        if (t10) {
          const g = t10(code);
          if (g) return g;
        }
        return 0;
      };
      if (symbolic) {
        const g = byCode();
        if (g) return result(g);
        if (t31) {
          const g2 = t31(code);
          if (g2) return result(g2);
        }
        // Without those tables this reader has no way to say where the code leads.
        return hasMap ? result(0) : undefined;
      }
      const name = font.namedByDictionary(code) ?? font.glyphNameOf(code);
      if (name) {
        const uni = glyphNameToUnicode(name);
        if (uni && t31) {
          const g = t31(uni.codePointAt(0)!);
          if (g) return result(g);
        }
        if (t10 && uni) {
          const macCode = mac.indexOf(uni);
          if (macCode >= 0) {
            const g = t10(macCode);
            if (g) return result(g);
          }
        }
        const named = ttf.glyphByName(name);
        if (named) return result(named);
      }
      // Some files give the text in ToUnicode and rely on that to find the glyph.
      const text = font.unicodeOfCode(code);
      if (text && t31) {
        const g = t31(text.codePointAt(0)!);
        if (g) return result(g);
      }
      const g = byCode();
      if (g) return result(g);
      return undefined;
    };
  }

  private fonts(): void {
    for (const u of this.uses.values()) {
      if (u.font.isType3) {
        if (this.needsUnicode) this.fontUnicode(u, null);
        continue;
      }
      this.fontDictionary(u);
      const lookup = this.programLookup(u);
      if (!lookup) {
        if (u.visible || this.needsUnicode) this.fontNotEmbedded(u);
        continue;
      }
      this.fontAgainstProgram(u, lookup);
      if (u.font.isType0) this.fontComposite(u);
      else this.fontSimple(u);
      this.fontProgramKeys(u);
      if (this.needsUnicode && !this.replaced.has(u.dict)) this.fontUnicode(u, this.changes.get(u.dict) ?? null);
    }
    if (this.repair) this.applyFontReplacements();
    if (this.repair) for (const u of this.uses.values()) forgetFont(u.dict);
  }

  /** What the font dictionary itself must hold, before anything about its program. */
  private fontDictionary(u: FontUse): void {
    const { doc } = this;
    const { dict, font } = u;
    if (doc.nameOf(dict.get('Type')) !== 'Font') this.rule('font.dictionary', 'A font dictionary does not say it is one', 'corrected font dictionaries', () => dict.set('Type', N('Font')), u.pageIndex);
    const owner = font.isType0 ? doc.dictOf(doc.arrayOf(dict.get('DescendantFonts'))?.[0]) : dict;
    const fd = doc.dictOf(owner?.get('FontDescriptor'));
    const given = doc.nameOf(dict.get('BaseFont'));
    const fallback = doc.nameOf(fd?.get('FontName')) ?? 'FolioFont';
    const utf8 = (name: string): boolean => {
      const bytes = Uint8Array.from([...name].map((ch) => ch.charCodeAt(0) & 0xff));
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
      } catch {
        return false;
      }
    };
    if (!given || !utf8(given)) {
      const clean = (given && !utf8(given) ? fallback : fallback).replace(/[^\x21-\x7e]/g, '_');
      this.rule('font.dictionary', 'A font has no usable name', 'corrected font dictionaries', () => {
        dict.set('BaseFont', N(clean));
        if (fd && !utf8(doc.nameOf(fd.get('FontName')) ?? '')) fd.set('FontName', N(clean));
        if (owner && owner !== dict) owner.set('BaseFont', N(clean));
      }, u.pageIndex);
    }
    if (owner && owner !== dict && doc.nameOf(owner.get('Type')) !== 'Font') this.rule('font.dictionary', 'A font dictionary does not say it is one', 'corrected font dictionaries', () => owner.set('Type', N('Font')), u.pageIndex);
    if (fd && doc.nameOf(fd.get('Type')) !== 'FontDescriptor') this.rule('font.dictionary', 'A font descriptor does not say it is one', 'corrected font dictionaries', () => fd.set('Type', N('FontDescriptor')), u.pageIndex);
    if (!font.isType0 && !font.isType3 && fd) {
      const first = doc.resolve(dict.get('FirstChar'));
      const last = doc.resolve(dict.get('LastChar'));
      const list = doc.arrayOf(dict.get('Widths'));
      if (typeof first !== 'number' || typeof last !== 'number' || !list || list.length !== last - first + 1) {
        this.rule('font.widths', `Font "${font.displayName}" has a width list of the wrong size`, 'corrected font dictionaries', () => {
          const all = new Map(font.writtenWidths);
          const keys = [...all.keys()];
          const from = keys.length ? Math.min(...keys) : 32;
          const to = keys.length ? Math.max(...keys) : 32;
          const out: number[] = [];
          for (let c = from; c <= to; c++) out.push(all.get(c) ?? doc.numberOf(fd.get('MissingWidth'), 0));
          dict.set('FirstChar', from);
          dict.set('LastChar', to);
          dict.set('Widths', out);
        }, u.pageIndex);
      }
    }
    if (!fd) return;
    // A Type 1 font in its PFB wrapper is not what a PDF font file is.
    const f1 = doc.resolve(fd.get('FontFile'));
    if (isStream(f1)) {
      let data: Uint8Array | null = null;
      try {
        data = doc.streamData(f1);
      } catch {
        data = null;
      }
      if (data && data[0] === 0x80) {
        const bare = stripPfb(data);
        this.rule('font.pfb', `Font "${font.displayName}" is embedded in a form PDF does not use`, 'unwrapped fonts embedded in PFB form', () => {
          setStreamData(f1, bare);
          const l = type1Lengths(bare);
          f1.dict.set('Length1', l.length1);
          f1.dict.set('Length2', l.length2);
          f1.dict.set('Length3', l.length3);
        }, u.pageIndex);
      }
    }
    const f3 = doc.resolve(fd.get('FontFile3'));
    if (isStream(f3)) {
      const sub = doc.nameOf(f3.dict.get('Subtype'));
      const kind = doc.nameOf(owner?.get('Subtype'));
      const want = kind === 'CIDFontType0' ? 'CIDFontType0C' : kind === 'Type1' || kind === 'MMType1' ? 'Type1C' : undefined;
      if (want && sub !== want && sub !== 'OpenType') this.rule('font.file-type', `Font "${font.displayName}" labels its program as the wrong kind`, 'corrected the kind of embedded font programs', () => f3.dict.set('Subtype', N(want)), u.pageIndex);
      if (this.target.part === 1 && sub === 'OpenType' && want) {
        this.rule('font.opentype', `Font "${font.displayName}" is embedded as OpenType, which PDF/A-1 predates`, 'took font programs out of their OpenType wrappers', () => {
          const data = doc.streamData(f3);
          setStreamData(f3, cffBytesOf(data));
          f3.dict.set('Subtype', N(want));
        }, u.pageIndex);
      }
    }
  }

  private applyFontReplacements(): void {
    const { doc } = this;
    if (!this.replaced.size) return;
    for (const res of this.resourceDicts) {
      const fonts = doc.dictOf(res.get('Font'));
      for (const k of fonts?.keys() ?? []) {
        const d = doc.dictOf(fonts!.get(k));
        const ref = d ? this.replaced.get(d) : undefined;
        if (ref) fonts!.set(k, ref);
      }
      const gs = doc.dictOf(res.get('ExtGState'));
      for (const k of gs?.keys() ?? []) {
        const g = doc.dictOf(gs!.get(k));
        const f = doc.arrayOf(g?.get('Font'));
        const d = f ? doc.dictOf(f[0]) : undefined;
        const ref = d ? this.replaced.get(d) : undefined;
        if (ref) f![0] = ref;
      }
    }
  }

  private fontAgainstProgram(u: FontUse, lookup: ProgramLookup): void {
    const changes = new Map<number, GlyphChange>();
    const widths = new Map<number, number>();
    let badWidths = 0;
    let missing = 0;
    let unknown = 0;
    for (const [code] of u.codes) {
      const r = lookup(code);
      if (!r) {
        unknown++;
        continue;
      }
      const old = u.font.widthOfCode(code);
      if (!r.present || r.isNotdef) {
        missing++;
        // The rule on .notdef holds whatever the text's mode, and removing it from invisible text cannot be seen.
        changes.set(code, { bytes: new Uint8Array(0), adjust: -old });
        continue;
      }
      // What the dictionary says is not always what text was laid out with: a code it leaves out still has a width.
      const key = u.font.isType0 ? u.font.cidOfCode(code) : code;
      const written = u.font.writtenWidths.get(key) ?? (u.font.isType0 ? u.font.defaultCidWidth : this.doc.numberOf(this.doc.dictOf(u.dict.get('FontDescriptor'))?.get('MissingWidth'), 0));
      if (r.width !== undefined && Math.abs(r.width - written) > 1) {
        badWidths++;
        widths.set(code, num(r.width));
        if (Math.abs(r.width - old) > 1e-6) changes.set(code, { adjust: r.width - old });
      }
    }
    if (unknown && u.visible) this.note('font.unreadable-mapping', `Font "${u.font.displayName}": ${unknown} character(s) lead to glyphs in a way this check cannot follow`, u.pageIndex, false);
    if (badWidths) {
      this.rule('font.width-mismatch', `Font "${u.font.displayName}" gives ${badWidths} glyph width(s) that its program disagrees with`, 'corrected font widths to match their programs, keeping text in place', () => this.writeWidths(u, widths), u.pageIndex);
    }
    if (missing) {
      this.rule('font.missing-glyph', `Font "${u.font.displayName}" is asked for ${missing} glyph(s) it does not have`, 'removed references to glyphs that fonts do not have, keeping text in place', () => undefined, u.pageIndex);
    }
    if (this.repair && changes.size) this.changes.set(u.dict, changes);
  }

  private writeWidths(u: FontUse, changes: Map<number, number>): void {
    const { doc } = this;
    if (u.font.isType0) {
      const owner = doc.dictOf(doc.arrayOf(u.dict.get('DescendantFonts'))?.[0]);
      if (!owner) return;
      const all = new Map(u.font.writtenWidths);
      for (const [code, w] of changes) all.set(u.font.cidOfCode(code), w);
      owner.set('W', widthArray(all));
      return;
    }
    const all = new Map(u.font.writtenWidths);
    for (const [code, w] of changes) all.set(code, w);
    const codes = [...all.keys()];
    const first = Math.min(...codes);
    const last = Math.max(...codes);
    const missing = doc.numberOf(doc.dictOf(u.dict.get('FontDescriptor'))?.get('MissingWidth'), 0);
    const list: number[] = [];
    for (let c = first; c <= last; c++) list.push(all.get(c) ?? missing);
    u.dict.set('FirstChar', first);
    u.dict.set('LastChar', last);
    u.dict.set('Widths', list);
  }

  private fontNotEmbedded(u: FontUse): void {
    if (!this.repair) {
      this.note('font.not-embedded', `Font "${u.font.displayName}" is not embedded`, u.pageIndex, true);
      return;
    }
    const done = u.font.isType0 ? this.substituteComposite(u) : this.substituteSimple(u);
    if (done) this.applied.add('embedded fonts, with substitutes where a file did not carry its own');
    else this.note('font.not-embedded', `Font "${u.font.displayName}" is not embedded, and no substitute for it can show its text`, u.pageIndex, false);
  }

  /** Which Unicode each used code stands for, and whether any has none. */
  private unicodeOf(u: FontUse): { text: Map<number, string>; unknown: number } {
    const text = new Map<number, string>();
    let unknown = 0;
    for (const [code, len] of u.codes) {
      const s = u.font.unicodeOfCode(code, len);
      if (s) text.set(code, s);
      else unknown++;
    }
    return { text, unknown };
  }

  private substituteSimple(u: FontUse): boolean {
    const { doc } = this;
    const { font, dict } = u;
    const provider = getStandardFontProvider();
    const std: StandardFontName = font.standardEquivalent;
    const bytes = provider?.(std) ?? getDefaultFontProvider()?.(std, {});
    if (!bytes) return false;
    const symbolicFont = std === 'Symbol' || std === 'ZapfDingbats';
    const isSfnt = bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0;
    const names = new Map<number, string>();
    const changes = new Map<number, GlyphChange>();
    const widths = new Map<number, number>();
    const ttf = isSfnt ? new TrueTypeFont(bytes) : null;
    const cff = isSfnt ? null : new CffProgram(bytes);
    const keep = new Set<number>();
    for (const [code] of u.codes) {
      const old = font.widthOfCode(code);
      const uni = font.unicodeOfCode(code);
      const name = font.glyphNameOf(code) ?? (uni ? unicodeToGlyphName(uni.codePointAt(0)!) : undefined);
      const uniName = uni && uni.length === 1 ? unicodeToGlyphName(uni.codePointAt(0)!) : undefined;
      let gid: number | undefined;
      let chosen = name;
      if (ttf) {
        const g = uni ? ttf.glyphForCodePoint(uni.codePointAt(0)!) : 0;
        gid = g || undefined;
        chosen = uniName ?? name;
      } else if (cff) {
        gid = name ? cff.gidOfName(name) : undefined;
        if (gid === undefined && uniName) {
          gid = cff.gidOfName(uniName);
          chosen = uniName;
        }
      }
      if (gid === undefined || !chosen) {
        // The substitute has nothing to show here. What a viewer would have drawn is unknowable, so it goes.
        if (uni && uni.trim() && !(ttf ?? cff)) return false;
        changes.set(code, { bytes: new Uint8Array(0), adjust: -old });
        continue;
      }
      keep.add(gid);
      names.set(code, chosen);
      const w = ttf ? ttf.scale(ttf.advance(gid)) : (cff!.widthOfGid(gid) ?? old);
      widths.set(code, num(w));
      if (Math.abs(w - old) > 0.01) changes.set(code, { adjust: w - old });
    }
    if (!names.size && u.codes.size) return false;
    const program = ttf ? ttf.withOnlyGlyphs(keep) : bytes;
    const file = newStream(program, ttf ? new PdfDict({ Length1: program.length }) : new PdfDict({ Subtype: N('Type1C') }));
    const baseName = (ttf ? ttf.postScriptName : std).replace(/[^A-Za-z0-9-]/g, '') || 'FolioFont';
    const descriptor = new PdfDict({
      Type: N('FontDescriptor'),
      FontName: N(baseName),
      Flags: symbolicFont ? 4 : (std.startsWith('Times') ? 2 : 0) | (std.startsWith('Courier') ? 1 : 0) | 32,
      FontBBox: ttf ? ttf.bbox.map((v) => Math.round(ttf.scale(v))) : [-200, -300, 1200, 1000],
      ItalicAngle: /Italic|Oblique/.test(std) ? -12 : 0,
      Ascent: standardAscent(std) || 800,
      Descent: standardDescent(std) || -200,
      CapHeight: standardCapHeight(std) || 700,
      StemV: /Bold/.test(std) ? 140 : 80,
      [ttf ? 'FontFile2' : 'FontFile3']: doc.alloc(file),
    });
    dict.set('Subtype', N(ttf ? 'TrueType' : 'Type1'));
    dict.set('BaseFont', N(baseName));
    dict.set('FontDescriptor', doc.alloc(descriptor));
    // Explicit names for every code used, so that nothing depends on what the substitute's own encoding says.
    const win = winAnsiTable();
    const diffs: PdfArray = [];
    let last = -2;
    for (const code of [...names.keys()].sort((a, b) => a - b)) {
      const name = names.get(code)!;
      const inBase = !symbolicFont && win[code] !== undefined && unicodeToGlyphName(win[code]!.codePointAt(0)!) === name;
      if (inBase) continue;
      if (code !== last + 1) diffs.push(code);
      diffs.push(N(name));
      last = code;
    }
    const encoding = new PdfDict({ Type: N('Encoding') });
    if (!symbolicFont) encoding.set('BaseEncoding', N('WinAnsiEncoding'));
    if (diffs.length) encoding.set('Differences', diffs);
    if (symbolicFont || diffs.length) dict.set('Encoding', encoding);
    else dict.set('Encoding', N('WinAnsiEncoding'));
    if (!widths.size) widths.set(32, num(ttf ? ttf.scale(ttf.advance(ttf.glyphForCodePoint(32))) : (cff!.widthOfGid(cff!.gidOfName('space') ?? 0) ?? 0)));
    const codes = [...widths.keys()];
    if (codes.length) {
      const first = Math.min(...codes);
      const lastCode = Math.max(...codes);
      const list: number[] = [];
      for (let c = first; c <= lastCode; c++) list.push(widths.get(c) ?? 0);
      dict.set('FirstChar', first);
      dict.set('LastChar', lastCode);
      dict.set('Widths', list);
    }
    if (this.needsUnicode) this.writeToUnicode(u, this.unicodeOf(u).text, 1);
    if (changes.size) this.changes.set(dict, changes);
    return true;
  }

  private substituteComposite(u: FontUse): boolean {
    const { doc } = this;
    const { text, unknown } = this.unicodeOf(u);
    if (unknown || !text.size) return false;
    const all = [...text.values()].join('');
    const bytes = getDefaultFontProvider()?.(u.font.displayName, { bold: u.font.isBold, italic: u.font.isItalic, text: all });
    if (!bytes) return false;
    let handle: FontHandle;
    try {
      handle = fontsOf(doc).embed(bytes);
    } catch {
      return false;
    }
    if (!handle.canDisplay(all)) return false;
    const changes = new Map<number, GlyphChange>();
    for (const [code, s] of text) {
      const old = u.font.widthOfCode(code);
      changes.set(code, { bytes: handle.encode(s), adjust: handle.widthOf(s, 1000) - old });
    }
    this.changes.set(u.dict, changes);
    this.replaced.set(u.dict, handle.ref);
    return true;
  }

  /**
   * The standards let a simple TrueType font say either "symbolic, and read me by code" or "not
   * symbolic, and here is a named encoding". When a file does neither, the font's cmap is rewritten
   * to say by code what the file meant, and that always satisfies them.
   */
  private fontSimple(u: FontUse): void {
    const { doc } = this;
    const { dict, font } = u;
    if (font.subtype !== 'TrueType') return;
    const fd = doc.dictOf(dict.get('FontDescriptor'));
    const file = fd ? doc.resolve(fd.get('FontFile2')) : undefined;
    if (!fd || !isStream(file)) return;
    let ttf: TrueTypeFont;
    try {
      ttf = new TrueTypeFont(doc.streamData(file));
    } catch {
      return;
    }
    const flags = doc.numberOf(fd.get('Flags'), 0);
    const symbolic = !!(flags & 4);
    const nonsymbolic = !!(flags & 32);
    const enc = doc.resolve(dict.get('Encoding'));
    const baseName = isName(enc) ? enc.name : isDict(enc) ? doc.nameOf(enc.get('BaseEncoding')) : undefined;
    const diffs = isDict(enc) ? (doc.arrayOf(enc.get('Differences')) ?? []) : [];
    let wrong = symbolic === nonsymbolic;
    if (!wrong && symbolic) wrong = enc !== undefined || (this.target.part === 1 ? ttf.cmapCount !== 1 : !ttf.cmapTable(3, 0) && ttf.cmapCount !== 1);
    if (!wrong && nonsymbolic) {
      wrong = baseName !== 'WinAnsiEncoding' && baseName !== 'MacRomanEncoding';
      if (diffs.length) wrong = wrong || !ttf.cmapTable(3, 1) || diffs.some((x) => isName(doc.resolve(x)) && !glyphNameToUnicode((doc.resolve(x) as PdfName).name));
    }
    if (!wrong) return;
    this.rule('font.truetype-encoding', `TrueType font "${font.displayName}" does not say clearly how codes reach its glyphs`, 'rewrote the character maps of TrueType fonts that did not say clearly how codes reach glyphs', () => {
      const lookup = this.trueTypeLookup(u, ttf);
      const map = new Map<number, number>();
      for (let code = 0; code < 256; code++) {
        const r = lookup(code);
        if (r?.gid) map.set(code, r.gid);
      }
      // The new map says nothing about text, so what the old one said goes to ToUnicode.
      const text = new Map<number, string>();
      for (const code of map.keys()) {
        const t = font.unicodeOfCode(code);
        if (t) text.set(code, t);
      }
      setStreamData(file, rebuildSfnt(ttf.data, new Map([['cmap', symbolCmap(map)]])));
      fd.set('Flags', (flags | 4) & ~32);
      dict.delete('Encoding');
      if (!doc.resolve(dict.get('ToUnicode')) && text.size) dict.set('ToUnicode', doc.alloc(newStream(toUnicodeCMap(text, 1))));
    }, u.pageIndex);
  }

  private fontComposite(u: FontUse): void {
    const { doc } = this;
    const { dict, font } = u;
    const owner = doc.dictOf(doc.arrayOf(dict.get('DescendantFonts'))?.[0]);
    if (!owner) return;
    const enc = doc.resolve(dict.get('Encoding'));
    const part = this.target.part;
    const isIdentity = isName(enc) && /^Identity-[HV]$/.test(enc.name);
    let bad = false;
    if (!isIdentity) {
      if (part === 1) bad = true;
      else if (isStream(enc)) {
        const info = doc.dictOf(enc.dict.get('CIDSystemInfo'));
        const fontInfo = doc.dictOf(owner.get('CIDSystemInfo'));
        bad = !info || !fontInfo || doc.textOf(info.get('Registry')) !== doc.textOf(fontInfo.get('Registry')) || doc.textOf(info.get('Ordering')) !== doc.textOf(fontInfo.get('Ordering'));
      } else if (isName(enc)) {
        const fontInfo = doc.dictOf(owner.get('CIDSystemInfo'));
        const ordering = doc.textOf(fontInfo?.get('Ordering'));
        const expected = /^(GB|UniGB)/.test(enc.name) ? 'GB1' : /^(B5|ETen|HK|CNS|UniCNS)/.test(enc.name) ? 'CNS1' : /^(KS|UniKS)/.test(enc.name) ? 'Korea1' : 'Japan1';
        bad = ordering !== expected;
      }
    }
    if (bad) {
      this.rule('font.cmap', `Font "${font.displayName}" uses a character map this standard does not allow`, 'rewrote text in fonts with disallowed character maps to use CIDs directly', () => {
        const vertical = font.vertical;
        const changes = this.changes.get(dict) ?? new Map<number, GlyphChange>();
        const text = new Map<number, string>();
        for (const [code, len] of u.codes) {
          const cid = font.cidOfCode(code);
          const s = font.unicodeOfCode(code, len);
          if (s) text.set(cid, s);
          const had = changes.get(code);
          if (had?.bytes?.length === 0) continue;
          changes.set(code, { bytes: Uint8Array.of(cid >> 8, cid & 0xff), adjust: had?.adjust ?? 0 });
        }
        this.changes.set(dict, changes);
        dict.set('Encoding', N(vertical ? 'Identity-V' : 'Identity-H'));
        // Text extraction went by the old codes.
        dict.set('ToUnicode', doc.alloc(newStream(toUnicodeCMap(text, 2))));
      }, u.pageIndex);
    }
    if (doc.nameOf(owner.get('Subtype')) === 'CIDFontType2' && !owner.has('CIDToGIDMap')) {
      this.rule('font.cidtogid', `Font "${font.displayName}" does not say how its CIDs reach its glyphs`, 'stated how CIDs reach glyphs', () => owner.set('CIDToGIDMap', N('Identity')), u.pageIndex);
    }
  }

  private fontProgramKeys(u: FontUse): void {
    const { doc } = this;
    const { font, dict } = u;
    const owner = font.isType0 ? doc.dictOf(doc.arrayOf(dict.get('DescendantFonts'))?.[0]) : dict;
    const fd = doc.dictOf(owner?.get('FontDescriptor'));
    if (!fd) return;
    const part = this.target.part;
    const subset = font.isSubset;
    if (font.isType0) {
      const cidSet = doc.resolve(fd.get('CIDSet'));
      if (part === 1) {
        if (subset && !isStream(cidSet)) {
          this.rule('font.cidset', `Subset font "${font.displayName}" does not list its CIDs`, 'listed the CIDs in subset fonts', () => {
            const bits = this.computeCidSet(fd, owner!);
            if (bits) fd.set('CIDSet', doc.alloc(newStream(bits)));
          }, u.pageIndex);
        } else if (isStream(cidSet)) {
          const bits = this.computeCidSet(fd, owner!);
          if (bits && !sameBytes(bits, doc.streamData(cidSet))) {
            this.rule('font.cidset', `Font "${font.displayName}" lists its CIDs wrongly`, 'listed the CIDs in subset fonts', () => fd.set('CIDSet', doc.alloc(newStream(bits))), u.pageIndex);
          }
        }
      } else if (isStream(cidSet)) {
        // Optional here, and wrong more often than not, so better gone than checked.
        const bits = this.computeCidSet(fd, owner!);
        if (!bits || !sameBytes(bits, doc.streamData(cidSet))) this.rule('font.cidset', `Font "${font.displayName}" lists its CIDs wrongly`, 'removed lists of CIDs that fonts did not need', () => fd.delete('CIDSet'), u.pageIndex);
      }
      return;
    }
    const charSet = doc.textOf(fd.get('CharSet'));
    if (font.subtype !== 'Type1' && font.subtype !== 'MMType1') return;
    const names = this.programGlyphNames(fd);
    if (part === 1) {
      if (subset && names) {
        const want = [...names].filter((x) => x !== '.notdef').sort();
        const have = (charSet ?? '').split('/').map((x) => x.trim()).filter(Boolean).sort();
        if (want.join('/') !== have.join('/')) {
          this.rule('font.charset', `Subset font "${font.displayName}" lists its glyphs wrongly`, 'listed the glyphs in subset fonts', () => fd.set('CharSet', PdfString.fromLatin1(want.map((x) => `/${x}`).join(''))), u.pageIndex);
        }
      }
    } else if (fd.has('CharSet')) {
      if (!names) {
        this.rule('font.charset', `Font "${font.displayName}" lists glyphs that cannot be checked`, 'removed glyph lists that fonts did not need', () => fd.delete('CharSet'), u.pageIndex);
        return;
      }
      const want = new Set([...names].filter((x) => x !== '.notdef'));
      const have = (charSet ?? '').split('/').map((x) => x.trim()).filter(Boolean);
      if (have.length !== want.size || have.some((x) => !want.has(x))) {
        this.rule('font.charset', `Font "${font.displayName}" lists its glyphs wrongly`, 'removed glyph lists that fonts did not need', () => fd.delete('CharSet'), u.pageIndex);
      }
    }
  }

  private computeCidSet(fd: PdfDict, owner: PdfDict): Uint8Array | null {
    const { doc } = this;
    const f2 = doc.resolve(fd.get('FontFile2'));
    const f3 = doc.resolve(fd.get('FontFile3'));
    let cids: number[] = [];
    try {
      if (isStream(f2)) {
        const ttf = new TrueTypeFont(doc.streamData(f2));
        const map = doc.resolve(owner.get('CIDToGIDMap'));
        if (isStream(map)) {
          // The map says which CIDs lead anywhere. Glyph 0 is always there, under CID 0.
          const table = doc.streamData(map);
          cids.push(0);
          for (let c = 1; c * 2 + 1 < table.length; c++) {
            const g = (table[c * 2] << 8) | table[c * 2 + 1];
            if (g && g < ttf.numGlyphs) cids.push(c);
          }
        } else for (let g = 0; g < ttf.numGlyphs; g++) cids.push(g);
      } else if (isStream(f3)) {
        cids = new CffProgram(cffBytesOf(doc.streamData(f3))).allCids;
      } else return null;
    } catch {
      return null;
    }
    const top = cids.reduce((a, b) => Math.max(a, b), 0);
    const bits = new Uint8Array((top >> 3) + 1);
    for (const c of cids) bits[c >> 3] |= 0x80 >> (c & 7);
    return bits;
  }

  private programGlyphNames(fd: PdfDict): Set<string> | null {
    const { doc } = this;
    const f1 = doc.resolve(fd.get('FontFile'));
    const f3 = doc.resolve(fd.get('FontFile3'));
    try {
      if (isStream(f1)) return new Set(new Type1Program(doc.streamData(f1)).glyphNames);
      if (isStream(f3)) return new Set(new CffProgram(cffBytesOf(doc.streamData(f3))).glyphNames);
    } catch {
      return null;
    }
    return null;
  }

  private fontUnicode(u: FontUse, changes: Map<number, GlyphChange> | null): void {
    const { doc } = this;
    const { font, dict } = u;
    const clean = (t: string | undefined): boolean => !!t && ![...t].some((ch) => [0, 0xfeff, 0xfffe].includes(ch.codePointAt(0)!));
    const removedCodes = new Set(changes ? [...changes.entries()].filter(([, c]) => c.bytes?.length === 0).map(([code]) => code) : []);
    const kept = [...u.codes.keys()].filter((code) => !removedCodes.has(code));
    const map = doc.resolve(dict.get('ToUnicode'));
    const hasMap = !!map;
    // Some readers stop a range at the end of its last byte, as they are entitled to, so one that runs further gets written out.
    const readAlike = !isStream(map) || !CMap.parse(doc.streamData(map)).rangeRunsOver;
    // A map that exists has to answer for every code in use, whatever else could be worked out.
    if (hasMap && readAlike && kept.every((code) => clean(font.toUnicodeMapOf(code)))) return;
    const enc = doc.resolve(dict.get('Encoding'));
    const named = isName(enc) && ['WinAnsiEncoding', 'MacRomanEncoding', 'MacExpertEncoding'].includes(enc.name);
    if (!hasMap && named && font.subtype !== 'Type3' && kept.every((code) => clean(font.unicodeOfCode(code)))) return;
    const { text, unknown } = this.unicodeOf(u);
    const removed = changes ? [...changes.entries()].filter(([, c]) => c.bytes?.length === 0).map(([code]) => code) : [];
    const stillUnknown = unknown - removed.filter((code) => !text.has(code)).length;
    if (stillUnknown > 0) this.note('font.no-tounicode', `Font "${font.displayName}" has ${stillUnknown} character(s) with no known Unicode value`, u.pageIndex, false);
    this.rule('font.tounicode', `Font "${font.displayName}" has no sound Unicode mapping`, 'wrote Unicode mappings for fonts', () => this.writeToUnicode(u, text, font.isType0 ? 2 : 1), u.pageIndex);
  }

  private writeToUnicode(u: FontUse, text: Map<number, string>, bytes: number): void {
    const clean = new Map<number, string>();
    for (const [code, s] of text) {
      if ([...s].some((ch) => [0, 0xfeff, 0xfffe].includes(ch.codePointAt(0)!))) continue;
      clean.set(code, s);
    }
    u.dict.set('ToUnicode', this.doc.alloc(newStream(toUnicodeCMap(clean, bytes))));
  }

  // ---------------------------------------------------------------- the rest of the file

  private limits(): void {
    const part = this.target.part!;
    const fix = (container: PdfDict | PdfArray, key: string | number, value: number): void => {
      const max = Number.isInteger(value) ? INT_MAX : part === 1 ? 32767 : Infinity;
      if (Math.abs(value) <= max) return;
      const clamped = value > 0 ? max : -max;
      this.rule('file.limits', 'The file holds a number beyond what the standard allows', 'brought numbers within the limits of the standard', () => {
        if (typeof key === 'number') (container as PdfArray)[key] = clamped;
        else (container as PdfDict).set(key, clamped);
      });
    };
    const seen = new Set<object>();
    const walk = (o: PdfObject | undefined, depth: number): void => {
      if (depth > 64 || o === null || typeof o !== 'object' || isRef(o) || seen.has(o)) return;
      seen.add(o);
      const d = isStream(o) ? o.dict : isDict(o) ? o : null;
      if (part === 1) {
        if (isArr(o) && o.length > 8191) this.note('file.limits', `A list holds ${o.length} items, more than the 8191 PDF/A-1 allows`, undefined, false);
        if (d && d.size > 4095) this.note('file.limits', `A dictionary holds ${d.size} entries, more than the 4095 PDF/A-1 allows`, undefined, false);
        if (o instanceof PdfString && o.bytes.length > 65535) this.note('file.limits', 'A string is longer than the 65535 bytes PDF/A-1 allows', undefined, false);
      }
      if (d) {
        for (const [k, v] of d.map) {
          if (typeof v === 'number') fix(d, k, v);
          else walk(v, depth + 1);
        }
      } else if (isArr(o)) {
        o.forEach((v, i) => {
          if (typeof v === 'number') fix(o, i, v);
          else walk(v, depth + 1);
        });
      }
    };
    for (const n of this.doc.objectNumbers()) {
      try {
        walk(this.doc.getObject(n), 0);
      } catch {
        /* Not written anyway. */
      }
    }
  }

  private streams(): void {
    const { doc } = this;
    const part = this.target.part!;
    for (const n of doc.objectNumbers()) {
      let o: PdfObject;
      try {
        o = doc.getObject(n);
      } catch {
        continue;
      }
      if (!isStream(o)) continue;
      const f = doc.resolve(o.dict.get('Filter'));
      const names = isArr(f) ? f.map((x) => doc.nameOf(x)) : [doc.nameOf(f)];
      const s = o;
      if (names.some((x) => x && FILTER_NAMES[x])) {
        // Short names belong to inline images. Streams may not use them.
        this.rule('stream.filter-name', 'A stream names its compression in a form only inline images may use', 'wrote out abbreviated compression names', () => {
          const full = names.map((x) => (x ? N(FILTER_NAMES[x] ?? x) : N('FlateDecode')));
          s.dict.set('Filter', full.length === 1 ? full[0] : full);
        });
      }
      if (names.includes('LZWDecode')) {
        const onlyText = names.every((x) => x === 'LZWDecode' || x === 'ASCII85Decode' || x === 'ASCIIHexDecode' || x === 'FlateDecode' || x === 'RunLengthDecode');
        if (onlyText) this.rule('stream.lzw', 'LZW compression is not allowed', 'replaced LZW compression', () => setStreamData(s, doc.streamData(s)));
        else this.note('stream.lzw', 'LZW compression is not allowed', undefined, false);
      }
      if (names.includes('Crypt')) this.note('stream.crypt', 'A stream has its own encryption, which is not allowed', undefined, false);
      if (names.includes('JPXDecode') && part === 1) {
        this.rule('stream.jpx', 'JPEG 2000 compression is not allowed in PDF/A-1', 'recompressed JPEG 2000 images', () => {
          const dec = decodeImageStream(doc, s.dict, s.raw);
          if (!dec) {
            this.note('stream.jpx', 'JPEG 2000 compression is not allowed in PDF/A-1', undefined, false);
            return;
          }
          writeImagePixels(doc, s, dec.rgba, dec.width, dec.height, {});
        });
      }
      for (const k of ['F', 'FFilter', 'FDecodeParms']) {
        if (o.dict.has(k)) this.rule('stream.external', 'A stream refers to an external file', 'removed references to external files from streams', () => s.dict.delete(k));
      }
    }
  }

  private metadata(): void {
    const { doc } = this;
    const catalogMeta = doc.resolve(doc.catalog.get('Metadata'));
    this.forEachObject((d) => {
      if (d !== doc.catalog && d.has('Metadata') && doc.resolve(d.get('Metadata')) !== catalogMeta) {
        const m = doc.resolve(d.get('Metadata'));
        if (!isStream(m)) return;
        let fine = false;
        try {
          const text = new TextDecoder().decode(doc.streamData(m));
          fine = !/pdfxid:|pdfe:|pdfuaid:|xmlns:(?!rdf|x\b|dc|xmp|pdf\b|pdfaid|photoshop|tiff|exif|stRef|stEvt|stDim|xapGImg|xmpGImg|xmpMM|xmpRights|xmpDM|xmpTPg|xmpBJ|crs|aux)/.test(text);
        } catch {
          fine = false;
        }
        if (!fine) this.rule('metadata.other', 'An object has metadata in a form this standard does not allow', 'removed metadata on objects that was not in an allowed form', () => d.delete('Metadata'));
      }
    });
    const xmp = readXmp(doc);
    if (!xmp) {
      if (!this.repair) this.note('metadata.xmp-missing', 'The document has no XMP metadata stream');
    }
  }

  /** What only a tagged document has to get right. */
  private structureTree(): void {
    const { doc } = this;
    const root = doc.dictOf(doc.catalog.get('StructTreeRoot'));
    if (!root) return;
    const seen = new Set<PdfDict>();
    const roleMap = doc.dictOf(root.get('RoleMap'));
    const walk = (o: PdfObject | undefined, depth: number, inHeadingLevel: { last: number }): void => {
      const v = doc.resolve(o);
      if (isArr(v)) {
        for (const x of v) walk(x, depth + 1, inHeadingLevel);
        return;
      }
      if (!isDict(v) || seen.has(v) || depth > 256) return;
      seen.add(v);
      const raw = doc.nameOf(v.get('S'));
      if (raw) {
        const role = doc.nameOf(roleMap?.get(raw)) ?? raw;
        const pageIndexOf = (): number | undefined => {
          const pg = doc.dictOf(v.get('Pg'));
          return pg ? pagesOf(doc).list().findIndex((p) => p.dict === pg) : undefined;
        };
        const hasContent = v.has('K');
        if ((role === 'Figure' || role === 'Formula') && hasContent && !doc.textOf(v.get('Alt')) && !doc.textOf(v.get('ActualText'))) {
          this.note('ua.figure-no-alt', `A ${role.toLowerCase()} has no alternate text. Add a description for screen readers.`, pageIndexOf(), false);
        }
        const h = /^H([1-6])$/.exec(role);
        if (h) {
          const level = Number(h[1]);
          if (level > inHeadingLevel.last + 1) this.note('ua.heading-order', `Heading levels jump from ${inHeadingLevel.last || 'none'} to ${level}`, pageIndexOf(), false);
          inHeadingLevel.last = level;
        }
      }
      walk(v.get('K'), depth + 1, inHeadingLevel);
    };
    walk(root.get('K'), 0, { last: 0 });
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  return true;
}

/** Writes a /W array from a map of CID to width. */
function widthArray(all: ReadonlyMap<number, number>): PdfArray {
  const cids = [...all.keys()].sort((a, b) => a - b);
  const out: PdfArray = [];
  for (let i = 0; i < cids.length; ) {
    const start = cids[i];
    const run: number[] = [all.get(start)!];
    let j = i + 1;
    while (j < cids.length && cids[j] === cids[j - 1] + 1) run.push(all.get(cids[j++])!);
    out.push(start, run);
    i = j;
  }
  return out;
}

function toUnicodeCMap(map: Map<number, string>, bytes: number): Uint8Array {
  const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
  const hex = (n: number, len: number): string => n.toString(16).toUpperCase().padStart(len, '0');
  const utf16 = (s: string): string => {
    let h = '';
    for (let i = 0; i < s.length; i++) h += hex(s.charCodeAt(i), 4);
    return h;
  };
  const range = bytes === 1 ? '<00> <FF>' : '<0000> <FFFF>';
  let out = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FolioUnicode def\n/CMapType 2 def\n1 begincodespacerange\n${range}\nendcodespacerange\n`;
  for (let i = 0; i < entries.length; i += 100) {
    const group = entries.slice(i, i + 100);
    out += `${group.length} beginbfchar\n`;
    for (const [code, s] of group) out += `<${hex(code, bytes * 2)}> <${utf16(s)}>\n`;
    out += 'endbfchar\n';
  }
  out += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
  return new TextEncoder().encode(out);
}

/** A cmap table with one encoding, symbol (3,0), mapping 0xF000 plus each code to its glyph. */
function symbolCmap(map: Map<number, number>): Uint8Array {
  const codes = [...map.keys()].sort((a, b) => a - b);
  const count = codes.length + 1;
  const length = 16 + count * 8;
  const out = new Uint8Array(12 + length);
  const w = new DataView(out.buffer);
  w.setUint16(2, 1);
  w.setUint16(4, 3);
  w.setUint16(6, 0);
  w.setUint32(8, 12);
  let p = 12;
  w.setUint16(p, 4);
  w.setUint16(p + 2, length);
  w.setUint16(p + 6, count * 2);
  const log = Math.floor(Math.log2(count));
  w.setUint16(p + 8, 2 << log);
  w.setUint16(p + 10, log);
  w.setUint16(p + 12, count * 2 - (2 << log));
  p += 14;
  const ends = p;
  const starts = ends + count * 2 + 2;
  const deltas = starts + count * 2;
  codes.forEach((code, i) => {
    w.setUint16(ends + i * 2, 0xf000 + code);
    w.setUint16(starts + i * 2, 0xf000 + code);
    w.setUint16(deltas + i * 2, (map.get(code)! - (0xf000 + code)) & 0xffff);
  });
  w.setUint16(ends + codes.length * 2, 0xffff);
  w.setUint16(starts + codes.length * 2, 0xffff);
  w.setUint16(deltas + codes.length * 2, 1);
  return out;
}

export function checkConformance(doc: PdfDocument, target: ConformTarget): ConformFinding[] {
  return new Conformance(doc, target, false).run().findings;
}

export function repairConformance(doc: PdfDocument, target: ConformTarget): ConformResult {
  return new Conformance(doc, target, true).run();
}
