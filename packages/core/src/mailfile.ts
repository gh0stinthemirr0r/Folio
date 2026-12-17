// Mail messages as files: a .eml opens in nearly every mail program as a message ready to send, with no account or server needed here.

export interface MailAttachment {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface MailFile {
  from?: string;
  to: string[];
  subject: string;
  body: string;
  attachments: MailAttachment[];
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(data: Uint8Array): string {
  const out: string[] = [];
  let line = '';
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i];
    const b = data[i + 1];
    const c = data[i + 2];
    line += B64[a >> 2] + B64[((a & 3) << 4) | ((b ?? 0) >> 4)] + (i + 1 < data.length ? B64[((b & 15) << 2) | ((c ?? 0) >> 6)] : '=') + (i + 2 < data.length ? B64[c & 63] : '=');
    if (line.length >= 76) {
      out.push(line);
      line = '';
    }
  }
  if (line) out.push(line);
  return out.join('\r\n');
}

function unbase64(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let n = 0;
  let bits = 0;
  let count = 0;
  for (let i = 0; i < clean.length; i++) {
    bits = (bits << 6) | B64.indexOf(clean[i]);
    count += 6;
    if (count >= 8) {
      count -= 8;
      out[n++] = (bits >> count) & 255;
      bits &= (1 << count) - 1;
    }
  }
  return out.subarray(0, n);
}

/**
 * A header's text, in the form for anything beyond plain ASCII. Each coded piece stays under the 75 characters a mail program is
 * promised, and breaks between characters, never inside one. Line breaks are in the coded form too, so text cannot add a header.
 */
function headerText(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let piece: number[] = [];
  const encoder = new TextEncoder();
  const flush = (): void => {
    if (piece.length) words.push(`=?UTF-8?B?${base64(Uint8Array.from(piece)).replace(/\r\n/g, '')}?=`);
    piece = [];
  };
  for (const ch of s) {
    const bytes = encoder.encode(ch);
    if (piece.length + bytes.length > 39) flush();
    piece.push(...bytes);
  }
  flush();
  return words.join('\r\n ');
}

/** An address: only the name may be coded, since the part in brackets is what a mail program sends to. */
function addressText(s: string): string {
  const m = /^\s*(.*?)\s*<([^<>\r\n]+)>\s*$/.exec(s);
  if (!m) return headerText(s);
  const name = m[1].replace(/^"(.*)"$/, '$1').replace(/["\\]/g, '');
  if (!name) return `<${m[2]}>`;
  // eslint-disable-next-line no-control-regex
  return `${/^[\x20-\x7e]*$/.test(name) ? (/^[\w !#$%&'*+/=?^`{|}~-]*$/.test(name) ? name : `"${name}"`) : headerText(name)} <${m[2]}>`;
}

/** A file name as a parameter, in the form RFC 2231 gives for anything beyond plain ASCII. */
function fileNameParam(name: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(name)) return `filename="${name}"`;
  const coded = Array.from(new TextEncoder().encode(name), (b) => (/[A-Za-z0-9._~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  return `filename*=UTF-8''${coded}`;
}

function fromHeaderText(s: string): string {
  // White space between two coded pieces is not part of the text.
  return s.replace(/(\?=)\s+(?==\?[\w-]+\?[BbQq]\?)/g, '$1').replace(/=\?([\w-]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset: string, kind: string, body: string) => {
    let bytes: Uint8Array;
    if (kind.toUpperCase() === 'B') bytes = unbase64(body);
    else {
      const text = body.replace(/_/g, ' ');
      const list: number[] = [];
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '=' && i + 2 < text.length) {
          list.push(parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else list.push(text.charCodeAt(i));
      }
      bytes = Uint8Array.from(list);
    }
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder().decode(bytes);
    }
  });
}

/** Writes a message as a file. X-Unsent says to a mail program to open it to send, not as one received. */
export function buildEml(m: MailFile): Uint8Array {
  const boundary = `----=_Folio_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const head = [
    ...(m.from ? [`From: ${addressText(m.from)}`] : []),
    `To: ${m.to.map(addressText).join(',\r\n ')}`,
    `Subject: ${headerText(m.subject)}`,
    'MIME-Version: 1.0',
    'X-Unsent: 1',
    'Content-Type: multipart/mixed;',
    ` boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64(new TextEncoder().encode(m.body)),
  ];
  for (const a of m.attachments) {
    const name = a.name.replace(/["\r\n\\]/g, '_');
    head.push(`--${boundary}`, `Content-Type: ${a.mime}; name="${headerText(name).replace(/\r\n /g, ' ')}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; ${fileNameParam(name)}`, '', base64(a.data));
  }
  head.push(`--${boundary}--`, '');
  return new TextEncoder().encode(head.join('\r\n'));
}

interface Part {
  headers: Map<string, string>;
  body: string;
}

function parsePart(text: string): Part {
  const split = /\r?\n\r?\n/.exec(text);
  const headPart = split ? text.slice(0, split.index) : text;
  const body = split ? text.slice(split.index + split[0].length) : '';
  const headers = new Map<string, string>();
  for (const line of headPart.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { headers, body };
}

/** One parameter of a header, however it is written: plain, quoted, or by RFC 2231 in coded pieces. */
function paramOf(value: string, name: string): string | undefined {
  const pieces: Array<{ order: number; coded: boolean; text: string }> = [];
  const re = new RegExp(`(?:^|[;\\s])${name}(?:\\*(\\d+))?(\\*)?\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, 'gi');
  for (let m = re.exec(value); m; m = re.exec(value)) pieces.push({ order: m[1] ? Number(m[1]) : -1, coded: !!m[2], text: m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[4] });
  if (!pieces.length) return undefined;
  // The extended form is the better one, where a name is given both ways.
  const extended = pieces.filter((p) => p.coded || p.order >= 0);
  if (!extended.length) return pieces[0].text;
  extended.sort((a, b) => a.order - b.order);
  let charset = 'utf-8';
  const bytes: number[] = [];
  extended.forEach((p, i) => {
    let text = p.text;
    if (i === 0 && p.coded) {
      const at = /^([^']*)'[^']*'/.exec(text);
      if (at) {
        charset = at[1] || charset;
        text = text.slice(at[0].length);
      }
    }
    for (let k = 0; k < text.length; k++) {
      if (p.coded && text[k] === '%' && /^[0-9A-Fa-f]{2}$/.test(text.slice(k + 1, k + 3))) {
        bytes.push(parseInt(text.slice(k + 1, k + 3), 16));
        k += 2;
      } else bytes.push(text.charCodeAt(k) & 255);
    }
  });
  try {
    return new TextDecoder(charset).decode(Uint8Array.from(bytes));
  } catch {
    return new TextDecoder().decode(Uint8Array.from(bytes));
  }
}

function partBytes(p: Part): Uint8Array {
  const encoding = (p.headers.get('content-transfer-encoding') ?? '').toLowerCase();
  if (encoding === 'base64') return unbase64(p.body);
  if (encoding === 'quoted-printable') {
    const text = p.body.replace(/=\r?\n/g, '');
    const out: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '=' && /^[0-9A-Fa-f]{2}/.test(text.slice(i + 1, i + 3))) {
        out.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else out.push(text.charCodeAt(i));
    }
    return Uint8Array.from(out);
  }
  const out = new Uint8Array(p.body.length);
  for (let i = 0; i < p.body.length; i++) out[i] = p.body.charCodeAt(i);
  return out;
}

/** Reads a message file, from Folio or from any mail program. */
export function readEml(bytes: Uint8Array): MailFile {
  // Every byte kept as a character, since parts in other encodings are bytes until they are decoded.
  let source = '';
  for (let i = 0; i < bytes.length; i += 8192) source += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  const top = parsePart(source);
  const out: MailFile = { from: top.headers.has('from') ? fromHeaderText(top.headers.get('from')!) : undefined, to: (top.headers.get('to') ?? '').split(',').map((s) => fromHeaderText(s.trim())).filter(Boolean), subject: fromHeaderText(top.headers.get('subject') ?? ''), body: '', attachments: [] };
  const walk = (p: Part, depth: number): void => {
    const type = p.headers.get('content-type') ?? 'text/plain';
    const boundary = paramOf(type, 'boundary');
    if (/^multipart\//i.test(type) && boundary && depth < 8) {
      for (const piece of p.body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`))) {
        if (piece.trim()) walk(parsePart(piece), depth + 1);
      }
      return;
    }
    const disposition = p.headers.get('content-disposition') ?? '';
    const name = paramOf(disposition, 'filename') ?? paramOf(type, 'name');
    if (name) out.attachments.push({ name: fromHeaderText(name), mime: type.split(';')[0].trim(), data: partBytes(p) });
    else if (/^text\/plain/i.test(type) && !out.body) out.body = new TextDecoder(paramOf(type, 'charset') ?? 'utf-8').decode(partBytes(p));
  };
  walk(top, 0);
  return out;
}
