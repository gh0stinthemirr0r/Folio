import { PdfDocument } from '../document';
import { buildAppearance, colorOp, ellipsePath, hexString, ops, wrapText } from '../annots/appearance';
import { FontHandle, fontsOf } from '../fonts/embed';
import { Rect, rectFromArray, normRect } from '../geometry';
import { N, PdfArray, PdfDict, PdfObject, PdfRef, PdfString, Str, formatNumber as fmt, isArr, isDict, isName, isRef, isStream } from '../objects';
import { pagesOf } from '../pages';
import { pdfDate } from '../nav';
import { imageXObjectFromFile } from '../images/xobject';

export type FieldType = 'text' | 'checkbox' | 'radio' | 'pushbutton' | 'combo' | 'list' | 'signature' | 'unknown';

export const FF = {
  ReadOnly: 1 << 0,
  Required: 1 << 1,
  NoExport: 1 << 2,
  Multiline: 1 << 12,
  Password: 1 << 13,
  NoToggleToOff: 1 << 14,
  Radio: 1 << 15,
  Pushbutton: 1 << 16,
  Combo: 1 << 17,
  Edit: 1 << 18,
  Sort: 1 << 19,
  FileSelect: 1 << 20,
  MultiSelect: 1 << 21,
  DoNotSpellCheck: 1 << 22,
  DoNotScroll: 1 << 23,
  Comb: 1 << 24,
  RichText: 1 << 25,
  RadiosInUnison: 1 << 25,
  CommitOnSelChange: 1 << 26,
};

export interface FieldOption {
  value: string;
  label: string;
}

export interface WidgetView {
  ref: PdfObject;
  dict: PdfDict;
  pageIndex: number;
  rect: Rect;
  onState?: string;
}

export interface FieldView {
  /** A button that shows a picture, which is how forms hold an image. */
  imageField?: boolean;
  name: string;
  partial: string;
  type: FieldType;
  value: string | string[];
  defaultValue?: string | string[];
  flags: number;
  options?: FieldOption[];
  tooltip?: string;
  mappingName?: string;
  maxLen?: number;
  comb: boolean;
  multiline: boolean;
  password: boolean;
  required: boolean;
  readOnly: boolean;
  widgets: WidgetView[];
  ref: PdfObject;
  dict: PdfDict;
  /** Scripts: calculate, validate, format, keystroke. */
  actions: { calculate?: string; validate?: string; format?: string; keystroke?: string };
  isSigned?: boolean;
}

function inherit(doc: PdfDocument, d: PdfDict, key: string): PdfObject | undefined {
  let cur: PdfDict | undefined = d;
  let n = 0;
  while (cur && n++ < 64) {
    const v = cur.get(key);
    if (v !== undefined) return v;
    cur = doc.dictOf(cur.get('Parent'));
  }
  return undefined;
}

function valueOf(doc: PdfDocument, v: PdfObject | undefined): string | string[] {
  const r = doc.resolve(v);
  if (r instanceof PdfString) return r.toText();
  if (isName(r)) return r.name;
  if (isArr(r)) return r.map((x) => doc.textOf(x) ?? '');
  if (isStream(r)) return new TextDecoder().decode(doc.streamData(r));
  return '';
}

function jsOf(doc: PdfDocument, action: PdfObject | undefined): string | undefined {
  const a = doc.dictOf(action);
  if (!a) return undefined;
  const js = doc.resolve(a.get('JS'));
  if (js instanceof PdfString) return js.toText();
  if (isStream(js)) return new TextDecoder('latin1').decode(doc.streamData(js));
  return undefined;
}

export function fullFieldName(doc: PdfDocument, d: PdfDict): string {
  const parts: string[] = [];
  let cur: PdfDict | undefined = d;
  let n = 0;
  while (cur && n++ < 64) {
    const t = doc.textOf(cur.get('T'));
    if (t) parts.unshift(t);
    cur = doc.dictOf(cur.get('Parent'));
  }
  return parts.join('.');
}

function classify(doc: PdfDocument, d: PdfDict): FieldType {
  const ft = doc.nameOf(inherit(doc, d, 'FT'));
  const ff = doc.numberOf(inherit(doc, d, 'Ff'), 0);
  switch (ft) {
    case 'Tx':
      return 'text';
    case 'Btn':
      if (ff & FF.Pushbutton) return 'pushbutton';
      return ff & FF.Radio ? 'radio' : 'checkbox';
    case 'Ch':
      return ff & FF.Combo ? 'combo' : 'list';
    case 'Sig':
      return 'signature';
    default:
      return 'unknown';
  }
}

export function acroForm(doc: PdfDocument): PdfDict | undefined {
  return doc.dictOf(doc.catalog.get('AcroForm'));
}

export function ensureAcroForm(doc: PdfDocument): PdfDict {
  let f = acroForm(doc);
  if (!f) {
    f = new PdfDict({ Fields: [] });
    doc.catalog.set('AcroForm', doc.alloc(f));
  }
  if (!f.has('Fields')) f.set('Fields', []);
  if (!f.has('DA')) f.set('DA', PdfString.fromLatin1('/Helv 0 Tf 0 g'));
  let dr = doc.dictOf(f.get('DR'));
  if (!dr) {
    dr = new PdfDict();
    f.set('DR', dr);
  }
  let fonts = doc.dictOf(dr.get('Font'));
  if (!fonts) {
    fonts = new PdfDict();
    dr.set('Font', fonts);
  }
  if (!fonts.has('Helv')) fonts.set('Helv', fontsOf(doc).standard('Helvetica').ref);
  if (!fonts.has('ZaDb')) fonts.set('ZaDb', fontsOf(doc).standard('ZapfDingbats').ref);
  return f;
}

function widgetPageMap(doc: PdfDocument): Map<number, number> {
  const out = new Map<number, number>();
  pagesOf(doc).list().forEach((p, i) => {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (annots) for (const a of annots) if (isRef(a)) out.set(a.num, i);
  });
  return out;
}

export function listFields(doc: PdfDocument): FieldView[] {
  const form = acroForm(doc);
  if (!form) return [];
  const pageMap = widgetPageMap(doc);
  const out: FieldView[] = [];
  const seen = new Set<PdfDict>();
  const visit = (ref: PdfObject, depth: number): void => {
    if (depth > 64) return;
    const d = doc.dictOf(ref);
    if (!d || seen.has(d)) return;
    seen.add(d);
    const kids = doc.arrayOf(d.get('Kids'));
    const fieldKids = kids?.filter((k) => {
      const kd = doc.dictOf(k);
      return kd && kd.has('T');
    });
    if (fieldKids && fieldKids.length) {
      for (const k of fieldKids) visit(k, depth + 1);
      return;
    }
    const widgets: WidgetView[] = [];
    const addWidget = (w: PdfObject): void => {
      const wd = doc.dictOf(w);
      if (!wd) return;
      const r = rectFromArray(doc.arrayOf(wd.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
      const page = isRef(w) ? pageMap.get(w.num) : undefined;
      const pref = wd.get('P');
      let pageIndex = page ?? -1;
      if (pageIndex < 0 && isRef(pref)) pageIndex = pagesOf(doc).list().findIndex((p) => p.ref.num === pref.num);
      const apN = doc.dictOf(doc.dictOf(wd.get('AP'))?.get('N'));
      let onState: string | undefined;
      if (apN) onState = apN.keys().find((k) => k !== 'Off');
      widgets.push({ ref: w, dict: wd, pageIndex, rect: r ?? { x0: 0, y0: 0, x1: 0, y1: 0 }, onState });
    };
    if (kids && kids.length) kids.forEach(addWidget);
    else addWidget(ref);
    const type = classify(doc, d);
    const flags = doc.numberOf(inherit(doc, d, 'Ff'), 0);
    let options: FieldOption[] | undefined;
    const optArr = doc.arrayOf(inherit(doc, d, 'Opt'));
    if (optArr) {
      options = optArr.map((o) => {
        const r = doc.resolve(o);
        if (isArr(r)) return { value: doc.textOf(r[0]) ?? '', label: doc.textOf(r[1]) ?? '' };
        const s = doc.textOf(r) ?? '';
        return { value: s, label: s };
      });
    }
    const aa = doc.dictOf(d.get('AA'));
    const name = fullFieldName(doc, d);
    const v = inherit(doc, d, 'V');
    out.push({
      name,
      partial: doc.textOf(d.get('T')) ?? '',
      type,
      value: valueOf(doc, v),
      defaultValue: inherit(doc, d, 'DV') !== undefined ? valueOf(doc, inherit(doc, d, 'DV')) : undefined,
      flags,
      options,
      tooltip: doc.textOf(d.get('TU')),
      mappingName: doc.textOf(d.get('TM')),
      maxLen: doc.numberOf(inherit(doc, d, 'MaxLen')),
      comb: type === 'text' && !!(flags & FF.Comb),
      multiline: type === 'text' && !!(flags & FF.Multiline),
      password: type === 'text' && !!(flags & FF.Password),
      required: !!(flags & FF.Required),
      readOnly: !!(flags & FF.ReadOnly),
      widgets,
      ref,
      dict: d,
      actions: {
        calculate: aa ? jsOf(doc, aa.get('C')) : undefined,
        validate: aa ? jsOf(doc, aa.get('V')) : undefined,
        format: aa ? jsOf(doc, aa.get('F')) : undefined,
        keystroke: aa ? jsOf(doc, aa.get('K')) : undefined,
      },
      isSigned: type === 'signature' ? v !== undefined && doc.resolve(v) !== null : undefined,
      imageField: type === 'pushbutton' && widgets.some((w) => doc.numberOf(doc.dictOf(w.dict.get('MK'))?.get('TP'), 0) === 1),
    });
  };
  for (const f of doc.arrayOf(form.get('Fields')) ?? []) visit(f, 0);
  return out;
}

export function getField(doc: PdfDocument, name: string): FieldView | undefined {
  return listFields(doc).find((f) => f.name === name);
}

export interface NewFieldSpec {
  name: string;
  type: Exclude<FieldType, 'unknown'>;
  pageIndex: number;
  rect: Rect;
  value?: string | string[];
  tooltip?: string;
  options?: Array<string | FieldOption>;
  multiline?: boolean;
  password?: boolean;
  comb?: number;
  maxLen?: number;
  required?: boolean;
  readOnly?: boolean;
  noExport?: boolean;
  fontFamily?: string;
  fontSize?: number;
  textColor?: number[];
  borderColor?: number[] | null;
  fillColor?: number[] | null;
  borderWidth?: number;
  borderStyle?: 'S' | 'D' | 'B' | 'I' | 'U';
  align?: 0 | 1 | 2;
  /** For radios: the export value of this button; groups share a name. */
  exportValue?: string;
  /** Shape drawn when checked: ZapfDingbats codes via names. */
  checkStyle?: 'check' | 'circle' | 'cross' | 'diamond' | 'square' | 'star';
  caption?: string;
  action?: PdfDict;
  hidden?: boolean;
  editable?: boolean;
  multiSelect?: boolean;
  sort?: boolean;
  calculate?: string;
  validate?: string;
  format?: string;
  keystroke?: string;
  fileSelect?: boolean;
  doNotSpellCheck?: boolean;
  doNotScroll?: boolean;
  richText?: boolean;
}

const CHECK_CHAR: Record<string, string> = { check: '4', circle: 'l', cross: '8', diamond: 'u', square: 'n', star: 'H' };
const CHECK_CAPTION: Record<string, string> = CHECK_CHAR;

const jsAction = (src: string): PdfDict => new PdfDict({ S: N('JavaScript'), JS: Str(src) });

/** Creates a form field with a single widget (or adds a button to an existing radio group). */
export function addField(doc: PdfDocument, spec: NewFieldSpec): PdfRef {
  const form = ensureAcroForm(doc);
  const tree = pagesOf(doc);
  const page = tree.page(spec.pageIndex);
  const rect = normRect(spec.rect);
  let flags = 0;
  if (spec.required) flags |= FF.Required;
  if (spec.readOnly) flags |= FF.ReadOnly;
  if (spec.noExport) flags |= FF.NoExport;
  const widget = new PdfDict({
    Type: N('Annot'),
    Subtype: N('Widget'),
    Rect: [rect.x0, rect.y0, rect.x1, rect.y1],
    P: page.ref,
    F: spec.hidden ? 2 : 4,
    NM: Str(`w-${spec.name}-${Math.random().toString(36).slice(2, 9)}`),
    M: PdfString.fromLatin1(pdfDate()),
  });
  const mk = new PdfDict();
  const bw = spec.borderWidth ?? (spec.borderColor === null ? 0 : 1);
  if (spec.borderColor) mk.set('BC', spec.borderColor);
  else if (spec.borderColor === undefined && spec.type !== 'signature') mk.set('BC', [0.45, 0.45, 0.45]);
  if (spec.fillColor) mk.set('BG', spec.fillColor);
  widget.set('BS', new PdfDict({ W: bw, S: N(spec.borderStyle ?? 'S') }));
  widget.set('MK', mk);
  const family = spec.fontFamily ?? 'Helvetica';
  const size = spec.fontSize ?? 0;
  const color = spec.textColor ?? [0];
  const daFont = registerFormFont(doc, form, family, typeof spec.value === 'string' ? spec.value : spec.caption ?? '');
  const da = `${color.map(fmt).join(' ')} ${color.length === 1 ? 'g' : color.length === 3 ? 'rg' : 'k'} /${daFont.resName} ${fmt(size)} Tf`;
  const fieldsArr = doc.arrayOf(form.get('Fields'))!;
  const existing = spec.type === 'radio' ? listFields(doc).find((f) => f.name === spec.name && f.type === 'radio') : undefined;
  const scripts = (d: PdfDict): void => {
    if (spec.calculate || spec.validate || spec.format || spec.keystroke) {
      const aa = new PdfDict();
      if (spec.calculate) aa.set('C', jsAction(spec.calculate));
      if (spec.validate) aa.set('V', jsAction(spec.validate));
      if (spec.format) aa.set('F', jsAction(spec.format));
      if (spec.keystroke) aa.set('K', jsAction(spec.keystroke));
      d.set('AA', aa);
      if (spec.calculate) {
        const co = doc.arrayOf(form.get('CO')) ?? [];
        form.set('CO', co);
      }
    }
    if (spec.tooltip) d.set('TU', Str(spec.tooltip));
  };

  const finishWidget = (ref: PdfRef): void => {
    const annots = doc.arrayOf(page.dict.get('Annots'));
    if (annots) annots.push(ref);
    else page.dict.set('Annots', [ref]);
    if (!page.dict.has('Tabs')) page.dict.set('Tabs', N('S'));
  };

  if (spec.type === 'radio' && existing) {
    const parent = existing.dict;
    const onState = spec.exportValue ?? `Choice${existing.widgets.length + 1}`;
    configureWidgetAppearance(doc, widget, rect, 'radio', onState, spec, da);
    widget.set('Parent', isRef(existing.ref) ? existing.ref : doc.alloc(parent));
    const ref = doc.alloc(widget);
    const kids = doc.arrayOf(parent.get('Kids')) ?? [];
    kids.push(ref);
    parent.set('Kids', kids);
    if (spec.value === onState) {
      parent.set('V', N(onState));
      widget.set('AS', N(onState));
    }
    finishWidget(ref);
    return ref;
  }

  // A single dict merges field and widget unless a parent is required (radios).
  const needsParent = spec.type === 'radio';
  const field = needsParent ? new PdfDict() : widget;
  field.set('T', Str(spec.name));
  scripts(field);
  switch (spec.type) {
    case 'text':
      field.set('FT', N('Tx'));
      if (spec.multiline) flags |= FF.Multiline;
      if (spec.password) flags |= FF.Password;
      if (spec.fileSelect) flags |= FF.FileSelect;
      if (spec.doNotSpellCheck) flags |= FF.DoNotSpellCheck;
      if (spec.doNotScroll) flags |= FF.DoNotScroll;
      if (spec.richText) flags |= FF.RichText;
      if (spec.comb) {
        flags |= FF.Comb;
        field.set('MaxLen', spec.comb);
      } else if (spec.maxLen) field.set('MaxLen', spec.maxLen);
      field.set('DA', PdfString.fromLatin1(da));
      if (spec.align) field.set('Q', spec.align);
      if (typeof spec.value === 'string') field.set('V', Str(spec.value));
      break;
    case 'checkbox':
      field.set('FT', N('Btn'));
      break;
    case 'radio':
      field.set('FT', N('Btn'));
      flags |= FF.Radio | FF.NoToggleToOff;
      break;
    case 'pushbutton':
      field.set('FT', N('Btn'));
      flags |= FF.Pushbutton;
      field.set('DA', PdfString.fromLatin1(da));
      if (spec.caption) mk.set('CA', Str(spec.caption));
      if (spec.action) field.set('A', spec.action);
      break;
    case 'combo':
    case 'list': {
      field.set('FT', N('Ch'));
      if (spec.type === 'combo') {
        flags |= FF.Combo;
        if (spec.editable) flags |= FF.Edit;
      } else if (spec.multiSelect) flags |= FF.MultiSelect;
      if (spec.sort) flags |= FF.Sort;
      const opts: FieldOption[] = (spec.options ?? []).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
      field.set('Opt', opts.map((o) => (o.value === o.label ? Str(o.label) : [Str(o.value), Str(o.label)])));
      field.set('DA', PdfString.fromLatin1(da));
      if (typeof spec.value === 'string') field.set('V', Str(spec.value));
      else if (Array.isArray(spec.value)) field.set('V', spec.value.map((v) => Str(v)));
      break;
    }
    case 'signature':
      field.set('FT', N('Sig'));
      form.set('SigFlags', doc.numberOf(form.get('SigFlags'), 0) | 1);
      break;
  }
  field.set('Ff', flags);
  let fieldRef: PdfRef;
  let widgetRef: PdfRef;
  if (needsParent) {
    fieldRef = doc.alloc(field);
    widget.set('Parent', fieldRef);
    widgetRef = doc.alloc(widget);
    field.set('Kids', [widgetRef]);
  } else {
    fieldRef = doc.alloc(field);
    widgetRef = fieldRef;
  }
  fieldsArr.push(fieldRef);
  finishWidget(widgetRef);
  if (spec.type === 'checkbox' || spec.type === 'radio') {
    const onState = spec.exportValue ?? (spec.type === 'checkbox' ? 'Yes' : 'Choice1');
    configureWidgetAppearance(doc, widget, rect, spec.type, onState, spec, da);
    const checked = spec.type === 'checkbox' ? spec.value === onState || spec.value === 'true' || spec.value === 'Yes' : spec.value === onState;
    if (checked) {
      field.set('V', N(onState));
      widget.set('AS', N(onState));
    } else {
      field.set('V', N('Off'));
      widget.set('AS', N('Off'));
    }
  } else if (spec.type === 'signature') {
    configureWidgetAppearance(doc, widget, rect, 'signature', '', spec, da);
  } else {
    regenerateWidgetAppearance(doc, field, widget);
  }
  return fieldRef;
}

function registerFormFont(doc: PdfDocument, form: PdfDict, family: string, text: string): { resName: string; handle: FontHandle } {
  const handle = fontsOf(doc).forText(family, text);
  const dr = doc.dictOf(form.get('DR'))!;
  const fonts = doc.dictOf(dr.get('Font'))!;
  for (const [k, v] of fonts.map) if (isRef(v) && v.num === handle.ref.num) return { resName: k, handle };
  const name = handle.name === 'Helvetica' ? 'Helv' : `F${fonts.size + 1}`;
  fonts.set(name, handle.ref);
  return { resName: name, handle };
}

function configureWidgetAppearance(doc: PdfDocument, w: PdfDict, rect: Rect, kind: 'checkbox' | 'radio' | 'signature', onState: string, spec: NewFieldSpec, da: string): void {
  void da;
  const bbox: Rect = { x0: 0, y0: 0, x1: rect.x1 - rect.x0, y1: rect.y1 - rect.y0 };
  const mk = doc.dictOf(w.get('MK'))!;
  const bc = doc.arrayOf(mk.get('BC'))?.map((x) => doc.numberOf(x, 0));
  const bg = doc.arrayOf(mk.get('BG'))?.map((x) => doc.numberOf(x, 0));
  const bw = doc.numberOf(doc.dictOf(w.get('BS'))?.get('W'), 1);
  if (kind === 'signature') {
    const box = decorate(bbox, bc, bg, bw, 'S');
    w.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox, content: box }) }));
    return;
  }
  const style = spec.checkStyle ?? (kind === 'radio' ? 'circle' : 'check');
  mk.set('CA', Str(CHECK_CAPTION[style]));
  const zapf = fontsOf(doc).standard('ZapfDingbats');
  const round = kind === 'radio';
  const decoration = round ? roundDecoration(bbox, bc, bg, bw) : decorate(bbox, bc, bg, bw, 'S');
  const h = bbox.y1;
  const w0 = bbox.x1;
  const size = Math.min(w0, h) * 0.78;
  const ch = CHECK_CHAR[style];
  const tw = zapf.widthOf(glyphForZapf(ch), size) || size * 0.8;
  const on = `${decoration}q\nBT\n0 g\n/ZaDb ${fmt(size)} Tf\n1 0 0 1 ${fmt((w0 - tw) / 2)} ${fmt((h - size * 0.7) / 2)} Tm\n(${ch}) Tj\nET\nQ\n`;
  const fonts = { ZaDb: zapf.ref };
  w.set(
    'AP',
    new PdfDict({
      N: new PdfDict({
        [onState]: buildAppearance(doc, { bbox, content: on, fonts }),
        Off: buildAppearance(doc, { bbox, content: decoration }),
      }),
      D: new PdfDict({
        [onState]: buildAppearance(doc, { bbox, content: on, fonts }),
        Off: buildAppearance(doc, { bbox, content: decoration }),
      }),
    }),
  );
  w.set('AS', N('Off'));
}

function glyphForZapf(_ch: string): string {
  return '✔';
}

function roundDecoration(b: Rect, bc?: number[], bg?: number[], bw = 1): string {
  const inset = bw / 2;
  let s = '';
  if (bg) s += colorOp(bg, false) + ellipsePath(b.x0, b.y0, b.x1, b.y1) + 'f\n';
  if (bc && bw > 0) s += colorOp(bc, true) + ops(bw, 'w\n') + ellipsePath(b.x0 + inset, b.y0 + inset, b.x1 - inset, b.y1 - inset) + 'S\n';
  return s;
}

function decorate(b: Rect, bc?: number[], bg?: number[], bw = 1, style = 'S'): string {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  let s = '';
  if (bg) s += colorOp(bg, false) + ops(0, 0, w, h, 're f\n');
  if (bc && bw > 0) {
    s += colorOp(bc, true) + ops(bw, 'w\n');
    if (style === 'U') s += ops(0, bw / 2, 'm', w, bw / 2, 'l S\n');
    else {
      if (style === 'D') s += '[3 2] 0 d\n';
      s += ops(bw / 2, bw / 2, w - bw, h - bw, 're S\n');
      if (style === 'D') s += '[] 0 d\n';
      if (style === 'B' || style === 'I') {
        s += (style === 'B' ? '1 g\n' : '0.5 g\n') + ops(bw, bw, 'm', bw, h - bw, 'l', w - bw, h - bw, 'l', w - 2 * bw, h - 2 * bw, 'l', 2 * bw, h - 2 * bw, 'l', 2 * bw, 2 * bw, 'l h f\n');
        s += (style === 'B' ? '0.75 g\n' : '0.85 g\n') + ops(w - bw, h - bw, 'm', w - bw, bw, 'l', bw, bw, 'l', 2 * bw, 2 * bw, 'l', w - 2 * bw, 2 * bw, 'l', w - 2 * bw, h - 2 * bw, 'l h f\n');
      }
    }
  }
  return s;
}

function parseDA(doc: PdfDocument, da: string | undefined): { font: string; size: number; colorOps: string; color: number[] } {
  const out = { font: 'Helv', size: 0, colorOps: '0 g\n', color: [0] };
  if (!da) return out;
  const tf = /\/([^\s/]+)\s+(-?[\d.]+)\s+Tf/.exec(da);
  if (tf) {
    out.font = tf[1];
    out.size = parseFloat(tf[2]);
  }
  const color = /((?:-?[\d.]+\s+){1,4})(g|rg|k)\b/.exec(da);
  if (color) {
    out.colorOps = `${color[1].trim()} ${color[2]}\n`;
    out.color = color[1].trim().split(/\s+/).map(Number);
  }
  void doc;
  return out;
}

function resolveFontHandle(doc: PdfDocument, name: string, text: string): { handle: FontHandle; resName: string } {
  const form = ensureAcroForm(doc);
  const fonts = doc.dictOf(doc.dictOf(form.get('DR'))!.get('Font'))!;
  const fontObj = fonts.get(name);
  const base = fontObj ? doc.nameOf(doc.dictOf(fontObj)?.get('BaseFont')) : undefined;
  const family = base?.replace(/^[A-Z]{6}\+/, '') ?? 'Helvetica';
  const handle = fontsOf(doc).forText(family, text);
  if (fontObj && isRef(fontObj) && fontObj.num === handle.ref.num) return { handle, resName: name };
  for (const [k, v] of fonts.map) if (isRef(v) && v.num === handle.ref.num) return { handle, resName: k };
  const resName = `F${fonts.size + 1}`;
  fonts.set(resName, handle.ref);
  return { handle, resName };
}

/** Rebuilds the visible appearance of a text, choice or push button widget from its value. */
export function regenerateWidgetAppearance(doc: PdfDocument, field: PdfDict, widget: PdfDict, display?: string): void {
  const ft = doc.nameOf(inherit(doc, field, 'FT'));
  const ff = doc.numberOf(inherit(doc, field, 'Ff'), 0);
  if (ft === 'Btn' && !(ff & FF.Pushbutton)) return;
  if (ft === 'Sig') return;
  const rect = rectFromArray(doc.arrayOf(widget.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
  if (!rect) return;
  const w = rect.x1 - rect.x0;
  const h = rect.y1 - rect.y0;
  const bbox: Rect = { x0: 0, y0: 0, x1: w, y1: h };
  const mk = doc.dictOf(widget.get('MK'));
  const bc = mk ? doc.arrayOf(mk.get('BC'))?.map((x) => doc.numberOf(x, 0)) : undefined;
  const bg = mk ? doc.arrayOf(mk.get('BG'))?.map((x) => doc.numberOf(x, 0)) : undefined;
  const bs = doc.dictOf(widget.get('BS'));
  const bw = bs ? doc.numberOf(bs.get('W'), 1) : 1;
  const style = bs ? (doc.nameOf(bs.get('S')) ?? 'S') : 'S';
  const form = ensureAcroForm(doc);
  const daStr = (doc.resolve(inherit(doc, field, 'DA')) as PdfString | undefined)?.toLatin1() ?? (doc.resolve(form.get('DA')) as PdfString | undefined)?.toLatin1();
  const da = parseDA(doc, daStr);
  const value = valueOf(doc, inherit(doc, field, 'V'));
  const q = doc.numberOf(inherit(doc, field, 'Q'), 0);
  let body = decorate(bbox, bc, bg, bw, style);
  const pad = Math.max(1, bw) * (style === 'B' || style === 'I' ? 2 : 1) + 1;
  const inner: Rect = { x0: pad, y0: pad, x1: w - pad, y1: h - pad };
  let fonts: Record<string, PdfRef> = {};

  if (ft === 'Btn') {
    const caption = mk ? doc.textOf(mk.get('CA')) ?? '' : '';
    const { handle, resName } = resolveFontHandle(doc, da.font, caption);
    let size = da.size || Math.min(12, h * 0.6);
    if (handle.widthOf(caption, size) > w - pad * 2) size *= (w - pad * 2) / handle.widthOf(caption, size);
    fonts = { [resName]: handle.ref };
    if (caption) {
      const tw = handle.widthOf(caption, size);
      body += `BT\n${da.colorOps}/${resName} ${fmt(size)} Tf\n1 0 0 1 ${fmt((w - tw) / 2)} ${fmt((h - size * 0.7) / 2)} Tm\n${hexString(handle.encodeString(caption))} Tj\nET\n`;
    }
  } else if (ft === 'Tx') {
    const text = display ?? (typeof value === 'string' ? value : value.join(''));
    const multiline = !!(ff & FF.Multiline);
    const comb = !!(ff & FF.Comb);
    const password = !!(ff & FF.Password);
    const shown = password ? '*'.repeat(text.length) : text;
    const { handle, resName } = resolveFontHandle(doc, da.font, shown);
    fonts = { [resName]: handle.ref };
    let size = da.size;
    if (size === 0) {
      if (multiline) size = 12;
      else {
        size = Math.max(4, Math.min(h - pad * 2, 12) * 0.95);
        const avail = w - pad * 2;
        const tw = handle.widthOf(shown, size);
        if (tw > avail && tw > 0) size = Math.max(4, (size * avail) / tw);
      }
    }
    if (shown) {
      body += `q\n${ops(inner.x0, inner.y0, inner.x1 - inner.x0, inner.y1 - inner.y0, 're W n\n')}BT\n${da.colorOps}/${resName} ${fmt(size)} Tf\n`;
      if (comb) {
        const maxLen = doc.numberOf(inherit(doc, field, 'MaxLen'), Math.max(1, shown.length));
        const cell = w / maxLen;
        let i = 0;
        const start = q === 2 ? maxLen - shown.length : q === 1 ? Math.floor((maxLen - shown.length) / 2) : 0;
        for (const ch of shown) {
          const cw = handle.widthOf(ch, size);
          body += `1 0 0 1 ${fmt((start + i) * cell + (cell - cw) / 2)} ${fmt((h - size * 0.7) / 2)} Tm\n${hexString(handle.encodeString(ch))} Tj\n`;
          i++;
        }
      } else if (multiline) {
        const lines = wrapText(shown, handle, size, inner.x1 - inner.x0);
        const lh = size * 1.15;
        let y = inner.y1 - (handle.ascent * size) / 1000;
        for (const l of lines) {
          if (y < inner.y0 - size) break;
          let x = inner.x0;
          if (q === 1) x += (inner.x1 - inner.x0 - l.width) / 2;
          else if (q === 2) x += inner.x1 - inner.x0 - l.width;
          if (l.text) body += `1 0 0 1 ${fmt(x)} ${fmt(y)} Tm\n${hexString(handle.encodeString(l.text))} Tj\n`;
          y -= lh;
        }
      } else {
        const tw = handle.widthOf(shown, size);
        let x = inner.x0;
        if (q === 1) x = (w - tw) / 2;
        else if (q === 2) x = inner.x1 - tw;
        const y = (h - size * 0.7) / 2;
        body += `1 0 0 1 ${fmt(x)} ${fmt(y)} Tm\n${hexString(handle.encodeString(shown))} Tj\n`;
      }
      body += 'ET\nQ\n';
    }
  } else if (ft === 'Ch') {
    const opts = doc.arrayOf(inherit(doc, field, 'Opt')) ?? [];
    const labels = opts.map((o) => {
      const r = doc.resolve(o);
      return isArr(r) ? { value: doc.textOf(r[0]) ?? '', label: doc.textOf(r[1]) ?? '' } : { value: doc.textOf(r) ?? '', label: doc.textOf(r) ?? '' };
    });
    const selected = Array.isArray(value) ? value : value ? [value] : [];
    const isCombo = !!(ff & FF.Combo);
    if (isCombo) {
      const label = labels.find((l) => l.value === selected[0])?.label ?? selected[0] ?? '';
      const { handle, resName } = resolveFontHandle(doc, da.font, label);
      fonts = { [resName]: handle.ref };
      let size = da.size || Math.min(12, h * 0.7);
      const avail = w - pad * 2 - 12;
      const tw = handle.widthOf(label, size);
      if (tw > avail && tw > 0) size = Math.max(4, (size * avail) / tw);
      if (label) body += `q\n${ops(inner.x0, inner.y0, inner.x1 - inner.x0, inner.y1 - inner.y0, 're W n\n')}BT\n${da.colorOps}/${resName} ${fmt(size)} Tf\n1 0 0 1 ${fmt(inner.x0)} ${fmt((h - size * 0.7) / 2)} Tm\n${hexString(handle.encodeString(label))} Tj\nET\nQ\n`;
    } else {
      const all = labels.map((l) => l.label).join('');
      const { handle, resName } = resolveFontHandle(doc, da.font, all);
      fonts = { [resName]: handle.ref };
      const size = da.size || 10;
      const lh = size * 1.2;
      let y = inner.y1 - lh;
      body += `q\n${ops(inner.x0, inner.y0, inner.x1 - inner.x0, inner.y1 - inner.y0, 're W n\n')}`;
      for (const l of labels) {
        if (y < inner.y0 - lh) break;
        const isSel = selected.includes(l.value);
        if (isSel) body += `0.6 0.75 0.95 rg\n${ops(inner.x0, y - size * 0.2, inner.x1 - inner.x0, lh, 're f\n')}`;
        body += `BT\n${da.colorOps}/${resName} ${fmt(size)} Tf\n1 0 0 1 ${fmt(inner.x0 + 1)} ${fmt(y)} Tm\n${hexString(handle.encodeString(l.label))} Tj\nET\n`;
        y -= lh;
      }
      body += 'Q\n';
    }
  }
  const content = `/Tx BMC\nq\n${body}Q\nEMC\n`;
  const ap = doc.dictOf(widget.get('AP')) ?? new PdfDict();
  ap.set('N', buildAppearance(doc, { bbox, content, fonts }));
  widget.set('AP', ap);
}

/** Sets a field value and refreshes its widgets. Booleans, arrays, and strings map to each field kind. */
export function setFieldValue(doc: PdfDocument, name: string, value: string | string[] | boolean): boolean {
  const f = getField(doc, name);
  if (!f) return false;
  const d = f.dict;
  switch (f.type) {
    case 'text': {
      const s = String(Array.isArray(value) ? value.join(' ') : value);
      d.set('V', Str(s));
      for (const w of f.widgets) regenerateWidgetAppearance(doc, d, w.dict);
      break;
    }
    case 'checkbox':
    case 'radio': {
      const on = value === true || (typeof value === 'string' && value !== 'Off' && value !== 'false' && value !== '');
      let chosen = 'Off';
      for (const w of f.widgets) {
        const state = w.onState ?? 'Yes';
        const matches = f.type === 'checkbox' ? on : value === state;
        if (matches) {
          w.dict.set('AS', N(state));
          chosen = state;
        } else w.dict.set('AS', N('Off'));
      }
      d.set('V', N(chosen));
      break;
    }
    case 'combo':
    case 'list': {
      if (Array.isArray(value)) d.set('V', value.map((v) => Str(v)));
      else d.set('V', Str(String(value)));
      const selected = Array.isArray(value) ? value : [String(value)];
      if (f.options) {
        const indices = selected.map((v) => f.options!.findIndex((o) => o.value === v)).filter((i) => i >= 0).sort((a, b) => a - b);
        if (indices.length) d.set('I', indices);
        else d.delete('I');
      }
      for (const w of f.widgets) regenerateWidgetAppearance(doc, d, w.dict);
      break;
    }
    default:
      return false;
  }
  return true;
}

/** Draws a field with formatted text, leaving its stored value alone (what a format script does). */
export function setFieldDisplay(doc: PdfDocument, name: string, text: string): boolean {
  const f = getField(doc, name);
  if (!f) return false;
  for (const w of f.widgets) regenerateWidgetAppearance(doc, f.dict, w.dict, text);
  return true;
}

export function clearForm(doc: PdfDocument, names?: string[]): void {
  for (const f of listFields(doc)) {
    if (names && !names.includes(f.name)) continue;
    if (f.type === 'signature' || f.type === 'pushbutton') continue;
    if (f.defaultValue !== undefined && (typeof f.defaultValue !== 'string' || f.defaultValue !== '')) {
      setFieldValue(doc, f.name, f.defaultValue);
    } else if (f.type === 'checkbox' || f.type === 'radio') setFieldValue(doc, f.name, 'Off');
    else {
      f.dict.delete('V');
      f.dict.delete('I');
      for (const w of f.widgets) regenerateWidgetAppearance(doc, f.dict, w.dict);
    }
  }
}

/** Removes a field and its widgets. */
export function removeField(doc: PdfDocument, name: string): boolean {
  const f = getField(doc, name);
  if (!f) return false;
  const widgetDicts = new Set(f.widgets.map((w) => w.dict));
  for (const p of pagesOf(doc).list()) {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (annots) {
      const kept = annots.filter((a) => {
        const d = doc.dictOf(a);
        return !d || !widgetDicts.has(d);
      });
      if (kept.length !== annots.length) p.dict.set('Annots', kept);
    }
  }
  const form = acroForm(doc);
  if (!form) return true;
  const filterKids = (arr: PdfArray): PdfArray => {
    const out: PdfArray = [];
    for (const k of arr) {
      const kd = doc.dictOf(k);
      if (!kd || kd === f.dict) continue;
      const sub = doc.arrayOf(kd.get('Kids'));
      if (sub) kd.set('Kids', filterKids(sub));
      out.push(k);
    }
    return out;
  };
  form.set('Fields', filterKids(doc.arrayOf(form.get('Fields')) ?? []));
  return true;
}

/** Field properties that the Prepare Form inspector can change. */
/** Whether a signature's lock covers a field. Naming a field covers the fields under it too. */
export function fieldIsLocked(lock: { action: string; fields?: string[] }, name: string): boolean {
  if (lock.action === 'All') return true;
  const listed = (lock.fields ?? []).some((f) => name === f || name.startsWith(`${f}.`));
  return lock.action === 'Include' ? listed : !listed;
}

/** Marks a new button as one that holds a picture, before there is a picture. */
export function markImageField(doc: PdfDocument, name: string): void {
  for (const w of getField(doc, name)?.widgets ?? []) {
    const mk = doc.dictOf(w.dict.get('MK')) ?? new PdfDict();
    mk.set('TP', 1);
    w.dict.set('MK', mk);
  }
}

/** Makes a button show a picture: fitted inside it, centered, and keeping its proportions. */
export function setButtonImage(doc: PdfDocument, name: string, image: Uint8Array): void {
  const f = getField(doc, name);
  if (!f || f.type !== 'pushbutton') throw new Error(`There is no button or image field "${name}"`);
  const picture = imageXObjectFromFile(doc, image);
  for (const w of f.widgets) {
    const width = w.rect.x1 - w.rect.x0;
    const height = w.rect.y1 - w.rect.y0;
    const scale = Math.min(width / picture.width, height / picture.height);
    const [dw, dh] = [picture.width * scale, picture.height * scale];
    const ap = buildAppearance(doc, { bbox: { x0: 0, y0: 0, x1: width, y1: height }, content: `q ${fmt(dw)} 0 0 ${fmt(dh)} ${fmt((width - dw) / 2)} ${fmt((height - dh) / 2)} cm /Im0 Do Q\n`, xobjects: { Im0: picture.ref } });
    const mk = doc.dictOf(w.dict.get('MK')) ?? new PdfDict();
    mk.set('TP', 1);
    mk.set('I', ap);
    mk.set('IF', new PdfDict({ SW: N('A'), S: N('P'), FB: true }));
    w.dict.set('MK', mk);
    w.dict.set('AP', new PdfDict({ N: ap }));
  }
}

export interface SignatureFieldRules {
  /** Which fields become read-only when this field is signed. */
  lock?: { action: 'All' | 'Include' | 'Exclude'; fields?: string[] } | null;
  seed?: {
    /** Reasons the signer may give. */
    reasons?: string[];
    requireReasons?: boolean;
    digests?: Array<'SHA-256' | 'SHA-384' | 'SHA-512'>;
    requireDigests?: boolean;
  /** A time stamp server signing should use, and whether it must. */
  timeStampUrl?: string;
  requireTimeStamp?: boolean;
  /** Statements about the content that a certifying signer may make, and whether one must be chosen. */
  legalAttestations?: string[];
  requireAttestation?: boolean;
    formats?: string[];
    requireFormats?: boolean;
    /** This field can only be signed to certify the document at this level. */
    certify?: 1 | 2 | 3;
    /** Certificates, by their raw bytes, that are allowed to sign. */
    certificates?: Uint8Array[];
  } | null;
}

/** What a signature field allows, and what signing it does. Both are part of the PDF standard, so other software honors them too. */
export function setSignatureFieldRules(doc: PdfDocument, name: string, rules: SignatureFieldRules): void {
  const f = getField(doc, name);
  if (!f || f.type !== 'signature') throw new Error(`There is no signature field "${name}"`);
  if (f.isSigned) throw new Error(`The field "${name}" is already signed`);
  if (rules.lock === null) f.dict.delete('Lock');
  else if (rules.lock) {
    const lock = new PdfDict({ Type: N('SigFieldLock'), Action: N(rules.lock.action) });
    if (rules.lock.action !== 'All') lock.set('Fields', (rules.lock.fields ?? []).map((x) => Str(x)));
    f.dict.set('Lock', doc.alloc(lock));
  }
  if (rules.seed === null) f.dict.delete('SV');
  else if (rules.seed) {
    const s = rules.seed;
    let flags = 0;
    const sv = new PdfDict({ Type: N('SV') });
    if (s.formats?.length) {
      sv.set('SubFilter', s.formats.map((x) => N(x)));
      if (s.requireFormats) flags |= 2;
    }
    if (s.reasons?.length) {
      sv.set('Reasons', s.reasons.map((x) => Str(x)));
      if (s.requireReasons) flags |= 8;
    }
    if (s.digests?.length) {
      sv.set('DigestMethod', s.digests.map((x) => N(x.replace('-', ''))));
      if (s.requireDigests) flags |= 64;
    }
    if (s.certify) sv.set('MDP', new PdfDict({ P: s.certify }));
    if (s.certificates?.length) sv.set('Cert', new PdfDict({ Type: N('SVCert'), Subject: s.certificates.map((c) => new PdfString(c, true)), Ff: 1 }));
    if (s.timeStampUrl) sv.set('TimeStamp', new PdfDict({ URL: Str(s.timeStampUrl), Ff: s.requireTimeStamp ? 1 : 0 }));
    if (s.legalAttestations?.length) {
      sv.set('LegalAttestation', s.legalAttestations.map((x) => Str(x)));
      if (s.requireAttestation) flags |= 16;
    }
    sv.set('Ff', flags);
    f.dict.set('SV', doc.alloc(sv));
  }
}

export type FieldArrangement = 'left' | 'right' | 'top' | 'bottom' | 'centerAcross' | 'centerUpDown' | 'sameWidth' | 'sameHeight' | 'sameSize' | 'spaceAcross' | 'spaceUpDown' | 'centerOnPageAcross' | 'centerOnPageUpDown';

export const FIELD_ARRANGEMENTS: FieldArrangement[] = ['left', 'right', 'top', 'bottom', 'centerAcross', 'centerUpDown', 'sameWidth', 'sameHeight', 'sameSize', 'spaceAcross', 'spaceUpDown', 'centerOnPageAcross', 'centerOnPageUpDown'];

/**
 * Lines form fields up. The first field named is the reference: others take its edge, center or size.
 * A field with several widgets, such as a group of radio buttons, moves as one.
 */
export function arrangeFields(doc: PdfDocument, names: string[], how: FieldArrangement): number {
  const items = names.map((name) => {
    const f = getField(doc, name);
    if (!f || !f.widgets.length) throw new Error(`There is no field "${name}" on a page`);
    const xs = f.widgets.flatMap((w) => [w.rect.x0, w.rect.x1]);
    const ys = f.widgets.flatMap((w) => [w.rect.y0, w.rect.y1]);
    return { f, box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } };
  });
  if (!items.length) return 0;
  const move = (it: (typeof items)[number], dx: number, dy: number): void => {
    for (const w of it.f.widgets) {
      const r = { x0: w.rect.x0 + dx, y0: w.rect.y0 + dy, x1: w.rect.x1 + dx, y1: w.rect.y1 + dy };
      w.dict.set('Rect', [r.x0, r.y0, r.x1, r.y1]);
      w.rect = r;
    }
  };
  const resize = (it: (typeof items)[number], width: number | null, height: number | null): void => {
    for (const w of it.f.widgets) {
      const r = { x0: w.rect.x0, y0: w.rect.y0, x1: width === null ? w.rect.x1 : w.rect.x0 + width, y1: height === null ? w.rect.y1 : w.rect.y0 + height };
      w.dict.set('Rect', [r.x0, r.y0, r.x1, r.y1]);
      w.rect = r;
      // Its drawing was made for the old size.
      regenerateWidgetAppearance(doc, it.f.dict, w.dict);
    }
  };
  const [first] = items;
  const across = (b: Rect): number => (b.x0 + b.x1) / 2;
  const upDown = (b: Rect): number => (b.y0 + b.y1) / 2;
  const width = (b: Rect): number => b.x1 - b.x0;
  const height = (b: Rect): number => b.y1 - b.y0;
  const spread = (key: (b: Rect) => number, size: (b: Rect) => number, start: (b: Rect) => number, shift: (it: (typeof items)[number], by: number) => void): void => {
    const sorted = [...items].sort((a, b) => key(a.box) - key(b.box));
    if (sorted.length < 3) return;
    const low = sorted[0].box;
    const high = sorted[sorted.length - 1].box;
    const gaps = (start(high) + size(high) - start(low) - sorted.reduce((n, it) => n + size(it.box), 0)) / (sorted.length - 1);
    let at = start(low) + size(low) + gaps;
    for (const it of sorted.slice(1, -1)) {
      shift(it, at - start(it.box));
      at += size(it.box) + gaps;
    }
  };
  switch (how) {
    case 'left':
      for (const it of items) move(it, first.box.x0 - it.box.x0, 0);
      break;
    case 'right':
      for (const it of items) move(it, first.box.x1 - it.box.x1, 0);
      break;
    case 'top':
      for (const it of items) move(it, 0, first.box.y1 - it.box.y1);
      break;
    case 'bottom':
      for (const it of items) move(it, 0, first.box.y0 - it.box.y0);
      break;
    case 'centerAcross':
      for (const it of items) move(it, across(first.box) - across(it.box), 0);
      break;
    case 'centerUpDown':
      for (const it of items) move(it, 0, upDown(first.box) - upDown(it.box));
      break;
    case 'sameWidth':
      for (const it of items.slice(1)) resize(it, width(first.box), null);
      break;
    case 'sameHeight':
      for (const it of items.slice(1)) resize(it, null, height(first.box));
      break;
    case 'sameSize':
      for (const it of items.slice(1)) resize(it, width(first.box), height(first.box));
      break;
    case 'spaceAcross':
      spread((b) => b.x0, width, (b) => b.x0, (it, by) => move(it, by, 0));
      break;
    case 'spaceUpDown':
      spread((b) => b.y0, height, (b) => b.y0, (it, by) => move(it, 0, by));
      break;
    case 'centerOnPageAcross':
    case 'centerOnPageUpDown': {
      const tree = pagesOf(doc);
      for (const it of items) {
        const page = tree.cropBox(tree.page(it.f.widgets[0].pageIndex).dict);
        if (how === 'centerOnPageAcross') move(it, across(page) - across(it.box), 0);
        else move(it, 0, upDown(page) - upDown(it.box));
      }
      break;
    }
  }
  return items.length;
}

export function updateFieldProperties(doc: PdfDocument, name: string, p: { newName?: string; tooltip?: string | null; required?: boolean; readOnly?: boolean; noExport?: boolean; rect?: Rect; options?: Array<string | FieldOption>; maxLen?: number | null; multiline?: boolean; password?: boolean; comb?: boolean; align?: 0 | 1 | 2; fontSize?: number; fontFamily?: string; textColor?: number[]; borderColor?: number[] | null; fillColor?: number[] | null; borderWidth?: number; borderStyle?: string; calculate?: string | null; validate?: string | null; format?: string | null; keystroke?: string | null; hidden?: boolean }): boolean {
  const f = getField(doc, name);
  if (!f) return false;
  const d = f.dict;
  if (p.newName) d.set('T', Str(p.newName));
  if (p.tooltip !== undefined) {
    if (p.tooltip) d.set('TU', Str(p.tooltip));
    else d.delete('TU');
  }
  let ff = doc.numberOf(d.get('Ff'), 0);
  const flag = (bit: number, on?: boolean): void => {
    if (on === undefined) return;
    ff = on ? ff | bit : ff & ~bit;
  };
  flag(FF.Required, p.required);
  flag(FF.ReadOnly, p.readOnly);
  flag(FF.NoExport, p.noExport);
  flag(FF.Multiline, p.multiline);
  flag(FF.Password, p.password);
  flag(FF.Comb, p.comb);
  d.set('Ff', ff);
  if (p.maxLen !== undefined) {
    if (p.maxLen) d.set('MaxLen', p.maxLen);
    else d.delete('MaxLen');
  }
  if (p.align !== undefined) d.set('Q', p.align);
  if (p.options) {
    const o = p.options.map((x) => (typeof x === 'string' ? { value: x, label: x } : x));
    d.set('Opt', o.map((x) => (x.value === x.label ? Str(x.label) : [Str(x.value), Str(x.label)])));
  }
  const scriptKeys: Array<[keyof typeof p, string]> = [['calculate', 'C'], ['validate', 'V'], ['format', 'F'], ['keystroke', 'K']];
  for (const [k, key] of scriptKeys) {
    const v = p[k] as string | null | undefined;
    if (v === undefined) continue;
    const aa = doc.dictOf(d.get('AA')) ?? new PdfDict();
    if (v) aa.set(key, jsAction(v));
    else aa.delete(key);
    if (aa.size) d.set('AA', aa);
    else d.delete('AA');
  }
  if (p.fontSize !== undefined || p.fontFamily || p.textColor) {
    const form = ensureAcroForm(doc);
    const cur = parseDA(doc, (doc.resolve(inherit(doc, d, 'DA')) as PdfString | undefined)?.toLatin1());
    const fname = p.fontFamily ? registerFormFont(doc, form, p.fontFamily, '').resName : cur.font;
    const color = p.textColor ?? cur.color;
    const opName = color.length === 1 ? 'g' : color.length === 3 ? 'rg' : 'k';
    d.set('DA', PdfString.fromLatin1(`${color.map(fmt).join(' ')} ${opName} /${fname} ${fmt(p.fontSize ?? cur.size)} Tf`));
  }
  for (const w of f.widgets) {
    if (p.rect) w.dict.set('Rect', [p.rect.x0, p.rect.y0, p.rect.x1, p.rect.y1]);
    if (p.hidden !== undefined) {
      const fl = doc.numberOf(w.dict.get('F'), 4);
      w.dict.set('F', p.hidden ? fl | 2 : fl & ~2);
    }
    const mk = doc.dictOf(w.dict.get('MK')) ?? new PdfDict();
    if (p.borderColor !== undefined) {
      if (p.borderColor) mk.set('BC', p.borderColor);
      else mk.delete('BC');
    }
    if (p.fillColor !== undefined) {
      if (p.fillColor) mk.set('BG', p.fillColor);
      else mk.delete('BG');
    }
    w.dict.set('MK', mk);
    if (p.borderWidth !== undefined || p.borderStyle) {
      const bs = doc.dictOf(w.dict.get('BS')) ?? new PdfDict();
      if (p.borderWidth !== undefined) bs.set('W', p.borderWidth);
      if (p.borderStyle) bs.set('S', N(p.borderStyle));
      w.dict.set('BS', bs);
    }
    regenerateWidgetAppearance(doc, d, w.dict);
  }
  return true;
}

/** Fixes the field calculation order (/CO). Names not listed are appended in existing order. */
export function setCalculationOrder(doc: PdfDocument, names: string[]): void {
  const form = ensureAcroForm(doc);
  const fields = listFields(doc);
  const refs: PdfArray = [];
  for (const n of names) {
    const f = fields.find((x) => x.name === n);
    if (f && isRef(f.ref)) refs.push(f.ref);
  }
  form.set('CO', refs);
}

export function getCalculationOrder(doc: PdfDocument): string[] {
  const form = acroForm(doc);
  const co = form ? doc.arrayOf(form.get('CO')) : undefined;
  if (!co) return [];
  const fields = listFields(doc);
  return co.map((r) => fields.find((f) => isRef(f.ref) && isRef(r) && f.ref.num === r.num)?.name).filter((x): x is string => !!x);
}

/** Tab order for a page: R row, C column, S structure, or an explicit widget ordering. */
export function setTabOrder(doc: PdfDocument, pageIndex: number, order: 'R' | 'C' | 'S', explicit?: string[]): void {
  const page = pagesOf(doc).page(pageIndex);
  page.dict.set('Tabs', N(order));
  if (explicit) {
    const annots = doc.arrayOf(page.dict.get('Annots')) ?? [];
    const named = new Map<string, PdfObject>();
    const rest: PdfArray = [];
    for (const a of annots) {
      const d = doc.dictOf(a);
      const n = d ? fullFieldName(doc, d) : '';
      if (n && explicit.includes(n)) named.set(n, a);
      else rest.push(a);
    }
    page.dict.set('Annots', [...explicit.map((n) => named.get(n)).filter((x): x is PdfObject => x !== undefined), ...rest]);
  }
}

export function flattenForm(doc: PdfDocument, names?: string[]): number {
  const form = acroForm(doc);
  if (!form) return 0;
  const all = listFields(doc).filter((f) => !names || names.includes(f.name));
  const tree = pagesOf(doc);
  let n = 0;
  for (const f of all) {
    for (const w of f.widgets) {
      if (w.pageIndex < 0) continue;
      const page = tree.page(w.pageIndex).dict;
      const ap = doc.dictOf(w.dict.get('AP'));
      let normal = ap ? doc.resolve(ap.get('N')) : undefined;
      if (isDict(normal)) {
        const as = doc.nameOf(w.dict.get('AS'));
        normal = as ? doc.resolve(normal.get(as)) : undefined;
      }
      const hidden = doc.numberOf(w.dict.get('F'), 0) & 2;
      if (isStream(normal) && !hidden) {
        const res = tree.resources(page);
        let xo = doc.dictOf(res.get('XObject'));
        if (!xo) {
          xo = new PdfDict();
          res.set('XObject', xo);
        }
        const key = `FolioFld${n}`;
        xo.set(key, doc.alloc(normal));
        const bb = rectFromArray(doc.arrayOf(normal.dict.get('BBox'))?.map((x) => doc.numberOf(x, 0))) ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
        const sx = (w.rect.x1 - w.rect.x0) / ((bb.x1 - bb.x0) || 1);
        const sy = (w.rect.y1 - w.rect.y0) / ((bb.y1 - bb.y0) || 1);
        tree.addContent(page, new TextEncoder().encode(`q ${fmt(sx)} 0 0 ${fmt(sy)} ${fmt(w.rect.x0 - bb.x0 * sx)} ${fmt(w.rect.y0 - bb.y0 * sy)} cm /${key} Do Q\n`));
      }
      n++;
    }
    removeField(doc, f.name);
  }
  if (!names) doc.catalog.delete('AcroForm');
  return n;
}

export function hasXfa(doc: PdfDocument): boolean {
  const f = acroForm(doc);
  return !!f && f.has('XFA');
}

