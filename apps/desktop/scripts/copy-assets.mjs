// Copies the data files the app loads at run time (fonts, CMaps, OCR models, dictionaries) into
// public/vendor. Everything ships with the app, so nothing is fetched from the internet.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const out = join(here, '..', 'public', 'vendor');
const moduleDir = (name) => {
  for (const base of require.resolve.paths(name) ?? []) if (existsSync(join(base, name, 'package.json'))) return join(base, name);
  throw new Error(`${name} is not installed`);
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const pdfjs = moduleDir('pdfjs-dist');
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(join(pdfjs, d), join(out, 'pdfjs', d), { recursive: true });
copyFileSync(join(pdfjs, 'build', 'pdf.sandbox.min.mjs'), join(out, 'pdfjs', 'pdf.sandbox.min.mjs'));
cpSync(join(pdfjs, 'web', 'images'), join(out, 'pdfjs', 'images'), { recursive: true });

const tess = moduleDir('tesseract.js');
mkdirSync(join(out, 'tesseract', 'core'), { recursive: true });
copyFileSync(join(tess, 'dist', 'worker.min.js'), join(out, 'tesseract', 'worker.min.js'));
const core = moduleDir('tesseract.js-core');
for (const f of readdirSync(core)) if (/lstm\.wasm(\.js)?$/.test(f) || /lstm\.js$/.test(f)) copyFileSync(join(core, f), join(out, 'tesseract', 'core', f));
const eng = moduleDir('@tesseract.js-data/eng');
mkdirSync(join(out, 'tesseract', 'lang'), { recursive: true });
copyFileSync(join(eng, '4.0.0_best_int', 'eng.traineddata.gz'), join(out, 'tesseract', 'lang', 'eng.traineddata.gz'));

const dict = moduleDir('dictionary-en');
mkdirSync(join(out, 'dict'), { recursive: true });
copyFileSync(join(dict, 'index.aff'), join(out, 'dict', 'en.aff'));
copyFileSync(join(dict, 'index.dic'), join(out, 'dict', 'en.dic'));
// The open fonts that stand in for Office's, each with its license.
cpSync(join(here, '..', '..', '..', 'packages', 'render', 'fonts'), join(out, 'fonts'), { recursive: true });
console.log('Run-time assets are in public/vendor');
