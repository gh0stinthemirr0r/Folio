// Rewriting a block of page text where it sits: paragraphs that flow, formatting for what is selected or for all of it,
// lists, spacing, and what happens when the text no longer fits. The page changes when the editor closes.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlignCenter, AlignJustify, AlignLeft, AlignRight, Bold, IndentDecrease, IndentIncrease, Italic, List, ListOrdered, Strikethrough, Subscript, Superscript, Underline } from 'lucide-react';
import { DocTab, Rect, runCommand, toast } from './store';

export interface EditSpan {
  from: number;
  to: number;
  fontName: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  color: [number, number, number];
  rise: number;
}

export interface EditBlock {
  id: string;
  rect: Rect;
  text: string;
  fontName: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  color: [number, number, number];
  lineHeight: number;
  align: 'left' | 'center' | 'right' | 'justify';
  angle: number;
  fontEmbedded: boolean;
  spans: EditSpan[];
  paragraphs: Array<{ text: string; spaceBefore: number; indent: number; firstIndent: number }>;
}

interface Look {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: string;
  size: number;
  script: 'super' | 'sub' | '';
  family: string;
}

const FONTS = ['Arial', 'Helvetica', 'Times New Roman', 'Georgia', 'Calibri', 'Cambria', 'Verdana', 'Courier New'];
const MARKER = /^(?:[•‣◦⁃∙▪■□●○–—*-]|\d{1,3}[.)]|[a-zA-Z]{1,6}[.)])[ \t]+/;

const cssColor = (c: [number, number, number]): string => `rgb(${c.map((v) => Math.round(v * 255)).join(', ')})`;
const familyFor = (name: string): string => {
  const plain = name.replace(/^[A-Z]{6}\+/, '').replace(/[-,](Bold|Italic|Oblique|Regular|BoldItalic|BoldOblique|Roman).*$/i, '').replace(/MT$|PS$/, '');
  const serif = /times|serif|georgia|garamond|cambria|minion|palatino/i.test(name) && !/sans/i.test(name);
  const mono = /courier|mono|consol/i.test(name);
  return `"${plain}", ${mono ? 'monospace' : serif ? 'serif' : 'sans-serif'}`;
};

/** Fills the editor with a block's text, each stretch as it looks on the page. */
function fill(root: HTMLElement, b: EditBlock, scale: number): void {
  root.textContent = '';
  let at = 0;
  for (const p of b.text.split('\n')) {
    const row = document.createElement('div');
    const end = at + p.length;
    let i = at;
    while (i < end) {
      const span = b.spans.find((s) => s.from <= i && i < s.to);
      const stop = Math.min(end, span?.to ?? end);
      const el = document.createElement('span');
      el.textContent = b.text.slice(i, stop);
      if (span) {
        el.style.fontFamily = familyFor(span.fontName);
        el.style.fontSize = `${span.fontSize * scale}px`;
        el.style.fontWeight = span.bold ? '700' : '400';
        el.style.fontStyle = span.italic ? 'italic' : 'normal';
        el.style.color = cssColor(span.color);
        if (span.rise) {
          el.style.verticalAlign = `${span.rise * scale}px`;
        }
      }
      row.append(el);
      i = stop;
    }
    if (!p) row.append(document.createElement('br'));
    root.append(row);
    at = end + 1;
  }
}

/** What is in the editor now: its text, and how each character looks. */
function readEditor(root: HTMLElement, scale: number): { text: string; looks: Look[] } {
  let text = '';
  const looks: Look[] = [];
  const lookOf = (node: Node): Look => {
    const el = node.parentElement ?? root;
    const style = getComputedStyle(el);
    let underline = false;
    let strike = false;
    let script: Look['script'] = '';
    for (let up: HTMLElement | null = el; up && up !== root; up = up.parentElement) {
      const line = up.style.textDecorationLine || up.style.textDecoration;
      if (up.tagName === 'U' || line.includes('underline')) underline = true;
      if (up.tagName === 'S' || up.tagName === 'STRIKE' || line.includes('line-through')) strike = true;
      if (up.tagName === 'SUP' || up.style.verticalAlign === 'super') script = 'super';
      if (up.tagName === 'SUB' || up.style.verticalAlign === 'sub') script = 'sub';
    }
    return {
      bold: Number(style.fontWeight) >= 600,
      italic: style.fontStyle === 'italic' || style.fontStyle === 'oblique',
      underline,
      strike,
      color: style.color,
      size: Math.round((parseFloat(style.fontSize) / scale) * 100) / 100,
      script,
      family: style.fontFamily,
    };
  };
  const breakLine = (): void => {
    text += '\n';
    looks.push(looks[looks.length - 1] ?? lookOf(root));
  };
  const walk = (node: Node, first: boolean): void => {
    node.childNodes.forEach((child, i) => {
      if (child.nodeType === Node.TEXT_NODE) {
        const value = (child.nodeValue ?? '').replace(/ /g, ' ');
        if (value) {
          const look = lookOf(child);
          text += value;
          for (let k = 0; k < value.length; k++) looks.push(look);
        }
      } else if (child.nodeName === 'BR') {
        if (child.nextSibling || node === root) breakLine();
      } else if (child.nodeName === 'DIV' || child.nodeName === 'P') {
        if (text && !text.endsWith('\n')) breakLine();
        else if (i > 0 && !child.textContent) breakLine();
        walk(child, false);
      } else {
        walk(child, false);
      }
    });
    void first;
  };
  walk(root, true);
  return { text, looks };
}

/** What differs between the look of the text when the editor opened and now, as stretches of the new text. */
function changedSpans(before: { text: string; looks: Look[] }, after: { text: string; looks: Look[] }): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let head = 0;
  while (head < before.text.length && head < after.text.length && before.text[head] === after.text[head]) head++;
  let tail = 0;
  while (tail < before.text.length - head && tail < after.text.length - head && before.text[before.text.length - 1 - tail] === after.text[after.text.length - 1 - tail]) tail++;
  const delta = before.text.length - after.text.length;
  const differences = (now: Look, was: Look): Record<string, unknown> | null => {
    const d: Record<string, unknown> = {};
    if (now.bold !== was.bold) d.bold = now.bold;
    if (now.italic !== was.italic) d.italic = now.italic;
    if (now.underline !== was.underline) d.underline = now.underline;
    if (now.strike !== was.strike) d.strike = now.strike;
    if (now.size !== was.size) d.fontSize = now.size;
    if (now.family !== was.family) d.fontFamily = now.family.split(',')[0].replace(/"/g, '').trim();
    if (now.script !== was.script) {
      if (now.script === 'super') d.superscript = true;
      else if (now.script === 'sub') d.subscript = true;
      else d[was.script === 'super' ? 'superscript' : 'subscript'] = false;
    }
    if (now.color !== was.color) {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(now.color);
      if (m) d.color = [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
    }
    return Object.keys(d).length ? d : null;
  };
  let open: { from: number; to: number; key: string; change: Record<string, unknown> } | null = null;
  const flush = (): void => {
    if (open) out.push({ from: open.from, to: open.to, ...open.change });
    open = null;
  };
  for (let i = 0; i < after.text.length; i++) {
    let was: Look | undefined;
    if (i < head) was = before.looks[i];
    else if (i >= after.text.length - tail) was = before.looks[i + delta];
    else was = i > 0 ? after.looks[i - 1] : before.looks[0];
    const change = was ? differences(after.looks[i], was) : null;
    if (!change) {
      flush();
      continue;
    }
    const key = JSON.stringify(change);
    const current = open as { from: number; to: number; key: string; change: Record<string, unknown> } | null;
    if (current && current.key === key && current.to === i) current.to = i + 1;
    else {
      flush();
      open = { from: i, to: i + 1, key, change };
    }
  }
  flush();
  return out;
}

export function TextBlockEditor({ page, block, next, box, scale, tab, onClose }: {
  page: number;
  block: EditBlock;
  /** The block after this one in reading order, for text to run on into. */
  next: EditBlock | undefined;
  box: { left: number; top: number; width: number; height: number };
  scale: number;
  tab: DocTab;
  onClose(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const opened = useRef<ReturnType<typeof readEditor> | null>(null);
  const range = useRef<Range | null>(null);
  const done = useRef(false);
  const [align, setAlign] = useState(block.align);
  const [lineHeight, setLineHeight] = useState(Math.round(block.lineHeight * 100) / 100);
  const [spacing, setSpacing] = useState(Math.round((block.paragraphs[1]?.spaceBefore ?? 0) * 100) / 100);
  const [indent, setIndent] = useState(Math.round((block.paragraphs[0]?.indent ?? 0) * 100) / 100);
  const [letterSpace, setLetterSpace] = useState(0);
  const [letterWidth, setLetterWidth] = useState(100);
  const [flow, setFlow] = useState(false);
  const [push, setPush] = useState(false);
  const [more, setMore] = useState(false);
  void tab;

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    fill(el, block, scale);
    opened.current = readEditor(el, scale);
    el.focus();
    const end = document.createRange();
    end.selectNodeContents(el);
    end.collapse(false);
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(end);
    range.current = end;
  }, [block.id]);

  useEffect(() => {
    const remember = (): void => {
      const sel = getSelection();
      if (sel?.rangeCount && root.current?.contains(sel.anchorNode)) range.current = sel.getRangeAt(0).cloneRange();
    };
    document.addEventListener('selectionchange', remember);
    return () => document.removeEventListener('selectionchange', remember);
  }, []);

  const commit = (): void => {
    if (done.current || !root.current || !opened.current) return;
    done.current = true;
    const now = readEditor(root.current, scale);
    const params: Record<string, unknown> = { page, block: block.id, text: now.text };
    const spans = changedSpans(opened.current, now);
    if (spans.length) params.spans = spans;
    if (align !== block.align) params.align = align;
    if (Math.abs(lineHeight - block.lineHeight) > 0.01) params.lineHeight = lineHeight;
    if (Math.abs(spacing - (block.paragraphs[1]?.spaceBefore ?? 0)) > 0.01) params.paragraphSpacing = spacing;
    if (Math.abs(indent - (block.paragraphs[0]?.indent ?? 0)) > 0.01) params.leftIndent = indent;
    if (letterSpace) params.characterSpacing = letterSpace;
    if (letterWidth !== 100) params.horizontalScale = letterWidth;
    if (flow && next) params.flowInto = [next.id];
    if (push) params.pushBelow = true;
    const changed = now.text !== opened.current.text || Object.keys(params).length > 3;
    onClose();
    if (!changed) return;
    void runCommand('edit.text', params, { quiet: true, label: 'Edit text', keepResult: true }).then((out) => {
      const r = out?.report as { overlaps?: number; overflow?: number; replacedFonts?: string[]; missing?: string[] } | undefined;
      if (r?.missing?.length) toast(`No font to hand can draw ${r.missing.slice(0, 8).join(' ')}, so these show as question marks. Install a font with them.`, 'error');
      if (r?.overflow) toast(`The text now runs ${Math.ceil(r.overflow)} points past the foot of the page.`, 'info');
      else if (r?.overlaps) toast('The text now runs into what is below it. Turn on "Move what is below" to make room.', 'info');
      if (r?.replacedFonts?.length) toast(`${r.replacedFonts.join(', ')} has only some letters in this file, so words it cannot draw use the closest font.`, 'info');
    });
  };

  const cancel = (): void => {
    done.current = true;
    onClose();
  };

  /** Brings back what was selected, or selects all of it when nothing was, so that formatting has something to act on. */
  const selected = (): void => {
    const el = root.current!;
    el.focus();
    const sel = getSelection()!;
    sel.removeAllRanges();
    const r = range.current;
    if (r && !r.collapsed) sel.addRange(r);
    else {
      const all = document.createRange();
      all.selectNodeContents(el);
      sel.addRange(all);
    }
  };
  const exec = (name: string, value?: string): void => {
    selected();
    document.execCommand('styleWithCSS', false, 'true');
    document.execCommand(name, false, value);
  };
  const setSize = (points: number): void => {
    if (!(points > 0)) return;
    selected();
    document.execCommand('styleWithCSS', false, 'false');
    document.execCommand('fontSize', false, '7');
    root.current!.querySelectorAll('font[size="7"]').forEach((f) => {
      const span = document.createElement('span');
      span.style.fontSize = `${points * scale}px`;
      span.append(...f.childNodes);
      f.replaceWith(span);
    });
  };
  const setList = (kind: 'bullet' | 'number'): void => {
    const el = root.current!;
    const rows = [...el.childNodes].filter((n) => n.textContent?.trim());
    const already = rows.length > 0 && rows.every((row) => (kind === 'bullet' ? /^[•‣◦⁃∙▪■□●○–—*-][ \t]/ : /^\d{1,3}[.)][ \t]/).test(row.textContent ?? ''));
    let n = 1;
    for (const row of rows) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const firstText = walker.nextNode();
      if (!firstText) continue;
      firstText.nodeValue = (firstText.nodeValue ?? '').replace(MARKER, '');
      if (!already) firstText.nodeValue = `${kind === 'bullet' ? '•' : `${n++}.`} ${firstText.nodeValue}`;
    }
  };

  const toolButton = (label: string, Icon: typeof Bold, onPress: () => void, pressed?: boolean) => (
    <button type="button" className="icon" aria-label={label} title={label} aria-pressed={pressed} onMouseDown={(e) => e.preventDefault()} onClick={onPress}>
      <Icon size={15} />
    </button>
  );

  const barTop = box.top > 80 ? box.top - 76 : box.top + Math.max(box.height, 28) + 12;
  return (
    <div
      className="text-editor"
      data-testid="text-editor"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (!to || !e.currentTarget.contains(to)) commit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          cancel();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          commit();
        }
      }}
    >
      <div className="text-bar" role="toolbar" aria-label="Text formatting" style={{ left: box.left, top: barTop }}>
        <div className="row">
          <select aria-label="Font" defaultValue="" onChange={(e) => e.target.value && exec('fontName', e.target.value)}>
            <option value="">{block.fontName.replace(/^[A-Z]{6}\+/, '')}</option>
            {FONTS.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
          <input aria-label="Size in points" type="number" min={1} max={400} step={0.5} defaultValue={block.fontSize} onChange={(e) => setSize(Number(e.target.value))} />
          <input aria-label="Text color" type="color" defaultValue={`#${block.color.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`} onChange={(e) => exec('foreColor', e.target.value)} />
          {toolButton('Bold', Bold, () => exec('bold'))}
          {toolButton('Italic', Italic, () => exec('italic'))}
          {toolButton('Underline', Underline, () => exec('underline'))}
          {toolButton('Strikethrough', Strikethrough, () => exec('strikeThrough'))}
          {toolButton('Superscript', Superscript, () => exec('superscript'))}
          {toolButton('Subscript', Subscript, () => exec('subscript'))}
          <span className="sep" />
          {toolButton('Align left', AlignLeft, () => setAlign('left'), align === 'left')}
          {toolButton('Center', AlignCenter, () => setAlign('center'), align === 'center')}
          {toolButton('Align right', AlignRight, () => setAlign('right'), align === 'right')}
          {toolButton('Justify', AlignJustify, () => setAlign('justify'), align === 'justify')}
          <span className="sep" />
          {toolButton('Bulleted list', List, () => setList('bullet'))}
          {toolButton('Numbered list', ListOrdered, () => setList('number'))}
          {toolButton('Less indent', IndentDecrease, () => setIndent((v) => Math.max(0, v - 18)))}
          {toolButton('More indent', IndentIncrease, () => setIndent((v) => v + 18))}
          <button type="button" aria-expanded={more} onMouseDown={(e) => e.preventDefault()} onClick={() => setMore((m) => !m)}>Spacing and flow</button>
        </div>
        {more && (
          <div className="row">
            <label>Line <input aria-label="Line spacing in points" type="number" min={1} step={0.5} value={lineHeight} onChange={(e) => setLineHeight(Number(e.target.value))} /></label>
            <label>Paragraph <input aria-label="Paragraph spacing in points" type="number" min={0} step={0.5} value={spacing} onChange={(e) => setSpacing(Number(e.target.value))} /></label>
            <label>Letters <input aria-label="Letter spacing in points" type="number" step={0.1} value={letterSpace} onChange={(e) => setLetterSpace(Number(e.target.value))} /></label>
            <label>Width % <input aria-label="Width of letters as a percentage" type="number" min={10} max={500} step={1} value={letterWidth} onChange={(e) => setLetterWidth(Number(e.target.value))} /></label>
            <label className="check"><input type="checkbox" checked={flow} disabled={!next} onChange={(e) => setFlow(e.target.checked)} /> Run on into next block</label>
            <label className="check"><input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} /> Move what is below</label>
          </div>
        )}
      </div>
      <div
        ref={root}
        className="inline-text edit rich"
        role="textbox"
        aria-multiline="true"
        aria-label="Text block"
        contentEditable
        suppressContentEditableWarning
        style={{
          left: box.left,
          top: box.top,
          width: box.width,
          minHeight: Math.max(box.height, 28) + 8,
          fontSize: block.fontSize * scale,
          lineHeight: `${lineHeight * scale}px`,
          textAlign: align,
          paddingLeft: Math.max(0, indent) * scale,
          letterSpacing: letterSpace ? letterSpace * scale : undefined,
        }}
      />
    </div>
  );
}
