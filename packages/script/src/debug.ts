// The debugger. A script runs to its end in the same sandbox as ever, with its statements marked so
// that each records where it was and what its variables held. Stepping then moves through that record,
// so it can go backward as well as forward, and a stopped script cannot hold anything up. Marking is
// done by inserting text at places the parser found, so line numbers in errors stay the real ones.
import { parse } from 'acorn';

export interface DebugFrame {
  /** Name of the function, as written or as far as its surroundings say. */
  name: string;
  line: number;
}

export interface DebugStep {
  line: number;
  column: number;
  /** The call stack at this step, outermost first. */
  stack: DebugFrame[];
  /** Variables in scope, as text, nearest scope first. */
  variables: Record<string, string>;
  watches: Record<string, string>;
  /** How many lines the console had by this step. */
  consoleLines: number;
}

export interface DebugRun {
  ok: boolean;
  value?: unknown;
  error?: string;
  /** Set when the code does not parse, in which case nothing ran. */
  syntaxError?: { line: number; column: number; message: string };
  console: string[];
  alerts: string[];
  steps: DebugStep[];
  /** True when the record stopped at the limit, though the script went on. */
  truncated: boolean;
}

interface Node {
  type: string;
  start: number;
  end: number;
  loc: { start: { line: number; column: number } };
  [key: string]: unknown;
}

export interface Instrumented {
  code: string;
  steps: Array<{ line: number; column: number; names: string[] }>;
  functions: Array<{ name: string; line: number }>;
}

const MAX_NAMES = 24;

/** Declared names of a pattern, such as the a and b of `var [a, { b }] = x`. */
function patternNames(p: Node | null | undefined, out: string[]): void {
  if (!p) return;
  switch (p.type) {
    case 'Identifier':
      out.push(p.name as string);
      break;
    case 'ArrayPattern':
      for (const e of p.elements as Array<Node | null>) patternNames(e, out);
      break;
    case 'ObjectPattern':
      for (const q of p.properties as Node[]) patternNames(q.type === 'RestElement' ? q : (q.value as Node), out);
      break;
    case 'RestElement':
      patternNames(p.argument as Node, out);
      break;
    case 'AssignmentPattern':
      patternNames(p.left as Node, out);
      break;
    default:
      break;
  }
}

const isFunction = (n: Node): boolean => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const k of Object.keys(n)) {
    if (k === 'loc' || k === 'type') continue;
    const v = n[k];
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof (x as Node).type === 'string') out.push(x as Node);
    } else if (v && typeof (v as Node).type === 'string') out.push(v as Node);
  }
  return out;
}

/** `var` and functions reach the whole function they are in, past any block. */
function hoistedNames(root: Node, out: string[]): void {
  for (const c of children(root)) {
    if (c.type === 'FunctionDeclaration') {
      patternNames(c.id as Node, out);
      continue;
    }
    if (isFunction(c)) continue;
    if (c.type === 'VariableDeclaration' && c.kind === 'var') for (const d of c.declarations as Node[]) patternNames(d.id as Node, out);
    hoistedNames(c, out);
  }
}

function blockNames(block: Node, out: string[]): void {
  for (const s of (block.body as Node[]) ?? []) {
    if (s.type === 'VariableDeclaration' && s.kind !== 'var') for (const d of s.declarations as Node[]) patternNames(d.id as Node, out);
    if (s.type === 'ClassDeclaration') patternNames(s.id as Node, out);
  }
}

export function instrument(source: string): Instrumented {
  const ast = parse(source, { ecmaVersion: 'latest', locations: true, preserveParens: true, allowReturnOutsideFunction: true, sourceType: 'script' }) as unknown as Node;
  const inserts: Array<{ at: number; text: string; order: number }> = [];
  const steps: Instrumented['steps'] = [];
  const functions: Instrumented['functions'] = [];
  let order = 0;
  const put = (at: number, text: string): void => {
    inserts.push({ at, text, order: order++ });
  };
  const scopes: string[][] = [];
  const visible = (): string[] => {
    const seen = new Set<string>();
    for (let i = scopes.length - 1; i >= 0; i--) for (const n of scopes[i]) if (seen.size < MAX_NAMES) seen.add(n);
    return [...seen];
  };
  const mark = (s: Node): void => {
    const id = steps.length;
    steps.push({ line: s.loc.start.line, column: s.loc.start.column, names: visible() });
    put(s.start, `__dbg(${id},(__n)=>eval(__n));`);
  };
  const isDirective = (s: Node): boolean => s.type === 'ExpressionStatement' && typeof s.directive === 'string';

  const statementList = (list: Node[]): void => {
    for (const s of list) {
      if (s.type !== 'FunctionDeclaration' && s.type !== 'EmptyStatement' && s.type !== 'BlockStatement' && !isDirective(s)) mark(s);
      visit(s, null);
    }
  };
  /** A statement standing alone where a block could be, as after `if (x)`. */
  const single = (s: Node | null | undefined): void => {
    if (!s) return;
    if (s.type === 'BlockStatement') {
      visit(s, null);
      return;
    }
    put(s.start, '{');
    if (s.type !== 'EmptyStatement' && s.type !== 'FunctionDeclaration') mark(s);
    visit(s, null);
    put(s.end, '}');
  };
  const fn = (f: Node, name: string): void => {
    const id = functions.length;
    functions.push({ name, line: f.loc.start.line });
    const frame: string[] = [];
    for (const p of f.params as Node[]) patternNames(p, frame);
    const body = f.body as Node;
    if (f.id) patternNames(f.id as Node, frame);
    if (body.type === 'BlockStatement') {
      hoistedNames(body, frame);
      blockNames(body, frame);
      scopes.push(frame);
      const list = body.body as Node[];
      let first = body.start + 1;
      for (const s of list) {
        if (!isDirective(s)) break;
        first = s.end;
      }
      put(first, `__enter(${id});try{`);
      statementList(list);
      put(body.end - 1, '}finally{__leave();}');
      scopes.pop();
    } else {
      scopes.push(frame);
      put(body.start, `{__enter(${id});try{return `);
      visit(body, null);
      put(body.end, ';}finally{__leave();}}');
      scopes.pop();
    }
  };
  const nameFor = (n: Node, hint: string | null): string => {
    const id = n.id as Node | null | undefined;
    return (id?.name as string | undefined) ?? hint ?? '(anonymous)';
  };
  const keyName = (k: Node | undefined): string | null => (k?.type === 'Identifier' ? (k.name as string) : k?.type === 'Literal' ? String(k.value) : null);
  const visit = (n: Node, hint: string | null): void => {
    switch (n.type) {
      case 'Program':
      case 'BlockStatement': {
        const frame: string[] = [];
        blockNames(n, frame);
        scopes.push(frame);
        statementList(n.body as Node[]);
        scopes.pop();
        return;
      }
      case 'SwitchCase':
        if (n.test) visit(n.test as Node, null);
        statementList(n.consequent as Node[]);
        return;
      case 'IfStatement':
        visit(n.test as Node, null);
        single(n.consequent as Node);
        single(n.alternate as Node | null);
        return;
      case 'ForStatement': {
        const frame: string[] = [];
        const init = n.init as Node | null;
        if (init?.type === 'VariableDeclaration' && init.kind !== 'var') for (const d of init.declarations as Node[]) patternNames(d.id as Node, frame);
        scopes.push(frame);
        for (const k of ['init', 'test', 'update']) if (n[k]) visit(n[k] as Node, null);
        single(n.body as Node);
        scopes.pop();
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const frame: string[] = [];
        const left = n.left as Node;
        if (left.type === 'VariableDeclaration' && left.kind !== 'var') for (const d of left.declarations as Node[]) patternNames(d.id as Node, frame);
        scopes.push(frame);
        visit(left, null);
        visit(n.right as Node, null);
        single(n.body as Node);
        scopes.pop();
        return;
      }
      case 'WhileStatement':
        visit(n.test as Node, null);
        single(n.body as Node);
        return;
      case 'DoWhileStatement':
        single(n.body as Node);
        visit(n.test as Node, null);
        return;
      case 'WithStatement':
        visit(n.object as Node, null);
        single(n.body as Node);
        return;
      case 'LabeledStatement':
        visit(n.body as Node, null);
        return;
      case 'CatchClause': {
        const frame: string[] = [];
        patternNames(n.param as Node | null, frame);
        scopes.push(frame);
        visit(n.body as Node, null);
        scopes.pop();
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        fn(n, nameFor(n, hint));
        return;
      case 'VariableDeclarator':
        if (n.init) visit(n.init as Node, keyName(n.id as Node));
        return;
      case 'AssignmentExpression': {
        const left = n.left as Node;
        visit(left, null);
        visit(n.right as Node, left.type === 'MemberExpression' ? keyName(left.property as Node) : keyName(left));
        return;
      }
      case 'Property':
      case 'MethodDefinition':
        if (n.computed) visit(n.key as Node, null);
        if (n.value) visit(n.value as Node, keyName(n.key as Node));
        return;
      default:
        for (const c of children(n)) visit(c, null);
    }
  };
  const top: string[] = [];
  hoistedNames(ast, top);
  scopes.push(top);
  visit(ast, null);
  scopes.pop();

  // Stable by the order they were asked for, so that what opens at a place stays inside what closes at it.
  inserts.sort((a, b) => a.at - b.at || a.order - b.order);
  let out = '';
  let at = 0;
  for (const i of inserts) {
    out += source.slice(at, i.at) + i.text;
    at = i.at;
  }
  out += source.slice(at);
  return { code: out, steps, functions };
}

/** What runs in the sandbox before the marked code, with the tables it needs. */
export function debugRuntime(info: Instrumented, watches: string[], maxSteps: number): string {
  return `
var __trace = [], __stack = [], __truncated = false, __consoleCount = 0;
var __names = ${JSON.stringify(info.steps.map((s) => s.names))};
var __watches = ${JSON.stringify(watches)};
(function () {
  var c = console;
  ['println', 'log'].forEach(function (k) {
    var f = c[k];
    c[k] = function () { __consoleCount++; return f.apply(c, arguments); };
  });
})();
function __preview(v, d) {
  d = d || 0;
  var t = typeof v;
  if (v === null) return 'null';
  if (t === 'undefined') return 'undefined';
  if (t === 'string') return JSON.stringify(v.length > 160 ? v.slice(0, 160) + '...' : v);
  if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
  if (t === 'function') return 'function ' + (v.name || '');
  if (t === 'symbol') return v.toString();
  if (v instanceof Error) return String(v);
  if (d >= 2) return Array.isArray(v) ? '[...]' : '{...}';
  try {
    if (Array.isArray(v)) {
      var a = [];
      for (var i = 0; i < v.length && i < 12; i++) a.push(__preview(v[i], d + 1));
      return '[' + a.join(', ') + (v.length > 12 ? ', ... ' + v.length + ' in all' : '') + ']';
    }
    var keys = Object.keys(v), o = [];
    for (var j = 0; j < keys.length && j < 12; j++) o.push(keys[j] + ': ' + __preview(v[keys[j]], d + 1));
    return '{' + o.join(', ') + (keys.length > 12 ? ', ...' : '') + '}';
  } catch (e) {
    return '{...}';
  }
}
function __dbg(i, peek) {
  if (__trace.length >= ${maxSteps}) { __truncated = true; return; }
  var vars = {}, names = __names[i];
  for (var k = 0; k < names.length; k++) {
    try { vars[names[k]] = __preview(peek(names[k])); } catch (e) { /* Not reachable yet here. */ }
  }
  var w = {};
  for (var m = 0; m < __watches.length; m++) {
    try { w[__watches[m]] = __preview(peek(__watches[m])); } catch (e) { w[__watches[m]] = String(e); }
  }
  __trace.push([i, __stack.slice(), vars, w, __consoleCount]);
}
function __enter(id) { __stack.push(id); }
function __leave() { __stack.pop(); }
`;
}

export function readTrace(raw: { t: Array<[number, number[], Record<string, string>, Record<string, string>, number]> }, info: Instrumented): DebugStep[] {
  return raw.t.map(([i, stack, variables, watches, consoleLines]) => ({
    line: info.steps[i].line,
    column: info.steps[i].column,
    stack: stack.map((f) => info.functions[f]),
    variables,
    watches,
    consoleLines,
  }));
}
