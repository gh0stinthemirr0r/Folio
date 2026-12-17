// Digital IDs from the Windows certificate store, including ones on smart cards, by way of
// PowerShell and .NET, so no native module is needed. Keys stay in the store: only the hash to sign
// is handed over, and the signature comes back. Hardware tokens may show their own PIN prompt.
import { execFile } from 'node:child_process';
import type { Signer } from '@folio/core';
import { parseCertificate } from '@folio/core';

export interface StoreCertificate {
  thumbprint: string;
  subject: string;
  issuer: string;
  notAfter: string;
  hasPrivateKey: boolean;
}

function powershell(script: string, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, maxBuffer: 1 << 24 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

/** Lists digital IDs in the current user's personal store. Reads only. */
export async function listWindowsCertificates(): Promise<StoreCertificate[]> {
  const out = await powershell(`@(Get-ChildItem Cert:\\CurrentUser\\My | ForEach-Object { [pscustomobject]@{ thumbprint = $_.Thumbprint; subject = $_.Subject; issuer = $_.Issuer; notAfter = $_.NotAfter.ToString('o'); hasPrivateKey = $_.HasPrivateKey } }) | ConvertTo-Json -Compress`);
  const text = out.trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as StoreCertificate | StoreCertificate[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

const clean = (thumbprint: string): string => {
  // It is pasted into a script, so nothing but hex may pass.
  if (!/^[0-9a-fA-F]{40,64}$/.test(thumbprint)) throw new Error('That is not a certificate thumbprint');
  return thumbprint.toUpperCase();
};

/** PowerShell that signs the base64 data on standard input with a stored key. */
export function signScript(thumbprint: string, hash: string): string {
  const name = hash.replace('-', '');
  if (!/^SHA(256|384|512)$/.test(name)) throw new Error(`Cannot sign with ${hash}`);
  return `$ErrorActionPreference = 'Stop';
$cert = Get-Item 'Cert:\\CurrentUser\\My\\${clean(thumbprint)}';
if (-not $cert.HasPrivateKey) { throw 'This certificate has no private key here.' };
$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());
$alg = [System.Security.Cryptography.HashAlgorithmName]::${name};
$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert);
if ($rsa) { $sig = $rsa.SignData($data, $alg, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1); $kind = 'rsa' }
else {
  $ec = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($cert);
  if (-not $ec) { throw 'This key type cannot sign here.' };
  $sig = $ec.SignData($data, $alg); $kind = 'ec'
};
Write-Output ($kind + ':' + [Convert]::ToBase64String($sig))`;
}

/** .NET returns ECDSA signatures as r||s, and CMS needs them as a DER SEQUENCE. */
export function p1363ToDer(sig: Uint8Array): Uint8Array {
  const half = sig.length / 2;
  const integer = (v: Uint8Array): number[] => {
    let i = 0;
    while (i < v.length - 1 && v[i] === 0) i++;
    const body = [...v.subarray(i)];
    if (body[0] & 0x80) body.unshift(0);
    return [0x02, body.length, ...body];
  };
  const seq = [...integer(sig.subarray(0, half)), ...integer(sig.subarray(half))];
  return Uint8Array.from(seq.length < 128 ? [0x30, seq.length, ...seq] : [0x30, 0x81, seq.length, ...seq]);
}

/** A signer backed by a certificate in the Windows store. */
export async function windowsStoreSigner(thumbprint: string): Promise<Signer> {
  const b64 = (await powershell(`[Convert]::ToBase64String((Get-Item 'Cert:\\CurrentUser\\My\\${clean(thumbprint)}').RawData)`)).trim();
  const certificate = parseCertificate(new Uint8Array(Buffer.from(b64, 'base64')));
  return {
    certificate,
    chain: [],
    algorithm: certificate.publicKeyAlg.includes('EC') ? `ECDSA-${certificate.curve ?? 'P256'}` : 'RSA-2048',
    sign: async (data, hash) => {
      const out = (await powershell(signScript(thumbprint, hash), Buffer.from(data).toString('base64'))).trim();
      const at = out.indexOf(':');
      const sig = new Uint8Array(Buffer.from(out.slice(at + 1), 'base64'));
      return out.slice(0, at) === 'ec' ? p1363ToDer(sig) : sig;
    },
  };
}
