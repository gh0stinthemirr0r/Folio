// Spell checking across page text, comments and form fields. Dictionaries are Hunspell files
// supplied by the host, so organizations can use their own.
import nspell from 'nspell';
import { PdfDocument, pagesOf, extractPageText, listAnnotations, listFields, Rect } from '@folio/core';

export interface SpellChecker {
  correct(word: string): boolean;
  suggest(word: string): string[];
  add(word: string): void;
  remove(word: string): void;
}

/** The character set an .aff file says it and its .dic are written in. Many dictionaries in the wild are not UTF-8. */
function dictionaryEncoding(aff: Uint8Array | string): string {
  const head = typeof aff === 'string' ? aff.slice(0, 4096) : new TextDecoder('latin1').decode(aff.subarray(0, 4096));
  return /^SET\s+(\S+)/m.exec(head)?.[1] ?? 'utf-8';
}

export function createSpellChecker(dictionaries: { aff: Uint8Array | string; dic: Uint8Array | string; personal?: string[] }): SpellChecker {
  let encoding = dictionaryEncoding(dictionaries.aff);
  try {
    new TextDecoder(encoding);
  } catch {
    encoding = 'utf-8';
  }
  const toBuffer = (v: Uint8Array | string): string => (typeof v === 'string' ? v : new TextDecoder(encoding).decode(v));
  const engine = nspell(toBuffer(dictionaries.aff), toBuffer(dictionaries.dic));
  for (const w of dictionaries.personal ?? []) engine.add(w);
  return {
    correct: (w) => engine.correct(w),
    suggest: (w) => engine.suggest(w),
    add: (w) => void engine.add(w),
    remove: (w) => void engine.remove(w),
  };
}

/** Several languages at once: a word is right if any of them has it, and suggestions come from each in turn. */
export function combineCheckers(list: SpellChecker[]): SpellChecker {
  if (list.length === 1) return list[0];
  return {
    correct: (w) => list.some((c) => c.correct(w)),
    suggest: (w) => {
      const each = list.map((c) => c.suggest(w));
      const out: string[] = [];
      for (let i = 0; i < Math.max(...each.map((x) => x.length)); i++) for (const x of each) if (x[i] !== undefined && !out.includes(x[i])) out.push(x[i]);
      return out;
    },
    add: (w) => list[0].add(w),
    remove: (w) => list.forEach((c) => c.remove(w)),
  };
}

export type DictionaryFiles = { aff: Uint8Array | string; dic: Uint8Array | string };

/** The names a dictionary for a language may be filed under: en-GB, then en_GB, then en. */
export function dictionaryNames(language: string): string[] {
  const dashed = language.trim().replace(/_/g, '-');
  // These become file names, and may have come from anyone.
  if (!/^[A-Za-z0-9-]{1,24}$/.test(dashed)) throw new Error(`"${language}" is not a language name. Use one such as de or pt-BR.`);
  return [...new Set([dashed, dashed.replace(/-/g, '_'), dashed.toLowerCase(), dashed.split('-')[0].toLowerCase()])];
}

/** Opens dictionaries as they are asked for and keeps them, since reading one takes a moment. */
export function dictionaryShelf(read: (name: string) => Promise<DictionaryFiles | null> | DictionaryFiles | null): (languages?: string[]) => Promise<SpellChecker> {
  const open = new Map<string, SpellChecker>();
  return async (languages) => {
    const wanted = languages?.length ? languages : ['en'];
    const list: SpellChecker[] = [];
    const missing: string[] = [];
    for (const language of wanted) {
      let found = open.get(language);
      if (!found) {
        for (const name of dictionaryNames(language)) {
          const files = await read(name);
          if (files) {
            found = createSpellChecker(files);
            open.set(language, found);
            break;
          }
        }
      }
      if (found) list.push(found);
      else missing.push(language);
    }
    if (missing.length) throw new Error(`There is no dictionary for ${missing.join(', ')}. Add Hunspell .aff and .dic files for it.`);
    return combineCheckers(list);
  };
}

export interface SpellIssue {
  word: string;
  suggestions: string[];
  where: 'page' | 'comment' | 'field';
  pageIndex: number;
  rect?: Rect;
  /** The comment id or field name, for those locations. */
  owner?: string;
}

export interface SpellOptions {
  pages?: number[];
  comments?: boolean;
  fields?: boolean;
  pageText?: boolean;
  /** Skip words in all capitals, which are usually acronyms. Default true. */
  ignoreUppercase?: boolean;
  /** Skip words holding digits. Default true. */
  ignoreWithDigits?: boolean;
  maxSuggestions?: number;
  /** Words to leave alone, such as names, whatever their case. */
  ignoreWords?: string[];
}

const WORD = /[\p{L}][\p{L}\p{M}'’-]*/gu;

function shouldCheck(word: string, o: SpellOptions): boolean {
  if (word.length < 2) return false;
  if (o.ignoreUppercase !== false && word === word.toUpperCase()) return false;
  return true;
}

export function tokenizeWords(text: string, o: SpellOptions = {}): string[] {
  const out: string[] = [];
  for (const token of text.split(/\s+/)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /\S+@\S+\.\S+/.test(token)) continue;
    if (o.ignoreWithDigits !== false && /\d/.test(token)) continue;
    for (const m of token.matchAll(WORD)) {
      const w = m[0].replace(/['’-]+$/, '');
      if (shouldCheck(w, o)) out.push(w);
    }
  }
  return out;
}

export function spellCheckText(checker: SpellChecker, text: string, o: SpellOptions = {}): string[] {
  const ignored = o.ignoreWords?.length ? new Set(o.ignoreWords.map((w) => w.toLowerCase())) : null;
  return tokenizeWords(text, o).filter((w) => !ignored?.has(w.toLowerCase()) && !checker.correct(w.replace(/’/g, "'")));
}

/** Finds misspellings in a document. Page-text issues carry a rectangle to highlight. */
export function spellCheckDocument(doc: PdfDocument, checker: SpellChecker, o: SpellOptions = {}): SpellIssue[] {
  const issues: SpellIssue[] = [];
  const limit = o.maxSuggestions ?? 5;
  const tree = pagesOf(doc);
  const memo = new Map<string, string[]>();
  const suggestions = (w: string): string[] => {
    let s = memo.get(w);
    if (!s) {
      s = checker.suggest(w).slice(0, limit);
      memo.set(w, s);
    }
    return s;
  };
  if (o.pageText !== false) {
    for (const p of o.pages ?? tree.list().map((_, i) => i)) {
      for (const line of extractPageText(doc, tree.page(p).dict, p).lines) {
        for (const word of line.words) {
          for (const w of spellCheckText(checker, word.text, o)) issues.push({ word: w, suggestions: suggestions(w), where: 'page', pageIndex: p, rect: word.rect });
        }
      }
    }
  }
  if (o.comments !== false) {
    for (const a of listAnnotations(doc)) {
      if (!a.contents) continue;
      for (const w of spellCheckText(checker, a.contents, o)) issues.push({ word: w, suggestions: suggestions(w), where: 'comment', pageIndex: a.pageIndex, owner: a.id, rect: a.rect });
    }
  }
  if (o.fields !== false) {
    for (const f of listFields(doc)) {
      if (f.type !== 'text' || typeof f.value !== 'string' || !f.value) continue;
      for (const w of spellCheckText(checker, f.value, o)) issues.push({ word: w, suggestions: suggestions(w), where: 'field', pageIndex: f.widgets[0]?.pageIndex ?? 0, owner: f.name, rect: f.widgets[0]?.rect });
    }
  }
  return issues;
}
