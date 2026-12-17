// The Folio side of tools/trustlist_check.py.
import { readFileSync, writeFileSync } from 'node:fs';
import { checkXmlSignature, generateIdentity, signRaw, signXmlDocument } from '@folio/core';

const [action, path, expected] = process.argv.slice(3);
if (action === 'check') {
  const r = await checkXmlSignature(readFileSync(path, 'utf8'), [new Uint8Array(readFileSync(expected))]);
  console.log(JSON.stringify({ signed: r.signed, intact: r.intact, signerExpected: r.signerExpected, problems: r.problems }));
} else {
  const id = await generateIdentity({ name: { commonName: 'Folio test list' }, algorithm: 'ECDSA-P256' });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#" xmlns:other="urn:other" TSLTag="x">
  <SchemeInformation other:a="1" b="2"><SchemeTerritory>ZZ &amp; more</SchemeTerritory></SchemeInformation>
</TrustServiceStatusList>
`;
  writeFileSync(path, await signXmlDocument(xml, (d) => signRaw(id.privateKeyPkcs8, 'ECDSA-P256', d), id.certificate, 'ecdsa-sha256'));
}
