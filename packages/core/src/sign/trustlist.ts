// Trusted lists as ETSI TS 119 612 sets them out, which is how the European Union publishes who may issue qualified
// signatures: one list of lists, pointing at a list from each country. Each is XML with an enveloped XML signature, so
// reading one safely takes canonicalization (W3C C14N 1.0 and Exclusive C14N) and a signature check, both done here.
import { localName, parseXml, xmlChild, xmlChildren, xmlDescend, xmlText, XmlNode } from '../xml';
import { OID, X509Certificate, parseCertificate, verifyWithKey, verifyRsaPss, ecdsaDerToRaw, ecdsaRawToDer } from './x509';

// ------------------------------------------------------------------ canonical XML

export interface CanonicalOptions {
  exclusive?: boolean;
  /** For exclusive canonicalization: prefixes treated as if they were used. */
  inclusivePrefixes?: string[];
  /** Left out, as an enveloped signature is. */
  leaveOut?: XmlNode;
  /** The elements above this one, outermost first, whose namespaces are in scope. */
  ancestors?: XmlNode[];
}

const escapeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escapeAttribute = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');

const prefixOf = (name: string): string => (name.includes(':') ? name.slice(0, name.indexOf(':')) : '');

/** Writes an element in canonical form. The same XML always comes out as the same bytes, whatever its original layout. */
export function canonicalXml(node: XmlNode, o: CanonicalOptions = {}): Uint8Array {
  const scope = new Map<string, string>();
  const inherited: Record<string, string> = {};
  for (const a of o.ancestors ?? []) {
    for (const [k, v] of Object.entries(a.attrs)) {
      if (k === 'xmlns') scope.set('', v);
      else if (k.startsWith('xmlns:')) scope.set(k.slice(6), v);
      // The xml: attributes of what is above carry down into inclusive canonicalization of a part.
      else if (k.startsWith('xml:')) inherited[k] = v;
    }
  }
  const parts: string[] = [];
  const write = (n: XmlNode, inScope: Map<string, string>, rendered: Map<string, string>, top: boolean): void => {
    if (n === o.leaveOut) return;
    const here = new Map(inScope);
    const attributes: Array<{ name: string; value: string }> = [];
    for (const [k, v] of Object.entries(n.attrs)) {
      if (k === 'xmlns') here.set('', v);
      else if (k.startsWith('xmlns:')) here.set(k.slice(6), v);
      else attributes.push({ name: k, value: v });
    }
    if (top && !o.exclusive) for (const [k, v] of Object.entries(inherited)) if (!(k in n.attrs)) attributes.push({ name: k, value: v });
    const declared: Array<[string, string]> = [];
    const consider = (prefix: string): void => {
      if (prefix === 'xml') return;
      const uri = here.get(prefix) ?? '';
      const before = rendered.get(prefix);
      // An empty default namespace only needs saying if one was in force above it.
      if (before === uri || (before === undefined && prefix === '' && uri === '')) return;
      declared.push([prefix, uri]);
    };
    if (o.exclusive) {
      const used = new Set<string>([prefixOf(n.name)]);
      for (const a of attributes) if (a.name.includes(':')) used.add(prefixOf(a.name));
      for (const p of o.inclusivePrefixes ?? []) if (here.has(p === '#default' ? '' : p)) used.add(p === '#default' ? '' : p);
      for (const p of used) consider(p);
    } else {
      for (const p of here.keys()) consider(p);
    }
    declared.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const shown = new Map(rendered);
    for (const [p, uri] of declared) shown.set(p, uri);
    const uriOf = (a: { name: string }): string => (a.name.includes(':') ? (prefixOf(a.name) === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : here.get(prefixOf(a.name)) ?? '') : '');
    const local = (a: { name: string }): string => (a.name.includes(':') ? a.name.slice(a.name.indexOf(':') + 1) : a.name);
    attributes.sort((a, b) => {
      const [ua, ub] = [uriOf(a), uriOf(b)];
      if (ua !== ub) return ua < ub ? -1 : 1;
      return local(a) < local(b) ? -1 : local(a) > local(b) ? 1 : 0;
    });
    parts.push(`<${n.name}`);
    for (const [p, uri] of declared) parts.push(p ? ` xmlns:${p}="${escapeAttribute(uri)}"` : ` xmlns="${escapeAttribute(uri)}"`);
    for (const a of attributes) parts.push(` ${a.name}="${escapeAttribute(a.value)}"`);
    parts.push('>');
    for (const c of n.children) {
      if (typeof c === 'string') parts.push(escapeText(c));
      else write(c, here, shown, false);
    }
    parts.push(`</${n.name}>`);
  };
  write(node, scope, new Map(), true);
  return new TextEncoder().encode(parts.join(''));
}

/** The elements from the top of a document down to, and leaving out, the one looked for. */
function pathTo(root: XmlNode, target: XmlNode, above: XmlNode[] = []): XmlNode[] | null {
  if (root === target) return above;
  for (const c of root.children) {
    if (typeof c === 'string') continue;
    const found = pathTo(c, target, [...above, root]);
    if (found) return found;
  }
  return null;
}

function findById(root: XmlNode, id: string): XmlNode | null {
  for (const key of ['Id', 'ID', 'id']) if (root.attrs[key] === id) return root;
  for (const c of root.children) {
    if (typeof c === 'string') continue;
    const found = findById(c, id);
    if (found) return found;
  }
  return null;
}

// ------------------------------------------------------------------ XML signatures

const HASHES: Record<string, 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512'> = {
  'http://www.w3.org/2000/09/xmldsig#sha1': 'SHA-1',
  'http://www.w3.org/2001/04/xmlenc#sha256': 'SHA-256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384': 'SHA-384',
  'http://www.w3.org/2001/04/xmlenc#sha512': 'SHA-512',
};

const SIGNATURES: Record<string, { oid: string; ecdsa?: boolean }> = {
  'http://www.w3.org/2000/09/xmldsig#rsa-sha1': { oid: OID.sha1WithRSA },
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': { oid: OID.sha256WithRSA },
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384': { oid: OID.sha384WithRSA },
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': { oid: OID.sha512WithRSA },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256': { oid: OID.ecdsaSha256, ecdsa: true },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384': { oid: OID.ecdsaSha384, ecdsa: true },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512': { oid: OID.ecdsaSha512, ecdsa: true },
};

/** RSASSA-PSS methods of RFC 6931, with their hash, whose salt is as long as the hash unless the method says. */
const PSS_METHODS: Record<string, { hash: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512'; salt: number }> = {
  'http://www.w3.org/2007/05/xmldsig-more#sha1-rsa-MGF1': { hash: 'SHA-1', salt: 20 },
  'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1': { hash: 'SHA-256', salt: 32 },
  'http://www.w3.org/2007/05/xmldsig-more#sha384-rsa-MGF1': { hash: 'SHA-384', salt: 48 },
  'http://www.w3.org/2007/05/xmldsig-more#sha512-rsa-MGF1': { hash: 'SHA-512', salt: 64 },
};

const C14N = new Set(['http://www.w3.org/TR/2001/REC-xml-c14n-20010315', 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315#WithComments', 'http://www.w3.org/2001/10/xml-exc-c14n#', 'http://www.w3.org/2001/10/xml-exc-c14n#WithComments']);
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

const fromBase64 = (text: string): Uint8Array => {
  const clean = text.replace(/\s+/g, '');
  const raw = atob(clean);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

const toBase64 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(s);
};

export const fingerprintOf = async (der: Uint8Array): Promise<string> => [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', der as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function canonicalOptionsFrom(transform: XmlNode | undefined): { exclusive: boolean; prefixes?: string[] } {
  const algorithm = transform?.attrs.Algorithm ?? '';
  const exclusive = algorithm.includes('exc-c14n');
  const list = transform ? xmlChildren(transform, 'InclusiveNamespaces')[0]?.attrs.PrefixList : undefined;
  return { exclusive, prefixes: list ? list.trim().split(/\s+/) : undefined };
}

export interface XmlSignatureCheck {
  /** There is a signature at all. */
  signed: boolean;
  /** The signature matches the document and the key inside it. */
  intact: boolean;
  /** The key that signed it is one of those expected. */
  signerExpected: boolean;
  signer?: X509Certificate;
  signerFingerprint?: string;
  /** Where the signer's certificate is published, for the EU's list of lists. */
  publishedIn?: string;
  problems: string[];
}

/** Checks the signature enveloped in an XML document, and whether a certificate it was expected to come from made it. */
export async function checkXmlSignature(source: string, expected: Uint8Array[] = []): Promise<XmlSignatureCheck> {
  const root = parseXml(source.replace(/\r\n?/g, '\n'));
  const out: XmlSignatureCheck = { signed: false, intact: false, signerExpected: false, problems: [] };
  const signature = xmlChildren(root, 'Signature')[0];
  if (!signature) {
    out.problems.push('The document is not signed.');
    return out;
  }
  out.signed = true;
  const info = xmlChild(signature, 'SignedInfo');
  const value = xmlChild(signature, 'SignatureValue');
  const certText = xmlDescend(signature, 'X509Certificate')[0];
  if (!info || !value || !certText) {
    out.problems.push('The signature is missing a part it needs.');
    return out;
  }
  const certificate = fromBase64(xmlText(certText));
  try {
    out.signer = parseCertificate(certificate);
    out.signerFingerprint = await fingerprintOf(certificate);
  } catch {
    out.problems.push('The certificate in the signature could not be read.');
    return out;
  }
  out.signerExpected = expected.some((c) => sameBytes(c, certificate));
  // What each part covers has to be there, whole, as it was signed.
  const references = xmlChildren(info, 'Reference');
  if (!references.some((r) => r.attrs.URI === '')) out.problems.push('The signature does not cover the whole document.');
  for (const reference of references) {
    const uri = reference.attrs.URI ?? '';
    const target = uri === '' ? root : uri.startsWith('#') ? findById(root, uri.slice(1)) : null;
    if (!target) {
      out.problems.push(`The signature covers something that is not here: ${uri}`);
      continue;
    }
    const hash = HASHES[xmlChild(reference, 'DigestMethod')?.attrs.Algorithm ?? ''];
    if (!hash) {
      out.problems.push('The signature uses a digest this does not know.');
      continue;
    }
    const transforms = xmlChildren(xmlChild(reference, 'Transforms') ?? { name: '', attrs: {}, children: [] }, 'Transform');
    const known = transforms.every((t) => t.attrs.Algorithm === ENVELOPED || C14N.has(t.attrs.Algorithm ?? ''));
    if (!known) {
      out.problems.push('The signature uses a step this does not know.');
      continue;
    }
    const c14n = canonicalOptionsFrom(transforms.find((t) => C14N.has(t.attrs.Algorithm ?? '')));
    const bytes = canonicalXml(target, { exclusive: c14n.exclusive, inclusivePrefixes: c14n.prefixes, leaveOut: transforms.some((t) => t.attrs.Algorithm === ENVELOPED) ? signature : undefined, ancestors: pathTo(root, target) ?? [] });
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest(hash, bytes as BufferSource));
    if (!sameBytes(digest, fromBase64(xmlText(xmlChild(reference, 'DigestValue'))))) out.problems.push(`What the signature covers has changed: ${uri || 'the document'}`);
  }
  const methodNode = xmlChild(info, 'SignatureMethod');
  const method = SIGNATURES[methodNode?.attrs.Algorithm ?? ''];
  const pss = PSS_METHODS[methodNode?.attrs.Algorithm ?? ''];
  const canon = xmlChild(info, 'CanonicalizationMethod');
  if ((!method && !pss) || !C14N.has(canon?.attrs.Algorithm ?? '')) {
    out.problems.push('The signature uses a method this does not know.');
    return out;
  }
  const c14n = canonicalOptionsFrom(canon);
  const signed = canonicalXml(info, { exclusive: c14n.exclusive, inclusivePrefixes: c14n.prefixes, ancestors: [...(pathTo(root, signature) ?? []), signature] });
  const raw = fromBase64(xmlText(value));
  let good: boolean;
  if (pss) {
    // A method may give its own salt length, in an RSAPSSParams element.
    const params = methodNode ? xmlChildren(methodNode).find((n) => /RSAPSSParams$/.test(n.name)) : undefined;
    const saltNode = params ? xmlChildren(params).find((n) => /SaltLength$/.test(n.name)) : undefined;
    const salt = saltNode ? Number(xmlText(saltNode)) : pss.salt;
    good = await verifyRsaPss(out.signer.spki, pss.hash, Number.isFinite(salt) ? salt : pss.salt, signed, raw);
  } else good = await verifyWithKey(out.signer.spki, out.signer.publicKeyAlg, out.signer.curve, method!.oid, undefined, signed, method!.ecdsa ? ecdsaRawToDer(raw) : raw);
  if (!good) out.problems.push('The signature does not match.');
  out.intact = out.problems.length === 0;
  return out;
}

// ------------------------------------------------------------------ the lists

export interface TrustedService {
  provider: string;
  name: string;
  /** The last part of its type, such as CA/QC or TSA/QTST. */
  type: string;
  /** The last part of its status, such as granted or withdrawn. */
  status: string;
  since?: string;
  certificates: Uint8Array[];
}

export interface TrustListPointer {
  location: string;
  territory?: string;
  mimeType?: string;
  /** The certificates its signature can be expected to come from. */
  certificates: Uint8Array[];
}

export interface TrustList {
  kind: 'list-of-lists' | 'trusted-list';
  territory?: string;
  operator?: string;
  sequence?: number;
  issued?: string;
  nextUpdate?: string;
  pointers: TrustListPointer[];
  services: TrustedService[];
}

const lastPart = (uri: string): string => {
  const marker = /\/(Svctype|Svcstatus)\//.exec(uri);
  return marker ? uri.slice(marker.index + marker[0].length) : uri.split('/').pop() ?? uri;
};

const certificatesIn = (n: XmlNode | undefined): Uint8Array[] => (n ? xmlDescend(n, 'X509Certificate').map((c) => fromBase64(xmlText(c))) : []);

const firstName = (n: XmlNode | undefined): string | undefined => {
  const names = n ? xmlChildren(n, 'Name') : [];
  const english = names.find((x) => x.attrs['xml:lang'] === 'en') ?? names[0];
  return english ? xmlText(english).trim() : undefined;
};

/** Reads what a trusted list says. Whether to believe it is a matter for checkXmlSignature. */
export function parseTrustList(source: string): TrustList {
  const root = parseXml(source);
  if (localName(root.name) !== 'TrustServiceStatusList') throw new Error('This is not a trusted list.');
  const scheme = xmlChild(root, 'SchemeInformation');
  const none: XmlNode = { name: '', attrs: {}, children: [] };
  const inScheme = (name: string): XmlNode | undefined => xmlChild(scheme ?? none, name);
  const type = xmlText(inScheme('TSLType'));
  const pointers: TrustListPointer[] = [];
  for (const p of xmlChildren(xmlChild(scheme ?? { name: '', attrs: {}, children: [] }, 'PointersToOtherTSL') ?? { name: '', attrs: {}, children: [] }, 'OtherTSLPointer')) {
    const others = xmlDescend(p, 'OtherInformation');
    const pick = (name: string): string | undefined => {
      for (const o of others) {
        const hit = xmlChildren(o).find((c) => localName(c.name) === name);
        if (hit) return xmlText(hit).trim();
      }
      return undefined;
    };
    pointers.push({ location: xmlText(xmlChild(p, 'TSLLocation')).trim(), territory: pick('SchemeTerritory'), mimeType: pick('MimeType'), certificates: certificatesIn(xmlChild(p, 'ServiceDigitalIdentities')) });
  }
  const services: TrustedService[] = [];
  // Only where the list's own shape puts them. An enveloped signature leaves itself out of what it covers, so anything tucked
  // inside the signature would otherwise be believed along with what was really signed.
  const providers = xmlChild(root, 'TrustServiceProviderList');
  for (const provider of providers ? xmlChildren(providers, 'TrustServiceProvider') : []) {
    const providerName = firstName(xmlChild(xmlChild(provider, 'TSPInformation') ?? provider, 'TSPName')) ?? '';
    for (const service of xmlDescend(provider, 'TSPService')) {
      const info = xmlChild(service, 'ServiceInformation');
      if (!info) continue;
      services.push({
        provider: providerName,
        name: firstName(xmlChild(info, 'ServiceName')) ?? '',
        type: lastPart(xmlText(xmlChild(info, 'ServiceTypeIdentifier')).trim()),
        status: lastPart(xmlText(xmlChild(info, 'ServiceStatus')).trim()),
        since: xmlText(xmlChild(info, 'StatusStartingTime')).trim() || undefined,
        certificates: certificatesIn(xmlChild(info, 'ServiceDigitalIdentity')),
      });
    }
  }
  const sequence = Number(xmlText(inScheme('TSLSequenceNumber')));
  return {
    kind: /EUlistofthelists|listofthelists/i.test(type) ? 'list-of-lists' : 'trusted-list',
    territory: xmlText(inScheme('SchemeTerritory')).trim() || undefined,
    operator: firstName(inScheme('SchemeOperatorName')),
    sequence: Number.isFinite(sequence) && sequence > 0 ? sequence : undefined,
    issued: xmlText(inScheme('ListIssueDateTime')).trim() || undefined,
    nextUpdate: xmlText(inScheme('NextUpdate')).trim() || undefined,
    pointers,
    services,
  };
}

export const DEFAULT_TRUST_TYPES = ['CA/QC', 'NationalRootCA-QC', 'TSA/QTST'];
export const DEFAULT_TRUST_STATUSES = ['granted', 'recognisedatnationallevel', 'undersupervision', 'accredited', 'supervisionincessation'];

/** The certificates of the services in a list that are of the kinds and standing asked for. */
export function trustAnchorsFromList(list: TrustList, o: { types?: string[]; statuses?: string[] } = {}): Uint8Array[] {
  const types = o.types ?? DEFAULT_TRUST_TYPES;
  const statuses = o.statuses ?? DEFAULT_TRUST_STATUSES;
  const seen = new Set<string>();
  const out: Uint8Array[] = [];
  for (const s of list.services) {
    if (!types.includes(s.type) || !statuses.includes(s.status)) continue;
    for (const c of s.certificates) {
      const key = toBase64(c);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

export interface TrustListSummary {
  kind: TrustList['kind'];
  territory?: string;
  operator?: string;
  sequence?: number;
  issued?: string;
  nextUpdate?: string;
  /** It is past the date by which a new one was due. */
  stale: boolean;
  signature: { signed: boolean; intact: boolean; signerExpected: boolean; signer?: string; signerFingerprint?: string; publishedIn?: string; problems: string[] };
  services: number;
  byType: Record<string, number>;
  pointers: Array<{ territory?: string; location: string; mimeType?: string; certificates: number }>;
}

/**
 * The certificates the European Commission names for signing the EU's list of trusted lists, by SHA-256 digest, as the
 * Official Journal publishes them for relying parties: OJ C, C/2026/1944, 15.4.2026, which replaced OJ C 276, 16.8.2019.
 * A list of lists signed by one of these is the EU's. Later changes come by a new publication or a pivot list.
 */
export const EU_LOTL_SIGNERS = {
  publication: 'OJ C, C/2026/1944, 15.4.2026',
  location: 'https://ec.europa.eu/tools/lotl/eu-lotl.xml',
  sha256: [
    'c0641c4f7d56c431b1c924742db7fce9c1eef7d7fd212113a2768486b3abcdc5',
    'e0a620fbb6747362bb933ac44169d676a553444716cf5f31605f12a22b8396b1',
    'df7e29360c34b2b8d6d5f40325c1d4d12c9922cecd33b7407674a74b2b3ca1e5',
    'b63d416744e7098bf9ec2caa596a93bc2468e37f8284ba65ecc061711bcbaa18',
    '236103f03a8031ae8f47f9059bf8de38564cdbfebedde4a597d50f8980aa653b',
    'd2064fdd70f6982dcc516b86d9d5c56aea939417c624b2e478c0b29de54f8474',
  ],
};

export async function summarizeTrustList(source: string, expected: Uint8Array[] = [], now = new Date()): Promise<{ list: TrustList; summary: TrustListSummary }> {
  const list = parseTrustList(source);
  const check = await checkXmlSignature(source, expected);
  // The EU's own list of lists is expected from a certificate the Official Journal names, whatever else was given.
  if (list.kind === 'list-of-lists' && list.territory === 'EU' && check.intact && check.signerFingerprint && EU_LOTL_SIGNERS.sha256.includes(check.signerFingerprint.toLowerCase())) {
    check.signerExpected = true;
    check.publishedIn = EU_LOTL_SIGNERS.publication;
  }
  const byType: Record<string, number> = {};
  for (const s of list.services) byType[s.type] = (byType[s.type] ?? 0) + 1;
  return {
    list,
    summary: {
      kind: list.kind,
      territory: list.territory,
      operator: list.operator,
      sequence: list.sequence,
      issued: list.issued,
      nextUpdate: list.nextUpdate,
      stale: !!list.nextUpdate && new Date(list.nextUpdate).getTime() < now.getTime(),
      signature: { signed: check.signed, intact: check.intact, signerExpected: check.signerExpected, signer: check.signer?.subjectDN, signerFingerprint: check.signerFingerprint, publishedIn: check.publishedIn, problems: check.problems },
      services: list.services.length,
      byType,
      pointers: list.pointers.map((p) => ({ territory: p.territory, location: p.location, mimeType: p.mimeType, certificates: p.certificates.length })),
    },
  };
}

// ------------------------------------------------------------------ writing one signature, for lists an organization makes itself

/** Signs a trusted list of an organization's own, in the same form, so that what checks the EU's checks these. */
export async function signXmlDocument(source: string, sign: (data: Uint8Array) => Promise<Uint8Array>, certificate: Uint8Array, algorithm: 'rsa-sha256' | 'ecdsa-sha256' | 'sha256-rsa-MGF1'): Promise<string> {
  const root = parseXml(source.replace(/\r\n?/g, '\n'));
  const digest = toBase64(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', canonicalXml(root, { exclusive: true }) as BufferSource)));
  // RSASSA-PSS has its own namespace of names, from RFC 6931.
  const method = algorithm === 'sha256-rsa-MGF1' ? 'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1' : `http://www.w3.org/2001/04/xmldsig-more#${algorithm}`;
  const signedInfo = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="${method}"></ds:SignatureMethod><ds:Reference URI=""><ds:Transforms><ds:Transform Algorithm="${ENVELOPED}"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const made = await sign(canonicalXml(parseXml(signedInfo), { exclusive: true }));
  // ECDSA comes back in DER, and XML signatures hold the plain pair of numbers.
  const value = toBase64(algorithm === 'ecdsa-sha256' && made[0] === 0x30 ? ecdsaDerToRaw(made, 256) : made);
  const signature = `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${value}</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${toBase64(certificate)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>`;
  const end = source.lastIndexOf('</');
  return `${source.slice(0, end)}${signature}${source.slice(end)}`;
}
