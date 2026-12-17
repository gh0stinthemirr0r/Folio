// Preflight profiles people write themselves: any of the built-in standards as a starting point, each of its rules
// raised, lowered or turned off, and checks of their own with their own limits, as a print shop or a records office
// sets out what it will accept.
import { PdfDocument } from '../document';
import { analyzePage, ContentItem } from '../content/interpreter';
import { parseColorSpace } from '../content/color';
import { readXmp, fontInventory } from '../meta';
import { isName } from '../objects';
import { pagesOf } from '../pages';
import { checkInkLimit } from '../production';
import { PreflightFinding, PreflightResult, runPreflight, PROFILES, Severity } from './preflight';

export type CheckParam = { name: string; label: string; type: 'number' | 'text' | 'list' | 'boolean'; choices?: string[]; help?: string };

export interface CustomCheckInfo {
  check: string;
  title: string;
  summary: string;
  params: CheckParam[];
}

export const CUSTOM_CHECKS: CustomCheckInfo[] = [
  { check: 'pdfVersion', title: 'PDF version', summary: 'The file is within these PDF versions.', params: [{ name: 'min', label: 'Lowest', type: 'text' }, { name: 'max', label: 'Highest', type: 'text' }] },
  { check: 'fileSize', title: 'File size', summary: 'The file is no bigger than this.', params: [{ name: 'maxMb', label: 'Most megabytes', type: 'number' }] },
  { check: 'pageCount', title: 'Number of pages', summary: 'There are this many pages.', params: [{ name: 'min', label: 'Fewest', type: 'number' }, { name: 'max', label: 'Most', type: 'number' }] },
  { check: 'pageSize', title: 'Page size', summary: 'Every page is this size, in points, either way up.', params: [{ name: 'width', label: 'Width', type: 'number' }, { name: 'height', label: 'Height', type: 'number' }, { name: 'tolerance', label: 'Allowed difference', type: 'number' }] },
  { check: 'imageResolution', title: 'Picture resolution', summary: 'Pictures, as placed on the page, are within this resolution.', params: [{ name: 'min', label: 'Lowest pixels per inch', type: 'number' }, { name: 'max', label: 'Highest pixels per inch', type: 'number' }] },
  { check: 'colorSpaces', title: 'Color spaces', summary: 'Only these color spaces are used, or none of those named.', params: [{ name: 'allowed', label: 'Allowed', type: 'list', choices: ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab', 'ICCBased', 'Indexed', 'Separation', 'DeviceN', 'Pattern'] }, { name: 'forbidden', label: 'Not allowed', type: 'list', choices: ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab', 'ICCBased', 'Indexed', 'Separation', 'DeviceN', 'Pattern'] }] },
  { check: 'fontsEmbedded', title: 'Fonts embedded', summary: 'Every font is in the file.', params: [] },
  { check: 'fontNames', title: 'Fonts', summary: 'Only these fonts are used, or none of those named.', params: [{ name: 'allowed', label: 'Allowed', type: 'list' }, { name: 'forbidden', label: 'Not allowed', type: 'list' }] },
  { check: 'textSize', title: 'Text size', summary: 'Text is at least this size, in points, as it appears on the page.', params: [{ name: 'min', label: 'Smallest', type: 'number' }] },
  { check: 'lineWidth', title: 'Line width', summary: 'Lines are at least this wide, in points. Thinner ones may not print.', params: [{ name: 'min', label: 'Thinnest', type: 'number' }] },
  { check: 'inkCoverage', title: 'Total ink', summary: 'No place on a page carries more ink than this, as a percent.', params: [{ name: 'max', label: 'Most percent', type: 'number' }] },
  { check: 'transparency', title: 'No transparency', summary: 'Nothing on a page is see-through.', params: [] },
  { check: 'overprint', title: 'No overprint', summary: 'Nothing is set to overprint.', params: [] },
  { check: 'annotations', title: 'No comments', summary: 'There are no comments or other annotations, apart from any named.', params: [{ name: 'except', label: 'Except these kinds', type: 'list', choices: ['Link', 'Widget', 'Text', 'FreeText', 'Highlight', 'Stamp'] }] },
  { check: 'javascript', title: 'No scripts', summary: 'The file holds no JavaScript.', params: [] },
  { check: 'encryption', title: 'No password protection', summary: 'The file is not encrypted.', params: [] },
  { check: 'attachments', title: 'No attachments', summary: 'No files are embedded.', params: [] },
  { check: 'layers', title: 'No layers', summary: 'There are no optional content layers.', params: [] },
  { check: 'tagged', title: 'Tagged', summary: 'The file is tagged, for accessibility.', params: [] },
  { check: 'bookmarks', title: 'Bookmarks', summary: 'The file has bookmarks.', params: [] },
  { check: 'metadata', title: 'Document properties', summary: 'These properties are filled in.', params: [{ name: 'required', label: 'Required', type: 'list', choices: ['Title', 'Author', 'Subject', 'Keywords'] }] },
];

export interface CustomRule {
  check: string;
  severity?: Severity;
  [param: string]: unknown;
}

export interface CustomProfile {
  name: string;
  /** A built-in profile to begin from, whose rules all apply too. */
  basedOn?: string;
  /** Changes to what a rule's findings count as, by rule id. "off" drops them. */
  severity?: Record<string, Severity | 'off'>;
  rules?: CustomRule[];
}

/** Anything wrong with a profile, in words, before it runs. A profile usually comes in from a file. */
export function customProfileProblems(p: CustomProfile): string[] {
  const out: string[] = [];
  if (!p || typeof p !== 'object') return ['A profile has to be an object.'];
  if (!p.name || typeof p.name !== 'string') out.push('It needs a name.');
  if (p.basedOn && !PROFILES.some((x) => x.id === p.basedOn)) out.push(`There is no standard called "${p.basedOn}" to begin from.`);
  if (!p.basedOn && !p.rules?.length) out.push('It has no standard to begin from, and no checks of its own.');
  for (const [i, r] of (p.rules ?? []).entries()) {
    const info = CUSTOM_CHECKS.find((c) => c.check === r?.check);
    if (!info) {
      out.push(`Check ${i + 1}: there is no check called "${r?.check}".`);
      continue;
    }
    if (r.severity && !['error', 'warning', 'info'].includes(r.severity)) out.push(`Check ${i + 1}: "${r.severity}" is not a severity.`);
    for (const param of info.params) {
      const v = r[param.name];
      if (v === undefined || v === null || v === '') continue;
      if (param.type === 'number' && !Number.isFinite(Number(v))) out.push(`${info.title}: ${param.label} has to be a number.`);
      if (param.type === 'list' && !Array.isArray(v)) out.push(`${info.title}: ${param.label} has to be a list.`);
    }
    // "Except these" narrows a check that works without it. Everything else is what the check measures against.
    const needed = info.params.filter((param) => param.name !== 'except');
    if (needed.length && needed.every((param) => r[param.name] === undefined || r[param.name] === '' || (Array.isArray(r[param.name]) && !(r[param.name] as unknown[]).length))) out.push(`${info.title}: fill in at least one of its settings.`);
  }
  return out;
}

const family = (name: string): string => name.replace(/^[A-Z]{6}\+/, '').toLowerCase();

const versionNumber = (v: unknown): number => {
  const m = /^(\d+)\.(\d+)$/.exec(String(v));
  return m ? Number(m[1]) * 10 + Number(m[2]) : NaN;
};

function pageItems(doc: PdfDocument, memo: Map<number, ContentItem[]>, pageIndex: number): ContentItem[] {
  let items = memo.get(pageIndex);
  if (!items) {
    try {
      items = analyzePage(doc, pagesOf(doc).page(pageIndex).dict).items;
    } catch {
      items = [];
    }
    memo.set(pageIndex, items);
  }
  return items;
}

/** Runs one of a profile's own checks. Each finding goes to `say`, with its page where it has one. */
function runCheck(doc: PdfDocument, size: number, rule: CustomRule, say: (message: string, pageIndex?: number) => void, memo: Map<number, ContentItem[]>): void {
  const tree = pagesOf(doc);
  const pages = Array.from({ length: tree.count }, (_, i) => i);
  const num = (name: string): number | undefined => (rule[name] === undefined || rule[name] === '' || rule[name] === null ? undefined : Number(rule[name]));
  const list = (name: string): string[] => (Array.isArray(rule[name]) ? (rule[name] as unknown[]).map(String) : []);
  switch (rule.check) {
    case 'pdfVersion': {
      const written = doc.report.pdfVersion;
      const version = versionNumber(written);
      if (rule.min && version < versionNumber(rule.min)) say(`The file is PDF ${written}, below ${rule.min}`);
      if (rule.max && version > versionNumber(rule.max)) say(`The file is PDF ${written}, above ${rule.max}`);
      break;
    }
    case 'fileSize': {
      const most = num('maxMb');
      if (most !== undefined && size > most * 1048576) say(`The file is ${(size / 1048576).toFixed(1)} MB, more than ${most} MB`);
      break;
    }
    case 'pageCount': {
      const [min, max] = [num('min'), num('max')];
      if (min !== undefined && tree.count < min) say(`There are ${tree.count} pages, fewer than ${min}`);
      if (max !== undefined && tree.count > max) say(`There are ${tree.count} pages, more than ${max}`);
      break;
    }
    case 'pageSize': {
      const [w, h, slack] = [num('width'), num('height'), num('tolerance') ?? 1];
      if (w === undefined || h === undefined) break;
      for (const i of pages) {
        const box = tree.cropBox(tree.page(i).dict);
        const [pw, ph] = [box.x1 - box.x0, box.y1 - box.y0];
        const fits = (Math.abs(pw - w) <= slack && Math.abs(ph - h) <= slack) || (Math.abs(pw - h) <= slack && Math.abs(ph - w) <= slack);
        if (!fits) say(`The page is ${pw.toFixed(1)} by ${ph.toFixed(1)} points, not ${w} by ${h}`, i);
      }
      break;
    }
    case 'imageResolution': {
      const [min, max] = [num('min'), num('max')];
      for (const i of pages) {
        for (const item of pageItems(doc, memo, i)) {
          if (item.kind !== 'image') continue;
          const ppi = item.effectivePpi;
          if (min !== undefined && ppi < min) say(`A picture is at ${Math.round(ppi)} pixels per inch, below ${min}`, i);
          if (max !== undefined && ppi > max) say(`A picture is at ${Math.round(ppi)} pixels per inch, above ${max}`, i);
        }
      }
      break;
    }
    case 'colorSpaces': {
      const allowed = list('allowed');
      const forbidden = list('forbidden');
      for (const i of pages) {
        const used = new Set<string>();
        for (const item of pageItems(doc, memo, i)) {
          if (item.kind === 'text') {
            if (item.renderMode !== 3) used.add(item.fill.space?.family ?? 'DeviceGray');
          } else if (item.kind === 'path') {
            if (item.fill) used.add(item.fillColor.space?.family ?? 'DeviceGray');
            if (item.stroke) used.add(item.strokeColor.space?.family ?? 'DeviceGray');
          } else if (item.kind === 'image' && item.stream && !item.isMask) {
            const cs = item.stream.dict.get('ColorSpace');
            const parsed = cs !== undefined ? parseColorSpace(doc, cs, item.scope.resources) : undefined;
            if (parsed) used.add(parsed.family);
          }
        }
        for (const name of used) {
          if ((allowed.length && !allowed.includes(name)) || forbidden.includes(name)) say(`The page uses ${name}`, i);
        }
      }
      break;
    }
    case 'fontsEmbedded':
      for (const f of fontInventory(doc)) if (!f.embedded) say(`The font ${f.name} is not embedded`, f.pages[0]);
      break;
    case 'fontNames': {
      const allowed = list('allowed').map(family);
      const forbidden = list('forbidden').map(family);
      for (const f of fontInventory(doc)) {
        const name = family(f.name);
        if ((allowed.length && !allowed.some((x) => name.includes(x))) || forbidden.some((x) => name.includes(x))) say(`The font ${f.name} is used`, f.pages[0]);
      }
      break;
    }
    case 'textSize': {
      const min = num('min');
      if (min === undefined) break;
      for (const i of pages) {
        const small = pageItems(doc, memo, i).filter((x) => x.kind === 'text' && x.renderMode !== 3 && !x.artifact && x.renderedSize < min && x.text.trim());
        if (small.length) say(`${small.length} pieces of text are smaller than ${min} points, the smallest ${Math.min(...small.map((x) => (x as { renderedSize: number }).renderedSize)).toFixed(1)}`, i);
      }
      break;
    }
    case 'lineWidth': {
      const min = num('min');
      if (min === undefined) break;
      for (const i of pages) {
        const thin = pageItems(doc, memo, i).filter((x) => x.kind === 'path' && x.stroke && x.pageLineWidth < min);
        if (thin.length) say(`${thin.length} lines are thinner than ${min} points, the thinnest ${Math.min(...thin.map((x) => (x as { pageLineWidth: number }).pageLineWidth)).toFixed(2)}`, i);
      }
      break;
    }
    case 'inkCoverage': {
      const most = num('max');
      if (most === undefined) break;
      for (const f of checkInkLimit(doc, most).findings) say(`Ink reaches ${Math.round(f.total)} percent, above ${most}`, f.pageIndex);
      break;
    }
    case 'transparency':
      for (const i of pages) {
        const page = tree.page(i).dict;
        const found = doc.dictOf(page.get('Group')) || pageItems(doc, memo, i).some((x) => x.kind !== 'shading' && (x.state.fillAlpha < 1 || x.state.strokeAlpha < 1 || x.state.blendMode !== 'Normal' || x.state.softMask || (x.kind === 'image' && x.stream?.dict.has('SMask'))));
        if (found) say('The page uses transparency', i);
      }
      break;
    case 'overprint':
      for (const i of pages) if (pageItems(doc, memo, i).some((x) => x.state.overprintFill || x.state.overprintStroke)) say('Something on the page overprints', i);
      break;
    case 'annotations': {
      const except = list('except');
      for (const i of pages) {
        const counts = new Map<string, number>();
        for (const a of doc.arrayOf(tree.page(i).dict.get('Annots')) ?? []) {
          const kind = doc.nameOf(doc.dictOf(a)?.get('Subtype')) ?? 'unknown';
          if (!except.includes(kind)) counts.set(kind, (counts.get(kind) ?? 0) + 1);
        }
        for (const [kind, n] of counts) say(`${n} ${kind} annotation${n === 1 ? '' : 's'}`, i);
      }
      break;
    }
    case 'javascript': {
      const names = doc.dictOf(doc.catalog.get('Names'));
      const opening = doc.dictOf(doc.catalog.get('OpenAction'));
      if (names?.has('JavaScript') || (opening && isName(opening.get('S'), 'JavaScript'))) say('The document holds JavaScript');
      break;
    }
    case 'encryption':
      if (doc.trailer.has('Encrypt')) say('The file is encrypted');
      break;
    case 'attachments': {
      const names = doc.dictOf(doc.catalog.get('Names'));
      if (names?.has('EmbeddedFiles')) say('The document has attached files');
      break;
    }
    case 'layers':
      if (doc.catalog.has('OCProperties')) say('The document has layers');
      break;
    case 'tagged': {
      const mark = doc.dictOf(doc.catalog.get('MarkInfo'));
      if (!doc.catalog.has('StructTreeRoot') || doc.resolve(mark?.get('Marked')) !== true) say('The document is not tagged');
      break;
    }
    case 'bookmarks': {
      const outlines = doc.dictOf(doc.catalog.get('Outlines'));
      if (!outlines?.has('First')) say('The document has no bookmarks');
      break;
    }
    case 'metadata': {
      const info = doc.dictOf(doc.trailer.get('Info'));
      const xmp = readXmp(doc)?.props;
      const xmpKeys: Record<string, string> = { Title: 'dc:title', Author: 'dc:creator', Subject: 'dc:description', Keywords: 'pdf:Keywords' };
      for (const key of list('required')) {
        if (!(doc.textOf(info?.get(key)) ?? '').trim() && !(xmp?.[xmpKeys[key]] ?? '').trim()) say(`The document has no ${key}`);
      }
      break;
    }
    default:
      break;
  }
}

/** Runs a profile someone wrote. The bytes are only for the size of the file. */
export function runCustomPreflight(doc: PdfDocument, profile: CustomProfile, o: { size?: number } = {}): PreflightResult {
  const problems = customProfileProblems(profile);
  if (problems.length) throw new Error(`This profile cannot run. ${problems.join(' ')}`);
  const started = Date.now();
  const base = profile.basedOn ? runPreflight(doc, profile.basedOn) : null;
  const findings: PreflightFinding[] = [];
  for (const f of base?.findings ?? []) {
    const changed = profile.severity?.[f.ruleId];
    if (changed === 'off') continue;
    findings.push(changed ? { ...f, severity: changed } : f);
  }
  const memo = new Map<number, ContentItem[]>();
  for (const rule of profile.rules ?? []) {
    const ruleId = `custom.${rule.check}`;
    const changed = profile.severity?.[ruleId];
    if (changed === 'off') continue;
    const severity = changed ?? rule.severity ?? 'error';
    try {
      runCheck(doc, o.size ?? 0, rule, (message, pageIndex) => findings.push({ ruleId, severity, message, pageIndex }), memo);
    } catch (e) {
      findings.push({ ruleId: 'internal', severity: 'warning', message: `A check could not complete: ${(e as Error).message}` });
    }
  }
  const summary = { error: 0, warning: 0, info: 0 };
  for (const f of findings) summary[f.severity]++;
  return { profile: profile.name, passed: summary.error === 0, findings, summary, pagesChecked: pagesOf(doc).count, durationMs: Date.now() - started, limitations: base?.limitations ?? [] };
}
