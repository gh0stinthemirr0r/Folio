// Prints a font's ToUnicode stream, for chasing text extraction gaps.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDocument, pagesOf, isStream, serializeObject } from '@folio/core';
import '../../packages/render/src/index';

const doc = PdfDocument.load(new Uint8Array(readFileSync(join(process.argv[2], process.argv[3]))));
const res = pagesOf(doc).resources(pagesOf(doc).page(0).dict);
const fonts = doc.dictOf(res.get('Font'));
for (const k of fonts?.keys() ?? []) {
  const f = doc.dictOf(fonts!.get(k))!;
  console.log(k, serializeObject(f).slice(0, 240));
  const tu = doc.resolve(f.get('ToUnicode'));
  if (isStream(tu)) console.log(new TextDecoder('latin1').decode(doc.streamData(tu)).slice(0, 900));
}
