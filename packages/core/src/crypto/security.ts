import { N, PdfDict, PdfError, PdfObject, PdfString, concatBytes, isDict, isName, latin1Bytes } from '../objects';
import { aesCbcDecrypt, aesCbcEncrypt, aesCbcNoPad, aesEcbNoPad, md5, randomBytes, rc4, sha256, sha384, sha512 } from './primitives';

/** ISO 32000-2 §7.6: Standard security handler, revisions 2, 3, 4 and 6 (plus the Adobe R5 extension). */

const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68,
  0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

export type CipherKind = 'none' | 'rc4' | 'aes128' | 'aes256';

export interface Permissions {
  print: boolean;
  printHighRes: boolean;
  modify: boolean;
  copy: boolean;
  annotate: boolean;
  fillForms: boolean;
  extractForAccessibility: boolean;
  assemble: boolean;
}

export const ALL_PERMISSIONS: Permissions = {
  print: true,
  printHighRes: true,
  modify: true,
  copy: true,
  annotate: true,
  fillForms: true,
  extractForAccessibility: true,
  assemble: true,
};

export function permissionsToFlags(p: Permissions): number {
  let f = 0xfffff0c0 | 0;
  if (p.print) f |= 1 << 2;
  if (p.modify) f |= 1 << 3;
  if (p.copy) f |= 1 << 4;
  if (p.annotate) f |= 1 << 5;
  if (p.fillForms) f |= 1 << 8;
  if (p.extractForAccessibility) f |= 1 << 9;
  if (p.assemble) f |= 1 << 10;
  if (p.printHighRes) f |= 1 << 11;
  return f;
}

export function flagsToPermissions(f: number): Permissions {
  return {
    print: !!(f & (1 << 2)),
    modify: !!(f & (1 << 3)),
    copy: !!(f & (1 << 4)),
    annotate: !!(f & (1 << 5)),
    fillForms: !!(f & (1 << 8)),
    extractForAccessibility: !!(f & (1 << 9)),
    assemble: !!(f & (1 << 10)),
    printHighRes: !!(f & (1 << 11)),
  };
}

function padPassword(pw: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  const n = Math.min(32, pw.length);
  out.set(pw.subarray(0, n));
  out.set(PAD.subarray(0, 32 - n), n);
  return out;
}

function encodePassword(pw: string, revision: number): Uint8Array {
  if (revision >= 5) {
    // SASLprep is approximated by NFKC, which covers what real-world passwords contain.
    return new TextEncoder().encode(pw.normalize('NFKC')).subarray(0, 127);
  }
  const out = new Uint8Array(Math.min(pw.length, 32));
  for (let i = 0; i < out.length; i++) out[i] = pw.charCodeAt(i) & 0xff;
  return out;
}

/** Algorithm 2.B of ISO 32000-2: the hardened hash for revision 6. */
function hashR6(password: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array {
  let k = sha256(concatBytes([password, salt, udata]));
  let round = 0;
  for (;;) {
    const unit = concatBytes([password, k, udata]);
    const k1 = new Uint8Array(unit.length * 64);
    for (let i = 0; i < 64; i++) k1.set(unit, i * unit.length);
    const e = aesCbcNoPad(k.subarray(0, 16), k.subarray(16, 32), k1, true);
    let mod = 0;
    for (let i = 0; i < 16; i++) mod += e[i];
    mod %= 3;
    k = mod === 0 ? sha256(e) : mod === 1 ? sha384(e) : sha512(e);
    round++;
    if (round >= 64 && e[e.length - 1] <= round - 32) break;
  }
  return k.subarray(0, 32);
}

function hashForRevision(rev: number, password: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array {
  return rev >= 6 ? hashR6(password, salt, udata) : sha256(concatBytes([password, salt, udata]));
}

function computeKeyR2toR4(
  password: Uint8Array,
  O: Uint8Array,
  P: number,
  id0: Uint8Array,
  rev: number,
  keyBytes: number,
  encryptMetadata: boolean,
): Uint8Array {
  const parts: Uint8Array[] = [padPassword(password), O.subarray(0, 32)];
  const p = new Uint8Array(4);
  p[0] = P & 0xff;
  p[1] = (P >> 8) & 0xff;
  p[2] = (P >> 16) & 0xff;
  p[3] = (P >> 24) & 0xff;
  parts.push(p, id0);
  if (rev >= 4 && !encryptMetadata) parts.push(Uint8Array.from([0xff, 0xff, 0xff, 0xff]));
  let h = md5(concatBytes(parts));
  if (rev >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, keyBytes));
  return h.subarray(0, rev === 2 ? 5 : keyBytes);
}

function computeUR2toR4(key: Uint8Array, id0: Uint8Array, rev: number): Uint8Array {
  if (rev === 2) return rc4(key, PAD);
  let x = rc4(key, md5(concatBytes([PAD, id0])));
  for (let i = 1; i <= 19; i++) {
    const k2 = key.map((b) => b ^ i);
    x = rc4(k2, x);
  }
  const out = new Uint8Array(32);
  out.set(x);
  return out;
}

function ownerKeyR2toR4(ownerPw: Uint8Array, rev: number, keyBytes: number): Uint8Array {
  let h = md5(padPassword(ownerPw));
  if (rev >= 3) for (let i = 0; i < 50; i++) h = md5(h);
  return h.subarray(0, rev === 2 ? 5 : keyBytes);
}

function computeOR2toR4(ownerPw: Uint8Array, userPw: Uint8Array, rev: number, keyBytes: number): Uint8Array {
  const key = ownerKeyR2toR4(ownerPw, rev, keyBytes);
  let x = rc4(key, padPassword(userPw));
  if (rev >= 3) {
    for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x);
  }
  return x;
}

function equalPrefix(a: Uint8Array, b: Uint8Array, n: number): boolean {
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface EncryptionSpec {
  userPassword: string;
  ownerPassword: string;
  cipher: 'rc4-40' | 'rc4-128' | 'aes-128' | 'aes-256';
  permissions?: Partial<Permissions>;
  encryptMetadata?: boolean;
  /** Encrypt only embedded files, leaving the document openable (AES only). */
  attachmentsOnly?: boolean;
  /** A Folio server that holds the password, and the document's number there. Written unencrypted, beside the encryption. */
  rights?: { server: string; id: string };
}

/** Custom key sources let non-standard handlers (public-key encryption) reuse the object cipher logic. */
export class SecurityHandler {
  revision = 4;
  version = 4;
  keyBytes = 16;
  fileKey: Uint8Array = new Uint8Array(0);
  O: Uint8Array = new Uint8Array(0);
  U: Uint8Array = new Uint8Array(0);
  OE: Uint8Array = new Uint8Array(0);
  UE: Uint8Array = new Uint8Array(0);
  Perms: Uint8Array = new Uint8Array(0);
  P = -1;
  encryptMetadata = true;
  stmCipher: CipherKind = 'rc4';
  strCipher: CipherKind = 'rc4';
  eefCipher: CipherKind | null = null;
  id0: Uint8Array = new Uint8Array(0);
  encryptDictObjNum: number | null = null;
  authenticatedAs: 'user' | 'owner' | 'none' = 'none';
  filterName = 'Standard';
  subFilter: string | null = null;
  namedCiphers = new Map<string, CipherKind>();
  /** The original dictionary for handlers we must round-trip byte-for-byte (public key). */
  rawDict: PdfDict | null = null;
  /** Where the password is held, for a document protected through a Folio server. */
  rights: { server: string; id: string } | null = null;

  static fromDict(d: PdfDict, id0: Uint8Array, resolve: (o: PdfObject | undefined) => PdfObject | undefined): SecurityHandler {
    const h = new SecurityHandler();
    h.id0 = id0;
    h.rawDict = d;
    const filter = resolve(d.get('Filter'));
    h.filterName = isName(filter) ? filter.name : 'Standard';
    const sub = resolve(d.get('SubFilter'));
    h.subFilter = isName(sub) ? sub.name : null;
    h.version = (resolve(d.get('V')) as number) ?? 0;
    h.revision = (resolve(d.get('R')) as number) ?? 2;
    const lengthBits = (resolve(d.get('Length')) as number) ?? 40;
    h.keyBytes = h.version === 1 ? 5 : Math.max(5, Math.min(32, Math.round((lengthBits >= 40 ? lengthBits : lengthBits * 8) / 8)));
    const str = (k: string): Uint8Array => {
      const v = resolve(d.get(k));
      return v instanceof PdfString ? v.bytes : new Uint8Array(0);
    };
    h.O = str('O');
    h.U = str('U');
    h.OE = str('OE');
    h.UE = str('UE');
    h.Perms = str('Perms');
    h.P = (resolve(d.get('P')) as number) ?? -1;
    const rights = resolve(d.get('FolioRights'));
    if (isDict(rights)) {
      const text = (k: string): string => {
        const v = resolve(rights.get(k));
        return v instanceof PdfString ? v.toText() : '';
      };
      if (text('Server') && text('Id')) h.rights = { server: text('Server'), id: text('Id') };
    }
    const em = resolve(d.get('EncryptMetadata'));
    h.encryptMetadata = em !== false;
    if (h.version >= 4) {
      const cf = resolve(d.get('CF'));
      const cfDict = resolve(d.get('CF'));
      if (isDict(cfDict)) {
        for (const k of cfDict.keys()) {
          const entry = resolve(cfDict.get(k));
          const m = isDict(entry) ? resolve(entry.get('CFM')) : undefined;
          h.namedCiphers.set(k, isName(m, 'V2') ? 'rc4' : isName(m, 'AESV2') ? 'aes128' : isName(m, 'AESV3') ? 'aes256' : 'none');
        }
      }
      const methodOf = (name: PdfObject | undefined): CipherKind => {
        if (!isName(name) || name.name === 'Identity') return 'none';
        const entry = isDict(cf) ? resolve(cf.get(name.name)) : undefined;
        const m = isDict(entry) ? resolve(entry.get('CFM')) : undefined;
        if (isName(m, 'V2')) {
          const len = isDict(entry) ? (resolve(entry.get('Length')) as number) : undefined;
          if (len) h.keyBytes = len >= 40 ? len >> 3 : len;
          return 'rc4';
        }
        if (isName(m, 'AESV2')) {
          h.keyBytes = 16;
          return 'aes128';
        }
        if (isName(m, 'AESV3')) {
          h.keyBytes = 32;
          return 'aes256';
        }
        return 'none';
      };
      h.stmCipher = methodOf(resolve(d.get('StmF')));
      h.strCipher = methodOf(resolve(d.get('StrF')));
      const eff = resolve(d.get('EFF'));
      h.eefCipher = eff ? methodOf(eff) : null;
    } else {
      h.stmCipher = 'rc4';
      h.strCipher = 'rc4';
    }
    if (h.filterName !== 'Standard') {
      // Public-key handlers supply the key separately through setFileKey().
      h.keyBytes = h.version >= 5 ? 32 : h.keyBytes;
    }
    return h;
  }

  /** Returns true when the password opens the document. Tries user then owner rights. */
  authenticate(password: string): boolean {
    if (this.filterName !== 'Standard') {
      return this.fileKey.length > 0;
    }
    return this.revision >= 5 ? this.authenticateR5(password) : this.authenticateLegacy(password);
  }

  private authenticateLegacy(password: string): boolean {
    const pw = encodePassword(password, this.revision);
    const tryUser = (cand: Uint8Array): Uint8Array | null => {
      const key = computeKeyR2toR4(cand, this.O, this.P, this.id0, this.revision, this.keyBytes, this.encryptMetadata);
      const u = computeUR2toR4(key, this.id0, this.revision);
      return equalPrefix(u, this.U, this.revision === 2 ? 32 : 16) ? key : null;
    };
    let key = tryUser(pw);
    if (key) {
      this.fileKey = key;
      this.authenticatedAs = 'user';
      // The empty user password still may equal the owner password; try owner rights next.
    }
    const okey = ownerKeyR2toR4(pw, this.revision, this.keyBytes);
    let x = this.O.subarray(0, 32);
    if (this.revision === 2) x = rc4(okey, x);
    else for (let i = 19; i >= 0; i--) x = rc4(okey.map((b) => b ^ i), x);
    key = tryUser(x);
    if (key) {
      this.fileKey = key;
      this.authenticatedAs = 'owner';
    }
    return this.authenticatedAs !== 'none';
  }

  private authenticateR5(password: string): boolean {
    const pw = encodePassword(password, this.revision);
    const u = this.U;
    const o = this.O;
    const uHash = u.subarray(0, 32);
    const uVal = u.subarray(32, 40);
    const uKeySalt = u.subarray(40, 48);
    const oHash = o.subarray(0, 32);
    const oVal = o.subarray(32, 40);
    const oKeySalt = o.subarray(40, 48);
    const uFull = u.subarray(0, 48);
    const iv0 = new Uint8Array(16);
    if (equalPrefix(hashForRevision(this.revision, pw, oVal, uFull), oHash, 32)) {
      const ik = hashForRevision(this.revision, pw, oKeySalt, uFull);
      this.fileKey = aesCbcNoPad(ik, iv0, this.OE.subarray(0, 32), false);
      this.authenticatedAs = 'owner';
      return true;
    }
    const empty = new Uint8Array(0);
    if (equalPrefix(hashForRevision(this.revision, pw, uVal, empty), uHash, 32)) {
      const ik = hashForRevision(this.revision, pw, uKeySalt, empty);
      this.fileKey = aesCbcNoPad(ik, iv0, this.UE.subarray(0, 32), false);
      this.authenticatedAs = 'user';
      return true;
    }
    return false;
  }

  /** Per-object key derivation for pre-AES-256 ciphers (Algorithm 1). */
  private objectKey(num: number, gen: number, aes: boolean): Uint8Array {
    const extra = aes ? 9 : 5;
    const buf = new Uint8Array(this.fileKey.length + extra);
    buf.set(this.fileKey);
    let p = this.fileKey.length;
    buf[p++] = num & 0xff;
    buf[p++] = (num >> 8) & 0xff;
    buf[p++] = (num >> 16) & 0xff;
    buf[p++] = gen & 0xff;
    buf[p++] = (gen >> 8) & 0xff;
    if (aes) {
      buf[p++] = 0x73; // s
      buf[p++] = 0x41; // A
      buf[p++] = 0x6c; // l
      buf[p++] = 0x54; // T
    }
    return md5(buf).subarray(0, Math.min(this.fileKey.length + 5, 16));
  }

  private apply(kind: CipherKind, data: Uint8Array, num: number, gen: number, encrypt: boolean): Uint8Array {
    switch (kind) {
      case 'none':
        return data;
      case 'rc4':
        return rc4(this.objectKey(num, gen, false), data);
      case 'aes128': {
        const k = this.objectKey(num, gen, true);
        return encrypt ? aesCbcEncrypt(k, data) : aesCbcDecrypt(k, data);
      }
      case 'aes256':
        return encrypt ? aesCbcEncrypt(this.fileKey, data) : aesCbcDecrypt(this.fileKey, data);
    }
  }

  /** Streams may name their own crypt filter, overriding the document default. */
  decryptNamed(name: string, b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.namedCiphers.get(name) ?? this.stmCipher, b, num, gen, false);
  }
  encryptNamed(name: string, b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.namedCiphers.get(name) ?? this.stmCipher, b, num, gen, true);
  }

  decryptString(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.strCipher, b, num, gen, false);
  }
  encryptString(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.strCipher, b, num, gen, true);
  }
  decryptStream(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.stmCipher, b, num, gen, false);
  }
  encryptStream(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.stmCipher, b, num, gen, true);
  }
  /** Embedded files use /EFF when present, which is what "encrypt attachments only" relies on. */
  decryptEmbedded(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.eefCipher ?? this.stmCipher, b, num, gen, false);
  }
  encryptEmbedded(b: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.eefCipher ?? this.stmCipher, b, num, gen, true);
  }

  get permissions(): Permissions {
    return flagsToPermissions(this.P);
  }

  minPdfVersion(): string {
    if (this.version >= 5) return '2.0';
    if (this.stmCipher === 'aes128') return '1.6';
    if (this.revision === 3) return '1.4';
    return '1.3';
  }

  /** Called during full saves once the output /ID is known. New handlers bind then. */
  bindFileId(id0: Uint8Array): void {
    if (this.pendingSpec) this.finalizeSpec(this.pendingSpec, id0);
  }

  private pendingSpec: EncryptionSpec | null = null;

  static fromSpec(spec: EncryptionSpec): SecurityHandler {
    const h = new SecurityHandler();
    h.pendingSpec = spec;
    h.rights = spec.rights ?? null;
    const perms = { ...ALL_PERMISSIONS, ...spec.permissions };
    h.P = permissionsToFlags(perms);
    h.encryptMetadata = spec.encryptMetadata !== false;
    switch (spec.cipher) {
      case 'rc4-40':
        h.version = 1;
        h.revision = 2;
        h.keyBytes = 5;
        h.stmCipher = h.strCipher = 'rc4';
        break;
      case 'rc4-128':
        h.version = 2;
        h.revision = 3;
        h.keyBytes = 16;
        h.stmCipher = h.strCipher = 'rc4';
        break;
      case 'aes-128':
        h.version = 4;
        h.revision = 4;
        h.keyBytes = 16;
        h.stmCipher = h.strCipher = 'aes128';
        break;
      case 'aes-256':
        h.version = 5;
        h.revision = 6;
        h.keyBytes = 32;
        h.stmCipher = h.strCipher = 'aes256';
        break;
    }
    if (spec.attachmentsOnly) {
      if (spec.cipher !== 'aes-128' && spec.cipher !== 'aes-256') {
        throw new PdfError('Attachment-only encryption requires AES', 'BAD_SPEC');
      }
      h.eefCipher = h.stmCipher;
      h.stmCipher = 'none';
      h.strCipher = 'none';
    }
    return h;
  }

  private finalizeSpec(spec: EncryptionSpec, id0: Uint8Array): void {
    this.id0 = id0;
    if (this.revision >= 5) this.buildR6(spec);
    else {
      const ownerPw = encodePassword(spec.ownerPassword || spec.userPassword, this.revision);
      const userPw = encodePassword(spec.userPassword, this.revision);
      this.O = computeOR2toR4(ownerPw, userPw, this.revision, this.keyBytes);
      this.fileKey = computeKeyR2toR4(userPw, this.O, this.P, id0, this.revision, this.keyBytes, this.encryptMetadata);
      this.U = computeUR2toR4(this.fileKey, id0, this.revision);
    }
    this.authenticatedAs = 'owner';
    this.pendingSpec = null;
  }

  private buildR6(spec: EncryptionSpec): void {
    this.fileKey = randomBytes(32);
    const up = encodePassword(spec.userPassword, 6);
    const op = encodePassword(spec.ownerPassword || spec.userPassword, 6);
    const iv0 = new Uint8Array(16);
    const empty = new Uint8Array(0);
    const uVal = randomBytes(8);
    const uKey = randomBytes(8);
    this.U = concatBytes([hashR6(up, uVal, empty), uVal, uKey]);
    this.UE = aesCbcNoPad(hashR6(up, uKey, empty), iv0, this.fileKey, true);
    const oVal = randomBytes(8);
    const oKey = randomBytes(8);
    this.O = concatBytes([hashR6(op, oVal, this.U), oVal, oKey]);
    this.OE = aesCbcNoPad(hashR6(op, oKey, this.U), iv0, this.fileKey, true);
    const perms = new Uint8Array(16);
    perms[0] = this.P & 0xff;
    perms[1] = (this.P >> 8) & 0xff;
    perms[2] = (this.P >> 16) & 0xff;
    perms[3] = (this.P >> 24) & 0xff;
    perms[4] = perms[5] = perms[6] = perms[7] = 0xff;
    perms[8] = this.encryptMetadata ? 0x54 : 0x46; // T / F
    perms[9] = 0x61;
    perms[10] = 0x64;
    perms[11] = 0x62;
    perms.set(randomBytes(4), 12);
    this.Perms = aesEcbNoPad(this.fileKey, perms, true);
  }

  toDict(): PdfDict {
    if (this.filterName !== 'Standard' && this.rawDict) return this.rawDict;
    const hex = (b: Uint8Array): PdfString => PdfString.hexOf(b);
    const d = new PdfDict({
      Filter: N('Standard'),
      V: this.version,
      R: this.revision,
      Length: this.keyBytes * 8,
      P: this.P,
    });
    if (this.pendingSpec) this.finalizeSpec(this.pendingSpec, this.id0.length ? this.id0 : randomBytes(16));
    d.set('O', hex(this.O));
    d.set('U', hex(this.U));
    if (this.revision >= 5) {
      d.set('OE', hex(this.OE));
      d.set('UE', hex(this.UE));
      d.set('Perms', hex(this.Perms));
    }
    if (this.version >= 4) {
      const cfName = 'StdCF';
      const cipher = this.eefCipher ?? this.stmCipher;
      const cfm = cipher === 'aes256' ? 'AESV3' : cipher === 'aes128' ? 'AESV2' : 'V2';
      d.set(
        'CF',
        new PdfDict({
          [cfName]: new PdfDict({ Type: N('CryptFilter'), CFM: N(cfm), AuthEvent: N('DocOpen'), Length: this.keyBytes }),
        }),
      );
      d.set('StmF', N(this.stmCipher === 'none' ? 'Identity' : cfName));
      d.set('StrF', N(this.strCipher === 'none' ? 'Identity' : cfName));
      if (this.eefCipher) d.set('EFF', N(cfName));
      d.set('EncryptMetadata', this.encryptMetadata);
    }
    // Strings in the encryption dictionary are not encrypted, so any program can see where the key is kept.
    if (this.rights) d.set('FolioRights', new PdfDict({ Type: N('FolioRights'), Server: PdfString.fromText(this.rights.server), Id: PdfString.fromText(this.rights.id) }));
    return d;
  }
}

export function latin1(s: string): Uint8Array {
  return latin1Bytes(s);
}
