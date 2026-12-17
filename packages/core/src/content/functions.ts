import type { PdfDocument } from '../document';
import { EOF, Keyword, Lexer } from '../lexer';
import { PdfObject, isArr, isDict, isStream } from '../objects';

export type PdfFunction = (input: number[]) => number[];

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const interp = (x: number, a: number, b: number, c: number, d: number): number => (b === a ? c : c + ((x - a) * (d - c)) / (b - a));

const CALCULATOR_OPERATORS = new Set('abs add atan ceiling cos cvi cvr div exp floor idiv ln log mod mul neg round sin sqrt sub truncate and bitshift eq false ge gt le lt ne not or true xor if ifelse copy dup exch index pop roll'.split(' '));

/**
 * A function as a PostScript procedure, where that can be exact: a Type 4 function already is one, and a Type 2 is short. Returns
 * null for the kinds that hold tables, which the caller samples instead.
 */
export function functionToPostScript(doc: PdfDocument, obj: PdfObject | undefined): string | null {
  const res = doc.resolve(obj);
  const dict = isStream(res) ? res.dict : isDict(res) ? res : null;
  if (!dict) return null;
  const type = doc.numberOf(dict.get('FunctionType'));
  if (type === 4 && isStream(res)) {
    // This goes out as code, to whatever reads the PostScript. A file could hold anything here, so only the operators a Type 4
    // function may use get through, written out afresh, and anything else falls back to sampling it.
    const text = new TextDecoder('latin1').decode(doc.streamData(res)).replace(/%[^\r\n]*/g, ' ');
    const tokens = text.match(/[{}]|[^\s{}]+/g) ?? [];
    if (tokens[0] !== '{' || tokens[tokens.length - 1] !== '}' || !tokens.every((t) => t === '{' || t === '}' || CALCULATOR_OPERATORS.has(t) || /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t))) return null;
    let depth = 0;
    for (const t of tokens) {
      depth += t === '{' ? 1 : t === '}' ? -1 : 0;
      if (depth < 0) return null;
    }
    return depth === 0 ? tokens.join(' ') : null;
  }
  if (type === 2) {
    const nums = (k: string): number[] | undefined => doc.arrayOf(dict.get(k))?.map((x) => doc.numberOf(x, 0));
    const c0 = nums('C0') ?? [0];
    const c1 = nums('C1') ?? [1];
    const n = doc.numberOf(dict.get('N'), 1);
    const round = (v: number): string => String(Math.round(v * 1e6) / 1e6);
    const parts = c0.map((c, i) => {
      const line = `${round(c1[i] - c)} mul ${round(c)} add`;
      return i < c0.length - 1 ? `dup ${line} exch` : line;
    });
    return `{${n === 1 ? '' : `${round(n)} exp `}${parts.join(' ')}}`;
  }
  return null;
}

/** Evaluates PDF function types 0, 2, 3 and 4 (§7.10). Returns null for malformed functions. */
export function buildFunction(doc: PdfDocument, obj: PdfObject | undefined): PdfFunction | null {
  const res = doc.resolve(obj);
  if (isArr(res)) {
    const fns = res.map((f) => buildFunction(doc, f));
    if (fns.some((f) => !f)) return null;
    return (input) => fns.flatMap((f) => f!(input));
  }
  const dict = isStream(res) ? res.dict : isDict(res) ? res : null;
  if (!dict) return null;
  const nums = (k: string): number[] | undefined => doc.arrayOf(dict.get(k))?.map((x) => doc.numberOf(x, 0));
  const type = doc.numberOf(dict.get('FunctionType'));
  const domain = nums('Domain') ?? [0, 1];
  const range = nums('Range');
  const finish = (out: number[]): number[] => {
    if (!range) return out;
    return out.map((v, i) => (range[i * 2] !== undefined ? clamp(v, range[i * 2], range[i * 2 + 1]) : v));
  };
  switch (type) {
    case 2: {
      const c0 = nums('C0') ?? [0];
      const c1 = nums('C1') ?? [1];
      const n = doc.numberOf(dict.get('N'), 1);
      return ([x]) => {
        const t = clamp(x, domain[0], domain[1]);
        const p = n === 1 ? t : Math.pow(t, n);
        return finish(c0.map((c, i) => c + p * (c1[i] - c)));
      };
    }
    case 3: {
      const fns = (doc.arrayOf(dict.get('Functions')) ?? []).map((f) => buildFunction(doc, f));
      if (fns.some((f) => !f) || !fns.length) return null;
      const bounds = nums('Bounds') ?? [];
      const encode = nums('Encode') ?? [];
      return ([x]) => {
        const t = clamp(x, domain[0], domain[1]);
        let k = 0;
        while (k < bounds.length && t >= bounds[k]) k++;
        const lo = k === 0 ? domain[0] : bounds[k - 1];
        const hi = k === bounds.length ? domain[1] : bounds[k];
        const e0 = encode[k * 2] ?? 0;
        const e1 = encode[k * 2 + 1] ?? 1;
        return finish(fns[k]!([interp(t, lo, hi, e0, e1)]));
      };
    }
    case 0: {
      if (!isStream(res) || !range) return null;
      const size = nums('Size') ?? [];
      const bps = doc.numberOf(dict.get('BitsPerSample'), 8);
      const m = domain.length / 2;
      const nOut = range.length / 2;
      const encode = nums('Encode') ?? size.flatMap((s) => [0, s - 1]);
      const decode = nums('Decode') ?? range;
      const data = doc.streamData(res);
      const maxV = Math.pow(2, bps) - 1;
      const sample = (index: number): number => {
        const bit = index * bps;
        if (bps === 8) return data[index] ?? 0;
        if (bps === 16) return ((data[index * 2] ?? 0) << 8) | (data[index * 2 + 1] ?? 0);
        if (bps === 32) return (data[index * 4] ?? 0) * 16777216 + (((data[index * 4 + 1] ?? 0) << 16) | ((data[index * 4 + 2] ?? 0) << 8) | (data[index * 4 + 3] ?? 0));
        let v = 0;
        for (let i = 0; i < bps; i++) {
          const b = bit + i;
          v = (v << 1) | (((data[b >> 3] ?? 0) >> (7 - (b & 7))) & 1);
        }
        return v;
      };
      return (input) => {
        const e = input.slice(0, m).map((x, i) => {
          const t = clamp(x, domain[i * 2], domain[i * 2 + 1]);
          return clamp(interp(t, domain[i * 2], domain[i * 2 + 1], encode[i * 2], encode[i * 2 + 1]), 0, size[i] - 1);
        });
        // Multilinear interpolation over the surrounding grid points, along the inputs that fall between two.
        const out = new Array<number>(nOut).fill(0);
        const floors = new Array<number>(m);
        const fractions = new Array<number>(m);
        const active: number[] = [];
        let stride = 1;
        const strides = new Array<number>(m);
        let start = 0;
        for (let i = 0; i < m; i++) {
          const v = e[i] ?? 0;
          floors[i] = Math.floor(v);
          fractions[i] = v - floors[i];
          strides[i] = stride;
          start += floors[i] * stride;
          stride *= size[i];
          if (fractions[i] > 0 && floors[i] + 1 < size[i]) active.push(i);
        }
        // A function of very many inputs takes the nearest point along all but a few, which is more than any page needs.
        active.sort((p, q) => Math.abs(fractions[q] - 0.5) - Math.abs(fractions[p] - 0.5));
        const used = active.slice(-8);
        for (const i of active.slice(0, -8)) if (fractions[i] >= 0.5) start += strides[i];
        const corners = 1 << used.length;
        for (let c = 0; c < corners; c++) {
          let weight = 1;
          let idx = start;
          for (let k = 0; k < used.length; k++) {
            const i = used[k];
            if ((c >> k) & 1) {
              weight *= fractions[i];
              idx += strides[i];
            } else weight *= 1 - fractions[i];
          }
          if (weight === 0) continue;
          for (let j = 0; j < nOut; j++) out[j] += weight * sample(idx * nOut + j);
        }
        return finish(out.map((v, j) => interp(v, 0, maxV, decode[j * 2], decode[j * 2 + 1])));
      };
    }
    case 4: {
      if (!isStream(res)) return null;
      const prog = parsePostScriptCalculator(doc.streamData(res));
      if (!prog) return null;
      return (input) => {
        const st = input.map((x, i) => clamp(x, domain[i * 2] ?? -Infinity, domain[i * 2 + 1] ?? Infinity));
        try {
          execPs(prog, st, 0);
        } catch {
          return new Array((range?.length ?? 2) / 2).fill(0);
        }
        const nOut = (range?.length ?? st.length * 2) / 2;
        return finish(st.slice(-nOut));
      };
    }
  }
  return null;
}

type PsNode = number | string | PsNode[];

function parsePostScriptCalculator(data: Uint8Array): PsNode[] | null {
  const lex = new Lexer(data);
  lex.allowRefs = false;
  const parseBlock = (): PsNode[] => {
    const out: PsNode[] = [];
    for (;;) {
      const t = lex.nextToken();
      if (t === EOF) return out;
      if (typeof t === 'number') out.push(t);
      else if (typeof t === 'boolean') out.push(t ? 'true' : 'false');
      else if (t instanceof Keyword) {
        if (t.value === '{') out.push(parseBlock());
        else if (t.value === '}') return out;
        else out.push(t.value);
      }
    }
  };
  const top = parseBlock();
  const first = top[0];
  return Array.isArray(first) ? first : null;
}

function execPs(prog: PsNode[], st: number[], depth: number): void {
  if (depth > 32) throw new Error('PS recursion');
  const pop = (): number => {
    const v = st.pop();
    if (v === undefined) throw new Error('PS underflow');
    return v;
  };
  for (let i = 0; i < prog.length; i++) {
    const ins = prog[i];
    if (typeof ins === 'number') {
      st.push(ins);
      continue;
    }
    if (Array.isArray(ins)) {
      const next = prog[i + 1];
      if (next === 'if') {
        if (pop()) execPs(ins, st, depth + 1);
        i++;
      } else if (Array.isArray(next) && prog[i + 2] === 'ifelse') {
        execPs(pop() ? ins : next, st, depth + 1);
        i += 2;
      }
      continue;
    }
    switch (ins) {
      case 'abs': st.push(Math.abs(pop())); break;
      case 'add': st.push(pop() + pop()); break;
      case 'atan': { const b = pop(); const a = pop(); let d = (Math.atan2(a, b) * 180) / Math.PI; if (d < 0) d += 360; st.push(d); break; }
      case 'ceiling': st.push(Math.ceil(pop())); break;
      case 'cos': st.push(Math.cos((pop() * Math.PI) / 180)); break;
      case 'cvi': st.push(Math.trunc(pop())); break;
      case 'cvr': break;
      case 'div': { const b = pop(); st.push(pop() / b); break; }
      case 'exp': { const b = pop(); st.push(Math.pow(pop(), b)); break; }
      case 'floor': st.push(Math.floor(pop())); break;
      case 'idiv': { const b = pop(); st.push(Math.trunc(pop() / b)); break; }
      case 'ln': st.push(Math.log(pop())); break;
      case 'log': st.push(Math.log10(pop())); break;
      case 'mod': { const b = pop(); st.push(pop() % b); break; }
      case 'mul': st.push(pop() * pop()); break;
      case 'neg': st.push(-pop()); break;
      case 'round': st.push(Math.round(pop())); break;
      case 'sin': st.push(Math.sin((pop() * Math.PI) / 180)); break;
      case 'sqrt': st.push(Math.sqrt(pop())); break;
      case 'sub': { const b = pop(); st.push(pop() - b); break; }
      case 'truncate': st.push(Math.trunc(pop())); break;
      case 'and': st.push(pop() & pop()); break;
      case 'bitshift': { const s = pop(); const v = pop(); st.push(s >= 0 ? v << s : v >> -s); break; }
      case 'eq': st.push(pop() === pop() ? 1 : 0); break;
      case 'false': st.push(0); break;
      case 'ge': { const b = pop(); st.push(pop() >= b ? 1 : 0); break; }
      case 'gt': { const b = pop(); st.push(pop() > b ? 1 : 0); break; }
      case 'le': { const b = pop(); st.push(pop() <= b ? 1 : 0); break; }
      case 'lt': { const b = pop(); st.push(pop() < b ? 1 : 0); break; }
      case 'ne': st.push(pop() !== pop() ? 1 : 0); break;
      case 'not': st.push(pop() ? 0 : 1); break;
      case 'or': st.push(pop() | pop()); break;
      case 'true': st.push(1); break;
      case 'xor': st.push(pop() ^ pop()); break;
      case 'copy': { const n = pop(); st.push(...st.slice(st.length - n)); break; }
      case 'dup': { const v = pop(); st.push(v, v); break; }
      case 'exch': { const b = pop(); const a = pop(); st.push(b, a); break; }
      case 'index': { const n = pop(); st.push(st[st.length - 1 - n]); break; }
      case 'pop': pop(); break;
      case 'roll': {
        let j = pop();
        const n = pop();
        if (n > 0 && n <= st.length) {
          const part = st.splice(st.length - n, n);
          j = ((j % n) + n) % n;
          st.push(...part.slice(n - j), ...part.slice(0, n - j));
        }
        break;
      }
      default:
        break;
    }
  }
}

