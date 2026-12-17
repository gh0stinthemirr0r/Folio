/** Minimal namespace-aware XML reader/writer for XMP, XFDF, XDP and OOXML. No external entities are ever resolved. */

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return ENTITIES[e] ?? m;
  });
}

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = src.length;
  if (src.charCodeAt(0) === 0xfeff) i = 1;
  while (i < n) {
    if (src[i] !== '<') {
      const j = src.indexOf('<', i);
      const end = j < 0 ? n : j;
      const text = decodeEntities(src.slice(i, end));
      if (text.trim() || stack.length > 1) stack[stack.length - 1].children.push(text);
      i = end;
      continue;
    }
    if (src.startsWith('<?', i)) {
      const j = src.indexOf('?>', i);
      i = j < 0 ? n : j + 2;
    } else if (src.startsWith('<!--', i)) {
      const j = src.indexOf('-->', i);
      i = j < 0 ? n : j + 3;
    } else if (src.startsWith('<![CDATA[', i)) {
      const j = src.indexOf(']]>', i);
      stack[stack.length - 1].children.push(src.slice(i + 9, j < 0 ? n : j));
      i = j < 0 ? n : j + 3;
    } else if (src.startsWith('<!', i)) {
      // DOCTYPE: skipped, including any internal subset. Entities are never expanded.
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        if (src[j] === '[') depth++;
        else if (src[j] === ']') depth--;
        else if (src[j] === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[i + 1] === '/') {
      const j = src.indexOf('>', i);
      if (stack.length > 1) stack.pop();
      i = j < 0 ? n : j + 1;
    } else {
      let j = i + 1;
      while (j < n && !/[\s/>]/.test(src[j])) j++;
      const node: XmlNode = { name: src.slice(i + 1, j), attrs: {}, children: [] };
      for (;;) {
        while (j < n && /\s/.test(src[j])) j++;
        if (j >= n) break;
        if (src[j] === '>') {
          stack[stack.length - 1].children.push(node);
          stack.push(node);
          j++;
          break;
        }
        if (src[j] === '/' && src[j + 1] === '>') {
          stack[stack.length - 1].children.push(node);
          j += 2;
          break;
        }
        const k = j;
        while (j < n && !/[\s=/>]/.test(src[j])) j++;
        const key = src.slice(k, j);
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '=') {
          j++;
          while (j < n && /\s/.test(src[j])) j++;
          const q = src[j];
          if (q === '"' || q === "'") {
            const e = src.indexOf(q, j + 1);
            node.attrs[key] = decodeEntities(src.slice(j + 1, e < 0 ? n : e));
            j = e < 0 ? n : e + 1;
          } else {
            const e = j;
            while (j < n && !/[\s/>]/.test(src[j])) j++;
            node.attrs[key] = decodeEntities(src.slice(e, j));
          }
        } else if (key) {
          node.attrs[key] = '';
        } else j++;
      }
      i = j;
    }
  }
  const top = root.children.find((c): c is XmlNode => typeof c !== 'string');
  return top ?? root;
}

export function localName(name: string): string {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(i + 1) : name;
}

export function xmlChildren(n: XmlNode, local?: string): XmlNode[] {
  const out: XmlNode[] = [];
  for (const c of n.children) if (typeof c !== 'string' && (!local || localName(c.name) === local)) out.push(c);
  return out;
}

export function xmlChild(n: XmlNode, local: string): XmlNode | undefined {
  for (const c of n.children) if (typeof c !== 'string' && localName(c.name) === local) return c;
  return undefined;
}

export function xmlText(n: XmlNode | undefined): string {
  if (!n) return '';
  let s = '';
  for (const c of n.children) s += typeof c === 'string' ? c : xmlText(c);
  return s;
}

export function xmlDescend(n: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of n.children) {
    if (typeof c === 'string') continue;
    if (localName(c.name) === local) out.push(c);
    xmlDescend(c, local, out);
  }
  return out;
}

export function serializeXml(n: XmlNode, indent = ''): string {
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${escapeXml(v)}"`).join('');
  if (!n.children.length) return `${indent}<${n.name}${attrs}/>`;
  const onlyText = n.children.every((c) => typeof c === 'string');
  if (onlyText) return `${indent}<${n.name}${attrs}>${escapeXml(n.children.join(''))}</${n.name}>`;
  const kids = n.children.map((c) => (typeof c === 'string' ? escapeXml(c) : serializeXml(c, indent + ' '))).join('\n');
  return `${indent}<${n.name}${attrs}>\n${kids}\n${indent}</${n.name}>`;
}

export const el = (name: string, attrs: Record<string, string | number | undefined> = {}, ...children: Array<XmlNode | string>): XmlNode => {
  const a: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) a[k] = String(v);
  return { name, attrs: a, children };
};
