// Run with Node after npm ci. License files are read locally and kept with their source names.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const output = resolve(root, '.folio-cache/THIRD-PARTY-NOTICES.txt');
const read = file => readFileSync(resolve(root, file), 'utf8').replace(/\r\n?/g, '\n');
const { packages } = JSON.parse(read('package-lock.json'));
const { version } = JSON.parse(read('apps/desktop/package.json'));
const sections = [
  `Folio ${version} — Third-party notices`,
  `The Windows application includes Electron ${packages['node_modules/electron'].version}.
See LICENSE.electron.txt and LICENSES.chromium.html next to Folio.exe
for the Electron and Chromium notices.`,
  `This file covers the runtime dependencies of the Folio workspaces, including
the command line and server. Some apply only to specific platforms or tools.
The project source includes a summary in docs/third-party.md.`,
];

function heading(label) {
  sections.push('='.repeat(74) + '\n' + label);
}

function notices(dir) {
  return readdirSync(resolve(root, dir), { recursive: true })
    .map(name => name.replaceAll('\\', '/'))
    .filter(name => !name.includes('node_modules/') && /(?:^|[./-])(?:licen[sc]es?|copying|notice|authors|ofl)(?:[._-][^/]*)?$/i.test(name))
    .sort();
}

function include(dir, name) {
  const text = read(`${dir}/${name}`);
  if (!text.trim() || /[\0\uFFFD]/.test(text)) throw new Error(`Cannot read ${dir}/${name} as UTF-8 text`);
  sections.push(name + '\n\n' + text.trimEnd());
}

heading('Adobe Glyph List');
const glyphNotice = read('tools/glyphlist.txt').match(/^(?:#.*\n)+/)?.[0];
if (!glyphNotice?.includes('Copyright')) throw new Error('Missing Adobe Glyph List notice');
sections.push(glyphNotice.trimEnd());

heading('Fonts bundled with Folio');
const fonts = 'packages/render/fonts';
for (const family of readdirSync(resolve(root, fonts), { withFileTypes: true })) {
  if (!family.isDirectory()) continue;
  const files = notices(`${fonts}/${family.name}`);
  if (!files.length) throw new Error(`Missing font license for ${family.name}`);
  for (const name of files) include(fonts, `${family.name}/${name}`);
}

// These npm archives declare MIT in package.json but do not include a license file.
// Supply the common permission text without attributing another package's copyright.
const standardMIT = read('node_modules/react/LICENSE').match(/Permission is hereby granted[\s\S]+/)?.[0];
const supplemental = {
  '@cornerstonejs/codec-openjpeg': 'CornerstoneJS codecs. See also pdfjs-dist, wasm/LICENSE_OPENJPEG.',
  '@tesseract.js-data/eng': 'Package contributors include Balearica and jeromewu. The English OCR data uses Apache 2.0. See tesseract.js-core, LICENSE.',
  tr46: 'Package author Sebastian Mayr.',
};
let count = 0;
for (const [dir, info] of Object.entries(packages)) {
  if (!dir.includes('node_modules/') || info.dev || info.link) continue;
  if (info.optional && !existsSync(resolve(root, dir, 'package.json'))) continue;
  const pkg = JSON.parse(read(`${dir}/package.json`));
  if (pkg.version !== info.version) throw new Error(`Version mismatch in ${dir}. Run npm ci first.`);
  heading(`${pkg.name} ${pkg.version} — ${pkg.license}`);
  count++;
  const files = notices(dir);
  if (files.length) {
    for (const name of files) include(dir, name);
  } else if (pkg.name.startsWith('@napi-rs/canvas-') && pkg.license === 'MIT') {
    sections.push('Platform build of @napi-rs/canvas. See that package’s LICENSE above.');
  } else if (supplemental[pkg.name] && pkg.license === 'MIT' && standardMIT) {
    sections.push(pkg.homepage, supplemental[pkg.name], standardMIT.trimEnd());
  } else {
    throw new Error(`Review missing license file for ${pkg.name} ${pkg.version}`);
  }
}

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, sections.join('\n\n') + '\n');
console.log(`Wrote notices for ${count} packages, the Adobe Glyph List and bundled fonts to ${output}`);
