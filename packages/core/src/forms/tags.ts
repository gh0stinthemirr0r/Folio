// Text tags let a signing form be prepared in any word processor. Someone types {{Sig_es_:signer1:signature}}
// where a signature goes, and the sender gets the places marked for them.
import { PdfDocument } from '../document';
import { Rect } from '../geometry';
import { applyRedactions, findText } from '../redact';

export type TagKind = 'signature' | 'initials' | 'date' | 'text' | 'checkbox';

/** What a typed answer has to look like. */
export interface TagValidation {
  kind: 'email' | 'number' | 'date' | 'zip' | 'phone' | 'ssn' | 'pattern' | 'text';
  /** For a pattern: the regular expression the whole answer has to match. */
  pattern?: string;
  /** For a number. */
  min?: number;
  max?: number;
  maxLength?: number;
  /** What to tell the signer, in place of the usual wording. */
  message?: string;
}

/** When a field shows, going by what another field holds. */
export interface TagCondition {
  field: string;
  /** What the other field is compared with. */
  value?: string;
  operator: 'equals' | 'not' | 'filled' | 'empty' | 'more' | 'less';
  action: 'show' | 'hide';
}

export interface TextTagField {
  /** Which signer it is for, counting from 1. */
  signer: number;
  kind: TagKind;
  /** Counting from 1. */
  page: number;
  rect: Rect;
  label?: string;
  required: boolean;
  font?: { name?: string; size?: number; color?: string };
  /** What other tags call this one in their conditions. */
  name?: string;
  validate?: TagValidation;
  when?: TagCondition;
  /** How the date is written, such as mm/dd/yyyy. */
  dateFormat?: string;
  /** Options in the tag that could not be honored. */
  notes?: string[];
}

// After the signer come options, with their own colons, such as signature:label("Sign here"):dimension(width=120,height=24).
// Arguments may be quoted, so that a pattern can hold brackets, and word processors make quotes curly.
const ARGUMENTS = '(?:\\((?:["\u201c\u201d][^"\u201c\u201d]*["\u201c\u201d]|[^)}"\u201c\u201d])*\\))?';
const TAG = new RegExp(`\\{\\{\\s*(\\*?)([\\w -]*?)_es_\\s*:\\s*signer(\\d*)\\s*((?::\\s*[\\w-]+${ARGUMENTS}\\s*)*)\\}\\}`, 'gi');

const KINDS: Array<[RegExp, TagKind]> = [[/^sig/i, 'signature'], [/^(int|init)/i, 'initials'], [/^(dte|date)/i, 'date'], [/^(chk|check)/i, 'checkbox']];

function kindOf(name: string, type: string): TagKind {
  for (const word of [type, name]) for (const [re, kind] of KINDS) if (re.test(word)) return kind;
  return 'text';
}

/** Splits what is in a tag option's brackets into plain values and key=value pairs, minding quotes. */
function readArguments(text: string): { plain: string[]; named: Map<string, string> } {
  const out = { plain: [] as string[], named: new Map<string, string>() };
  for (const m of text.matchAll(/(?:([\w-]+)\s*=\s*)?(?:["\u201c\u201d]([^"\u201c\u201d]*)["\u201c\u201d]|([^,]*))(?:,|$)/g)) {
    const value = (m[2] ?? m[3] ?? '').trim();
    if (m[1]) out.named.set(m[1].toLowerCase(), value);
    else if (value) out.plain.push(value);
  }
  return out;
}

const VALIDATIONS = new Set(['email', 'number', 'zip', 'phone', 'ssn', 'pattern', 'regex', 'text', 'currency']);
const OPERATORS: Record<string, TagCondition['operator']> = { equals: 'equals', equal: 'equals', eq: 'equals', is: 'equals', not: 'not', notequals: 'not', ne: 'not', filled: 'filled', notempty: 'filled', empty: 'empty', greater: 'more', more: 'more', gt: 'more', less: 'less', lt: 'less' };

/**
 * A pattern from a document runs on a server against what a stranger types, so one that could take forever to fail is
 * refused: nothing repeated may itself hold a repeat or a choice, which is what makes the time run away.
 */
export function safeTagPattern(pattern: string): RegExp | null {
  if (pattern.length > 200 || /\\[1-9]|\(\?<?[=!]/.test(pattern)) return null;
  const groups = [false];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '[') {
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++;
    } else if (c === '(') groups.push(false);
    else if (c === ')') {
      const risky = groups.pop();
      if (!groups.length) return null;
      if (risky && /[*+{?]/.test(pattern[i + 1] ?? '')) return null;
      if (risky) groups[groups.length - 1] = true;
    } else if (c === '|' || c === '*' || c === '+' || c === '{' || c === '?') groups[groups.length - 1] = true;
  }
  if (groups.length !== 1) return null;
  try {
    return new RegExp(`^(?:${pattern})$`, 'u');
  } catch {
    return null;
  }
}

/** What is wrong with an answer, or null if it will do. An empty answer is for "required" to judge, not this. */
export function checkTagValue(v: TagValidation, value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const say = (fallback: string): string => v.message || fallback;
  if (v.maxLength && text.length > v.maxLength) return say(`It can be at most ${v.maxLength} characters.`);
  switch (v.kind) {
    case 'email':
      return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(text) ? null : say('It has to be an email address.');
    case 'number': {
      const n = Number(text.replace(/[,\s$\u20ac\u00a3]/g, ''));
      if (!Number.isFinite(n)) return say('It has to be a number.');
      if (v.min !== undefined && n < v.min) return say(`It has to be at least ${v.min}.`);
      if (v.max !== undefined && n > v.max) return say(`It can be at most ${v.max}.`);
      return null;
    }
    case 'date':
      return /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(text) || !Number.isNaN(Date.parse(text)) ? null : say('It has to be a date.');
    case 'zip':
      return /^\d{5}(-\d{4})?$/.test(text) ? null : say('It has to be a ZIP code, such as 94103 or 94103-1234.');
    case 'phone':
      return /^\+?[\d\s().-]{7,20}$/.test(text) ? null : say('It has to be a phone number.');
    case 'ssn':
      return /^\d{3}-?\d{2}-?\d{4}$/.test(text) ? null : say('It has to be a Social Security number, such as 123-45-6789.');
    case 'pattern': {
      const re = v.pattern ? safeTagPattern(v.pattern) : null;
      if (re && text.length <= 256 && !re.test(text)) return say('It is not in the form asked for.');
      return null;
    }
    default:
      return null;
  }
}

/** Whether a field with this condition shows, given a way to read what other fields hold. */
export function tagConditionMet(when: TagCondition, read: (field: string) => string | boolean | undefined): boolean {
  const raw = read(when.field);
  const held = raw === true ? 'on' : raw === false || raw === undefined ? '' : String(raw).trim();
  const expected = when.value ?? '';
  const asNumbers = (): [number, number] => [Number(held.replace(/[,\s]/g, '')), Number(expected.replace(/[,\s]/g, ''))];
  let holds: boolean;
  switch (when.operator) {
    case 'filled': holds = held !== ''; break;
    case 'empty': holds = held === ''; break;
    case 'not': holds = held.toLowerCase() !== expected.toLowerCase(); break;
    case 'more': holds = held !== '' && asNumbers()[0] > asNumbers()[1]; break;
    case 'less': holds = held !== '' && asNumbers()[0] < asNumbers()[1]; break;
    default: holds = held.toLowerCase() === expected.toLowerCase();
  }
  return when.action === 'show' ? holds : !holds;
}

/** Writes a date as a tag asks: yyyy, yy, mmm, mm and dd stand for what they look like. */
export function formatTagDate(date: Date, format: string | undefined): string {
  if (typeof format !== 'string' || !format) return date.toISOString().slice(0, 10);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const month = date.getUTCMonth();
  return format.slice(0, 40).replace(/yyyy|yy|mmmm|mmm|mm|dd/gi, (part) => {
    switch (part.toLowerCase()) {
      case 'yyyy': return String(date.getUTCFullYear());
      case 'yy': return pad(date.getUTCFullYear() % 100);
      case 'mmmm': return new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(date);
      case 'mmm': return new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(date);
      case 'mm': return pad(month + 1);
      default: return pad(date.getUTCDate());
    }
  });
}

interface TagOptions {
  type: string;
  width?: number;
  height?: number;
  label?: string;
  required: boolean;
  optional: boolean;
  font?: TextTagField['font'];
  validate?: TagValidation;
  when?: TagCondition;
  dateFormat?: string;
  notes: string[];
}

/** The options after a tag's signer. Anything else in there is for a program other than this one. */
function readOptions(text: string): TagOptions {
  const out: TagOptions = { type: '', required: false, optional: false, notes: [] };
  for (const m of text.matchAll(new RegExp(`:\\s*([\\w-]+)(${ARGUMENTS})`, 'g'))) {
    const name = m[1].toLowerCase();
    const inner = m[2] ? m[2].slice(1, -1) : '';
    const args = readArguments(inner);
    const named = (key: string): string | undefined => args.named.get(key);
    const numberOf = (key: string): number | undefined => (named(key) !== undefined && Number.isFinite(Number(named(key))) ? Number(named(key)) : undefined);
    if (name === 'dimension') {
      const w = Number(named('width'));
      const h = Number(named('height'));
      if (w > 0) out.width = w;
      if (h > 0) out.height = h;
    } else if (name === 'label') out.label = (args.plain[0] ?? inner).trim();
    else if (name === 'font') out.font = { name: named('name'), size: named('size') ? Number(named('size')) : undefined, color: named('color') };
    else if (name === 'required') out.required = true;
    else if (name === 'optional') out.optional = true;
    else if (name === 'showif' || name === 'hideif' || name === 'condition') {
      const field = named('field') ?? named('fieldname') ?? args.plain[0];
      if (!field) {
        out.notes.push(`A condition names no field: ${m[0]}`);
        continue;
      }
      const value = named('value') ?? args.plain[1];
      const said = (named('operator') ?? named('when') ?? '').toLowerCase().replace(/[^a-z]/g, '');
      const operator = OPERATORS[said] ?? (value === undefined ? 'filled' : 'equals');
      const action = name === 'hideif' || (name === 'condition' && (named('action') ?? 'show').toLowerCase() === 'hide') ? 'hide' : 'show';
      out.when = { field, value, operator, action };
    } else if (name === 'validate' || VALIDATIONS.has(name)) {
      const raw = name === 'validate' ? (named('type') ?? args.plain[0] ?? 'text').toLowerCase() : name;
      const kind = raw === 'regex' ? 'pattern' : raw === 'currency' ? 'number' : raw;
      if (!['email', 'number', 'date', 'zip', 'phone', 'ssn', 'pattern', 'text'].includes(kind)) {
        out.notes.push(`Not a kind of check: ${raw}`);
        continue;
      }
      const pattern = named('pattern') ?? (kind === 'pattern' ? (name === 'validate' ? args.plain[1] : args.plain[0]) : undefined);
      if (kind === 'pattern' && (!pattern || !safeTagPattern(pattern))) {
        out.notes.push(`This pattern cannot be used, as it is too long, not valid, or could take too long to check: ${pattern ?? ''}`);
        continue;
      }
      out.validate = { kind: kind as TagValidation['kind'], pattern, min: numberOf('min'), max: numberOf('max'), maxLength: numberOf('maxlength') ?? numberOf('length'), message: named('message') };
    } else if (name === 'date' && (named('format') ?? named('date') ?? args.plain[0])) {
      out.dateFormat = named('format') ?? named('date') ?? args.plain[0];
      if (!out.type) out.type = name;
    } else if (!out.type) out.type = name;
  }
  return out;
}

export function findTextTags(doc: PdfDocument): TextTagField[] {
  const out: TextTagField[] = [];
  for (const hit of findText(doc, { regex: TAG })) {
    const m = new RegExp(TAG.source, 'i').exec(hit.text.replace(/\s+/g, ' '));
    const box = hit.rects[0];
    if (!m || !box) continue;
    const options = readOptions(m[4] ?? '');
    const kind = kindOf(m[2], options.type);
    const height = box.y1 - box.y0;
    // A tag is written in text, which is smaller than a signature needs to be.
    const tall = kind === 'signature' || kind === 'initials';
    const rect = { x0: box.x0, y0: box.y0, x1: Math.max(box.x1, box.x0 + (kind === 'checkbox' ? 14 : kind === 'initials' ? 48 : 96)), y1: box.y0 + Math.max(height, tall ? 24 : kind === 'checkbox' ? 14 : 16) };
    if (options.width) rect.x1 = rect.x0 + options.width;
    if (options.height) rect.y1 = rect.y0 + options.height;
    const label = options.label ?? (kind === 'text' || kind === 'checkbox' ? m[2].trim().replace(/_/g, ' ') : undefined);
    const tag: TextTagField = { signer: Number(m[3] || 1), kind, page: hit.pageIndex + 1, rect, label: label || undefined, required: options.optional ? false : m[1] === '*' || options.required || tall, font: options.font };
    if (m[2].trim()) tag.name = m[2].trim();
    if (options.validate) tag.validate = options.validate;
    if (options.when) tag.when = options.when;
    if (options.dateFormat) tag.dateFormat = options.dateFormat;
    if (options.notes.length) tag.notes = options.notes;
    out.push(tag);
  }
  return out;
}

/** Takes the tags out of the page, leaving nothing else changed, so that signers never see them. */
export function removeTextTags(doc: PdfDocument): number {
  const hits = findText(doc, { regex: TAG });
  if (hits.length) applyRedactions(doc, hits.map((h) => ({ pageIndex: h.pageIndex, rects: h.rects, fillColor: null })));
  return hits.length;
}
