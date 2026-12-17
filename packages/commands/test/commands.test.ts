import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SearchIndex, refreshSearchIndex, SecurityHandler, rightsServerOf, buildEml, readEml, detectFormat, encodeJpeg, flattenLayers, fontsOf, writeCompoundFile, rc4, parsePkcs12, setCryptoEngine, aesCbcDecrypt, aesCbcEncrypt, aesCbcNoPad, aesEcbNoPad, md5, sha1, sha256, sha384, sha512, canonicalXml, checkXmlSignature, parseTrustList, signRaw, signXmlDocument, listMedia, checkTagValue, formatTagDate, safeTagPattern, tagConditionMet, readAnnotationDict, soundToWav, issueTimestampToken, srgbIccProfile, readWavInfo, joinWav, decodeCbor, encodeCbor, writePkcs12, docToPdf, scriptNeeded, SYSTEM_FONT_PATHS, greatCircle, parseXml, xmlChild, DOCUMENT_THEMES, resolveTheme, readCompoundFile, readXls, formatSpreadsheetNumber, convertToPdf, findText, listLinks, findTextTags, removeTextTags, textToPdf, newStream, Str, markdownToPdf, PdfDocument, saveDocument, pagesOf, stampText, stampImage, encodePng, addField, createAnnotation, writeBookmarks, addAttachment, listAnnotations, getField, listFields, readBookmarks, extractPageText, readInfo, generateIdentity, pfxSigner, parseCertificate, signPdf, buildCrl, listLayers, readPortfolio, PasswordError, openWithCertificate, PdfStream, PdfDict, N, postScriptToPdf, rasterPageToEps, readU3d, modelGeometry, summarize3d, unpackGeometry, rayAt, hitModel, distance3d, readPrc, placePrc, prcGeometry, packGeometry, tessellateFace, PRC, type PrcCurve, type PrcFace, type PrcOccurrence, type PrcSurface, turntableCamera, cameraFor, cameraFromMatrix, matrixOfCamera, projectPoint, clipMatrix, orbitCamera, panCamera, zoomCamera, viewDict, splitNodeName, drawModel, read3D, type Camera3d, type Geometry3d, type Node3dState, type PdfObject, type View3d } from '@folio/core';
import { bundledFontPath, imageDifference, openPdf, pageText, renderPage } from '@folio/render';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { HostCapabilities, UsageError, allCommands, assertApprovedAlgorithms, getCommand, workflowCommands, registerPluginCommand, runCommand, RunOutput, parseColor, parseRect, unregisterForTest } from '../src/index';
import { createNodeHost } from '../../cli/src/host';
import { findBrowser, printHtml } from '../../cli/src/browser';
import { nodeCryptoEngine } from '../../cli/src/crypto-engine';
import { dropletScript, findInputs, loadWorkflow, runBatch, watchFolder } from '../../cli/src/automation';
import { loadPlugins } from '../../cli/src/plugins';
import { compoundFile, sampleDoc, samplePpt, sampleXls } from './legacy-files';
import { createHash } from 'node:crypto';
import { zlibSync } from 'fflate';
import { EU_LOTL_SIGNERS, certificatesToPem, der as derKit, harvestIdentities, listDocumentScripts, readXfaPacket, setDocumentScript, summarizeTrustList, wordPerfectCharacter, writeWordPerfect } from '@folio/core';
import { acrobatTrustFiles, systemRootCertificates } from '../../cli/src/system-trust';

let host: HostCapabilities;

const listWatermarkStreams = (d: PdfDocument, page: number): number => {
  const contents = d.resolve(pagesOf(d).page(page).dict.get('Contents')) as unknown[];
  return contents.filter((c) => new TextDecoder('latin1').decode(d.streamData(d.resolve(c as never) as never)).includes('/Subtype /Watermark')).length;
};
const exercised = new Set<string>();

const png = encodePng({ width: 16, height: 16, components: 3, data: new Uint8Array(768).fill(180) });

function sample(): Uint8Array {
  const d = PdfDocument.create();
  const t = pagesOf(d);
  for (let i = 0; i < 4; i++) {
    t.addPage();
    stampText(d, i, { text: `Chapter ${i + 1} Overview`, fontSize: 24, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    stampText(d, i, { text: 'Body text explains the topic in plain words.\nCall 555-123-4567 for details about the secret plan.', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 120 });
  }
  stampImage(d, 1, { image: png, width: 100, anchor: 'bottom-left', offsetX: 72, offsetY: 72 });
  addField(d, { name: 'name', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 300, x1: 300, y1: 324 }, value: 'Ada' });
  addField(d, { name: 'qty', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 260, x1: 300, y1: 284 }, value: '2', calculate: 'event.value = 7;' });
  addField(d, { name: 'agree', type: 'checkbox', pageIndex: 0, rect: { x0: 72, y0: 220, x1: 90, y1: 238 } });
  createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'A note', author: 'Reviewer' });
  writeBookmarks(d, [{ title: 'Start', pageIndex: 0, children: [{ title: 'Inner', pageIndex: 1, children: [] }] }, { title: 'Later', pageIndex: 2, children: [] }] as never);
  addAttachment(d, 'data.txt', new TextEncoder().encode('attached'));
  return saveDocument(d);
}

const run = async (id: string, params: Record<string, unknown> = {}, bytes?: Uint8Array, extra: { password?: string; fileName?: string; host?: HostCapabilities } = {}): Promise<RunOutput> => {
  exercised.add(id);
  return runCommand(id, { bytes: bytes ?? BYTES, params, fileName: extra.fileName ?? 'sample.pdf', password: extra.password, host: extra.host ?? host });
};
const load = (b: Uint8Array | undefined, password?: string): PdfDocument => PdfDocument.load(b!, { password });
const textOf = (b: Uint8Array, page = 0): string => {
  const d = load(b);
  return extractPageText(d, pagesOf(d).page(page).dict, page).lines.map((l) => l.text).join('\n');
};
const comments = (d: PdfDocument) => listAnnotations(d).filter((a) => a.type !== 'Widget');
const fileText = (o: RunOutput, i = 0): string => new TextDecoder().decode(o.files![i].data);

let BYTES: Uint8Array;
beforeAll(async () => {
  host = await createNodeHost();
  BYTES = sample();
}, 60000);

describe('document', () => {
  it('reads properties', async () => {
    expect(((await run('doc.info')).report as { pageCount: number }).pageCount).toBe(4);
    expect(Array.isArray((await run('doc.fonts')).report)).toBe(true);
    await run('doc.xmp');
    expect(((await run('doc.text', { pages: '2' })).report as { pages: string[] }).pages[0]).toContain('Chapter 2');
    const set = await run('doc.setInfo', { title: 'New', author: 'A' });
    expect(readInfo(load(set.bytes)).title).toBe('New');
    await run('doc.initialView');
    const iv = await run('doc.setInitialView', { view: JSON.stringify({ pageLayout: 'TwoColumnLeft', fitWindow: true }) });
    expect(((await run('doc.initialView', {}, iv.bytes)).report as { pageLayout: string }).pageLayout).toBe('TwoColumnLeft');
  });

  it('handles bookmarks, destinations, labels', async () => {
    expect(((await run('bookmarks.list')).report as unknown[]).length).toBe(2);
    expect(readBookmarks(load((await run('bookmarks.set', { items: [{ title: 'Only', pageIndex: 3, children: [] }] })).bytes))[0].title).toBe('Only');
    const fh = await run('bookmarks.fromHeadings');
    expect((fh.report as { added: number }).added).toBeGreaterThanOrEqual(4);
    const dest = await run('destinations.set', { name: 'here', page: 2 });
    expect((await run('destinations.list', {}, dest.bytes)).report).toMatchObject([{ name: 'here', pageIndex: 1 }]);
    expect((await run('destinations.list', {}, (await run('destinations.remove', { name: 'here' }, dest.bytes)).bytes)).report).toEqual([]);
    const lab = await run('labels.set', { ranges: [{ startPage: 0, style: 'r' }, { startPage: 2, style: 'D', start: 1 }] });
    expect(((await run('labels.list', {}, lab.bytes)).report as { labels: string[] }).labels).toEqual(['i', 'ii', '1', '2']);
  });

  it('handles attachments, layers, transitions, threads', async () => {
    expect((await run('attachments.list')).report).toMatchObject([{ name: 'data.txt' }]);
    const added = await run('attachments.add', { file: new TextEncoder().encode('x'), fileName: 'b.txt', description: 'desc' });
    expect((((await run('attachments.list', {}, added.bytes)).report) as unknown[]).length).toBe(2);
    expect(fileText(await run('attachments.extract', { name: 'data.txt' }))).toBe('attached');
    await expect(run('attachments.extract', { name: 'nope' })).rejects.toThrow(UsageError);
    expect((await run('attachments.list', {}, (await run('attachments.remove', { name: 'data.txt' })).bytes)).report).toEqual([]);
    const layered = await run('layers.add', { name: 'Notes' });
    const layers = listLayers(load(layered.bytes));
    expect(layers[0].name).toBe('Notes');
    expect(((await run('layers.list', {}, layered.bytes)).report as unknown[]).length).toBe(1);
    const hidden = await run('layers.setVisible', { id: layers[0].id, visible: false }, layered.bytes);
    expect(listLayers(load(hidden.bytes))[0].visible).toBe(false);
    expect(listLayers(load((await run('layers.flatten', {}, hidden.bytes)).bytes))).toEqual([]);
    const tr = await run('pages.transition', { pages: '1', style: 'Wipe', autoAdvance: 3 });
    expect(pagesOf(load(tr.bytes)).page(0).dict.has('Trans')).toBe(true);
    const th = await run('threads.add', { title: 'Story', beads: [{ pageIndex: 0, rect: { x0: 0, y0: 0, x1: 100, y1: 100 } }, { pageIndex: 1, rect: { x0: 0, y0: 0, x1: 100, y1: 100 } }] });
    expect((await run('threads.list', {}, th.bytes)).report).toMatchObject([{ title: 'Story' }]);
  });
});

describe('organize', () => {
  it('assembles pages', async () => {
    const merged = await run('pages.merge', { files: [BYTES, BYTES], bookmarks: true, names: ['One', 'Two'] }, new Uint8Array(0));
    expect(pagesOf(load(merged.bytes)).count).toBe(8);
    expect(readBookmarks(load(merged.bytes)).map((b) => b.title)).toEqual(['One', 'Two']);
    expect(pagesOf(load((await run('pages.extract', { pages: '2-3' })).bytes)).count).toBe(2);
    expect(pagesOf(load((await run('pages.delete', { pages: '1,4' })).bytes)).count).toBe(2);
    await expect(run('pages.delete', { pages: '1-4' })).rejects.toThrow(/at least one/);
    const rot = load((await run('pages.rotate', { pages: '2', degrees: 90 })).bytes);
    expect(pagesOf(rot).rotation(pagesOf(rot).page(1).dict)).toBe(90);
    await expect(run('pages.rotate', { degrees: 45 })).rejects.toThrow(/multiples of 90/);
    const re = await run('pages.reorder', { order: '4,3,2,1' });
    expect(textOf(re.bytes!)).toContain('Chapter 4');
    await expect(run('pages.reorder', { order: '1,1,2,3' })).rejects.toThrow(/exactly once/);
    expect(textOf((await run('pages.reverse')).bytes!)).toContain('Chapter 4');
    const ins = await run('pages.insert', { file: BYTES, after: 1, fromPages: '4' });
    expect(pagesOf(load(ins.bytes)).count).toBe(5);
    expect(textOf(ins.bytes!, 1)).toContain('Chapter 4');
    expect(pagesOf(load((await run('pages.insertBlank', { after: 4, size: 'A4' })).bytes)).count).toBe(5);
    const rep = await run('pages.replace', { file: BYTES, pages: '1', fromPages: '3' });
    expect(textOf(rep.bytes!)).toContain('Chapter 3');
    await expect(run('pages.replace', { file: BYTES, pages: '1-4', fromPages: '1' })).rejects.toThrow(/replacement pages/);
    const split = await run('pages.split', { mode: 'pages', pagesPerFile: 2 });
    expect(split.files).toHaveLength(2);
    expect(pagesOf(load(split.files![1].data)).count).toBe(2);
    const crop = load((await run('pages.crop', { pages: '1', left: 36, right: 36, top: 36, bottom: 36 })).bytes);
    expect(pagesOf(crop).cropBox(pagesOf(crop).page(0).dict)).toMatchObject({ x0: 36, y0: 36 });
    await run('pages.shrink', { pages: '1', top: 30, bottom: 30 });
    expect(pagesOf(load((await run('pages.nup', { columns: 2, rows: 2 })).bytes)).count).toBe(1);
    expect(pagesOf(load((await run('pages.booklet')).bytes)).count).toBe(2);
    const made = await run('create.blank', { pages: 3 }, new Uint8Array(0));
    expect(pagesOf(load(made.bytes)).count).toBe(3);
  });

  it('resizes cropped pages and keeps highlights and ink aligned with the content', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage([612, 1008]);
    // A crop box every page inherits, smaller than the paper, and marks drawn from their own points.
    const root = d.dictOf(d.catalog.get('Pages'))!;
    root.set('CropBox', [36, 36, 576, 972]);
    const page = pagesOf(d).page(0).dict;
    page.set('Annots', [
      d.alloc(new PdfDict({ Type: N('Annot'), Subtype: N('Highlight'), Rect: [72, 900, 300, 920], QuadPoints: [72, 920, 300, 920, 72, 900, 300, 900] })),
      d.alloc(new PdfDict({ Type: N('Annot'), Subtype: N('Ink'), Rect: [100, 100, 200, 200], InkList: [[100, 100, 200, 200]] })),
    ]);
    stampText(d, 0, { text: 'Example text' });
    const result = await run('pages.resize', { size: 'Letter' }, saveDocument(d));
    expect(textOf(result.bytes!)).toContain('Example text');
    const resized = load(result.bytes);
    const tree = pagesOf(resized);
    expect(tree.cropBox(tree.page(0).dict)).toEqual({ x0: 0, y0: 0, x1: 612, y1: 792 });
    // The old crop box, 540 by 936, scaled by 792/936 and centered across the letter page.
    const s = 792 / 936;
    const dx = (612 - 540 * s) / 2 - 36 * s;
    const dy = -36 * s;
    const content = new TextDecoder().decode(tree.contentBytes(tree.page(0).dict));
    expect(Number(content.split(' ')[1])).toBeCloseTo(s, 6);
    expect(content).toContain('36 36 540 936 re W n');
    const [highlight, ink] = (resized.arrayOf(tree.page(0).dict.get('Annots')) ?? []).map((a) => resized.dictOf(a)!);
    const at = (x: number, y: number): number[] => [x * s + dx, y * s + dy];
    const near = (got: number[], want: number[]): void => want.forEach((v, k) => expect(got[k]).toBeCloseTo(v, 3));
    near(resized.arrayOf(highlight.get('QuadPoints'))!.map(Number), [...at(72, 920), ...at(300, 920), ...at(72, 900), ...at(300, 900)]);
    near(resized.arrayOf(highlight.get('Rect'))!.map(Number), [...at(72, 900), ...at(300, 920)]);
    near(resized.arrayOf(resized.arrayOf(ink.get('InkList'))![0])!.map(Number), [...at(100, 100), ...at(200, 200)]);
  });

  it('uses page templates', async () => {
    const t = await run('templates.add', { name: 'Sheet', page: 2, hidden: true });
    expect(pagesOf(load(t.bytes)).count).toBe(3);
    expect((await run('templates.list', {}, t.bytes)).report).toMatchObject([{ name: 'Sheet', hidden: true }]);
    const spawned = await run('templates.spawn', { name: 'Sheet' }, t.bytes);
    expect(pagesOf(load(spawned.bytes)).count).toBe(4);
    const shown = await run('templates.setHidden', { name: 'Sheet', hidden: false }, spawned.bytes);
    expect(pagesOf(load(shown.bytes)).count).toBe(5);
    expect((await run('templates.list', {}, (await run('templates.remove', { name: 'Sheet' }, shown.bytes)).bytes)).report).toEqual([]);
  });
});

describe('edit', () => {
  it('stamps', async () => {
    expect(textOf((await run('edit.watermark', { text: 'DRAFT', pages: '1' })).bytes!)).toContain('DRAFT');
    await expect(run('edit.watermark', {})).rejects.toThrow(/Give text/);
    await run('edit.watermark', { image: png, pages: '1' });
    const bg = await run('edit.background', { color: '#ffee00', pages: '1' });
    expect(bg.bytes!.length).toBeGreaterThan(0);
    await expect(run('edit.background', {})).rejects.toThrow(/Give a color/);
    const hf = await run('edit.headerFooter', { bottomCenter: 'Page <<page>> of <<pages>>' });
    expect(textOf(hf.bytes!, 2)).toContain('Page 3 of 4');
    expect(textOf((await run('edit.pageNumbers', { prefix: 'ABC', digits: 4, start: 7 })).bytes!, 1)).toContain('ABC0008');
    expect(textOf((await run('edit.stampText', { text: 'Stamped', pages: '1' })).bytes!)).toContain('Stamped');
    await run('edit.stampImage', { image: png, pages: '1' });
    const bc = await run('edit.stampBarcode', { text: 'X-1', rect: '72,600,272,660', pages: '1' });
    expect(bc.bytes!.length).toBeGreaterThan(BYTES.length);
  });

  it('edits page content', async () => {
    const model = (await run('edit.model', { page: 2 })).report as { blocks: Array<{ id: string; text: string }>; objects: Array<{ id: string; kind: string }> };
    const block = model.blocks.find((b) => b.text.includes('Body text'))!;
    const edited = await run('edit.text', { page: 2, block: block.id, text: 'Rewritten paragraph here' });
    expect(textOf(edited.bytes!, 1)).toContain('Rewritten paragraph');
    await expect(run('edit.text', { page: 2, block: 'nope', text: 'x' })).rejects.toThrow(UsageError);
    const rep = await run('edit.replaceText', { find: 'secret', replace: 'public', pages: '1' });
    expect((rep.report as { replaced: number }).replaced).toBe(1);
    expect(textOf(rep.bytes!)).toContain('public plan');
    expect(textOf((await run('edit.addText', { page: 1, rect: '72,500,300,540', text: 'Added words' })).bytes!)).toContain('Added words');
    await run('edit.addImage', { page: 1, image: png, rect: '72,400,172,500' });
    const image = model.objects.find((o) => o.kind === 'image')!;
    expect(image).toBeTruthy();
    const obj = { page: 2, id: image.id };
    for (const [id, extra] of [['edit.objectMove', { dx: 10, dy: 10 }], ['edit.objectRotate', { degrees: 90 }], ['edit.objectFlip', {}], ['edit.objectResize', { rect: '72,72,200,200' }], ['edit.objectCrop', { rect: '72,72,120,120' }], ['edit.objectReplaceImage', { image: png }], ['edit.objectOpacity', { opacity: 0.5 }]] as Array<[string, Record<string, unknown>]>) {
      expect((await run(id, { ...obj, ...extra })).bytes, id).toBeTruthy();
    }
    const after = await run('edit.objectDelete', obj);
    expect(((await run('edit.model', { page: 2 }, after.bytes)).report as typeof model).objects.filter((o) => o.kind === 'image')).toHaveLength(0);
    await expect(run('edit.objectDelete', { page: 2, id: 'nope' })).rejects.toThrow(UsageError);
    await run('edit.objectsAlign', { page: 2, ids: [image.id], edge: 'left' });
    const hits = (await run('search.find', { query: 'chapter 2' })).report as Array<{ pageIndex: number }>;
    expect(hits).toMatchObject([{ pageIndex: 1 }]);
    const spelling = (await run('spell.check', { pages: '1', comments: false, fields: false })).report as unknown[];
    expect(Array.isArray(spelling)).toBe(true);
  });
});

describe('text in Chinese, Japanese and Korean', () => {
  const hasFonts = (['han', 'kana', 'hangul'] as const).every((k) => (SYSTEM_FONT_PATHS[process.platform]?.[k] ?? []).some((p) => existsSync(p)));

  it('tells what each kind of text needs', () => {
    expect(scriptNeeded('Hello, wörld')).toBeNull();
    expect(scriptNeeded('Привет')).toBeNull();
    expect(scriptNeeded('中文')).toBe('han');
    expect(scriptNeeded('ひらがな')).toBe('kana');
    expect(scriptNeeded('日本語のテキスト')).toBe('kana');
    expect(scriptNeeded('한국어')).toBe('hangul');
  });

  it.skipIf(!hasFonts)('draws them with the system\'s fonts, embedding only what is used', async () => {
    const out = await run('create.fromFile', { file: new TextEncoder().encode('Plain words\n\n中文文档内容\n\n日本語のテキスト\n\n한국어 텍스트'), fileName: 'words.txt' }, new Uint8Array(0));
    const text = await pageText(await openPdf(out.bytes!), 0);
    for (const words of ['Plain words', '中文文档内容', '日本語のテキスト', '한국어']) expect(text.replace(/\s+/g, ' ')).toContain(words);
    // Most of a large font stays behind.
    expect(out.bytes!.length).toBeLessThan(2 * 1024 * 1024);
    // They are drawn, not left blank.
    const img = await renderPage(await openPdf(out.bytes!), 0, 72);
    let dark = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] < 128) dark++;
    expect(dark).toBeGreaterThan(300);
  }, 60000);
});

describe('3D, maps and ink', () => {
  const withObjects = (make: (d: PdfDocument) => void): Uint8Array => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    make(d);
    return saveDocument(d);
  };

  it('lists 3D models, and saves them for a 3D viewer', async () => {
    const data = new TextEncoder().encode('U3D model bytes');
    const bytes = withObjects((d) => {
      const stream = d.newStream(data, new PdfDict({ Type: N('3D'), Subtype: N('U3D'), VA: [new PdfDict({ XN: Str('Front') }), new PdfDict({ XN: Str('Top') })] }));
      const poster = d.newStream(new TextEncoder().encode('0 0 m'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 10, 10] }));
      const annot = new PdfDict({ Type: N('Annot'), Subtype: N('3D'), Rect: [50, 50, 250, 250], '3DD': stream, AP: new PdfDict({ N: poster }) });
      const file = d.newStream(new TextEncoder().encode('PRC bytes'), new PdfDict({ Type: N('EmbeddedFile') }));
      const rich = new PdfDict({ Type: N('Annot'), Subtype: N('RichMedia'), Rect: [50, 300, 250, 500], RichMediaContent: new PdfDict({ Assets: new PdfDict({ Names: [Str('part.prc'), new PdfDict({ Type: N('Filespec'), F: Str('part.prc'), EF: new PdfDict({ F: file }) })] }) }) });
      pagesOf(d).page(0).dict.set('Annots', [d.alloc(annot), d.alloc(rich)]);
    });
    const list = (await run('media.list3d', {}, bytes)).report as Array<{ id: string; format: string; views: string[]; hasPoster: boolean; size: number; fileName?: string }>;
    expect(list.map((m) => [m.format, m.views, m.hasPoster, m.size])).toEqual([['U3D', ['Front', 'Top'], true, data.length], ['PRC', [], false, 9]]);
    const saved = await run('media.extract3d', { id: list[0].id }, bytes);
    expect(saved.files![0].name).toBe('model.u3d');
    expect(new TextDecoder().decode(saved.files![0].data)).toBe('U3D model bytes');
    expect((await run('media.extract3d', { id: list[1].id }, bytes)).files![0].name).toBe('part.prc');
    await expect(run('media.extract3d', { id: '9-9' }, bytes)).rejects.toThrow(UsageError);
  });

  // U3D samples written by MeshLab's exporter (Intel's reference U3D library), with the source meshes beside them as OFF and MeshLab's
  // measures of them, made by tools/u3d_samples.py. MeshLab turns a model as it writes it: the file holds (-x, z, y) of the source.
  const u3dDir = fileURLToPath(new URL('./fixtures/u3d/', import.meta.url));
  const u3d = (name: string): Uint8Array => new Uint8Array(readFileSync(join(u3dDir, `${name}.u3d`)));
  const u3dTruth = JSON.parse(readFileSync(join(u3dDir, 'truth.json'), 'utf8')) as { models: Record<string, { vertices: number; faces: number; area: number; volume: number | null }> };
  const readOff = (name: string): { vertices: number[][]; colors: number[][] | null; faces: number[][] } => {
    const w = readFileSync(join(u3dDir, `${name}.off`), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const [nv, nf] = w[1].split(/\s+/).map(Number);
    const rows = w.slice(2, 2 + nv).map((l) => l.split(/\s+/).map(Number));
    return { vertices: rows.map((r) => [-r[0], r[2], r[1]]), colors: w[0].includes('C') ? rows.map((r) => r.slice(3, 7)) : null, faces: w.slice(2 + nv, 2 + nv + nf).map((l) => l.split(/\s+/).slice(1, 4).map(Number)) };
  };
  // The true vertex each read position stands for, U3D having moved it by up to half its quantization step.
  const matchTo = (positions: Float32Array, vertices: number[][], tol: number): number[] =>
    Array.from({ length: positions.length / 3 }, (_, i) => vertices.findIndex((v) => Math.max(...v.map((x, k) => Math.abs(x - positions[i * 3 + k]))) < tol));
  const turnedKey = (f: number[]): string => {
    const m = f.indexOf(Math.min(...f));
    return [f[m], f[(m + 1) % 3], f[(m + 2) % 3]].join(',');
  };

  it('reads U3D meshes exactly as the exporter was given them: positions, faces with their winding, and colors at the corners', () => {
    for (const name of ['tetra', 'fan', 'color_sphere2']) {
      const scene = readU3d(u3d(name));
      expect(scene.problems, name).toEqual([]);
      const mesh = [...scene.meshes.values()][0];
      const off = readOff(name);
      const to = matchTo(mesh.positions, off.vertices, 2e-3 * Math.max(...off.vertices.flat().map(Math.abs)));
      expect(to.filter((x) => x < 0), name).toEqual([]);
      expect(new Set(to).size, name).toBe(off.vertices.length);
      const read = Array.from({ length: mesh.faces.length / 3 }, (_, f) => turnedKey([0, 1, 2].map((k) => to[mesh.faces[f * 3 + k]]))).sort();
      expect(read, name).toEqual(off.faces.map(turnedKey).sort());
      if (off.colors) {
        // Every corner has its vertex's color: the reference encoder writes each color blue first.
        const cc = mesh.cornerColors!;
        for (let c = 0; c < mesh.faces.length; c++) for (let k = 0; k < 4; k++) expect(Math.abs(cc[c * 4 + k] * 255 - off.colors[to[mesh.faces[c]]][k])).toBeLessThan(0.6);
      }
    }
  });

  it('reads a U3D mesh written in several blocks, where the coder has halved its counts', () => {
    const g = modelGeometry(u3d('sphere5'), 'U3D');
    const s = summarize3d(g);
    const t = u3dTruth.models.sphere5;
    expect(g.problems).toEqual([]);
    expect([s.positions, s.faces, s.closed, s.partial]).toEqual([t.vertices, t.faces, true, false]);
    const p = g.meshes[0].positions;
    for (let i = 0; i < p.length; i += 3) expect(Math.abs(Math.hypot(p[i], p[i + 1], p[i + 2]) - 1)).toBeLessThan(1e-3);
    expect(Math.abs(s.area - t.area) / t.area).toBeLessThan(2e-3);
    expect(Math.abs(s.volume! - t.volume!) / t.volume!).toBeLessThan(3e-3);
    // Cut short, the file still gives what was read before the cut, and says it is not all.
    const cut = modelGeometry(u3d('sphere5').slice(0, 30000), 'U3D');
    expect(cut.partial || cut.problems.length > 0).toBe(true);
    expect(summarize3d(cut).faces).toBeGreaterThan(0);
    expect(summarize3d(cut).faces).toBeLessThan(t.faces);
  });

  it('puts a 3D model on a page, and describes, exports, pictures and measures it', async () => {
    const blank = withObjects(() => undefined);
    const added = await run('media.add3d', { file: u3d('color_sphere2'), page: 1, rect: { x0: 72, y0: 300, x1: 540, y1: 700 }, title: 'Colored sphere' }, blank);
    const list = (await run('media.list3d', {}, added.bytes)).report as Array<{ id: string; format: string; title?: string; hasPoster: boolean }>;
    expect(list.map((m) => [m.format, m.title, m.hasPoster])).toEqual([['U3D', 'Colored sphere', true]]);
    const id = list[0].id;
    expect(new Uint8Array((await run('media.extract3d', { id }, added.bytes)).files![0].data)).toEqual(u3d('color_sphere2'));
    const summary = (await run('media.model3d', { id }, added.bytes)).report as { faces: number; positions: number; closed: boolean; colors: boolean; area: number; volume: number };
    expect([summary.faces, summary.positions, summary.closed, summary.colors]).toEqual([320, 162, true, true]);
    expect(Math.abs(summary.area - u3dTruth.models.color_sphere2.area) / u3dTruth.models.color_sphere2.area).toBeLessThan(2e-3);
    // OBJ, with one vertex for each position here, as the colors are one to a position; and binary STL, 50 bytes a face.
    const obj = new TextDecoder().decode((await run('media.export3d', { id, as: 'obj' }, added.bytes)).files![0].data);
    const vLines = obj.split('\n').filter((l) => l.startsWith('v '));
    expect([vLines.length, obj.split('\n').filter((l) => l.startsWith('f ')).length]).toEqual([162, 320]);
    expect(vLines.every((l) => l.split(' ').length === 7 && /\.\d{6}$/.test(l))).toBe(true);
    const stl = (await run('media.export3d', { id, as: 'stl' }, added.bytes)).files![0];
    expect([stl.name, stl.data.length, new DataView(stl.data.buffer, stl.data.byteOffset).getUint32(80, true)]).toEqual(['model.stl', 84 + 320 * 50, 320]);
    const png = (await run('media.picture3d', { id, width: 200, height: 150 }, added.bytes)).files![0].data;
    expect(Array.from(png.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const geometry = unpackGeometry((await run('media.geometry3d', { id }, added.bytes)).files![0].data);
    expect([geometry.meshes.length, geometry.meshes[0].faces.length, !!geometry.meshes[0].cornerColors]).toEqual([1, 960, true]);
    // Measuring by where points fall in a picture: the middle of a centered sphere is on its front, and the distance is the core's own.
    const view = { yaw: 35, pitch: 25 };
    const points = [100, 75, 130, 90];
    const measured = (await run('measure.model3d', { id, points, width: 200, height: 150, ...view }, added.bytes)).report as { points: Array<{ point: number[] | null }>; legs: Array<{ units: number }>; total: number };
    const hits = [0, 2].map((i) => {
      const ray = rayAt(geometry, turntableCamera(geometry, view.yaw, view.pitch), 200, 150, points[i], points[i + 1]);
      return hitModel(geometry, ray.from, ray.dir)!.point;
    });
    expect(measured.points.map((p) => p.point)).toEqual(hits);
    expect(measured.total).toBeCloseTo(distance3d(hits[0], hits[1]).units, 9);
    // On the sphere's surface: its flat faces lie a little inside the round sphere they are cut from.
    expect(Math.hypot(...(measured.points[0].point as number[]))).toBeGreaterThan(0.97);
    expect(Math.hypot(...(measured.points[0].point as number[]))).toBeLessThan(1.001);
    await expect(run('measure.model3d', { id, points: [1, 2, 3] }, added.bytes)).rejects.toThrow(UsageError);
    await expect(run('media.add3d', { file: new TextEncoder().encode('not a model'), page: 1, rect: { x0: 0, y0: 0, x1: 10, y1: 10 } }, blank)).rejects.toThrow(UsageError);
    await expect(run('media.model3d', { id: '9-9' }, added.bytes)).rejects.toThrow(UsageError);
  });

  // PRC samples written by Asymptote 3.15, a PRC writer of its own, with their sources and the truth each is held to, made by
  // tools/prc_samples.mjs. One unit is one big point, as Asymptote writes it.
  const prcDir = fileURLToPath(new URL('./fixtures/prc/', import.meta.url));
  const prc = (name: string): Uint8Array => new Uint8Array(readFileSync(join(prcDir, `${name}.prc`)));
  type PrcTruth = Record<string, { positions?: number[][]; faces?: number[][]; color?: number[]; vertexColors?: number[][]; area?: number; volume?: number; control?: number[][][]; spheres?: Array<{ center: number[]; radius: number; color: number[] }> }>;
  const prcTruth = (JSON.parse(readFileSync(join(prcDir, 'truth.json'), 'utf8')) as { models: PrcTruth }).models;
  const at = (p: Float32Array, i: number): number[] => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
  const gap = (a: number[], b: number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  it('reads PRC tessellations exactly: positions, faces with their winding, and colors at the corners', () => {
    for (const name of ['mesh', 'mesh_colors', 'mesh_normals']) {
      const t = prcTruth[name];
      const g = modelGeometry(prc(name));
      expect([g.format, g.problems, g.meshes.length], name).toEqual(['PRC', [], 1]);
      expect(g.unitsScale).toBeCloseTo(0.0254 / 72, 12);
      const m = g.meshes[0];
      const to = Array.from({ length: m.positions.length / 3 }, (_, i) => t.positions!.findIndex((q) => gap(q, at(m.positions, i)) < 1e-9));
      expect(to.filter((x) => x < 0), name).toEqual([]);
      expect(new Set(to).size, name).toBe(t.positions!.length);
      const read = Array.from({ length: m.faces.length / 3 }, (_, f) => turnedKey([0, 1, 2].map((k) => to[m.faces[f * 3 + k]]))).sort();
      expect(read, name).toEqual(t.faces!.map(turnedKey).sort());
      if (t.color) expect(m.color, name).toEqual(t.color);
      if (t.vertexColors) for (let c = 0; c < m.faces.length; c++) expect(Array.from(m.cornerColors!.subarray(c * 4, c * 4 + 3)), name).toEqual(t.vertexColors[to[m.faces[c]]]);
      const s = summarize3d(g);
      expect(s.area, name).toBeCloseTo(t.area!, 9);
      if (t.volume) expect([s.closed, +s.volume!.toFixed(9)], name).toEqual([true, +t.volume.toFixed(9)]);
    }
  });

  it('reads PRC exact geometry: patches exact and compressed, PRC and NURBS spheres, a cylinder and a disc', () => {
    const control = prcTruth.patch.control!;
    const exact = readPrc(prc('patch_exact')).structures[0].contexts[0].bodies[0]!.faces[0].surface!;
    const compressed = readPrc(prc('patch')).structures[0].contexts[0].bodies[0]!.faces[0].surface!;
    expect([exact.type, exact.degreeU, exact.degreeV, compressed.type, compressed.degreeU]).toEqual([PRC.SURF_NURBS, 3, 3, PRC.SURF_NURBS, 3]);
    for (let i = 0; i < 4; i++)
      for (let j = 0; j < 4; j++) {
        expect(exact.points!.slice((i * 4 + j) * 4, (i * 4 + j) * 4 + 3)).toEqual(control[i][j]);
        // Compressed control points are rounded to steps of a tolerance the file gives, and come within one of them.
        expect(gap(compressed.points!.slice((i * 4 + j) * 4, (i * 4 + j) * 4 + 3), control[i][j])).toBeLessThan(compressed.step!);
      }
    for (const name of ['spheres', 'nurbs_spheres']) {
      const g = modelGeometry(prc(name));
      expect(g.problems, name).toEqual([]);
      for (const sp of prcTruth[name].spheres!) {
        const m = g.meshes.find((x) => x.color?.every((v, k) => Math.abs(v - sp.color[k]) < 1e-9))!;
        for (let i = 0; i < m.positions.length / 3; i++) expect(Math.abs(gap(at(m.positions, i), sp.center) - sp.radius) / sp.radius).toBeLessThan(1e-6);
        const s = summarize3d({ ...g, meshes: [m] });
        expect(s.closed, name).toBe(true);
        expect(Math.abs(s.area / (4 * Math.PI * sp.radius ** 2) - 1), name).toBeLessThan(0.01);
        expect(Math.abs(s.volume! / ((4 / 3) * Math.PI * sp.radius ** 3) - 1), name).toBeLessThan(0.02);
      }
    }
    const g = modelGeometry(prc('cylinder_disc'));
    const [cylinder, disc] = [
      [0, 0, 1, 1],
      [1, 0, 1, 1],
    ].map((c) => g.meshes.find((m) => m.color?.join() === c.join())!);
    for (let i = 0; i < cylinder.positions.length / 3; i++) {
      const p = at(cylinder.positions, i);
      expect(Math.abs(Math.hypot(p[0], p[1] - 3) - 1)).toBeLessThan(1e-6);
      expect(p[2]).toBeGreaterThan(-1e-6);
      expect(p[2]).toBeLessThan(1 + 1e-6);
    }
    for (let i = 0; i < disc.positions.length / 3; i++) {
      const p = at(disc.positions, i);
      expect(Math.abs(p[2])).toBeLessThan(1e-9);
      expect(Math.hypot(p[0] + 3, p[1])).toBeLessThan(1 + 1e-6);
    }
    expect(summarize3d({ ...g, meshes: [disc] }).area).toBeCloseTo(Math.PI, 1);
  });

  it('places PRC assemblies with their names and transforms, materials, lines and points', () => {
    const groups = modelGeometry(prc('groups'));
    expect(groups.meshes.map((m) => m.name)).toEqual(['root/first', 'root/second/surface']);
    // The patch drawn through scale(2,1,1), rotate(90,Z) and shift(5,0,0): x from 2 to 5, y from 0 to 6.
    const b = groups.meshes[1].positions;
    const xs = Array.from({ length: b.length / 3 }, (_, i) => b[i * 3]);
    const ys = Array.from({ length: b.length / 3 }, (_, i) => b[i * 3 + 1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map((v) => +v.toFixed(6) + 0)).toEqual([2, 5, 0, 6]);
    const material = modelGeometry(prc('material'));
    expect(material.meshes.map((m) => m.color!.map((v) => +v.toFixed(3)))).toEqual([
      [0.3, 0.4, 0.6, 1],
      [0, 1, 0, 0.502],
    ]);
    const wires = modelGeometry(prc('wires'));
    const red = wires.lines!.find((l) => l.color?.join() === '1,0,0,1')!;
    const ends = Array.from({ length: red.positions.length / 3 }, (_, i) => at(red.positions, i));
    for (const p of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [1, 1, 1]]) expect(Math.min(...ends.map((q) => gap(p, q)))).toBeLessThan(1e-9);
    expect(summarize3d(wires).segments).toBe(21);
    const points = modelGeometry(prc('points'));
    expect(points.points!.flatMap((l) => Array.from(l.positions))).toEqual([1, 2, 3, 4, 5, 6]);
    const tess = modelGeometry(prc('tessellated'));
    expect([tess.meshes.length, +summarize3d(tess).area.toFixed(12)]).toEqual([1, 2]);
    // Asymptote writes the line's start as (0, -8.9e-16, 0).
    expect(tess.lines!.flatMap((l) => Array.from(l.positions)).slice(0, 6).map((v) => +v.toFixed(9) + 0)).toEqual([0, 0, 0, 1, 1, 1]);
  });

  it('puts a PRC model on a page, and describes, exports, pictures and measures it', async () => {
    const blank = withObjects(() => undefined);
    const added = await run('media.add3d', { file: prc('spheres'), page: 1, rect: { x0: 72, y0: 300, x1: 540, y1: 700 }, title: 'Spheres' }, blank);
    const list = (await run('media.list3d', {}, added.bytes)).report as Array<{ id: string; format: string; title?: string; hasPoster: boolean }>;
    expect(list.map((m) => [m.format, m.title, m.hasPoster])).toEqual([['PRC', 'Spheres', true]]);
    const id = list[0].id;
    expect(new Uint8Array((await run('media.extract3d', { id }, added.bytes)).files![0].data)).toEqual(prc('spheres'));
    const summary = (await run('media.model3d', { id }, added.bytes)).report as { format: string; meshes: number; closed: boolean; area: number; problems: string[] };
    expect([summary.format, summary.meshes, summary.closed, summary.problems]).toEqual(['PRC', 2, true, []]);
    expect(Math.abs(summary.area / (5 * Math.PI) - 1)).toBeLessThan(0.01);
    const stl = (await run('media.export3d', { id, as: 'stl' }, added.bytes)).files![0];
    expect(new DataView(stl.data.buffer, stl.data.byteOffset).getUint32(80, true)).toBe(summarize3d(modelGeometry(prc('spheres'))).faces);
    expect(Array.from((await run('media.picture3d', { id, width: 120, height: 90 }, added.bytes)).files![0].data.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const view = { yaw: 35, pitch: 25 };
    const geometry = unpackGeometry((await run('media.geometry3d', { id }, added.bytes)).files![0].data);
    // Off the middle, which falls between the two spheres, onto the larger one.
    const measured = (await run('measure.model3d', { id, points: [44, 45, 50, 40], width: 120, height: 90, ...view }, added.bytes)).report as { points: Array<{ point: number[] | null }> };
    expect(measured.points[0].point).not.toBeNull();
    const ray = rayAt(geometry, turntableCamera(geometry, view.yaw, view.pitch), 120, 90, 44, 45);
    expect(measured.points[0].point).toEqual(hitModel(geometry, ray.from, ray.dir)!.point);
    // Lines go out as OBJ lines, and come back from the packed geometry the 3D view reads.
    const withLines = await run('media.add3d', { file: prc('wires'), page: 1, rect: { x0: 72, y0: 300, x1: 540, y1: 700 } }, blank);
    const obj = new TextDecoder().decode((await run('media.export3d', { id: '1-0', as: 'obj' }, withLines.bytes)).files![0].data);
    expect(obj.split('\n').filter((l) => l.startsWith('l ')).length).toBe(21);
    expect(summarize3d(unpackGeometry((await run('media.geometry3d', { id: '1-0' }, withLines.bytes)).files![0].data)).segments).toBe(21);
  });

  it('draws one configuration of a PRC product made in several: the one asked for, else the default', async () => {
    // Asymptote writes no configurations, so its assembly is made into a product (a container, 4) of two configurations (8), the
    // second marked the default (1) and shown, the first hidden, as CAD exporters write them: one holds the patch, the other the
    // triangles.
    const file = readPrc(prc('groups'));
    const fs = file.structures[0];
    const [second, root] = fs.occurrences;
    const occurrence = (name: string, flags: number, behaviour: number, sons: number[], part = -1): PrcOccurrence => ({ name, graphics: { layer: -1, style: -1, behaviour }, part, prototype: -1, external: -1, sons, location: null, flags, overrides: [] });
    fs.occurrences = [second, occurrence('Triangles', 8, 0, [], root.part), occurrence('Patch', 9, 1, [0]), occurrence('Product', 4, 0, [1, 2])];
    file.roots = [{ structure: 0, occurrence: 3 }];
    const drawn = placePrc(file);
    expect([drawn.configurations, drawn.configuration, drawn.meshes.map((m) => m.name), drawn.complete]).toEqual([['Triangles', 'Patch'], 'Patch', ['Product/Patch/second/surface'], true]);
    // One asked for is drawn though its own flag hides it; a name the product does not have gives the default.
    const chosen = placePrc(file, { configuration: 'Triangles' });
    expect([chosen.configuration, chosen.meshes.map((m) => m.name)]).toEqual(['Triangles', ['Product/Triangles/first']]);
    expect(placePrc(file, { configuration: 'Other' }).configuration).toBe('Patch');
    // With none marked the default, the first.
    fs.occurrences[2].flags = 8;
    expect(placePrc(file).configuration).toBe('Triangles');
    // The 3D view gets the choice with the geometry.
    const g = { ...modelGeometry(prc('groups')), configurations: ['Triangles', 'Patch'], configuration: 'Patch' };
    expect([unpackGeometry(packGeometry(g)).configurations, unpackGeometry(packGeometry(g)).configuration]).toEqual([['Triangles', 'Patch'], 'Patch']);
    expect(summarize3d(g).configurations).toEqual(['Triangles', 'Patch']);
    // A model with no configurations says so when one is asked for.
    const added = await run('media.add3d', { file: prc('groups'), page: 1, rect: { x0: 72, y0: 300, x1: 540, y1: 700 } }, withObjects(() => undefined));
    await expect(run('media.model3d', { id: '1-0', configuration: 'A' }, added.bytes)).rejects.toThrow('The model has no configurations to choose from');
    expect(((await run('media.model3d', { id: '1-0' }, added.bytes)).report as { configurations?: string[] }).configurations).toBeUndefined();
  });

  /** The first page's 3D annotation of a PDF, and its 3D stream. */
  const model3dIn = (doc: PdfDocument): { annot: PdfDict; stream: PdfStream } => {
    const annot = doc.dictOf(doc.arrayOf(pagesOf(doc).page(0).dict.get('Annots'))![0])!;
    return { annot, stream: doc.resolve(annot.get('3DD')) as PdfStream };
  };
  const near = (a: readonly number[], b: readonly number[], tol: number): boolean => a.every((v, i) => Math.abs(v - b[i]) <= tol);

  it('opens a model as the view its PDF opens with says, which for one Folio put there is its picture’s own camera', async () => {
    const added = await run('media.add3d', { file: u3d('color_sphere2'), page: 1, rect: { x0: 72, y0: 300, x1: 372, y1: 500 } }, withObjects(() => undefined));
    const listed = (await run('media.list3d', {}, added.bytes)).report as Array<{ id: string; views: string[]; defaultView?: string }>;
    expect([listed[0].views, listed[0].defaultView]).toEqual([['Default'], 'Default']);
    const id = listed[0].id;
    // The view is the picture's camera, listed among the model's views, its camera to world matrix's columns left, up and forward, then
    // where the camera is, as SolidWorks writes them; and a parallel projection bound to the smaller side, as the picture is drawn.
    const doc = PdfDocument.load(added.bytes!);
    const { annot, stream } = model3dIn(doc);
    expect(doc.dictOf(annot.get('3DV'))).toBe(doc.dictOf(doc.arrayOf(stream.dict.get('VA'))![0]));
    const g = modelGeometry(u3d('color_sphere2'));
    const turned = turntableCamera(g);
    const c2w = doc.arrayOf(doc.dictOf(annot.get('3DV'))!.get('C2W'))!.map((v) => doc.numberOf(v, NaN));
    // Folio's writer keeps six decimals.
    expect(near(c2w, [...turned.right.map((v) => -v), ...turned.up, ...turned.forward, ...turned.eye], 1e-6)).toBe(true);
    const read = read3D(doc, id)!;
    const camera = cameraFor(read.views[read.defaultView], g);
    for (const k of ['eye', 'forward', 'up', 'right'] as const) expect(near(camera[k], turned[k], 1e-6), k).toBe(true);
    expect([camera.projection.kind, camera.projection.binding, Math.abs(camera.orbit / turned.orbit - 1) < 1e-6]).toEqual(['orthographic', 'Min', true]);
    expect(Math.abs((camera.projection as { scale: number }).scale / (turned.projection as { scale: number }).scale - 1)).toBeLessThan(1e-6);
    // What readers without 3D see is that camera's picture: the poster, drawn again from the view as read, differs at most in a few
    // pixels along edges, from the rounding of its numbers.
    const poster = doc.resolve(doc.dictOf(doc.dictOf(doc.dictOf(annot.get('AP'))!.get('N'))!.get('Resources'))!.get('XObject')) as PdfDict;
    const image = doc.resolve(poster.get('Im0')) as PdfStream;
    const [pw, ph] = [doc.numberOf(image.dict.get('Width'), 0), doc.numberOf(image.dict.get('Height'), 0)];
    const posterPixels = doc.streamData(image);
    const again = drawModel(g, pw, ph, camera).data;
    let off = 0;
    for (let i = 0; i < again.length; i += 3) if (Math.max(...[0, 1, 2].map((k) => Math.abs(again[i + k] - posterPixels[i + k]))) > 40) off++;
    expect(off / (pw * ph)).toBeLessThan(2e-3);
    // Its picture and measures come from that camera when no other is asked for.
    const png = (await run('media.picture3d', { id, width: 160, height: 120 }, added.bytes)).files![0].data;
    expect(png).toEqual(encodePng({ width: 160, height: 120, components: 3, data: drawModel(g, 160, 120, camera).data }));
    const measured = (await run('measure.model3d', { id, points: [80, 60], width: 160, height: 120 }, added.bytes)).report as { points: Array<{ point: number[] | null }>; view?: string };
    const ray = rayAt(g, camera, 160, 120, 80, 60);
    expect([measured.view, measured.points[0].point]).toEqual(['Default', hitModel(g, ray.from, ray.dir)!.point]);
    // Turned and tilted as asked, in place of the view's camera.
    const tilted = (await run('measure.model3d', { id, points: [80, 60], width: 160, height: 120, yaw: 120, pitch: -10 }, added.bytes)).report as { points: Array<{ point: number[] | null }> };
    const other = rayAt(g, turntableCamera(g, 120, -10), 160, 120, 80, 60);
    expect(tilted.points[0].point).toEqual(hitModel(g, other.from, other.dir)!.point);
  });

  it('offers the views a PDF gives a model, and reads, pictures and measures it as the one asked for', async () => {
    const added = await run('media.add3d', { file: u3d('color_sphere2'), page: 1, rect: { x0: 72, y0: 300, x1: 372, y1: 500 } }, withObjects(() => undefined));
    const g = modelGeometry(u3d('color_sphere2'));
    const doc = PdfDocument.load(added.bytes!);
    const { annot, stream } = model3dIn(doc);
    // A view from a point, one from above bound to the height, one that hides the sphere's node, and one that fades it and moves it.
    const side = turntableCamera(g, 0, 0);
    const front: Camera3d = { ...side, projection: { kind: 'perspective', fov: 40, binding: 'Min' } };
    const top: Camera3d = { ...turntableCamera(g, 0, 89), projection: { kind: 'orthographic', scale: 0.3, binding: 'H' } };
    const node = (name: string, entries: Record<string, PdfObject>): PdfDict => new PdfDict({ Type: N('3DNode'), N: Str(name), ...entries });
    const hidden = viewDict('Hidden', side);
    hidden.set('NA', [node('VcgMesh01', { V: false })]);
    const moved = viewDict('Moved', side);
    moved.set('NA', [node('VcgMesh01', { O: 0.5, M: [1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 20, 30] }), node('Nothing here', { V: false })]);
    stream.dict.set('VA', [...doc.arrayOf(stream.dict.get('VA'))!, ...[viewDict('Front', front), viewDict('Top', top), hidden, moved].map((v) => doc.alloc(v))]);
    // The annotation leaves the view it opens with to the stream, which names it by its internal name.
    annot.delete('3DV');
    stream.dict.set('DV', Str('Top'));
    const bytes = saveDocument(doc);
    const listed = (await run('media.list3d', {}, bytes)).report as Array<{ id: string; views: string[]; defaultView?: string }>;
    expect([listed[0].views, listed[0].defaultView]).toEqual([['Default', 'Front', 'Top', 'Hidden', 'Moved'], 'Top']);
    const id = listed[0].id;
    const geometryOf = async (params: Record<string, unknown>): Promise<Geometry3d> => unpackGeometry((await run('media.geometry3d', { id, ...params }, bytes)).files![0].data);
    // With none asked for, the one it opens with; another on asking, by name.
    const opened = await geometryOf({});
    const projected = opened.presentation!.camera.projection as { kind: string; scale: number; binding: string };
    expect([opened.view, opened.presentation?.view, opened.presentation?.views.length, projected.kind, projected.binding]).toEqual(['Top', 'Top', 5, 'orthographic', 'H']);
    expect(projected.scale).toBeCloseTo(0.3, 12);
    const fromFront = await geometryOf({ view: 'Front' });
    const camera = fromFront.presentation!.camera;
    expect([camera.projection.kind, camera.projection.binding, (camera.projection as { fov: number }).fov]).toEqual(['perspective', 'Min', 40]);
    // Measuring from a point: the rays the core casts, and each point found is drawn where it was clicked.
    const measured = (await run('measure.model3d', { id, view: 'Front', points: [100, 75, 120, 80], width: 200, height: 150 }, bytes)).report as { points: Array<{ point: number[] | null }>; view: string };
    expect(measured.view).toBe('Front');
    [[100, 75], [120, 80]].forEach(([x, y], i) => {
      const ray = rayAt(fromFront, camera, 200, 150, x, y);
      expect(measured.points[i].point).toEqual(hitModel(fromFront, ray.from, ray.dir)!.point);
      const q = projectPoint(camera, 200, 150, measured.points[i].point!)!;
      expect(near([q.x, q.y], [x, y], 1e-6)).toBe(true);
    });
    // Node settings: hidden, the sphere is gone; faded and moved, it is half opaque, 10, 20 and 30 along; a setting for a node the
    // model does not have is said.
    expect(((await run('media.model3d', { id, view: 'Hidden' }, bytes)).report as { faces: number }).faces).toBe(0);
    const movedG = await geometryOf({ view: 'Moved' });
    expect(movedG.meshes[0].opacity).toBe(0.5);
    expect(near(movedG.bounds!.min, g.bounds!.min.map((v, k) => v + [10, 20, 30][k]), 1e-4)).toBe(true);
    expect(movedG.problems.some((p) => p.includes('1 node Folio does not draw'))).toBe(true);
    // Each view pictured; a view the PDF does not have is refused, naming those it has.
    expect(Array.from((await run('media.picture3d', { id, view: 'Front', width: 80, height: 60 }, bytes)).files![0].data.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    await expect(run('media.model3d', { id, view: 'Side' }, bytes)).rejects.toThrow('"Default", "Front", "Top", "Hidden", "Moved"');
  });

  it('shows a PRC model’s parts as a view sets them, by the names SolidWorks gives them, and as their show flags pass down', () => {
    // groups.prc made into a product of two configurations, as CAD exporters write them, each holding an instance of the same occurrence
    // ("second"); the first configuration also holds the root's part ("first").
    const file = readPrc(prc('groups'));
    const fs = file.structures[0];
    const [second, root] = fs.occurrences;
    const occurrence = (name: string, flags: number, behaviour: number, sons: number[], part = -1): PrcOccurrence => ({ name, graphics: { layer: -1, style: -1, behaviour }, part, prototype: -1, external: -1, sons, location: null, flags, overrides: [] });
    fs.occurrences = [second, occurrence('Triangles', 8, 1, [0], root.part), occurrence('Patch', 9, 1, [0]), occurrence('Product', 4, 0, [1, 2])];
    file.roots = [{ structure: 0, occurrence: 3 }];
    // SolidWorks names a node by its occurrence's name and an identifier, and a feature by its name, its identifier and its part's.
    const id = (k: number): string => `8e686d54d603bfdaf12149cfa36b584da0${k.toString(16).padStart(4, '0')}`;
    expect(splitNodeName(`second.${id(1)}`)).toEqual({ base: 'second', id: id(1) });
    expect(splitNodeName('Part.1')).toEqual({ base: 'Part.1', id: '' });
    const names = (nodes?: Node3dState[], configuration?: string): [string | undefined, string[]] => {
      const placed = placePrc(file, { nodes, configuration });
      return [placed.configuration, placed.meshes.map((m) => m.name)];
    };
    expect(names()).toEqual(['Patch', ['Product/Patch/second/surface']]);
    // The configuration a view shows is drawn; the same name in each configuration is told apart by where it is listed, and by which is
    // not yet taken: here the second configuration's "second" is hidden, and the first's shown.
    const view: Node3dState[] = [
      { name: `Triangles.${id(10)}`, visible: false },
      { name: `second.${id(11)}`, visible: true },
      { name: `Patch.${id(20)}`, visible: true },
      { name: `second.${id(21)}`, visible: false },
      { name: `DetailItem1.${id(30)}${id(21)}`, visible: true },
    ];
    expect(names(view)).toEqual(['Patch', []]);
    expect(placePrc(file, { nodes: view }).problems.some((p) => p.includes('1 node Folio does not draw, such as markup ("DetailItem1")'))).toBe(true);
    // A feature is told apart by its part's identifier, wherever it is listed: the patch of the second configuration's "second", hidden
    // though listed right after the first's.
    const features: Node3dState[] = [
      { name: `Patch.${id(20)}`, visible: true },
      { name: `second.${id(21)}`, visible: true },
      { name: `Triangles.${id(10)}`, visible: false },
      { name: `second.${id(11)}`, visible: true },
      { name: `surface.${id(22)}${id(21)}`, visible: false },
    ];
    expect(names(features)).toEqual(['Patch', []]);
    // An occurrence that hides itself but gives its sons its show state (SonHeritShow alone) hides all under it, as SolidWorks' own views
    // list it; shown by a view, all under it shows, whatever the view says of them.
    second.graphics.behaviour = 2;
    expect(names()).toEqual(['Patch', []]);
    expect(names([{ name: `Patch.${id(20)}`, visible: true }, { name: `second.${id(21)}`, visible: true }, { name: `surface.${id(22)}${id(21)}`, visible: false }])).toEqual(['Patch', ['Product/Patch/second/surface']]);
    second.graphics.behaviour = 1;
    // A configuration asked for that the view hides is drawn as the file gives it; the view's opacity and place apply where it shows.
    expect(names(view, 'Triangles')).toEqual(['Triangles', ['Product/Triangles/first', 'Product/Triangles/second/surface']]);
    const faded = placePrc(file, { nodes: [{ name: 'Patch', visible: true, opacity: 0.25, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1, 100, 0, 0] }] });
    const plain = placePrc(file);
    expect(faded.meshes.map((m) => m.opacity)).toEqual([0.25]);
    expect(faded.meshes[0].positions[0] - plain.meshes[0].positions[0]).toBeCloseTo(100, 4);
  });

  it('draws a configuration asked for that the view hides as the first of the PDF’s other views that shows it does, else as the file gives it', () => {
    // groups.prc made into a product of two configurations as SolidWorks writes them: each holds an instance of "second", which its
    // flags hide everywhere (it gives its sons its show state and has none of its own), and each configuration has a view of its own,
    // listing every node as the flags give it and then showing that configuration's parts again.
    const file = readPrc(prc('groups'));
    const fs = file.structures[0];
    const [second, root] = fs.occurrences;
    const occurrence = (name: string, flags: number, behaviour: number, sons: number[], part = -1): PrcOccurrence => ({ name, graphics: { layer: -1, style: -1, behaviour }, part, prototype: -1, external: -1, sons, location: null, flags, overrides: [] });
    fs.occurrences = [second, occurrence('Triangles', 8, 1, [0], root.part), occurrence('Patch', 9, 1, [0]), occurrence('Product', 4, 0, [1, 2])];
    file.roots = [{ structure: 0, occurrence: 3 }];
    second.graphics.behaviour = 2;
    const id = (k: number): string => `8e686d54d603bfdaf12149cfa36b584da0${k.toString(16).padStart(4, '0')}`;
    const listed: Node3dState[] = [
      { name: `Triangles.${id(10)}`, visible: false },
      { name: `second.${id(11)}`, visible: false },
      { name: `Patch.${id(20)}`, visible: false },
      { name: `second.${id(21)}`, visible: false },
    ];
    const showsPatch: Node3dState[] = [...listed, { name: `Patch.${id(20)}`, visible: true }, { name: `second.${id(21)}`, visible: true }];
    // The other configuration's view also fades and moves its part, which is not taken when it is drawn while another view applies.
    const showsTriangles: Node3dState[] = [...listed, { name: `Triangles.${id(10)}`, visible: true }, { name: `second.${id(11)}`, visible: true, opacity: 0.5, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1, 100, 0, 0] }];
    const views = [{ name: 'Patch view', nodes: showsPatch }, { name: 'Triangles view', nodes: showsTriangles }, { name: 'Again', nodes: showsTriangles }];
    const names = (placed: ReturnType<typeof placePrc>): [string | undefined, string[], string | undefined] => [placed.configuration, placed.meshes.map((m) => m.name), placed.configurationView];
    const patchShown = placePrc(file, { nodes: showsPatch });
    expect(names(patchShown)).toEqual(['Patch', ['Product/Patch/second/surface'], undefined]);
    // Asked for while the other's view applies, and with no view that shows it: as the file gives it, its "second" hidden by its flags.
    expect(names(placePrc(file, { nodes: showsPatch, configuration: 'Triangles' }))).toEqual(['Triangles', ['Product/Triangles/first'], undefined]);
    expect(names(placePrc(file, { nodes: showsPatch, configuration: 'Triangles', otherViews: views.slice(0, 1) }))).toEqual(['Triangles', ['Product/Triangles/first'], undefined]);
    // With the PDF's other views: as the first that shows it shows its parts, without that view's opacity or places.
    const asked = placePrc(file, { nodes: showsPatch, configuration: 'Triangles', otherViews: views });
    expect(names(asked)).toEqual(['Triangles', ['Product/Triangles/first', 'Product/Triangles/second/surface'], 'Triangles view']);
    const surface = asked.meshes.find((m) => m.name === 'Product/Triangles/second/surface')!;
    expect([surface.opacity, Array.from(surface.positions)]).toEqual([undefined, Array.from(patchShown.meshes[0].positions)]);
    // The configuration the view shows, or none asked for, is drawn as the view shows it; and read with no view, as the file gives it.
    expect(names(placePrc(file, { nodes: showsPatch, otherViews: views }))).toEqual(['Patch', ['Product/Patch/second/surface'], undefined]);
    const own = placePrc(file, { nodes: showsTriangles, configuration: 'Triangles', otherViews: views });
    expect([own.configurationView, own.meshes.find((m) => m.name === 'Product/Triangles/second/surface')?.opacity]).toEqual([undefined, 0.5]);
    expect(names(placePrc(file, { configuration: 'Triangles', otherViews: views }))).toEqual(['Triangles', ['Product/Triangles/first'], undefined]);
    // Through the geometry the commands hand on: the PDF's views, the one applied left out of the others, and the view the parts came
    // from kept in the summary and in the geometry packed for the 3D view.
    const asView = (name: string, nodes: Node3dState[]): View3d => ({ name, nodes, resetNodes: false, notes: [] });
    const pdfViews = views.map((v) => asView(v.name, v.nodes));
    const g = prcGeometry(file, { view: pdfViews[0], configuration: 'Triangles', views: pdfViews });
    expect([g.view, g.configuration, g.configurationView, g.meshes.length]).toEqual(['Patch view', 'Triangles', 'Triangles view', 2]);
    expect([summarize3d(g).configurationView, unpackGeometry(packGeometry(g)).configurationView]).toEqual(['Triangles view', 'Triangles view']);
    expect(prcGeometry(file, { view: pdfViews[0], configuration: 'Triangles' }).configurationView).toBeUndefined();
  });

  it('turns, moves and zooms a camera any way, and measures exactly where it draws', () => {
    const g = modelGeometry(u3d('color_sphere2'));
    const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const projections: Camera3d['projection'][] = [{ kind: 'orthographic', scale: 0.4, binding: 'W' }, { kind: 'perspective', fov: 35, binding: 'H' }];
    for (const projection of projections) {
      // Over the pole and round, zoomed and moved: no up stays fixed.
      let c: Camera3d = { ...turntableCamera(g, 20, 40), projection };
      const center = (k: Camera3d): number[] => k.eye.map((v, i) => v + k.forward[i] * k.orbit);
      const before = center(c);
      c = orbitCamera(orbitCamera(c, 37, -71), -150, 200);
      expect(near(center(c), before, 1e-9)).toBe(true);
      c = panCamera(zoomCamera(c, 1.3), 12, -7, 300, 200);
      expect([dot(c.forward, c.forward), dot(c.up, c.up), dot(c.right, c.right)].every((v) => Math.abs(v - 1) < 1e-9)).toBe(true);
      expect([dot(c.forward, c.up), dot(c.up, c.right), dot(c.right, c.forward)].every((v) => Math.abs(v) < 1e-9)).toBe(true);
      const right = [c.forward[1] * c.up[2] - c.forward[2] * c.up[1], c.forward[2] * c.up[0] - c.forward[0] * c.up[2], c.forward[0] * c.up[1] - c.forward[1] * c.up[0]];
      expect(near(c.right, right, 1e-9)).toBe(true);
      // Panning moves the picture by as many pixels as the pointer.
      const p = Array.from(g.meshes[0].positions.subarray(0, 3));
      const q0 = projectPoint(c, 300, 200, p)!;
      const q1 = projectPoint(panCamera(c, 5, 3, 300, 200), 300, 200, center(c))!;
      const qc = projectPoint(c, 300, 200, center(c))!;
      expect(near([q1.x - qc.x, q1.y - qc.y], [5, 3], 1e-6)).toBe(true);
      // The ray through where a point is drawn passes through it; WebGL's matrix draws it there too.
      const ray = rayAt(g, c, 300, 200, q0.x, q0.y);
      const t = dot(p.map((v, i) => v - ray.from[i]), ray.dir);
      expect(near(ray.from.map((v, i) => v + ray.dir[i] * t), p, 1e-9)).toBe(true);
      const m = clipMatrix(c, 300, 200, g);
      const clip = [0, 1, 2, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
      expect(near([((clip[0] / clip[3] + 1) / 2) * 300, ((1 - clip[1] / clip[3]) / 2) * 200], [q0.x, q0.y], 2e-3)).toBe(true);
      expect(Math.abs(clip[2] / clip[3])).toBeLessThan(1);
    }
    // A camera written as a view's matrix comes back as it was.
    const c = turntableCamera(g, 10, 20);
    const back = cameraFromMatrix(matrixOfCamera(c), c.orbit, c.projection)!;
    for (const k of ['eye', 'forward', 'up', 'right'] as const) expect(near(back[k], c[k], 1e-12), k).toBe(true);
  });

  it('reads damaged PRC files as far as they go, or says why not', () => {
    for (const name of ['groups', 'tubes', 'mesh_colors', 'nurbs_spheres']) {
      const bytes = prc(name);
      for (let cut = 0; cut < bytes.length; cut += Math.max(1, Math.floor(bytes.length / 37))) {
        for (const copy of [bytes.slice(0, cut), bytes.map((v, i) => (i === cut ? v ^ 0x5a : v))]) {
          try {
            const g = modelGeometry(copy, 'PRC');
            summarize3d(g);
            if (copy.length < bytes.length) expect(g.problems.length, `${name} cut at ${cut}`).toBeGreaterThan(0);
          } catch (e) {
            expect(e, `${name} at ${cut}`).toBeInstanceOf(Error);
            expect((e as Error).message.length).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it('fills trimmed faces: a plane with a hole, from curves in its parameters or its edges, and part of a cylinder', () => {
    const polyline = (points: number[][]): PrcCurve => ({ type: PRC.CRV_PolyLine, is3d: false, transform: null, interval: [0, points.length - 1], a: 1, b: 0, points: points.flatMap((p) => [p[0], p[1], 0]) });
    const circle: PrcCurve = { type: PRC.CRV_Circle, is3d: false, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5, 0, 0, 1], interval: [0, 2 * Math.PI], a: 1, b: 0, radius: 1 };
    const square = polyline([
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
      [-2, -2],
    ]);
    const plane: PrcSurface = { type: PRC.SURF_Plane, transform: null, domain: [-12345, -12345, 12345, 12345], swap: false, ua: 1, va: 1, ub: 0, vb: 0 };
    const area = (f: PrcFace): number => {
      const t = tessellateFace(f);
      if (typeof t === 'string') throw new Error(t);
      let a = 0;
      for (let k = 0; k < t.triangles.length; k += 3) {
        const [p, q, r] = [0, 1, 2].map((d) => t.positions.slice(t.triangles[k + d] * 3, t.triangles[k + d] * 3 + 3));
        const u = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
        const v = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
        a += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
      }
      return a;
    };
    const coedge = (uv: PrcCurve): PrcFace['loops'][number][number] => ({ edge: null, uv, sense: 1, uvSense: 1 });
    // A 4 by 4 square with a hole of radius 1 off its middle: the hole's polygon of 36 sides leaves 16 - 18 sin 10 degrees.
    expect(area({ surface: plane, loops: [[coedge(square)], [coedge(circle)]], outer: 0, orientation: 1 })).toBeCloseTo(16 - 18 * Math.sin(Math.PI / 18), 9);
    // The same outline from the plane's 3D edges, the plane stood upright.
    const upright: PrcSurface = { ...plane, transform: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1] };
    const edges = (pts: number[][]): PrcFace['loops'][number] =>
      pts.slice(0, -1).map((p, i) => ({ edge: { curve: { type: PRC.CRV_PolyLine, is3d: true, transform: null, interval: [0, 1] as [number, number], a: 1, b: 0, points: [p[0], 0, p[1], pts[i + 1][0], 0, pts[i + 1][1]] } }, uv: null, sense: 1, uvSense: 1 }));
    const outline = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
      [-2, -2],
    ];
    expect(area({ surface: upright, loops: [edges(outline)], outer: 0, orientation: 1 })).toBeCloseTo(16, 9);
    // Half a cylinder of radius 2 and height 3, trimmed in its parameters, divided finely enough to stay round: 6 pi.
    const cylinder: PrcSurface = { type: PRC.SURF_Cylinder, transform: null, domain: [0, 0, 2 * Math.PI, 3], swap: false, ua: 1, va: 1, ub: 0, vb: 0, radius: 2 };
    const halfOutline = [
      [0, 0],
      [Math.PI, 0],
      [Math.PI, 3],
      [0, 3],
      [0, 0],
    ];
    expect(Math.abs(area({ surface: cylinder, loops: [[coedge(polyline(halfOutline))]], outer: 0, orientation: 1 }) / (6 * Math.PI) - 1)).toBeLessThan(0.005);
    // A loop Folio cannot place is said, not guessed.
    expect(tessellateFace({ surface: cylinder, loops: [edges(outline)], outer: 0, orientation: 1 })).toMatch(/trimmed face/);
  });

  it('measures on a map, over the surface of the earth', async () => {
    // One degree of longitude across the map at the equator, and one of latitude up it.
    const bytes = withObjects((d) => {
      const measure = new PdfDict({ Type: N('Measure'), Subtype: N('GEO'), GPTS: [0, 0, 1, 0, 1, 1, 0, 1], LPTS: [0, 0, 0, 1, 1, 1, 1, 0], GCS: new PdfDict({ Type: N('GEOGCS'), EPSG: 4326 }) });
      pagesOf(d).page(0).dict.set('VP', [new PdfDict({ Type: N('Viewport'), Name: Str('Atlas'), BBox: [100, 100, 500, 500], Measure: measure })]);
    });
    const maps = (await run('measure.geoMaps', {}, bytes)).report as Array<{ name: string; epsg: number; points: unknown[] }>;
    expect(maps[0]).toMatchObject({ name: 'Atlas', epsg: 4326 });
    expect(maps[0].points).toHaveLength(4);
    const across = (await run('measure.geo', { page: 1, points: [100, 100, 500, 100] }, bytes)).report as { meters: number; coordinates: Array<{ lat: number; lon: number }> };
    expect(across.coordinates[0].lat).toBeCloseTo(0, 6);
    expect(across.coordinates[1].lon).toBeCloseTo(1, 6);
    // A degree along the equator on a sphere of the mean radius is about 111.195 km.
    expect(across.meters / 1000).toBeCloseTo(111.195, 2);
    const square = (await run('measure.geo', { page: 1, points: [100, 100, 300, 100, 300, 300, 100, 300] }, bytes)).report as { squareMeters: number };
    expect(square.squareMeters / 1e6).toBeGreaterThan(3085);
    expect(square.squareMeters / 1e6).toBeLessThan(3095);
    await expect(run('measure.geo', { page: 1, points: [10, 10, 20, 20] }, bytes)).rejects.toThrow(/not on a map/);
    await expect(run('measure.geo', { page: 1, points: [100] }, bytes)).rejects.toThrow(/two points/);
    expect(greatCircle({ lat: 51.5074, lon: -0.1278 }, { lat: 48.8566, lon: 2.3522 }) / 1000).toBeCloseTo(343.5, 0);
  });

  it('finds colors with more ink than a press can take', async () => {
    const bytes = withObjects((d) => {
      const content = '0.9 0.9 0.9 0.9 k 50 50 100 100 re f\n0.2 0.2 0.2 0.2 k 200 50 100 100 re f\n0.5 g 350 50 100 100 re f\n';
      pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode(content));
    });
    const r = (await run('production.inkLimit', { limit: 300 }, bytes)).report as { highest: number; findings: Array<{ total: number; kind: string; rect: { x0: number } }> };
    expect(r.highest).toBe(360);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ total: 360, kind: 'shape' });
    expect(r.findings[0].rect.x0).toBeCloseTo(50);
    expect(((await run('production.inkLimit', { limit: 380 }, bytes)).report as { findings: unknown[] }).findings).toEqual([]);
  });

  it('attaches a file as a comment', async () => {
    const out = await run('comments.add', { type: 'FileAttachment', page: 1, rect: '100,100,118,122', file: new TextEncoder().encode('notes'), fileName: 'notes.txt', contents: 'notes.txt' });
    const list = (await run('comments.list', {}, out.bytes!)).report as Array<{ type: string; contents: string }>;
    expect(list.some((c) => c.type === 'FileAttachment' && c.contents === 'notes.txt')).toBe(true);
    await expect(run('comments.add', { type: 'FileAttachment', page: 1, rect: '100,100,118,122' })).rejects.toThrow(/Choose a file/);
  });

  it('holds to approved algorithms where an organization asks', () => {
    expect(() => assertApprovedAlgorithms('protect.encrypt', { cipher: 'rc4-128' })).toThrow(/approved/);
    expect(() => assertApprovedAlgorithms('protect.encrypt', { cipher: 'aes-256' })).not.toThrow();
    expect(() => assertApprovedAlgorithms('sign.sign', { hash: 'SHA-1' })).toThrow(/approved/);
    expect(() => assertApprovedAlgorithms('sign.sign', { hash: 'SHA-256' })).not.toThrow();
    expect(() => assertApprovedAlgorithms('workflow.run', { workflow: { steps: [{ action: 'encrypt', params: { cipher: 'rc4-40' } }] } })).toThrow(/approved/);
    expect(() => assertApprovedAlgorithms('pages.rotate', {})).not.toThrow();
  });
});

describe('marks from other programs', () => {
  const body = 'BT /F1 12 Tf 72 700 Td (Body stays) Tj ET\n';
  const withContent = (mark: string, extra?: (d: PdfDocument, res: PdfDict) => void): Uint8Array => {
    const d = PdfDocument.create();
    const { dict: page } = pagesOf(d).addPage();
    const res = pagesOf(d).resources(page);
    res.set('Font', new PdfDict({ F1: new PdfDict({ Type: N('Font'), Subtype: N('Type1'), BaseFont: N('Helvetica') }) }));
    extra?.(d, res);
    pagesOf(d).setContentBytes(page, new TextEncoder().encode(`${body}${mark}`));
    return saveDocument(d);
  };
  const content = (b: Uint8Array): string => {
    const d = load(b);
    return new TextDecoder('latin1').decode(pagesOf(d).contentBytes(pagesOf(d).page(0).dict));
  };

  it('finds a watermark marked in line, among other content', async () => {
    const r = await run('edit.removeAdded', { kind: 'watermark' }, withContent('/Artifact <</Subtype /Watermark /Type /Pagination>> BDC q 0.5 g BT /F1 48 Tf 100 400 Td (WATERMARK) Tj ET Q EMC\n'));
    expect(content(r.bytes!)).not.toContain('WATERMARK');
    expect(content(r.bytes!)).toContain('Body stays');
  });

  it('finds one marked through the page\'s properties', async () => {
    const r = await run('edit.removeAdded', { kind: 'headerFooter' }, withContent('/Artifact /P0 BDC BT /F1 9 Tf 72 30 Td (Page 1 of 9) Tj ET EMC\n', (_d, res) => res.set('Properties', new PdfDict({ P0: new PdfDict({ Type: N('Pagination'), Subtype: N('Footer') }) }))));
    expect(content(r.bytes!)).not.toContain('Page 1 of 9');
    expect(content(r.bytes!)).toContain('Body stays');
  });

  it('finds a form that labels itself, as Acrobat\'s do', async () => {
    const r = await run('edit.removeAdded', { kind: 'background' }, withContent('q /Fm0 Do Q\n', (d, res) => {
      const form = newStream(new TextEncoder().encode('1 0 0 rg 0 0 612 792 re f\n'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 612, 792], PieceInfo: new PdfDict({ ADBE_CompoundType: new PdfDict({ Private: N('Background') }) }) }));
      res.set('XObject', new PdfDict({ Fm0: d.alloc(form) }));
    }));
    expect(content(r.bytes!)).not.toContain('/Fm0 Do');
    expect(content(r.bytes!)).toContain('Body stays');
  });

  it('finds watermark annotations, and says so when there is nothing marked', async () => {
    const d = load(withContent(''));
    const page = pagesOf(d).page(0).dict;
    page.set('Annots', [new PdfDict({ Type: N('Annot'), Subtype: N('Watermark'), Rect: [0, 0, 10, 10] })]);
    const r = await run('edit.removeAdded', { kind: 'watermark' }, saveDocument(d));
    expect(pagesOf(load(r.bytes)).page(0).dict.has('Annots')).toBe(false);
    await expect(run('edit.removeAdded', { kind: 'watermark' }, withContent('BT /F1 48 Tf 100 400 Td (Plain text) Tj ET\n'))).rejects.toThrow(/Nothing marked/);
  });

  it('replaces what is there, when asked', async () => {
    const once = await run('edit.watermark', { text: 'FIRST' });
    const twice = await run('edit.watermark', { text: 'SECOND', replace: true }, once.bytes);
    const both = await run('edit.watermark', { text: 'THIRD' }, twice.bytes);
    expect(listWatermarkStreams(load(twice.bytes), 0)).toBe(1);
    expect(listWatermarkStreams(load(both.bytes), 0)).toBe(2);
    const headed = await run('edit.headerFooter', { topCenter: 'One' });
    const again = await run('edit.headerFooter', { topCenter: 'Two', replace: true }, headed.bytes);
    expect(textOf(again.bytes!)).toContain('Two');
    expect(textOf(again.bytes!)).not.toContain('One');
    const back = await run('edit.background', { color: [1, 0, 0] });
    expect((await run('edit.background', { color: [0, 1, 0], replace: true }, back.bytes)).bytes).toBeDefined();
  });
});

describe('reading order', () => {
  it('lists the tags on a page in order, with where they are, and moving one changes it', async () => {
    const tagged = (await run('a11y.autotag', { language: 'en-US' })).bytes!;
    const before = (await run('a11y.readingOrder', { page: 1 }, tagged)).report as Array<{ id: string; order: number; role: string; rect: { x0: number; y0: number; x1: number; y1: number }; text: string }>;
    expect(before.length).toBeGreaterThan(1);
    expect(before.map((e) => e.order)).toEqual(before.map((_, i) => i + 1));
    expect(before[0].rect.x1).toBeGreaterThan(before[0].rect.x0);
    expect(before[0].text).toContain('Chapter 1');
    const moved = await run('a11y.moveTag', { id: before[0].id, index: Number(before[0].id.split('.').pop()) + 1 }, tagged);
    const after = (await run('a11y.readingOrder', { page: 1 }, moved.bytes)).report as typeof before;
    expect(after[1].text).toBe(before[0].text);
    expect(after[0].text).toBe(before[1].text);
    expect((await run('a11y.readingOrder', { page: 1 })).report).toEqual([]);
  });
});

describe('comments into Word', () => {
  const word = (paragraphs: string[]): Uint8Array => zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((t) => `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`),
  });

  it('places each comment on the paragraph with its text, and others on the first', async () => {
    const marked = await run('comments.markText', { find: 'Body text explains', type: 'Highlight', contents: 'Check this' });
    const noted = await run('comments.add', { type: 'Text', page: 1, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'A note & more', author: 'Reviewer <one>' }, marked.bytes);
    const out = await run('comments.toWord', { word: word(['First paragraph.', 'Body text explains the topic in plain words.', 'Last.']) }, noted.bytes);
    expect(out.report).toMatchObject({ unplaced: expect.any(Number) });
    expect((out.report as { placed: number }).placed).toBeGreaterThan(0);
    const files = unzipSync(out.files![0].data);
    const main = strFromU8(files['word/document.xml']);
    const comments = strFromU8(files['word/comments.xml']);
    expect(comments).toContain('A note &amp; more');
    expect(comments).toContain('Reviewer &lt;one&gt;');
    expect(comments).toContain('(From page 1 of the PDF)');
    // The range sits inside the right paragraph, after its properties.
    const body = main.slice(main.indexOf('First paragraph'));
    const second = body.slice(body.indexOf('<w:p>'));
    expect(second.slice(0, second.indexOf('Body text'))).toMatch(/<w:pPr>.*<\/w:pPr><w:commentRangeStart/);
    expect(strFromU8(files['[Content_Types].xml'])).toContain('/word/comments.xml');
    expect(strFromU8(files['word/_rels/document.xml.rels'])).toContain('relationships/comments');
  });

  it('refuses what is not a Word file', async () => {
    await expect(run('comments.toWord', { word: zipSync({ 'other.xml': strToU8('<a/>') }) })).rejects.toThrow(/Word document/);
  });
});

describe('droplets', () => {
  it('writes a script for each system that passes on what is dropped', () => {
    const win = dropletScript({ workflow: 'Archive Documents', output: 'C:\\out', folio: ['node.exe', 'C:\\folio.mjs'], windows: true });
    expect(win).toContain('batch %* --workflow "Archive Documents" --output "C:\\out"');
    expect(win.startsWith('@echo off')).toBe(true);
    const nix = dropletScript({ command: 'edit.watermark', params: '{"text":"it\'s"}', output: '/out', folio: ['/usr/bin/node', '/opt/folio.mjs'], windows: false });
    expect(nix).toContain('exec \'/usr/bin/node\' \'/opt/folio.mjs\' batch "$@" --command \'edit.watermark\'');
    expect(nix).toContain(`--params '{"text":"it'\\''s"}'`);
  });
});

describe('the JavaScript debugger', () => {
  const code = `var total = 0;
function add(a, b) {
  var sum = a + b;
  return sum;
}
for (var i = 1; i <= 2; i++) {
  total = add(total, i);
}
console.println('Total ' + total);
total;`;
  type Trace = { ok: boolean; value?: unknown; error?: string; syntaxError?: { line: number }; console: string[]; steps: Array<{ line: number; stack: Array<{ name: string }>; variables: Record<string, string>; watches: Record<string, string>; consoleLines: number }>; truncated: boolean };

  it('records each statement, with the stack and the variables as they were', async () => {
    const r = (await run('script.debug', { code })).report as Trace;
    expect(r.ok).toBe(true);
    expect(r.value).toBe(3);
    expect(r.console).toEqual(['Total 3']);
    expect(r.steps.map((s) => s.line)).toEqual([1, 6, 7, 3, 4, 7, 3, 4, 9, 10]);
    const inside = r.steps.findIndex((s) => s.stack.length === 1);
    expect(r.steps[inside].stack[0].name).toBe('add');
    expect(r.steps[inside].variables.a).toBe('0');
    expect(r.steps[inside].variables.b).toBe('1');
    expect(r.steps[inside + 1].variables.sum).toBe('1');
    // Outer variables can be seen from inside, and values change as the record goes on.
    expect(r.steps[inside].variables.total).toBe('0');
    expect(r.steps[r.steps.length - 1].variables.total).toBe('3');
    // The console's lines line up with the steps that wrote them.
    expect(r.steps[r.steps.length - 2].consoleLines).toBe(0);
    expect(r.steps[r.steps.length - 1].consoleLines).toBe(1);
  });

  it('works out expressions at each step, and reports the ones that fail there', async () => {
    const r = (await run('script.debug', { code, watches: ['total * 10', 'nothing.here'] })).report as Trace;
    expect(r.steps[r.steps.length - 1].watches['total * 10']).toBe('30');
    expect(r.steps[1].watches['nothing.here']).toContain('Error');
  });

  it('marks up the kinds of statement that have no block of their own', async () => {
    const r = (await run('script.debug', { code: `var o = {};
if (true) o.a = 1; else o.a = 2;
for (var k in o) o.b = k;
var f = (x) => ({ twice: x * 2 });
var g = function named() { return f(2); };
o.c = g();
switch (o.a) { case 1: o.d = 'one'; break; default: o.d = 'other'; }
try { throw new Error('caught'); } catch (e) { o.e = e.message; } finally { o.f = 1; }
label: for (;;) { break label; }
JSON.stringify(o);` })).report as Trace;
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.value as string)).toEqual({ a: 1, b: 'a', c: { twice: 4 }, d: 'one', e: 'caught', f: 1 });
    expect(r.steps.some((s) => s.stack.map((f) => f.name).join('>') === 'named')).toBe(true);
    expect(r.steps.find((s) => s.line === 8 && s.variables.e)?.variables.e).toContain('caught');
  });

  it('says where it stopped, for an error and for a syntax error', async () => {
    const thrown = await run('script.debug', { code: 'var x = 1;\nfunction f() {\n  throw new Error("deep");\n}\nf();' });
    expect(thrown.failed).toBe(true);
    const t = thrown.report as Trace;
    expect(t.error).toContain('deep');
    expect(t.steps[t.steps.length - 1].line).toBe(3);
    expect(t.steps[t.steps.length - 1].stack[0].name).toBe('f');
    const bad = (await run('script.debug', { code: 'var x = 1;\nvar y = ;' })).report as Trace;
    expect(bad.syntaxError?.line).toBe(2);
    expect(bad.steps).toEqual([]);
  });

  it('stops a script that never ends, and keeps the record', async () => {
    const r = (await run('script.debug', { code: 'var n = 0; while (true) { n++; }', timeoutMs: 300, maxSteps: 50 })).report as Trace;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too long/);
    expect(r.steps.length).toBe(50);
    expect(r.truncated).toBe(true);
  });

  it('runs on a copy, so nothing reaches the document', async () => {
    const out = await run('script.debug', { code: 'this.info.Title = "Changed"; this.info.Title;' });
    expect(out.bytes).toBeUndefined();
  });

  it('cannot reach out of the sandbox by way of the watch list', async () => {
    const r = (await run('script.debug', { code: 'var a = 1;\na;', watches: ['typeof process', 'typeof require', 'typeof globalThis.fetch'] })).report as Trace;
    const w = r.steps[0].watches;
    expect(w['typeof process']).toBe('"undefined"');
    expect(w['typeof require']).toBe('"undefined"');
    expect(w['typeof globalThis.fetch']).toBe('"undefined"');
  });
});

describe('Content Credentials', () => {
  const identities = async () => {
    const ca = await generateIdentity({ name: { commonName: 'Credentials Root' }, isCA: true, algorithm: 'ECDSA-P256' });
    const caCert = parseCertificate(ca.certificate);
    const leaf = await generateIdentity({ name: { commonName: 'Credentials Signer' }, algorithm: 'ECDSA-P256', usage: 'signing', extKeyUsage: ['1.3.6.1.5.5.7.3.4'], issuer: { cert: caCert, privateKeyPkcs8: ca.privateKeyPkcs8, algorithm: ca.algorithm } });
    return { root: ca.certificate, pfx: writePkcs12({ privateKeyPkcs8: leaf.privateKeyPkcs8, certificate: leaf.certificate, friendlyName: 'S' }, 'pw') };
  };
  type Report = { present: boolean; status: string; summary: string; active?: { signedBy?: string; generator?: string; actions: Array<{ action: string; digitalSourceType?: string }>; ingredients: unknown[] }; manifests: unknown[]; problems: string[] };

  it('signs, reads and checks them, through to a trusted signer', async () => {
    const { pfx, root } = await identities();
    const none = (await run('provenance.read')).report as Report;
    expect(none).toMatchObject({ present: false, status: 'none' });
    const signed = await run('provenance.sign', { identity: pfx, password: 'pw', title: 'My file', source: 'trainedAlgorithmicMedia' });
    expect((signed.report as { warnings: string[] }).warnings).toEqual([]);
    const seen = (await run('provenance.read', {}, signed.bytes)).report as Report;
    expect(seen.status).toBe('untrusted');
    expect(seen.active?.signedBy).toBe('Credentials Signer');
    expect(seen.active?.generator).toContain('Folio');
    expect(seen.active?.actions[0].action).toBe('c2pa.created');
    expect(seen.active?.actions[0].digitalSourceType).toContain('trainedAlgorithmicMedia');
    const trusted = (await run('provenance.read', { trust: [root] }, signed.bytes)).report as Report;
    expect(trusted.status).toBe('valid');
    // The file underneath is as it was.
    expect(new TextDecoder('latin1').decode(signed.bytes!.subarray(0, BYTES.length))).toBe(new TextDecoder('latin1').decode(BYTES));
    expect(load(signed.bytes).catalog.has('AF')).toBe(true);
  });

  it('notices any change to the file or to the credentials', async () => {
    const { pfx } = await identities();
    const signed = (await run('provenance.sign', { identity: pfx, password: 'pw' })).bytes!;
    const file = signed.slice();
    file[100] ^= 1;
    const changed = await run('provenance.read', {}, file);
    expect((changed.report as Report).status).toBe('changed');
    expect(changed.failed).toBe(true);

    const text = new TextDecoder('latin1').decode(signed);
    const manifest = signed.slice();
    manifest[text.indexOf('c2pa.created')] ^= 1;
    const forged = (await run('provenance.read', {}, manifest)).report as Report;
    expect(forged.status).toBe('invalid');
    expect(forged.problems.join(' ')).toMatch(/changed after signing/);

    // Editing with Folio counts as a change too.
    const edited = await run('edit.watermark', { text: 'DRAFT' }, signed);
    expect(((await run('provenance.read', {}, edited.bytes)).report as Report).status).toBe('changed');
  });

  it('keeps earlier credentials when more are added, naming them as where the file came from', async () => {
    const { pfx } = await identities();
    const first = (await run('provenance.sign', { identity: pfx, password: 'pw' })).bytes!;
    const second = await run('provenance.sign', { identity: pfx, password: 'pw', actions: ['c2pa.edited'] }, first);
    const r = (await run('provenance.read', {}, second.bytes)).report as Report;
    expect(r.status).toBe('untrusted');
    expect(r.manifests).toHaveLength(2);
    expect(r.active?.actions.map((a) => a.action)).toEqual(['c2pa.opened', 'c2pa.edited']);
    expect(r.active?.ingredients).toHaveLength(1);
  });

  it('warns about a digital ID that validators will not accept', async () => {
    const self = await generateIdentity({ name: { commonName: 'Just Me' }, algorithm: 'ECDSA-P256' });
    const r = await run('provenance.sign', { identity: writePkcs12({ privateKeyPkcs8: self.privateKeyPkcs8, certificate: self.certificate, friendlyName: 'S' }, 'pw'), password: 'pw' });
    expect((r.report as { warnings: string[] }).warnings.join(' ')).toMatch(/self-signed/);
    expect(r.message).toMatch(/will not accept/);
  });

  it('refuses an encrypted file, and can take credentials off', async () => {
    const { pfx } = await identities();
    const enc = await run('protect.encrypt', { userPassword: 'x', ownerPassword: 'y' });
    await expect(run('provenance.sign', { identity: pfx, password: 'pw' }, enc.bytes, { password: 'x' })).rejects.toThrow(/encrypted/);
    const signed = (await run('provenance.sign', { identity: pfx, password: 'pw' })).bytes!;
    const off = await run('provenance.remove', {}, signed);
    expect(((await run('provenance.read', {}, off.bytes)).report as Report).present).toBe(false);
    expect((off.report as { removed: boolean }).removed).toBe(true);
  });

  it('reads CBOR as it is written, including what its own writer does not produce', () => {
    const value = { a: 1, b: [true, false, null, -5, 1.5, 'x'], c: new Uint8Array([1, 2]), big: 70000, neg: -70000 };
    expect(decodeCbor(encodeCbor(value))).toMatchObject({ a: 1, big: 70000, neg: -70000 });
    expect(decodeCbor(Uint8Array.of(0x9f, 0x01, 0xff))).toEqual([1]);
    expect(decodeCbor(Uint8Array.of(0xbf, 0x61, 0x61, 0x01, 0xff))).toMatchObject({ a: 1 });
    expect(decodeCbor(Uint8Array.of(0xf9, 0x3e, 0x00))).toBe(1.5);
    expect(() => decodeCbor(Uint8Array.of(0x5b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toThrow();
    expect(() => decodeCbor(Uint8Array.of(0x9a, 0xff, 0xff, 0xff, 0xff))).toThrow();
  });
});

describe('rights management and labels', () => {
  it('says what it is when a file is protected by a service', () => {
    const d = PdfDocument.load(BYTES);
    const ref = d.alloc(new PdfDict({ Filter: N('MicrosoftIRMServices'), V: 4 }));
    d.info.set('Keep', ref);
    const text = new TextDecoder('latin1').decode(saveDocument(d));
    const at = text.lastIndexOf('/Root');
    const raw = Uint8Array.from(`${text.slice(0, at)}/Encrypt ${ref.num} 0 R ${text.slice(at)}`, (c) => c.charCodeAt(0));
    expect(() => PdfDocument.load(raw)).toThrow(/Microsoft Information Protection/);
  });

  it('reads sensitivity labels from the file', async () => {
    const d = PdfDocument.load(BYTES);
    const id = '12345678-1234-1234-1234-123456789abc';
    d.info.set(`MSIP_Label_${id}_Enabled`, Str('true'));
    d.info.set(`MSIP_Label_${id}_Name`, Str('Confidential'));
    d.info.set(`MSIP_Label_${id}_Method`, Str('Privileged'));
    d.info.set(`MSIP_Label_${id}_SetDate`, Str('2026-01-02T03:04:05Z'));
    const labels = (await run('protect.labels', {}, saveDocument(d))).report as Array<{ id: string; name: string; enabled: boolean; method: string }>;
    expect(labels).toEqual([expect.objectContaining({ id, name: 'Confidential', enabled: true, method: 'Privileged' })]);
    expect((await run('protect.labels')).report).toEqual([]);
  });
});

describe('thumbnails', () => {
  it('draws a page no larger than asked, and refuses a page that is not there', async () => {
    const r = await run('export.thumbnail', { size: 64, page: 1 });
    const size = r.report as { width: number; height: number };
    expect(Math.max(size.width, size.height)).toBe(64);
    expect(r.files?.[0].mime).toBe('image/png');
    await expect(run('export.thumbnail', { page: 99 })).rejects.toThrow(/has \d+ pages/);
  });
});

describe('automation', () => {
  const page = (text: string, pages = 2): Uint8Array => {
    const d = PdfDocument.create();
    for (let i = 0; i < pages; i++) {
      pagesOf(d).addPage();
      stampText(d, i, { text, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    }
    return saveDocument(d);
  };

  it('numbers several files as one series', async () => {
    const out = await run('edit.numberFiles', { files: [page('one', 2), page('two', 3), page('three', 1)], names: ['a.pdf', 'b.pdf', 'c.pdf'], prefix: 'DOC-', start: 98, digits: 4 }, new Uint8Array(0));
    expect(out.report).toEqual([
      { name: 'a.pdf', first: 'DOC-0098', last: 'DOC-0099', pages: 2 },
      { name: 'b.pdf', first: 'DOC-0100', last: 'DOC-0102', pages: 3 },
      { name: 'c.pdf', first: 'DOC-0103', last: 'DOC-0103', pages: 1 },
    ]);
    expect(out.files!.map((f) => f.name)).toEqual(['a-numbered.pdf', 'b-numbered.pdf', 'c-numbered.pdf']);
    expect(textOf(out.files![1].data, 2)).toContain('DOC-0102');
    expect(textOf(out.files![2].data, 0)).toContain('DOC-0103');
    expect(textOf(out.files![0].data, 0)).toContain('one');
  });

  it('names what a workflow would run, so that policy can see it', () => {
    expect(workflowCommands({ steps: [{ action: 'sanitize' }, { action: 'encrypt' }, { action: 'instruction' }, { action: 'pages.rotate' }, { action: 'made.up' }] })).toEqual(['sanitize.remove', 'protect.encrypt', 'pages.rotate', 'made.up']);
    expect(workflowCommands(undefined)).toEqual([]);
    expect(workflowCommands({ steps: 'nonsense' })).toEqual([]);
    // Each named step points at a command that exists, or policy would not see it for what it is.
    const named = ['watermark', 'background', 'headerFooter', 'pageNumbers', 'rotate', 'deletePages', 'metadata', 'initialView', 'pageLabels', 'bookmarksFromHeadings', 'flattenComments', 'flattenForm', 'removeHidden', 'sanitize', 'redactPatterns', 'applyRedactions', 'encrypt', 'removeSecurity', 'convertToPdfA', 'convertToPdfX', 'preflight', 'autotag', 'accessibilityCheck', 'accessibilityFix', 'convertColors', 'fixHairlines', 'printerMarks', 'optimize', 'linearize', 'ocr', 'javascript'];
    expect(workflowCommands({ steps: named.map((action) => ({ action })) }).filter((id) => !getCommand(id))).toEqual([]);
  });

  it('lets any command be a workflow step', async () => {
    const wf = { name: 'Mixed', steps: [{ action: 'edit.watermark', params: { text: 'DRAFT' } }, { action: 'pages.rotate', params: { angle: 90 } }, { action: 'sanitize' }] };
    const out = await run('workflow.run', { workflow: wf }, page('words'));
    expect((out.report as { ok: boolean }).ok).toBe(true);
    expect(textOf(out.bytes!)).toContain('DRAFT');
    expect(pagesOf(load(out.bytes)).rotation(pagesOf(load(out.bytes)).page(0).dict)).toBe(90);
    const bad = await run('workflow.run', { workflow: { name: 'x', steps: [{ action: 'edit.watermark', params: {} }] } }, page('w'));
    expect((bad.report as { ok: boolean }).ok).toBe(false);
    expect(bad.failed).toBe(true);
    // A command that needs what this host cannot give is refused, not half run.
    const missing = await run('workflow.run', { workflow: { name: 'x', steps: [{ action: 'no.suchThing' }] } }, page('w'));
    expect((missing.report as { results: Array<{ message: string }> }).results[0].message).toContain('not available');
  });

  it('runs a batch, carrying on past failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-batch-'));
    writeFileSync(join(dir, 'a.pdf'), page('alpha'));
    writeFileSync(join(dir, 'broken.pdf'), new TextEncoder().encode('%PDF-1.7 not really'));
    writeFileSync(join(dir, 'notes.txt'), 'plain text');
    mkdirSync(join(dir, 'inner'));
    writeFileSync(join(dir, 'inner', 'b.pdf'), page('beta'));
    const wf = loadWorkflow({ command: 'edit.watermark', params: JSON.stringify({ text: 'STAMPED' }) });
    const out = join(dir, 'results');
    const flat = await runBatch(findInputs([dir], false), wf, { output: out, host });
    expect(flat.items.map((i) => [basename(i.input), i.ok])).toEqual([['a.pdf', true], ['broken.pdf', false], ['notes.txt', true]]);
    expect(flat.items[1].message).toBeTruthy();
    expect(textOf(new Uint8Array(readFileSync(join(out, 'a.pdf'))))).toContain('STAMPED');
    expect(textOf(new Uint8Array(readFileSync(join(out, 'notes.pdf'))))).toContain('plain text');
    // Running again does not overwrite anything, unless told to.
    const again = await runBatch([join(dir, 'a.pdf')], wf, { output: out, host });
    expect(basename(again.items[0].output!)).toBe('a (2).pdf');
    const deep = await runBatch(findInputs([join(dir, 'inner')], true), wf, { output: join(dir, 'deep'), host, root: dir, suffix: '-done' });
    expect(deep.items[0].output).toBe(join(dir, 'deep', 'inner', 'b-done.pdf'));
    expect(() => loadWorkflow({ workflow: join(dir, 'missing.json') })).toThrow(/neither a file/);
    expect(() => loadWorkflow({ command: 'doc.info' })).toThrow(/does not change/);
    expect(loadWorkflow({ workflow: 'archive documents' }).name).toBe('Archive Documents');
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it('handles what arrives in a watched folder, once it has stopped changing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-watch-'));
    const inbox = join(dir, 'in');
    mkdirSync(inbox);
    writeFileSync(join(inbox, 'first.pdf'), page('first'));
    writeFileSync(join(inbox, 'bad.pdf'), new TextEncoder().encode('%PDF-1.7 nope'));
    writeFileSync(join(inbox, 'partial.tmp'), 'still downloading');
    const seen: string[] = [];
    const wf = loadWorkflow({ command: 'edit.watermark', params: JSON.stringify({ text: 'SEEN' }) });
    const watcher = watchFolder(inbox, wf, { output: join(dir, 'out'), host, intervalMs: 50 }, (item) => seen.push(`${basename(item.input)}:${item.ok}`));
    const until = async (test: () => boolean): Promise<void> => {
      for (let i = 0; i < 400 && !test(); i++) await new Promise((r) => setTimeout(r, 25));
    };
    await until(() => seen.length >= 2);
    expect(seen.sort()).toEqual(['bad.pdf:false', 'first.pdf:true']);
    expect(existsSync(join(inbox, 'done', 'first.pdf'))).toBe(true);
    expect(existsSync(join(inbox, 'failed', 'bad.pdf'))).toBe(true);
    expect(readFileSync(join(inbox, 'failed', 'bad.pdf.error.txt'), 'utf8').length).toBeGreaterThan(3);
    expect(existsSync(join(inbox, 'partial.tmp'))).toBe(true);
    expect(textOf(new Uint8Array(readFileSync(join(dir, 'out', 'first.pdf'))))).toContain('SEEN');
    // A later arrival is picked up too, and the same name in "done" is not overwritten.
    writeFileSync(join(inbox, 'first.pdf'), page('again'));
    await until(() => seen.length >= 3);
    expect(existsSync(join(inbox, 'done', 'first (2).pdf'))).toBe(true);
    watcher.stop();
    await watcher.finished;
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it('loads plug-ins from a folder, keeps them apart from built-ins, and reports the broken ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-plugins-'));
    const plugin = (folder: string, manifest: unknown, code?: string): void => {
      mkdirSync(join(dir, folder));
      writeFileSync(join(dir, folder, 'plugin.json'), JSON.stringify(manifest));
      if (code) writeFileSync(join(dir, folder, 'index.mjs'), code);
    };
    plugin('stamp', { name: 'acme-stamp', version: '1.2.0' }, `export default (folio) => {
      folio.command({ id: 'approve', title: 'Approve', summary: 'Stamps APPROVED.', mutates: true, params: [{ name: 'who', type: 'string', label: 'Who', required: true }], run: ({ bytes, params }) => {
        const doc = folio.core.PdfDocument.load(bytes);
        folio.core.stampText(doc, 0, { text: 'APPROVED BY ' + params.who, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 200 });
        return { bytes: folio.core.saveDocument(doc) };
      } });
    };`);
    plugin('broken', { name: 'broken-one' }, 'export default () => { throw new Error("it broke"); };');
    plugin('badname', { name: 'Bad Name!' }, 'export default () => {};');
    plugin('escapes', { name: 'escapes', main: '../stamp/index.mjs' });
    const loaded = await loadPlugins(dir);
    const by = new Map(loaded.map((p) => [p.name, p]));
    expect(by.get('acme-stamp')!.commands).toEqual(['acme-stamp.approve']);
    expect(by.get('acme-stamp')!.version).toBe('1.2.0');
    expect(by.get('broken-one')!.error).toContain('it broke');
    expect(loaded.find((p) => p.name === 'badname')!.error).toContain('plugin.json');
    expect(by.get('escapes')!.error).toContain('inside its folder');
    const out = await run('acme-stamp.approve', { who: 'Ada' }, page('body'));
    expect(textOf(out.bytes!)).toContain('APPROVED BY Ada');
    await expect(run('acme-stamp.approve', {}, page('body'))).rejects.toThrow(/required/);
    expect(getCommand('acme-stamp.approve')!.group).toBe('Plug-ins');
    // It can be a workflow step like any other.
    const wf = await run('workflow.run', { workflow: { name: 'x', steps: [{ action: 'acme-stamp.approve', params: { who: 'Grace' } }] } }, page('body'));
    expect(textOf(wf.bytes!)).toContain('Grace');
    expect(() => registerPluginCommand('acme-stamp', { id: 'approve', title: 'x', summary: 'y', run: () => ({}) })).toThrow(/already/);
    expect(() => registerPluginCommand('pages', { id: 'rotate', title: 'x', summary: 'y', run: () => ({}) })).toThrow(/already/);
    const reported = (await run('plugins.list', {})).report as Array<{ name: string; commands: string[] }>;
    expect(reported.map((x) => x.name)).toEqual(loaded.map((x) => x.name));
    expect(await loadPlugins(undefined)).toEqual([]);
    await expect(loadPlugins(join(dir, 'nothing'))).rejects.toThrow(/does not exist/);
    unregisterForTest('acme-stamp.approve');
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it('writes a job ticket that says what the document is', async () => {
    const out = await run('production.jobTicket', { jobName: 'Spring <catalog> & more', customer: 'Acme', quantity: 250, sides: 'TwoSidedHeadToHead', binding: 'Saddle', colorants: 'Black' }, page('job', 4));
    expect(out.files![0].name).toMatch(/\.jdf$/);
    const xml = new TextDecoder().decode(out.files![0].data);
    const root = parseXml(xml);
    expect(root.name).toBe('JDF');
    expect(root.attrs.Types).toBe('DigitalPrinting Stitching');
    expect(root.attrs.JobID).toBe('Spring <catalog> & more');
    const pool = xmlChild(root, 'ResourcePool')!;
    expect(xmlChild(pool, 'RunList')!.attrs.NPage).toBe('4');
    expect(xmlChild(pool, 'Media')!.attrs.Dimension).toBe('612 792');
    expect(xmlChild(pool, 'DigitalPrintingParams')!.attrs.Sides).toBe('TwoSidedHeadToHead');
    expect(xmlChild(pool, 'Component')!.attrs.Amount).toBe('250');
    expect(xmlChild(root, 'CustomerInfo')!.attrs.CustomerID).toBe('Acme');
  });
});

describe('restyling', () => {
  const source = (): Uint8Array => {
    const d = markdownToPdf('# Annual review\n\nThe first paragraph of the review, which is long enough that it wraps across several lines on the page, and keeps going for a while so that the layout has something to do when it changes.\n\n## Results\n\n- First result\n- Second result\n\nA [link to the report](https://example.com/report) in a line.\n\n| Region | Sales |\n|---|---|\n| North | 10 |\n| South | 20 |\n');
    return saveDocument(d);
  };

  it('keeps every word and every table, and changes the design', async () => {
    const before = source();
    const out = await run('edit.restyle', { theme: 'classic' }, before);
    const doc = load(out.bytes);
    const text = textOf(out.bytes!);
    for (const words of ['Annual review', 'The first paragraph', 'keeps going', 'First result', 'Second result', 'North', '20']) expect(text).toContain(words);
    expect(readBookmarks(doc).map((b) => b.title)).toEqual(['Annual review']);
    expect(readBookmarks(doc)[0].children.map((b) => b.title)).toEqual(['Results']);
    expect(listLinks(doc).map((l) => l.uri)).toEqual(['https://example.com/report']);
    const fonts = ((await run('doc.fonts', {}, out.bytes!)).report as Array<{ name: string }>).map((f) => f.name).join();
    expect(fonts).toMatch(/Times/);
    expect(fonts).not.toMatch(/Helvetica-Bold/);
    // Nothing in the source was touched.
    expect(textOf(before)).toContain('Annual review');
    expect(((await run('doc.fonts', {}, before)).report as Array<{ name: string }>).map((f) => f.name).join()).toMatch(/Helvetica/);
    // Page numbers, drawn where the theme says, and pdf.js agrees that the pages are readable.
    expect(await pageText(await openPdf(out.bytes!), 0)).toContain('Annual review');
    expect(text).toMatch(/\n1\s*$/);
  }, 30000);

  it('takes settings from anyone without letting anything odd through', async () => {
    const out = await run('edit.restyle', { custom: { name: 'x'.repeat(200), bodyFont: 'Comic Sans', headingFont: 'times', bodySize: 9000, lineHeight: -3, headingColor: '#882255', textColor: 'javascript:alert(1)', margin: -50 } }, source());
    expect(textOf(out.bytes!)).toContain('First result');
    const t = resolveTheme({ name: 'x'.repeat(200), bodyFont: 'Comic Sans', headingFont: 'times', bodySize: 9000, lineHeight: -3, headingColor: '#882255', textColor: 'javascript:alert(1)', margin: -50 });
    expect(t.name.length).toBe(60);
    expect([t.bodyFont, t.headingFont, t.bodySize, t.lineHeight, t.margin]).toEqual(['Helvetica', 'Times', 24, 1, 18]);
    expect(t.headingColor.map((v) => Math.round(v * 255))).toEqual([0x88, 0x22, 0x55]);
    expect(t.textColor).toEqual(DOCUMENT_THEMES.modern.textColor);
    await expect(run('edit.restyle', { theme: 'nonsense' }, source())).rejects.toThrow(/must be one of/);
    expect(() => resolveTheme('nonsense')).toThrow(/no theme/);
  });

  it('says what it left out', async () => {
    const d = PdfDocument.load(source());
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('q 0.5 g 100 100 200 150 re f Q\n'));
    addField(d, { name: 'x', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 50, x1: 200, y1: 70 } });
    const out = await run('edit.restyle', {}, saveDocument(d));
    const notes = (out.report as { notes: string[] }).notes.join(' ');
    expect(notes).toContain('drawn shape');
    expect(notes).toContain('Form fields');
    const scan = PdfDocument.create();
    pagesOf(scan).addPage();
    const blank = await run('edit.restyle', {}, saveDocument(scan));
    expect((blank.report as { notes: string[] }).notes.join(' ')).toContain('no text');
  });
});

describe('editing an image in another program', () => {
  it('gives the image out, and puts the changed one back', async () => {
    const red = encodePng({ width: 4, height: 4, components: 3, data: new Uint8Array(48).map((_, i) => (i % 3 === 0 ? 255 : 0)) });
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampImage(d, 0, { image: red, width: 100, height: 100, anchor: 'bottom-left', offsetX: 100, offsetY: 100 });
    const bytes = saveDocument(d);
    const model = (await run('edit.model', { page: 1 }, bytes)).report as { objects: Array<{ id: string; kind: string }> };
    const id = model.objects.find((o) => o.kind === 'image')!.id;
    const got = await run('edit.objectImage', { page: 1, id }, bytes);
    expect(got.files![0].name).toBe('image.png');
    await expect(run('edit.objectImage', { page: 1, id: 'nope' }, bytes)).rejects.toThrow(UsageError);
    const blue = encodePng({ width: 4, height: 4, components: 3, data: new Uint8Array(48).map((_, i) => (i % 3 === 2 ? 255 : 0)) });
    const changed = (await run('edit.objectReplaceImage', { page: 1, id, image: blue }, bytes)).bytes!;
    // The same id still points at it, so a second save in the other program lands in the same place.
    const again = (await run('edit.objectReplaceImage', { page: 1, id, image: red }, changed)).bytes!;
    const img = await renderPage(await openPdf(again), 0, 72);
    const h = Math.round(img.height);
    const at = ((h - 150) * img.width + 150) * 4;
    expect([img.data[at] > 200, img.data[at + 2] < 60]).toEqual([true, true]);
  }, 30000);
});

describe('old Office files', () => {
  const convert = async (data: Uint8Array, fileName: string) => {
    const out = await run('create.fromFile', { file: data, fileName });
    return { out, doc: load(out.bytes!), text: textOf(out.bytes!) };
  };

  it('reads a compound file, whatever the streams are called', () => {
    const big = new Uint8Array(9000).map((_, i) => i & 255);
    const streams = readCompoundFile(compoundFile({ Small: new Uint8Array([1, 2, 3]), Large: big, WORKBOOK: new Uint8Array(10) }));
    expect([...streams.get('Small')!]).toEqual([1, 2, 3]);
    expect(streams.get('Large')).toEqual(big);
    expect(streams.has('Workbook')).toBe(true);
    expect(() => readCompoundFile(new Uint8Array(600))).toThrow(/not an Office/);
  });

  it('shows Excel cells as their formats do, without what is hidden', async () => {
    const data = sampleXls();
    const { sheets } = readXls(data);
    expect(sheets.map((s) => [s.name, s.hidden])).toEqual([['Figures', false], ['Secret', true]]);
    const at = (r: number, c: number) => sheets[0].cells.find((x) => x.row === r && x.col === c);
    expect(at(0, 0)?.value).toBe('Item');
    expect(at(0, 1)?.value).toBe('a string that is split и продолжается широко');
    expect(at(1, 0)?.text).toBe('12.50%');
    expect(at(1, 1)?.value).toBe(42);
    expect(at(2, 1)?.value).toBe(1234567);
    expect(at(2, 1)?.text).toBe('1,234,567.00');
    expect(at(3, 0)?.text).toBe('8/10/2007');
    expect(at(4, 0)?.value).toBe('Result');
    expect(at(4, 1)?.value).toBe(true);
    expect(at(5, 0)?.value).toBe('#DIV/0!');
    expect(at(5, 1)?.value).toBe(true);
    expect(at(6, 0)?.value).toBe('Résum');
    // The chart's cached number is not a cell, and did not end the sheet.
    expect(at(9, 9)).toBeUndefined();
    const { out, text } = await convert(data, 'book.xls');
    expect(text).toContain('12.50%');
    expect(text).toContain('Result');
    expect(text).not.toContain('hidden');
    expect(out.message).toContain('hidden sheet');
    await expect(convert(sampleXls({ password: true }), 'locked.xls')).rejects.toThrow(/password protected/);
  });

  it('formats numbers and dates as a spreadsheet does', () => {
    const f = formatSpreadsheetNumber;
    expect(f(1234.5, '#,##0.00')).toBe('1,234.50');
    expect(f(-1234.5, '#,##0.00_);(#,##0.00)')).toBe('(1,234.50)');
    expect(f(1234.5, '$#,##0.00_);($#,##0.00)')).toBe('$1,234.50');
    expect(f(0.256, '0%')).toBe('26%');
    expect(f(5, '000')).toBe('005');
    expect(f(1500000, '#,##0,')).toBe('1,500');
    expect(f(12345.678, '0.00E+00')).toBe('1.23E+04');
    expect(f(1.5, '"about "0.0" kg"')).toBe('about 1.5 kg');
    expect(f(0, '0.00;-0.00;"none"')).toBe('none');
    expect(f(39304, 'd-mmm-yy')).toBe('10-Aug-07');
    expect(f(39304, 'dddd, mmmm d, yyyy')).toBe('Friday, August 10, 2007');
    expect(f(39304.75, 'yyyy-mm-dd hh:mm')).toBe('2007-08-10 18:00');
    expect(f(0.75, 'h:mm AM/PM')).toBe('6:00 PM');
    expect(f(1.5, '[h]:mm')).toBe('36:00');
    expect(f(37842, 'yyyy-mm-dd', true)).toBe('2007-08-10');
    expect(f(59, 'yyyy-mm-dd')).toBe('1900-02-28');
    expect(f(61, 'yyyy-mm-dd')).toBe('1900-03-01');
    expect(f(1 / 3, 'General')).toBe('0.333333333');
    expect(f(7, undefined)).toBe('7');
  });

  it('gives current Excel files the same number formats', async () => {
    const xml = (s: string) => strToU8(s);
    const book = zipSync({
      '[Content_Types].xml': xml('<Types/>'),
      'xl/workbook.xml': xml('<workbook><sheets><sheet name="S" sheetId="1" r:id="r1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': xml('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>'),
      'xl/styles.xml': xml('<styleSheet><numFmts><numFmt numFmtId="170" formatCode="0.0%"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/></cellXfs></styleSheet>'),
      'xl/worksheets/sheet1.xml': xml('<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>39304</v></c><c r="B1" s="2"><v>0.125</v></c><c r="C1"><v>2.5</v></c></row></sheetData></worksheet>'),
    });
    const text = textOf(saveDocument(convertToPdf('b.xlsx', book)));
    expect(text).toContain('8/10/2007');
    expect(text).toContain('12.5%');
    expect(text).toContain('2.5');
  });

  it('brings a Word document across: styles, lists, tables, links and notes', async () => {
    const { doc, text, out } = await convert(sampleDoc(), 'letter.doc');
    expect(out.message).toBe('Converted from doc');
    const lines = text.split('\n').map((l) => l.trim());
    expect(lines).toContain('The heading');
    expect(text).toContain('Plain then bold words');
    expect(text).toContain('Centered Привет €');
    expect(text).toMatch(/1\.\s+First item/);
    expect(text).toMatch(/2\.\s+Second item/);
    expect(text).toContain('A1');
    expect(text).toContain('B2');
    expect(text).not.toContain('HYPERLINK');
    expect(text).toContain('The note');
    const [w, h] = (() => { const b = pagesOf(doc).mediaBox(pagesOf(doc).page(0).dict); return [b.x1, b.y1]; })();
    expect([Math.round(w), Math.round(h)]).toEqual([595, 842]);
    expect(readBookmarks(doc).map((b) => b.title)).toEqual(['The heading']);
    const links = listLinks(doc);
    expect(links[0].uri).toBe('https://example.com/a');
    expect(doc.textOf(doc.info.get('Title'))).toBe('A Word Title');
    // The heading is drawn in the style's size, and the bold word in a bold font.
    const hit = findText(doc, { query: 'The heading' })[0];
    expect(hit.rects[0].y1 - hit.rects[0].y0).toBeGreaterThan(18);
    const fonts = (await run('doc.fonts', {}, out.bytes!)).report as Array<{ name: string }>;
    expect(fonts.map((f) => f.name).join()).toMatch(/Bold/);
    await expect(convert(sampleDoc({ password: true }), 'locked.doc')).rejects.toThrow(/password protected/);
  });

  it('keeps the text of Word 6 and 95 files, and says what it left', async () => {
    const { text, out } = await convert(sampleDoc({ old: true }), 'old.doc');
    expect(text).toContain('Old Word text');
    expect(text).toContain('And a cell');
    expect(out.message).toContain('older Word format');
  });

  it('puts PowerPoint text where the slide does, from the latest edit', async () => {
    const { doc, text, out } = await convert(samplePpt(), 'talk.ppt');
    expect(pagesOf(doc).count).toBe(1);
    const box = pagesOf(doc).mediaBox(pagesOf(doc).page(0).dict);
    expect([box.x1, box.y1]).toEqual([720, 540]);
    expect(text).toContain('The outline title');
    expect(text).toContain('Body line one');
    expect(text).toContain('Body line two');
    expect(text).not.toContain('from before the edit');
    expect(out.message).toBe('Converted from ppt');
    const title = findText(doc, { query: 'outline title' })[0].rects[0];
    expect(title.x0).toBeGreaterThan(50);
    expect(title.y1).toBeLessThan(540 - 50);
    expect(title.y0).toBeGreaterThan(540 - 150);
    const body = findText(doc, { query: 'Body line one' })[0].rects[0];
    expect(body.y1).toBeLessThan(540 - 200);
    expect(body.y1 - body.y0).toBeGreaterThan(14);
    // A group moves what is in it, from the group's own coordinates to the slide's.
    const grouped = findText(doc, { query: 'In a group' })[0].rects[0];
    expect(grouped.x0).toBeGreaterThanOrEqual(250);
    expect(grouped.y1).toBeLessThanOrEqual(540 - 3400 / 8 + 2);
    await expect(convert(samplePpt({ password: true }), 'locked.ppt')).rejects.toThrow(/password protected/);
  });

  it('does not believe absurd sizes in a hostile file', () => {
    // A Word header claiming billions of characters, which would be a huge allocation if believed.
    const streams = readCompoundFile(sampleDoc());
    const word = streams.get('WordDocument')!.slice();
    new DataView(word.buffer).setUint32(0x4c, 0x7fffffff, true);
    const table = streams.get('1Table')!;
    expect(() => docToPdf(compoundFile({ WordDocument: word, '1Table': table }))).toThrow(/damaged/);
    // A cell in a column the format does not have, which would otherwise make a table 65,536 columns wide.
    const book = sampleXls();
    const { sheets } = readXls(book);
    expect(Math.max(...sheets[0].cells.map((c) => c.col))).toBeLessThanOrEqual(255);
    const bytes = readCompoundFile(book).get('Workbook')!.slice();
    let at = 0;
    while (at + 4 <= bytes.length) {
      const id = bytes[at] | (bytes[at + 1] << 8);
      const len = bytes[at + 2] | (bytes[at + 3] << 8);
      if (id === 0x027e) {
        bytes[at + 6] = 0xff;
        bytes[at + 7] = 0xff;
      }
      at += 4 + len;
    }
    const wide = readXls(compoundFile({ Workbook: bytes }));
    expect(Math.max(...wide.sheets[0].cells.map((c) => c.col))).toBeLessThanOrEqual(255);
    expect(wide.sheets[0].cells.length).toBe(sheets[0].cells.length - 1);
  });

  it('survives damage: a clear refusal or a result, never a crash or a hang', () => {
    for (const make of [sampleDoc, sampleXls, samplePpt]) {
      const good = make();
      for (let seed = 1; seed <= 60; seed++) {
        const bad = good.slice();
        let x = seed * 2654435761;
        for (let i = 0; i < 24; i++) {
          x = (x * 1664525 + 1013904223) >>> 0;
          bad[x % bad.length] = x >>> 24;
        }
        const kind = make === sampleDoc ? 'a.doc' : make === sampleXls ? 'a.xls' : 'a.ppt';
        const started = Date.now();
        try {
          saveDocument(convertToPdf(kind, bad));
        } catch (e) {
          expect(e).toBeInstanceOf(Error);
        }
        expect(Date.now() - started).toBeLessThan(10000);
      }
    }
  }, 120000);
});

describe('image fields', () => {
  it('holds a picture, drawn in the field', async () => {
    const blank = (await run('forms.add', { name: 'photo', type: 'image', rect: '100,100,300,300' })).bytes!;
    const field = getField(load(blank), 'photo')!;
    expect(field.type).toBe('pushbutton');
    expect(field.imageField).toBe(true);
    expect(((await run('forms.list', {}, blank)).report as { fields: Array<{ name: string; imageField?: boolean }> }).fields.find((f) => f.name === 'photo')?.imageField).toBe(true);
    const red = encodePng({ width: 8, height: 8, components: 3, data: new Uint8Array(192).map((_, i) => (i % 3 === 0 ? 220 : 10)) });
    const filled = (await run('forms.setImage', { name: 'photo', image: red }, blank)).bytes!;
    const img = await renderPage(await openPdf(filled), 0, 72);
    const height = Math.round(pagesOf(load(filled)).mediaBox(pagesOf(load(filled)).page(0).dict).y1);
    const at = ((height - 200) * img.width + 200) * 4;
    expect([img.data[at] > 180, img.data[at + 1] < 60]).toEqual([true, true]);
    await expect(run('forms.setImage', { name: 'nope', image: red }, blank)).rejects.toThrow(UsageError);
  }, 30000);
});

describe('signature field rules', () => {
  const setup = async () => {
    const id = await run('sign.createIdentity', { name: 'Rules Tester', password: 'pw' });
    const pfx = id.files!.find((f) => /pfx/i.test(f.name))!.data;
    const other = await run('sign.createIdentity', { name: 'Someone Else', password: 'pw' });
    let bytes = (await run('forms.add', { name: 'amount', type: 'text', rect: '100,600,300,620', value: '100' })).bytes!;
    bytes = (await run('forms.add', { name: 'note', type: 'text', rect: '100,560,300,580', value: 'free' }, bytes)).bytes!;
    bytes = (await run('forms.add', { name: 'approval', type: 'signature', rect: '100,400,300,460' }, bytes)).bytes!;
    return { pfx, cert: id.files!.find((f) => /cer/i.test(f.name))!.data, otherCert: other.files!.find((f) => /cer/i.test(f.name))!.data, bytes };
  };

  it('refuses to sign in a way the field does not allow', async () => {
    const { pfx, cert, otherCert, bytes } = await setup();
    const sign = (b: Uint8Array, extra: Record<string, unknown> = {}) => run('sign.sign', { identity: pfx, password: 'pw', fieldName: 'approval', ...extra }, b);
    const reasons = (await run('forms.signatureRules', { name: 'approval', reasons: ['Approved'], requireReasons: true }, bytes)).bytes!;
    await expect(sign(reasons, { reason: 'Because' })).rejects.toThrow(/requires one of these reasons/);
    expect((await sign(reasons, { reason: 'Approved' })).bytes).toBeTruthy();
    const digests = (await run('forms.signatureRules', { name: 'approval', digests: ['SHA-512'], requireDigests: true }, bytes)).bytes!;
    await expect(sign(digests)).rejects.toThrow(/hash methods/);
    expect((await sign(digests, { hash: 'SHA-512' })).bytes).toBeTruthy();
    const certify = (await run('forms.signatureRules', { name: 'approval', certify: '2' }, bytes)).bytes!;
    await expect(sign(certify)).rejects.toThrow(/certify/);
    expect((await sign(certify, { certify: '2' })).bytes).toBeTruthy();
    const someone = (await run('forms.signatureRules', { name: 'approval', certificates: [otherCert] }, bytes)).bytes!;
    await expect(sign(someone)).rejects.toThrow(/particular certificate/);
    const me = (await run('forms.signatureRules', { name: 'approval', certificates: [cert] }, bytes)).bytes!;
    expect((await sign(me)).bytes).toBeTruthy();
  }, 60000);

  it('locks fields, and validation notices a change to one', async () => {
    const { pfx, bytes } = await setup();
    const ruled = (await run('forms.signatureRules', { name: 'approval', lock: 'Include', fields: ['amount'] }, bytes)).bytes!;
    const signed = (await run('sign.sign', { identity: pfx, password: 'pw', fieldName: 'approval' }, ruled)).bytes!;
    expect(getField(load(signed), 'amount')!.readOnly).toBe(true);
    expect(getField(load(signed), 'note')!.readOnly).toBe(false);
    const verdict = async (b: Uint8Array) => ((await run('sign.verify', {}, b)).report as Array<{ verdict: string; modifications: { details: string[] } }>)[0];
    expect((await verdict(signed)).verdict).toBe('valid-unknown-identity');
    const free = (await run('forms.fill', { values: { note: 'still free' } }, signed)).bytes!;
    expect((await verdict(free)).verdict).toBe('valid-unknown-identity');
    const broken = (await run('forms.fill', { values: { amount: '999' } }, signed)).bytes!;
    const seen = await verdict(broken);
    expect(seen.verdict).toBe('modified');
    expect(seen.modifications.details.join()).toContain('"amount" was locked');
    await expect(run('forms.signatureRules', { name: 'approval', lock: 'All' }, signed)).rejects.toThrow(/already signed/);
  }, 60000);
});

describe('text tags', () => {
  it('reads validations, conditions and date formats inside a tag', async () => {
    const doc = textToPdf([
      'Work email {{*workmail_es_:signer1:email}}',
      'Age {{age_es_:signer1:number(min=18,max=120):label("How old are you")}}',
      'Code {{code_es_:signer1:validate(type=pattern,pattern="[A-Z]{3}-[0-9]+",message="Like ABC-123")}}',
      'Bad {{bad_es_:signer1:regex("(a+)+$")}}',
      'Company {{company_es_:signer1:showif(field=workmail,operator=filled)}}',
      'Why {{why_es_:signer1:condition(age,value=18,action=hide)}}',
      'Other {{other_es_:signer1:hideif(field=company,value=none)}}',
      'On {{Dte_es_:signer1:date(format=mm/dd/yyyy)}}',
    ].join('\n\n'));
    const tags = findTextTags(doc);
    expect(tags).toHaveLength(8);
    const byName = new Map(tags.map((t) => [t.name, t]));
    expect(byName.get('workmail')).toMatchObject({ kind: 'text', required: true, validate: { kind: 'email' } });
    expect(byName.get('age')).toMatchObject({ label: 'How old are you', validate: { kind: 'number', min: 18, max: 120 } });
    expect(byName.get('code')!.validate).toMatchObject({ kind: 'pattern', pattern: '[A-Z]{3}-[0-9]+', message: 'Like ABC-123' });
    // A pattern that could take forever is refused, and said to be.
    expect(byName.get('bad')!.validate).toBeUndefined();
    expect(byName.get('bad')!.notes!.join()).toContain('cannot be used');
    expect(byName.get('company')!.when).toEqual({ field: 'workmail', value: undefined, operator: 'filled', action: 'show' });
    expect(byName.get('why')!.when).toEqual({ field: 'age', value: '18', operator: 'equals', action: 'hide' });
    expect(byName.get('other')!.when).toMatchObject({ field: 'company', value: 'none', action: 'hide' });
    expect(byName.get('Dte')).toMatchObject({ kind: 'date', dateFormat: 'mm/dd/yyyy' });
    expect(checkTagValue({ kind: 'email' }, 'a@b.co')).toBeNull();
    expect(checkTagValue({ kind: 'email' }, 'a@b')).toContain('email');
    expect(checkTagValue({ kind: 'number', min: 18 }, '17')).toContain('at least 18');
    expect(checkTagValue({ kind: 'number', max: 5 }, '$1,000')).toContain('at most 5');
    expect(checkTagValue({ kind: 'number' }, 'lots')).toContain('number');
    expect(checkTagValue({ kind: 'zip' }, '94103-1234')).toBeNull();
    expect(checkTagValue({ kind: 'ssn' }, '12-34')).toContain('Social');
    expect(checkTagValue({ kind: 'pattern', pattern: '[A-Z]{3}', message: 'Three letters' }, 'abc')).toBe('Three letters');
    expect(checkTagValue({ kind: 'text', maxLength: 2 }, 'abc')).toContain('at most 2');
    expect(checkTagValue({ kind: 'email' }, '')).toBeNull();
    expect(safeTagPattern('(a|b)*c')).toBeNull();
    expect(safeTagPattern('(a*)*')).toBeNull();
    expect(safeTagPattern('[(]+x')).not.toBeNull();
    const read = (values: Record<string, string | boolean>) => (n: string) => values[n];
    expect(tagConditionMet({ field: 'x', operator: 'filled', action: 'show' }, read({}))).toBe(false);
    expect(tagConditionMet({ field: 'x', operator: 'filled', action: 'show' }, read({ x: 'y' }))).toBe(true);
    expect(tagConditionMet({ field: 'x', value: 'YES', operator: 'equals', action: 'show' }, read({ x: 'yes' }))).toBe(true);
    expect(tagConditionMet({ field: 'x', value: 'yes', operator: 'equals', action: 'hide' }, read({ x: 'yes' }))).toBe(false);
    expect(tagConditionMet({ field: 'x', value: '10', operator: 'more', action: 'show' }, read({ x: '1,000' }))).toBe(true);
    expect(tagConditionMet({ field: 'box', value: 'on', operator: 'equals', action: 'show' }, read({ box: true }))).toBe(true);
    expect(formatTagDate(new Date(Date.UTC(2026, 10, 4)), 'mm/dd/yyyy')).toBe('11/04/2026');
    expect(formatTagDate(new Date(Date.UTC(2026, 10, 4)), 'dd mmm yy')).toBe('04 Nov 26');
    expect(formatTagDate(new Date(Date.UTC(2026, 10, 4)), undefined)).toBe('2026-11-04');
  });

  it('finds tags, tells kinds and signers apart, and removes them', async () => {
    const doc = textToPdf('Sign here: {{Sig_es_:signer1:signature}}\n\nInitials: {{Int_es_:signer2:initials}}\n\nOn {{Dte_es_:signer1:date}}\n\nTitle {{*Title_es_:signer2}}\n\nI agree {{Agree_es_:signer1:checkbox}}\n\nThe rest stays.');
    const tags = findTextTags(doc);
    expect(tags.map((t) => [t.signer, t.kind, t.label, t.required])).toEqual([[1, 'signature', undefined, true], [2, 'initials', undefined, true], [1, 'date', undefined, false], [2, 'text', 'Title', true], [1, 'checkbox', 'Agree', false]]);
    expect(tags.every((t) => t.page === 1 && t.rect.x1 > t.rect.x0)).toBe(true);
    expect(tags[0].rect.y1 - tags[0].rect.y0).toBeGreaterThanOrEqual(24);
    const listed = (await run('forms.textTags', {}, saveDocument(doc))).report as unknown[];
    expect(listed).toHaveLength(5);
    const removed = await run('forms.removeTextTags', {}, saveDocument(doc));
    expect(removed.report).toEqual({ removed: 5 });
    expect(textOf(removed.bytes!)).not.toContain('_es_');
    expect(removeTextTags(doc)).toBe(5);
    const text = textOf(saveDocument(doc));
    expect(text).not.toContain('_es_');
    expect(text).toContain('The rest stays');
    expect(text).toContain('Sign here');
    expect(findTextTags(doc)).toEqual([]);
  });
});

describe('XFA forms', () => {
  const xfaForm = (asPackets: boolean): Uint8Array => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage();
    const datasets = '<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form><name>Ada</name></form></xfa:data></xfa:datasets>';
    const enc = (t: string): Uint8Array => new TextEncoder().encode(t);
    const xfa = asPackets ? [Str('preamble'), doc.alloc(newStream(enc('<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">'))), Str('datasets'), doc.alloc(newStream(enc(datasets))), Str('postamble'), doc.alloc(newStream(enc('</xdp:xdp>')))] : doc.alloc(newStream(enc(`<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">${datasets}</xdp:xdp>`)));
    doc.catalog.set('AcroForm', new PdfDict({ Fields: [], XFA: xfa }));
    return saveDocument(doc);
  };

  it.each([[true], [false]])('reads and replaces the data (packets: %s)', async (asPackets) => {
    const form = xfaForm(asPackets);
    const seen = (await run('forms.xfa', {}, form)).report as { packets: string[]; datasets: string };
    expect(seen.datasets).toContain('<name>Ada</name>');
    const xdp = await run('forms.export', { format: 'xdp' }, form);
    expect(xdp.files![0].name).toMatch(/\.xdp$/);
    const text = new TextDecoder().decode(xdp.files![0].data);
    expect(text).toContain('<name>Ada</name>');
    const changed = strToU8(text.replace('Ada', 'Grace'));
    const filled = await run('forms.import', { file: changed }, form);
    expect(((await run('forms.xfa', {}, filled.bytes!)).report as { datasets: string }).datasets).toContain('<name>Grace</name>');
    // The file stays well formed.
    expect(load(filled.bytes!).catalog.has('AcroForm')).toBe(true);
  });

  it('says so when a form is not XFA', async () => {
    expect(((await run('forms.xfa')).report as { packets: string[] }).packets).toEqual([]);
    await expect(run('forms.export', { format: 'xdp' })).rejects.toThrow(UsageError);
  });
});

describe('page transitions', () => {
  it('reads back what was set', async () => {
    const set = await run('pages.transition', { pages: '2', style: 'Wipe', duration: 2, autoAdvance: 5 });
    const list = (await run('pages.transitions', {}, set.bytes!)).report as Array<{ style?: string; duration?: number; autoAdvance?: number }>;
    expect(list[0]).toEqual({});
    expect(list[1]).toMatchObject({ style: 'Wipe', duration: 2, autoAdvance: 5 });
  });
});

describe('undoing what was added', () => {
  const look = async (bytes: Uint8Array) => renderPage(await openPdf(bytes), 0, 72);
  const diff = (a: { data: Uint8ClampedArray }, b: { data: Uint8ClampedArray }): number => {
    let n = 0;
    for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) n++;
    return n;
  };

  it('removes watermarks, backgrounds and headers, and only what was asked', async () => {
    const before = await look(BYTES);
    const marked = (await run('edit.watermark', { text: 'DRAFT' })).bytes!;
    expect(diff(before, await look(marked))).toBeGreaterThan(100);
    const clean = await run('edit.removeAdded', { kind: 'watermark' }, marked);
    expect((clean.report as { removed: number }).removed).toBe(4);
    expect(diff(before, await look(clean.bytes!))).toBe(0);
    await expect(run('edit.removeAdded', { kind: 'watermark' }, clean.bytes!)).rejects.toThrow(UsageError);
    const all = (await run('edit.headerFooter', { topCenter: 'Heading' }, (await run('edit.background', { color: '#eeeeee' }, marked)).bytes!)).bytes!;
    const noHeader = (await run('edit.removeAdded', { kind: 'headerFooter' }, all)).bytes!;
    const noBackground = (await run('edit.removeAdded', { kind: 'background' }, noHeader)).bytes!;
    const none = (await run('edit.removeAdded', { kind: 'watermark', pages: '1' }, noBackground)).bytes!;
    expect(diff(before, await look(none))).toBe(0);
    // The other pages keep theirs.
    expect(listWatermarkStreams(load(none), 1)).toBe(1);
    const numbered = (await run('edit.pageNumbers', { prefix: 'ABC', start: 7 })).bytes!;
    expect(textOf(numbered)).toContain('ABC');
    const unnumbered = (await run('edit.removeAdded', { kind: 'headerFooter' }, numbered)).bytes!;
    expect(textOf(unnumbered)).not.toContain('ABC');
  }, 60000);

  it('exports comments to Word', async () => {
    const out = await run('comments.export', { format: 'docx' });
    const word = unzipSync(out.files![0].data);
    expect(out.files![0].name).toMatch(/\.docx$/);
    const xml = new TextDecoder().decode(word['word/document.xml']);
    expect(xml).toContain('Comments on');
    expect(xml).toContain('A note');
  });
});

describe('flattening', () => {
  it('leaves no transparency, and keeps the text', async () => {
    const see = (await run('edit.watermark', { text: 'SEE THROUGH', opacity: 0.4 })).bytes!;
    const seeReport = (await run('production.transparency', {}, see)).report as Array<{ usesTransparency: boolean }>;
    expect(seeReport[0].usesTransparency).toBe(true);
    const out = await run('production.flatten', { dpi: 96, pages: '1' }, see);
    expect((out.report as { flattened: number[] }).flattened).toEqual([1]);
    const after = (await run('production.transparency', {}, out.bytes!)).report as Array<{ usesTransparency: boolean }>;
    expect(after[0].usesTransparency).toBe(false);
    expect(after[1].usesTransparency).toBe(true);
    expect(textOf(out.bytes!)).toContain('Body text');
    const [a, b] = [await renderPage(await openPdf(see), 0, 96), await renderPage(await openPdf(out.bytes!), 0, 96)];
    expect(imageDifference(a, b)).toBeLessThan(0.02);
    expect((await run('production.flatten', {}, BYTES)).message).toBe('No page needs flattening');
  }, 60000);
});

describe('the command line', () => {
  it('keeps no option for itself that a command wants', () => {
    // The password and identity options are the same thing on both sides.
    const kept = ['help', 'output', 'in-place', 'json', 'allow-network', 'lang-path'];
    const clashes = allCommands().flatMap((c) => c.params.filter((p) => kept.includes(p.name)).map((p) => `${c.id} --${p.name}`));
    expect(clashes).toEqual([]);
  });

  const cli = join(__dirname, '..', '..', 'cli', 'dist', 'folio.mjs');
  it.skipIf(!existsSync(cli))('takes a command\'s --version as the command\'s, and tells its own otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-cli-'));
    try {
      const input = join(dir, 'in.pdf');
      const output = join(dir, 'out.pdf');
      writeFileSync(input, BYTES);
      const r = spawnSync(process.execPath, [cli, 'standards', 'pdfx', input, '-o', output, '--version', 'PDF/X-3:2002'], { encoding: 'utf8' });
      expect(r.stdout + r.stderr).toContain('Wrote');
      expect(load(new Uint8Array(readFileSync(output))).textOf(load(new Uint8Array(readFileSync(output))).info.get('GTS_PDFXVersion'))).toBe('PDF/X-3:2002');
      expect(spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).stdout).toMatch(/^\d+\.\d+/);
      const marked = join(dir, 'marked.pdf');
      const compared = spawnSync(process.execPath, [cli, 'compare', 'run', input, '--old', input, '--result', 'annotated', '-o', marked], { encoding: 'utf8' });
      expect(compared.stderr).toBe('');
      expect(existsSync(marked)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

describe('layers', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const pixels = async (b: Uint8Array) => renderPage(await openPdf(b), 0, 96);
  /** A page with something hidden in each of the places it can be, and something shown beside each. */
  const layered = (): Uint8Array => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([300, 300]);
    const on = d.alloc(new PdfDict({ Type: N('OCG'), Name: Str('Shown') }));
    const off = d.alloc(new PdfDict({ Type: N('OCG'), Name: Str('Hidden') }));
    const offToo = d.alloc(new PdfDict({ Type: N('OCMD'), OCGs: [off], P: N('AnyOn') }));
    const hiddenByNot = d.alloc(new PdfDict({ Type: N('OCMD'), OCGs: [on], VE: [N('Not'), on] }));
    d.catalog.set('OCProperties', new PdfDict({ OCGs: [on, off], D: new PdfDict({ Name: Str('Default'), OFF: [off] }) }));
    const font = d.alloc(new PdfDict({ Type: N('Font'), Subtype: N('Type1'), BaseFont: N('Helvetica') }));
    const res = (): PdfDict => new PdfDict({ Font: new PdfDict({ F: font }), Properties: new PdfDict({ On: on, Off: off, Many: offToo, Not: hiddenByNot }) });
    const form = d.alloc(newStream(bytes('/OC /Off BDC BT /F 12 Tf 5 5 Td (HiddenInForm) Tj ET EMC /OC /On BDC BT /F 12 Tf 5 25 Td (ShownInForm) Tj ET EMC'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 200, 50], Resources: res() })));
    const hiddenForm = d.alloc(newStream(bytes('BT /F 12 Tf 5 5 Td (HiddenForm) Tj ET'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 200, 50], OC: off, Resources: res() })));
    const resources = res();
    resources.set('XObject', new PdfDict({ Fm: form, Gone: hiddenForm }));
    page.dict.set('Resources', resources);
    // The color set inside the hidden part still counts for what follows it, as it does in a viewer.
    tree.setContentBytes(page.dict, bytes(`/OC /Off BDC 0 1 0 rg BT /F 12 Tf 10 280 Td (HiddenOnPage) Tj ET 200 200 50 50 re f EMC
/OC /Many BDC BT /F 12 Tf 10 260 Td (HiddenByMembership) Tj ET EMC
/OC /Not BDC BT /F 12 Tf 10 240 Td (HiddenByExpression) Tj ET EMC
/OC /On BDC 20 20 50 50 re f BT /F 12 Tf 10 220 Td (ShownOnPage) Tj ET EMC
q 1 0 0 1 10 100 cm /Fm Do Q q 1 0 0 1 10 150 cm /Gone Do Q`));
    page.dict.set('Annots', [d.alloc(new PdfDict({ Type: N('Annot'), Subtype: N('Text'), Rect: [100, 10, 120, 30], Contents: Str('HiddenNote'), OC: off }))]);
    return saveDocument(d);
  };
  const everything = (doc: PdfDocument): string => {
    const seen: string[] = [];
    for (const n of doc.objectNumbers()) {
      const o = doc.getObject(n);
      if (o instanceof PdfStream) {
        try {
          seen.push(new TextDecoder('latin1').decode(doc.streamData(o)));
        } catch {
          // Not text.
        }
      }
    }
    return seen.join('\n');
  };

  it('keeps hidden things hidden on flattening, and gets rid of them', async () => {
    const before = layered();
    const out = await run('layers.flatten', {}, before);
    const after = load(out.bytes);
    expect(after.catalog.has('OCProperties')).toBe(false);
    expect(imageDifference(await pixels(before), await pixels(out.bytes!))).toBe(0);
    const text = everything(after);
    for (const word of ['HiddenOnPage', 'HiddenByMembership', 'HiddenByExpression', 'HiddenInForm']) expect(text).not.toContain(word);
    expect(text).toContain('ShownOnPage');
    expect(text).toContain('ShownInForm');
    expect(text).not.toContain('/OC ');
    const page = pagesOf(after).page(0).dict;
    expect(after.arrayOf(page.get('Annots'))).toEqual([]);
    expect(after.dictOf(after.dictOf(pagesOf(after).inherited(page, 'Resources'))!.get('XObject'))!.has('Gone')).toBe(false);
    const saved = new TextDecoder('latin1').decode(saveDocument(after, { garbageCollect: true }));
    expect(saved).not.toContain('HiddenForm');
  }, 60000);

  it('keeps them hidden wherever layers have to go', async () => {
    const before = layered();
    const shown = await pixels(before);
    const pdfa1 = await run('standards.pdfa', { part: '1', conformance: 'B' }, before);
    expect(imageDifference(shown, await pixels(pdfa1.bytes!))).toBeLessThan(0.02);
    expect(everything(load(pdfa1.bytes))).not.toContain('HiddenOnPage');
    const pdfx = await run('standards.pdfx', { version: 'PDF/X-3:2002' }, before);
    expect(imageDifference(shown, await pixels(pdfx.bytes!))).toBeLessThan(0.02);
    expect(everything(load(pdfx.bytes))).not.toContain('HiddenOnPage');
    const sanitized = await run('sanitize.remove', { options: { hiddenLayers: true } }, before);
    expect(everything(load(sanitized.bytes))).not.toContain('HiddenInForm');
    expect(imageDifference(shown, await pixels(sanitized.bytes!))).toBeLessThan(0.02);
    const small = await run('optimize.run', { options: { discardUserData: { hiddenLayers: true } } }, before);
    expect(everything(load(small.bytes))).not.toContain('HiddenOnPage');
  }, 60000);

  it('leaves a file with no layers as it was', () => {
    const before = load(BYTES);
    const content = new TextDecoder('latin1').decode(pagesOf(before).contentBytes(pagesOf(before).page(0).dict));
    flattenLayers(before);
    expect(new TextDecoder('latin1').decode(pagesOf(before).contentBytes(pagesOf(before).page(0).dict))).toBe(content);
  });
});

describe('PDF/X', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('makes a file fit for blind exchange, and says so only when it is', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    const res = tree.resources(page.dict);
    res.set('ExtGState', new PdfDict({ G: new PdfDict({ ca: 0.5 }) }));
    res.set('XObject', new PdfDict({ I: d.alloc(newStream(new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 2, Height: 2, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8 })) ) }));
    tree.setContentBytes(page.dict, bytes('1 0 0 rg 10 10 80 80 re f q 40 0 0 40 120 120 cm /I Do Q /G gs 0 0 1 rg 50 50 80 80 re f 60 60 20 20 re f'));
    stampText(d, 0, { text: 'Words', fontSize: 14, anchor: 'top-left', offsetX: 20, offsetY: 20 });
    const before = saveDocument(d);
    const out = await run('standards.pdfx', { version: 'PDF/X-1:2001' }, before);
    const report = out.report as { passed: boolean; remaining: Array<{ ruleId: string; message: string }>; flattened: number[]; applied: string[] };
    expect(report.remaining).toEqual([]);
    expect(report.passed).toBe(true);
    expect(out.failed).toBe(false);
    expect(report.flattened).toEqual([1]);
    expect((await run('preflight.run', { profile: 'pdfx-1a' }, out.bytes)).failed).toBe(false);
    const after = load(out.bytes);
    expect(textOf(out.bytes!)).toContain('Words');
    // A real press would print these, so they have to be the inks and not anything for a screen.
    const inks = new TextDecoder('latin1').decode(pagesOf(after).contentBytes(pagesOf(after).page(0).dict));
    expect(inks).not.toMatch(/\brg\b/);
    const intent = after.dictOf(after.arrayOf(after.catalog.get('OutputIntents'))![0])!;
    expect(after.nameOf(intent.get('S'))).toBe('GTS_PDFX');
    expect(after.textOf(intent.get('OutputConditionIdentifier'))).toBe('Custom');
    // Inks cannot show all that a screen can, so colors move, but nothing should go missing or change places.
    expect(imageDifference(await renderPage(await openPdf(before), 0, 96), await renderPage(await openPdf(out.bytes!), 0, 96), 80)).toBeLessThan(0.05);
  }, 60000);

  it('turns gradients, patterns, inline pictures and the looks of spot inks into press colors', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([300, 300]);
    const fn = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 });
    const axial = new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceRGB'), Coords: [0, 0, 100, 0], Function: fn, Background: [1, 1, 0] });
    const asColor = new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: new PdfDict({ ShadingType: 3, ColorSpace: N('DeviceRGB'), Coords: [150, 150, 0, 150, 150, 40], Function: fn }) });
    const cell = newStream(bytes('0 1 0 rg 0 0 5 5 re f'), new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: new PdfDict() }));
    const mesh = newStream(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0, 128, 255, 0, 0, 255]), new PdfDict({ ShadingType: 4, ColorSpace: N('DeviceRGB'), BitsPerCoordinate: 8, BitsPerComponent: 8, BitsPerFlag: 8, Decode: [200, 300, 0, 100, 0, 1, 0, 1, 0, 1] }));
    const res = tree.resources(page.dict);
    res.set('Shading', new PdfDict({ A: axial, M: d.alloc(mesh) }));
    res.set('Pattern', new PdfDict({ G: d.alloc(asColor), T: d.alloc(cell) }));
    const tint = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [1, 1, 1], C1: [1, 0.5, 0], N: 1 });
    res.set('ColorSpace', new PdfDict({ Spot: [N('Separation'), N('Orange'), N('DeviceRGB'), d.alloc(tint)] }));
    const inline = new Uint8Array([...bytes('q 30 0 0 30 10 250 cm BI /W 1 /H 1 /BPC 8 /CS /RGB ID '), 255, 0, 0, ...bytes(' EI Q')]);
    tree.setContentBytes(page.dict, new Uint8Array([...bytes('q 0 0 100 100 re W n /A sh Q /M sh /Pattern cs /G scn 100 100 100 100 re f /T scn 0 120 90 90 re f /Spot cs 1 scn 110 220 40 40 re f '), ...inline]));
    const before = saveDocument(d);
    const out = await run('standards.pdfx', { version: 'PDF/X-1:2001' }, before);
    expect((out.report as { remaining: unknown[] }).remaining).toEqual([]);
    const after = load(out.bytes);
    const r = after.dictOf(pagesOf(after).inherited(pagesOf(after).page(0).dict, 'Resources'))!;
    const spaceOf = (shading: unknown): string | undefined => {
      const v = after.resolve(shading as never);
      return after.nameOf((v instanceof PdfStream ? v.dict : after.dictOf(v))?.get('ColorSpace'));
    };
    const shadings = after.dictOf(r.get('Shading'))!;
    expect(spaceOf(shadings.get('A'))).toBe('DeviceCMYK');
    expect(spaceOf(shadings.get('M'))).toBe('DeviceCMYK');
    const patterns = after.dictOf(r.get('Pattern'))!;
    expect(spaceOf(after.dictOf(patterns.get('G'))!.get('Shading'))).toBe('DeviceCMYK');
    expect(new TextDecoder('latin1').decode(after.streamData(after.resolve(patterns.get('T')) as never))).not.toMatch(/\brg\b/);
    expect(after.nameOf(after.arrayOf(after.dictOf(r.get('ColorSpace'))!.get('Spot'))![2])).toBe('DeviceCMYK');
    const content = new TextDecoder('latin1').decode(pagesOf(after).contentBytes(pagesOf(after).page(0).dict));
    expect(content).not.toContain('BI');
    expect(content).toContain('FolioInline');
    // Pure blues and greens are beyond what inks can show, so what matters is that everything is still there, in its place.
    const [a, b] = [await renderPage(await openPdf(before), 0, 96), await renderPage(await openPdf(out.bytes!), 0, 96)];
    const white = (im: typeof a, i: number): boolean => im.data[i] > 245 && im.data[i + 1] > 245 && im.data[i + 2] > 245;
    let moved = 0;
    for (let i = 0; i < a.data.length; i += 4) if (white(a, i) !== white(b, i)) moved++;
    expect(moved / (a.data.length / 4)).toBeLessThan(0.02);
    // The picture and the mesh are both there, as ink.
    const at = (im: typeof a, x: number, y: number): number[] => [...im.data.slice((y * im.width + x) * 4, (y * im.width + x) * 4 + 3)];
    expect(white(b, ((a.height - 40) * a.width + 330) * 4)).toBe(false);
    expect(at(b, 30, 50)[0]).toBeGreaterThan(at(b, 30, 50)[2]);
  }, 60000);

  it('gives a pattern that takes its color when used a press color too', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([100, 100]);
    const cell = newStream(bytes('0 0 5 5 re f'), new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: new PdfDict() }));
    const res = tree.resources(page.dict);
    res.set('Pattern', new PdfDict({ P: d.alloc(cell) }));
    res.set('ColorSpace', new PdfDict({ CS: [N('Pattern'), N('DeviceRGB')] }));
    tree.setContentBytes(page.dict, bytes('/CS cs 1 0 0 /P scn 0 0 100 100 re f'));
    const before = saveDocument(d);
    const out = await run('standards.pdfx', { version: 'PDF/X-1:2001' }, before);
    expect((out.report as { remaining: unknown[] }).remaining).toEqual([]);
    const after = load(out.bytes);
    const content = new TextDecoder('latin1').decode(pagesOf(after).contentBytes(pagesOf(after).page(0).dict));
    expect(content).toContain('FolioPatternDeviceCMYK');
    const pixels = await renderPage(await openPdf(out.bytes!), 0, 72);
    let red = 0;
    for (let i = 0; i < pixels.data.length; i += 4) if (pixels.data[i] > 150 && pixels.data[i + 1] < 150) red++;
    expect(red).toBeGreaterThan(500);
  }, 60000);

  it('keeps boxes on the sheet, and leaves nothing on the page but what prints', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    page.dict.set('TrimBox', [-10, -10, 400, 400]);
    d.info.set('Trapped', N('Unknown'));
    createAnnotation(d, { type: 'Square', pageIndex: 0, rect: { x0: 20, y0: 20, x1: 100, y1: 100 }, color: [1, 0, 0], contents: 'Prints' });
    createAnnotation(d, { type: 'Link', pageIndex: 0, rect: { x0: 120, y0: 120, x1: 180, y1: 180 }, uri: 'https://example.com' });
    const before = saveDocument(d);
    const out = await run('standards.pdfx', { version: 'PDF/X-4' }, before);
    expect(out.failed).toBe(false);
    const after = load(out.bytes);
    const flat = pagesOf(after).page(0).dict;
    expect(after.arrayOf(flat.get('TrimBox'))).toEqual([0, 0, 200, 200]);
    expect(after.arrayOf(flat.get('Annots')) ?? []).toEqual([]);
    expect(after.nameOf(after.info.get('Trapped'))).toBe('False');
    // The square still shows, and it is on the page now.
    const pixels = await renderPage(await openPdf(out.bytes!), 0, 72);
    let red = 0;
    for (let i = 0; i < pixels.data.length; i += 4) if (pixels.data[i] > 150 && pixels.data[i + 1] < 150) red++;
    expect(red).toBeGreaterThan(50);
    // A file that still has one is told so.
    const kept = PdfDocument.create();
    pagesOf(kept).addPage([100, 100]);
    createAnnotation(kept, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'Note' });
    pagesOf(kept).page(0).dict.set('TrimBox', [0, 0, 100, 100]);
    const finding = await run('preflight.run', { profile: 'pdfx-4' }, saveDocument(kept));
    expect(JSON.stringify(finding.report)).toContain('annotation.on-page');
  }, 60000);

  it('reports what is left, rather than declaring a version the file does not meet', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    tree.resources(page.dict).set('XObject', new PdfDict({ I: d.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 2, Height: 2, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8, Filter: N('JPXDecode') }), new Uint8Array([1, 2, 3, 4]))) }));
    tree.setContentBytes(page.dict, bytes('q 40 0 0 40 20 20 cm /I Do Q'));
    // With no renderer, nothing here can read JPEG 2000.
    const out = await run('standards.pdfx', { version: 'PDF/X-3:2002' }, saveDocument(d), { host: { ...host, rasterize: undefined } });
    const report = out.report as { passed: boolean; remaining: Array<{ ruleId: string }> };
    expect(report.passed).toBe(false);
    expect(out.failed).toBe(true);
    expect(report.remaining.map((f) => f.ruleId)).toContain('stream.jpx');
  }, 60000);
});

describe('JPEG 2000, where a standard does not have it', () => {
  it('is read by the renderer and kept as plain pixels', async () => {
    // A real one, written by this engine's own host.
    const made = await run('export.jp2', { pages: '2' });
    const picture = made.files?.[0]?.data ?? made.bytes!;
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    tree.resources(page.dict).set('XObject', new PdfDict({ I: d.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 612, Height: 792, Filter: N('JPXDecode') }), picture)) }));
    tree.setContentBytes(page.dict, new TextEncoder().encode('q 200 0 0 200 0 0 cm /I Do Q'));
    const before = saveDocument(d);
    for (const out of [await run('standards.pdfa', { part: '1', conformance: 'B' }, before), await run('standards.pdfx', { version: 'PDF/X-3:2002' }, before)]) {
      const report = out.report as { remaining: Array<{ ruleId: string }> };
      expect(report.remaining.map((f) => f.ruleId)).not.toContain('stream.jpx');
      expect(new TextDecoder('latin1').decode(out.bytes!)).not.toContain('JPXDecode');
      expect(imageDifference(await renderPage(await openPdf(before), 0, 96), await renderPage(await openPdf(out.bytes!), 0, 96))).toBeLessThan(0.02);
    }
  }, 120000);
});

describe('Unicode maps in a form every reader takes the same way', () => {
  it('writes out a range that runs past its last byte, and keeps what it says', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([300, 100]);
    const font = fontsOf(d).embed(new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const { bytes } = font.encodeString('AB');
    tree.resources(page.dict).set('Font', new PdfDict({ F: font.ref }));
    tree.setContentBytes(page.dict, new TextEncoder().encode(`BT /F 20 Tf 10 40 Td <${[...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')}> Tj ET`));
    const fontOf = (doc: PdfDocument): PdfDict => doc.dictOf(doc.dictOf(doc.dictOf(pagesOf(doc).inherited(pagesOf(doc).page(0).dict, 'Resources'))!.get('Font'))!.get('F'))!;
    const reloaded = PdfDocument.load(saveDocument(d));
    // One long range, of the kind some generators write, in which each code stands for itself.
    fontOf(reloaded).set('ToUnicode', reloaded.alloc(newStream(new TextEncoder().encode('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0000> <D7FF> <0000> endbfrange endcmap end end'), new PdfDict())));
    const out = await run('standards.pdfa', { part: '2', conformance: 'U' }, saveDocument(reloaded));
    const after = load(out.bytes);
    const map = new TextDecoder('latin1').decode(after.streamData(after.resolve(fontOf(after).get('ToUnicode')) as never));
    expect(map).not.toContain('<D7FF>');
    expect(textOf(out.bytes!)).toContain(String.fromCharCode((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]));
  }, 60000);
});

describe('PDF/A-1 and transparency', () => {
  const left = (out: RunOutput) => (out.report as { remaining: Array<{ ruleId: string }> }).remaining.filter((f) => f.ruleId === 'graphics.transparency');
  const pdfa1 = (bytes: Uint8Array) => run('standards.pdfa', { part: '1', conformance: 'B' }, bytes);
  const looksSame = async (a: Uint8Array, b: Uint8Array, page = 0, dpi = 96): Promise<number> => imageDifference(await renderPage(await openPdf(a), page, dpi), await renderPage(await openPdf(b), page, dpi));
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('leaves none behind, with the rest of the page as it was', async () => {
    const see = (await run('edit.watermark', { text: 'SEE THROUGH', opacity: 0.4 })).bytes!;
    const out = await pdfa1(see);
    expect(left(out)).toEqual([]);
    expect((out.report as { flattened: number[] }).flattened).toEqual([1, 2, 3, 4]);
    expect(textOf(out.bytes!)).toContain('Body text');
    expect(await looksSame(see, out.bytes!)).toBeLessThan(0.02);
    // The words that do not overlap anything are still words, not part of a picture of the whole page.
    const d = load(out.bytes);
    expect(new TextDecoder('latin1').decode(pagesOf(d).contentBytes(pagesOf(d).page(0).dict))).not.toContain('FlatPage');
  }, 60000);

  it('flattens a page that uses settings it shares with one where they were found first', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const shared = new PdfDict({ ExtGState: new PdfDict({ G: new PdfDict({ ca: 0.5 }) }) });
    for (const content of ['1 0 0 rg 10 10 30 30 re f', '/G gs 1 0 0 rg 10 10 30 30 re f 0 0 1 rg 20 20 30 30 re f']) {
      const page = tree.addPage([100, 100]);
      page.dict.set('Resources', shared);
      tree.setContentBytes(page.dict, bytes(content));
    }
    const before = saveDocument(d);
    const out = await pdfa1(before);
    expect(left(out)).toEqual([]);
    expect(await looksSame(before, out.bytes!, 1)).toBeLessThan(0.02);
  }, 60000);

  it('takes a picture of a page when the transparency is inside a pattern', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([100, 100]);
    const cell = newStream(bytes('/G gs 1 0 0 rg 0 0 10 10 re f'), new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: new PdfDict({ ExtGState: new PdfDict({ G: new PdfDict({ ca: 0.5 }) }) }) }));
    page.dict.set('Resources', new PdfDict({ Pattern: new PdfDict({ P: d.alloc(cell) }) }));
    tree.setContentBytes(page.dict, bytes('/Pattern cs /P scn 0 0 100 100 re f'));
    const before = saveDocument(d);
    const out = await pdfa1(before);
    expect(left(out)).toEqual([]);
    const after = load(out.bytes);
    expect(new TextDecoder('latin1').decode(pagesOf(after).contentBytes(pagesOf(after).page(0).dict))).toContain('FlatPage');
    // At the resolution of the picture, so that a fine pattern is not compared with a smoothed copy of itself.
    expect(await looksSame(before, out.bytes!, 0, 300)).toBeLessThan(0.02);
  }, 60000);

  it('lets go of a masked picture nothing draws any more', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([100, 100]);
    const mask = d.alloc(newStream(new Uint8Array([128]), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 1, Height: 1, ColorSpace: N('DeviceGray'), BitsPerComponent: 8 })));
    const picture = (): never => d.alloc(newStream(new Uint8Array([255, 0, 0]), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 1, Height: 1, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8, SMask: mask }))) as never;
    page.dict.set('Resources', new PdfDict({ XObject: new PdfDict({ Drawn: picture(), Unused: picture() }), ExtGState: new PdfDict({ Blend: new PdfDict({ BM: N('Multiply') }) }) }));
    tree.setContentBytes(page.dict, bytes('q 50 0 0 50 10 10 cm /Drawn Do Q'));
    const before = saveDocument(d);
    const out = await pdfa1(before);
    expect(left(out)).toEqual([]);
    expect(await looksSame(before, out.bytes!)).toBeLessThan(0.02);
    const after = load(out.bytes);
    const res = after.dictOf(pagesOf(after).inherited(pagesOf(after).page(0).dict, 'Resources'))!;
    const xobjects = after.dictOf(res.get('XObject'))!;
    expect(xobjects.has('Drawn')).toBe(false);
    expect(xobjects.has('Unused')).toBe(false);
    expect(after.dictOf(after.dictOf(res.get('ExtGState'))?.get('Blend'))?.has('BM') ?? false).toBe(false);
  }, 60000);
});

describe('network access', () => {
  it('never reaches a time stamp server unless the host allows it', async () => {
    let contacted = 0;
    const server = createServer((_req, res) => {
      contacted++;
      res.writeHead(500).end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/tsa`;
      const closed: HostCapabilities = { ...host, fetch: undefined };
      await expect(run('sign.timestamp', { tsaUrl: url }, undefined, { host: closed })).rejects.toThrow(/not allowed here/);
      const id = await run('sign.createIdentity', { name: 'Tester', password: 'pw' });
      await expect(run('sign.sign', { identity: id.files!.find((f) => /pfx|p12/i.test(f.name))!.data, password: 'pw', tsaUrl: url }, undefined, { host: closed })).rejects.toThrow(/not allowed here/);
      await expect(run('sign.ltv', { tsaUrl: url }, undefined, { host: closed })).rejects.toThrow();
      expect(contacted).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe('links', () => {
  it('finds addresses in text and links them', async () => {
    const source = saveDocument(markdownToPdf('See https://example.com/a?b=1, or www.example.org. Mail someone@example.com today.'));
    const made = await run('links.fromAddresses', { emails: true }, source);
    expect(made.report).toMatchObject({ made: 3 });
    const list = (await run('links.list', {}, made.bytes)).report as Array<{ uri: string }>;
    expect(list.map((l) => l.uri)).toEqual(['https://example.com/a?b=1', 'https://www.example.org', 'mailto:someone@example.com']);
    // Doing it again finds them already linked.
    expect((await run('links.fromAddresses', { emails: true }, made.bytes)).report).toMatchObject({ made: 0 });
    const gone = await run('links.removeAll', {}, made.bytes);
    expect(gone.report).toMatchObject({ removed: 3 });
    expect((await run('links.list', {}, gone.bytes)).report).toEqual([]);
  });
});

describe('arranging fields', () => {
  const rectOf = async (bytes: Uint8Array, name: string) => getField(load(bytes), name)!.widgets[0].rect;

  it('aligns, sizes and spaces fields, and adds date fields', async () => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([612, 792]);
    let bytes = saveDocument(doc);
    for (const [name, rect] of [['a', '100,700,200,720'], ['b', '150,600,230,630'], ['c', '60,300,300,340']] as const) bytes = (await run('forms.add', { name, type: 'text', rect }, bytes)).bytes!;
    const left = (await run('forms.arrange', { names: ['a', 'b', 'c'], how: 'left' }, bytes)).bytes!;
    expect((await rectOf(left, 'b')).x0).toBe(100);
    expect((await rectOf(left, 'c')).x0).toBe(100);
    expect((await rectOf(left, 'c')).x1).toBe(340);
    const sized = (await run('forms.arrange', { names: ['a', 'b', 'c'], how: 'sameSize' }, bytes)).bytes!;
    const c = await rectOf(sized, 'c');
    expect([c.x1 - c.x0, c.y1 - c.y0]).toEqual([100, 20]);
    const spaced = (await run('forms.arrange', { names: ['a', 'b', 'c'], how: 'spaceUpDown' }, bytes)).bytes!;
    const [ra, rb, rc] = [await rectOf(spaced, 'a'), await rectOf(spaced, 'b'), await rectOf(spaced, 'c')];
    expect(rb.y0 - rc.y1).toBeCloseTo(ra.y0 - rb.y1, 5);
    const centered = (await run('forms.arrange', { names: ['a'], how: 'centerOnPageAcross' }, bytes)).bytes!;
    const ca = await rectOf(centered, 'a');
    expect((ca.x0 + ca.x1) / 2).toBe(306);
    await expect(run('forms.arrange', { names: ['nope'], how: 'left' }, bytes)).rejects.toThrow(UsageError);
    const dated = (await run('forms.add', { name: 'when', type: 'date', rect: '100,500,200,520', dateFormat: 'yyyy-mm-dd' }, bytes)).bytes!;
    expect(getField(load(dated), 'when')!.type).toBe('text');
    expect(new TextDecoder('latin1').decode(dated)).toContain('AFDate_FormatEx');
  });
});

describe('comments', () => {
  it('runs the whole review cycle', async () => {
    const list = (await run('comments.list')).report as Array<{ id: string; contents: string }>;
    expect(list[0].contents).toBe('A note');
    const id = list[0].id;
    expect(listAnnotations(load((await run('comments.add', { type: 'Square', page: 1, rect: '100,100,200,200', contents: 'Box', color: 'red' })).bytes)).find((a) => a.type === 'Square')).toBeTruthy();
    const stamped = await run('comments.add', { type: 'Stamp', page: 1, rect: '100,100,300,160', stamp: 'Approved' });
    expect(listAnnotations(load(stamped.bytes)).find((a) => a.type === 'Stamp')).toBeTruthy();
    const marked = await run('comments.markText', { find: 'plain words', type: 'Highlight', contents: 'See' });
    expect((marked.report as { marked: number }).marked).toBe(4);
    expect(listAnnotations(load((await run('comments.update', { id, contents: 'Changed' })).bytes)).find((a) => a.id === id)!.contents).toBe('Changed');
    const moved = await run('comments.move', { id, rect: '50,50,70,70' });
    expect(listAnnotations(load(moved.bytes)).find((a) => a.id === id)!.rect!.x0).toBe(50);
    const replied = await run('comments.reply', { id, text: 'Agreed', author: 'B', status: 'Accepted' });
    const threads = (await run('comments.list', {}, replied.bytes)).report as Array<{ replies: unknown[] }>;
    expect(threads[0].replies.length).toBeGreaterThan(0);
    const shared = (await run('comments.shared')).report as Array<{ id: string; contents?: string }>;
    expect(shared.find((c) => c.id === id)!.contents).toBe('A note');
    const newer = await run('comments.applyShared', { comments: [{ id: 'from-a-review', type: 'Square', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 50, y1: 50 }, contents: 'Shared' }, { id: 'bad', type: 'Sound', pageIndex: 0 }], remove: [id] });
    expect(newer.report).toMatchObject({ created: 1, updated: 0, removed: 1 });
    expect((newer.report as { errors: string[] }).errors).toHaveLength(1);
    expect(comments(load(newer.bytes)).map((c) => c.id)).toEqual(['from-a-review']);
    expect(comments(load((await run('comments.delete', { id })).bytes))).toHaveLength(0);
    await expect(run('comments.delete', { id: 'nope' })).rejects.toThrow(UsageError);
    expect((await run('comments.flatten')).report).toMatchObject({ flattened: 1 });
    const xfdf = await run('comments.export', { format: 'xfdf' });
    expect(fileText(xfdf)).toContain('A note');
    const fdf = await run('comments.export', { format: 'fdf' });
    const blank = (await run('comments.delete', { id })).bytes!;
    expect(comments(load((await run('comments.import', { file: xfdf.files![0].data }, blank)).bytes))).toHaveLength(1);
    expect(comments(load((await run('comments.import', { file: fdf.files![0].data }, blank)).bytes))).toHaveLength(1);
    const sum = await run('comments.summarize');
    expect(textOf(sum.bytes!)).toContain('A note');
  });
});

describe('forms', () => {
  it('fills, flattens, exchanges', async () => {
    const list = (await run('forms.list')).report as { fields: Array<{ name: string }> };
    expect(list.fields.map((f) => f.name)).toEqual(['name', 'qty', 'agree']);
    const filled = await run('forms.fill', { values: { name: 'Grace', agree: true, ghost: 'x' } });
    expect(getField(load(filled.bytes), 'name')!.value).toBe('Grace');
    expect((filled.report as { rejected: Array<{ name: string }> }).rejected[0].name).toBe('ghost');
    expect(getField(load(filled.bytes), 'qty')!.value).toBe('7');
    expect(getField(load((await run('forms.recalculate')).bytes), 'qty')!.value).toBe('7');
    expect(getField(load((await run('forms.clear')).bytes), 'name')!.value).toBe('');
    expect(listFields(load((await run('forms.flatten')).bytes))).toHaveLength(0);
    const added = await run('forms.add', { name: 'city', type: 'combo', page: 2, rect: '72,300,272,324', options: ['A', 'B'], required: true });
    expect(getField(load(added.bytes), 'city')).toMatchObject({ type: 'combo', required: true });
    expect(getField(load((await run('forms.update', { name: 'name', changes: { readOnly: true } })).bytes), 'name')!.readOnly).toBe(true);
    await expect(run('forms.update', { name: 'nope', changes: {} })).rejects.toThrow(UsageError);
    expect(getField(load((await run('forms.remove', { name: 'qty' })).bytes), 'qty')).toBeUndefined();
    await run('forms.calcOrder', { names: ['qty'] });
    await run('forms.tabOrder', { pages: '1', order: 'S' });
    const flat = PdfDocument.create();
    pagesOf(flat).addPage();
    stampText(flat, 0, { text: 'First name: ______________', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    const det = await run('forms.detect', {}, saveDocument(flat));
    expect((det.report as { found: number }).found).toBeGreaterThan(0);
    expect(listFields(load(det.bytes)).length).toBeGreaterThan(0);
    const csv = await run('forms.export', { format: 'csv' });
    expect(fileText(csv)).toContain('Ada');
    const blank = (await run('forms.clear')).bytes!;
    for (const format of ['fdf', 'xfdf', 'xml', 'csv', 'txt', 'json']) {
      const out = await run('forms.export', { format });
      const back = await run('forms.import', { file: out.files![0].data }, blank);
      expect(getField(load(back.bytes), 'name')!.value, format).toBe('Ada');
    }
    const compiled = await run('forms.compile', { files: [BYTES, filled.bytes], names: ['a.pdf', 'b.pdf'] }, new Uint8Array(0));
    expect(fileText(compiled)).toContain('Grace');
    const bar = await run('forms.barcode', { name: 'code', page: 1, rect: '300,300,450,450', symbology: 'QRCode', sources: ['name'] });
    expect(getField(load((await run('forms.barcodeRecompute', {}, bar.bytes)).bytes), 'code')!.value).toBe('Ada');
  });
});

describe('sign', () => {
  let pfx: Uint8Array;
  it('creates an identity, signs, certifies, verifies', async () => {
    const id = await run('sign.createIdentity', { name: 'Ada Lovelace', email: 'ada@example.com', algorithm: 'ECDSA-P256', password: 'pw' }, new Uint8Array(0));
    expect(id.files!.map((f) => f.name)).toEqual(['Ada-Lovelace.pfx', 'Ada-Lovelace.cer']);
    pfx = id.files![0].data;
    await expect(run('sign.sign', { identity: pfx, password: 'wrong' })).rejects.toThrow();
    const signed = await run('sign.sign', { identity: pfx, password: 'pw', reason: 'Approved', fieldName: 'approval', page: 1, rect: '72,72,272,132', certify: '2' });
    const verdict = await run('sign.verify', { trust: [id.files![1].data] }, signed.bytes);
    expect(verdict.report).toMatchObject([{ verdict: 'valid', reason: 'Approved', identity: 'trusted', certificationLevel: 2 }]);
    expect(verdict.failed).toBe(false);
    expect((await run('sign.list', {}, signed.bytes)).report).toMatchObject([{ name: 'approval' }]);
    // A change after certification is allowed if it is a form fill, and keeps the file valid.
    const filled = await run('forms.fill', { values: { name: 'Eve' } }, signed.bytes);
    const again = (await run('sign.verify', { trust: [id.files![1].data] }, filled.bytes)).report as Array<{ verdict: string; modifications: { formFill: number } }>;
    expect(again[0].verdict).toBe('valid');
    expect(again[0].modifications.formFill).toBeGreaterThan(0);
    // Tampered bytes do not.
    const bad = new Uint8Array(signed.bytes!);
    bad[200] ^= 1;
    expect((await run('sign.verify', {}, bad)).failed).toBe(true);
    const none = await run('sign.verify');
    expect(none.message).toMatch(/no signatures/);
  }, 120000);

  it('reports a missing capability clearly', async () => {
    await expect(run('sign.ltv', {}, BYTES, { host: {} })).rejects.toThrow(/no fetch support/);
  });

  it('enables long-term validation and adds timestamps', async () => {
    const root = await generateIdentity({ name: { commonName: 'Root' }, isCA: true, algorithm: 'ECDSA-P256' });
    const rootCert = parseCertificate(root.certificate);
    const issuer = { cert: rootCert, privateKeyPkcs8: root.privateKeyPkcs8, algorithm: root.algorithm };
    const leaf = await generateIdentity({ name: { commonName: 'Leaf' }, algorithm: 'ECDSA-P256', issuer, crlUrls: ['http://x.test/c.crl'] });
    const signed = await signPdf(BYTES, { signer: pfxSigner({ certificate: parseCertificate(leaf.certificate), chain: [rootCert], privateKeyPkcs8: leaf.privateKeyPkcs8, algorithm: leaf.algorithm }), fieldName: 's' });
    const crl = await buildCrl({ issuer });
    const r = await run('sign.ltv', {}, signed, { host: { ...host, fetch: async () => crl } });
    expect(r.failed).toBe(false);
    expect(r.report).toMatchObject({ signatures: 1, complete: true });
    const tsa = await generateIdentity({ name: { commonName: 'TSA' }, algorithm: 'ECDSA-P256', extKeyUsage: ['1.3.6.1.5.5.7.3.8'] });
    const { issueTimestampToken } = await import('@folio/core');
    const tsSigner = pfxSigner({ certificate: parseCertificate(tsa.certificate), chain: [], privateKeyPkcs8: tsa.privateKeyPkcs8, algorithm: tsa.algorithm });
    const ts = await run('sign.timestamp', {}, BYTES, { host: { ...host, timestamp: (imprint, alg) => issueTimestampToken(imprint, alg, { signer: tsSigner, serial: 1n, policy: '1.2.3' }) } });
    expect(((await run('sign.verify', {}, ts.bytes)).report as Array<{ kind: string }>)[0].kind).toBe('timestamp');
    await expect(run('sign.timestamp', {})).rejects.toThrow(/timestamp server/);
  }, 120000);
});

describe('protect', () => {
  it('encrypts, respects permissions, decrypts', async () => {
    const enc = await run('protect.encrypt', { userPassword: 'open', ownerPassword: 'own', print: 'none' });
    await expect(run('doc.info', {}, enc.bytes)).rejects.toThrow(PasswordError);
    const info = (await run('protect.info', {}, enc.bytes, { password: 'open' })).report as { encrypted: boolean; permissions: { print: boolean; copy: boolean } };
    expect(info).toMatchObject({ encrypted: true, keyBits: 256 });
    expect(info.permissions.print).toBe(false);
    await expect(run('protect.decrypt', {}, enc.bytes, { password: 'open' })).rejects.toThrow(/permissions password/);
    const dec = await run('protect.decrypt', {}, enc.bytes, { password: 'own' });
    expect(load(dec.bytes).security).toBeFalsy();
    expect((await run('protect.decrypt')).message).toMatch(/not encrypted/);
    await expect(run('protect.encrypt', {})).rejects.toThrow(/at least one password/);
    expect((await run('protect.info')).report).toEqual({ encrypted: false });
  });

  it('encrypts to certificates', async () => {
    const id = await generateIdentity({ name: { commonName: 'Reader' }, usage: 'encryption' });
    const enc = await run('protect.encryptToCertificates', { recipients: [id.certificate] });
    await expect(run('doc.info', {}, enc.bytes)).rejects.toThrow();
    const certificateKey = (handler: never, resolve: never): boolean => openWithCertificate(handler, { certificate: parseCertificate(id.certificate), privateKeyPkcs8: id.privateKeyPkcs8, algorithm: id.algorithm } as never, resolve);
    const r = await runCommand('doc.info', { bytes: enc.bytes, certificateKey: certificateKey as never });
    expect((r.report as { pageCount: number }).pageCount).toBe(4);
  }, 60000);

  it('redacts for real', async () => {
    const marked = await run('redact.mark', { query: 'secret plan' });
    expect((marked.report as { marked: number }).marked).toBe(4);
    const pattern = await run('redact.mark', { pattern: 'phone', overlayText: 'REMOVED' }, marked.bytes);
    expect((pattern.report as { marked: number }).marked).toBe(4);
    const applied = await run('redact.apply', {}, pattern.bytes);
    const raw = new TextDecoder('latin1').decode(applied.bytes);
    expect(raw).not.toContain('secret');
    expect(textOf(applied.bytes!)).not.toContain('secret');
    expect(textOf(applied.bytes!)).not.toContain('555-123');
    expect(textOf(applied.bytes!)).toContain('Body text');
    const o = await openPdf(applied.bytes!);
    expect(await pageText(o, 0)).not.toContain('secret');
    await o.close();
    await expect(run('redact.apply')).rejects.toThrow(/Nothing is marked/);
    await expect(run('redact.mark', {})).rejects.toThrow(UsageError);
    expect((await run('redact.mark', { page: 1, rect: '72,500,100,520' })).report).toEqual({ marked: 1 });
    const hidden = (await run('sanitize.inspect')).report as { attachments: number };
    expect(hidden.attachments).toBe(1);
    const clean = await run('sanitize.remove');
    expect((await run('attachments.list', {}, clean.bytes)).report).toEqual([]);
    expect((clean.report as { removed: string[] }).removed.length).toBeGreaterThan(0);
  });
});

describe('convert', () => {
  it('creates PDFs from files', async () => {
    const t = await run('create.fromFile', { file: new TextEncoder().encode('Plain words'), fileName: 'a.txt' }, new Uint8Array(0));
    expect(textOf(t.bytes!)).toContain('Plain words');
    expect(textOf((await run('create.fromFile', { file: new TextEncoder().encode('# Title\n\nWords'), fileName: 'a.md' }, new Uint8Array(0))).bytes!)).toContain('Title');
    await expect(run('create.fromFile', { file: new TextEncoder().encode('<html></html>'), fileName: 'a.html' }, new Uint8Array(0), { host: {} })).rejects.toThrow(/browser engine/);
    expect(pagesOf(load((await run('create.fromImages', { files: [png, png] }, new Uint8Array(0))).bytes)).count).toBe(2);
    const ps = new TextEncoder().encode('%!PS\n/Helvetica findfont 20 scalefont setfont 72 700 moveto (Distilled text) show showpage\n');
    const d = await run('create.distill', { file: ps }, new Uint8Array(0));
    expect(textOf(d.bytes!)).toContain('Distilled text');
    expect((d.report as { engine: string }).engine).toBeTruthy();
    expect(textOf((await run('create.fromFile', { file: ps, fileName: 'a.ps' }, new Uint8Array(0))).bytes!)).toContain('Distilled');
    const html = await run('create.html', { html: '<p>Hi</p>' }, new Uint8Array(0), { host: { htmlToPdf: async () => BYTES } });
    expect(html.bytes).toBe(BYTES);
    expect(typeof postScriptToPdf).toBe('function');
    expect(typeof rasterPageToEps).toBe('function');
  });

  it('exports every format', async () => {
    const zip = (o: RunOutput): string => new TextDecoder('latin1').decode(o.files![0].data.subarray(0, 2));
    expect(zip(await run('export.docx'))).toBe('PK');
    expect(zip(await run('export.xlsx'))).toBe('PK');
    expect(zip(await run('export.pptx'))).toBe('PK');
    expect(fileText(await run('export.rtf'))).toMatch(/^\{\\rtf1/);
    expect(fileText(await run('export.text', { pages: '2' }))).toContain('Chapter 2');
    expect(fileText(await run('export.xml'))).toContain('Chapter 1');
    expect(fileText(await run('export.csv'))).toContain('Chapter 1');
    expect(fileText(await run('export.xmlSpreadsheet'))).toContain('ss:Name');
    expect((await run('export.html', { mode: 'multi' })).files!.length).toBe(4);
    const images = await run('export.images');
    expect(images.files).toHaveLength(1);
    expect(images.files![0].name).toMatch(/\.png$/);
    const pngs = await run('export.png', { pages: '1', dpi: 50 });
    expect(pngs.files![0].data[1]).toBe(0x50);
    expect((await run('export.jpeg', { pages: '1', dpi: 50 })).files![0].data[0]).toBe(0xff);
    expect(new TextDecoder('latin1').decode((await run('export.tiff', { pages: '1-2', dpi: 40 })).files![0].data.subarray(0, 2))).toMatch(/II|MM/);
    const ps = await run('export.ps', { pages: '1', dpi: 40 });
    expect(new TextDecoder('latin1').decode(ps.files![0].data.subarray(0, 4))).toBe('%!PS');
    expect(pagesOf(postScriptToPdf(ps.files![0].data).doc).count).toBe(1);
    const eps = await run('export.eps', { pages: '1-2', dpi: 40 });
    expect(eps.files).toHaveLength(2);
    expect(new TextDecoder('latin1').decode(eps.files![0].data.subarray(0, 30))).toContain('EPSF');
  }, 120000);
});

describe('more ways to create and export', () => {
  it('fills templates, and turns their blanks into fields', async () => {
    const r = await run('create.fromTemplate', { template: 'invoice', title: 'March invoice' }, new Uint8Array(0));
    expect(textOf(r.bytes!)).toContain('March invoice');
    expect(listFields(load(r.bytes)).length).toBeGreaterThan(2);
    const plain = await run('create.fromTemplate', { template: 'letter', title: 'Hi', fields: false }, new Uint8Array(0));
    expect(listFields(load(plain.bytes))).toHaveLength(0);
    const choices = getCommand('create.fromTemplate')!.params.find((x) => x.name === 'template')!.choices as Array<{ value: string; label: string }>;
    expect(choices.length).toBeGreaterThanOrEqual(15);
    expect(new Set(choices.map((c) => c.label.split(':')[0]))).toEqual(new Set(['General', 'Business']));
    for (const { value } of choices) {
      const made = await run('create.fromTemplate', { template: value }, new Uint8Array(0));
      const doc = load(made.bytes);
      const all = Array.from({ length: pagesOf(doc).count }, (_, i) => textOf(made.bytes!, i)).join(' ');
      // Template markup stays out of the rendered document.
      expect(all, value).not.toMatch(/<<|>>|\*\*|\{\{|##/);
      expect(listFields(doc).length, value).toBeGreaterThan(0);
    }
    // Each signer gets a signature and date.
    const expense = await run('create.fromTemplate', { template: 'expense-report', forSigning: true, fields: false }, new Uint8Array(0));
    const tags = findTextTags(load(expense.bytes));
    expect(tags.filter((x) => x.kind === 'signature').map((x) => x.signer)).toEqual([1, 2]);
    expect(tags.filter((x) => x.kind === 'date').map((x) => x.signer)).toEqual([1, 2]);
  });

  it('uses host abilities for web capture, screenshots and scanning', async () => {
    const shot = encodePng({ width: 10, height: 10, components: 3, data: new Uint8Array(300).fill(90) });
    const extra = { ...host, webPageToPdf: async (_u: string, levels: number) => Array.from({ length: levels + 1 }, () => BYTES), captureScreen: async () => shot, scanPage: async () => shot };
    expect(pagesOf(load((await run('create.webPage', { url: 'https://example.com' }, new Uint8Array(0), { host: extra })).bytes)).count).toBe(4);
    const crawl = await run('create.webPage', { url: 'https://example.com', levels: 1 }, new Uint8Array(0), { host: extra });
    expect(pagesOf(load(crawl.bytes)).count).toBe(8);
    expect(readBookmarks(load(crawl.bytes))).toHaveLength(2);
    expect(pagesOf(load((await run('create.screenshot', {}, new Uint8Array(0), { host: extra })).bytes)).count).toBe(1);
    expect(pagesOf(load((await run('create.scan', { pages: 2 }, new Uint8Array(0), { host: extra })).bytes)).count).toBe(2);
    await expect(run('create.webPage', { url: 'https://example.com' }, new Uint8Array(0), { host: {} })).rejects.toThrow(/no webPageToPdf support/);
  });

  it('converts XPS', async () => {
    const page = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="400" Height="300"><Path Data="M 10,10 L 110,10 110,60 10,60 Z" Fill="#FFFF0000"/><Glyphs UnicodeString="Hello XPS" OriginX="20" OriginY="150" FontRenderingEmSize="20" Fill="#FF000000"/></FixedPage>`;
    const fdoc = '<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="Pages/1.fpage"/></FixedDocument>';
    const zipped = zipSync({ 'Documents/1/FixedDoc.fdoc': strToU8(fdoc), 'Documents/1/Pages/1.fpage': strToU8(page) });
    const r = await run('create.xps', { file: zipped }, new Uint8Array(0));
    const d = load(r.bytes);
    expect(pagesOf(d).mediaBox(pagesOf(d).page(0).dict).x1).toBe(300);
    expect(textOf(r.bytes!)).toContain('Hello XPS');
    const o = await openPdf(r.bytes!);
    const img = await renderPage(o, 0, 96);
    await o.close();
    const at = (x: number, y: number): number[] => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
    expect(at(50, 30)).toEqual([255, 0, 0]);
    expect(at(150, 30)).toEqual([255, 255, 255]);
    expect((await run('create.fromFile', { file: zipped, fileName: 'a.xps' }, new Uint8Array(0))).bytes).toBeTruthy();
  });

  it('embeds and retrieves clips', async () => {
    const clip = new Uint8Array(4000).fill(7);
    const r = await run('media.add', { file: clip, fileName: 'intro.mp4', page: 1, rect: '72,72,372,272', title: 'Intro' });
    const list = (await run('media.list', {}, r.bytes)).report as Array<{ id: string; fileName: string; mimeType: string }>;
    expect(list).toMatchObject([{ fileName: 'intro.mp4', mimeType: 'video/mp4' }]);
    expect((await run('media.extract', { id: list[0].id }, r.bytes)).files![0].data).toEqual(clip);
    await expect(run('media.extract', { id: 'nope' }, r.bytes)).rejects.toThrow(UsageError);
    await expect(run('media.add', { file: clip, fileName: 'x.zzz', page: 1, rect: '0,0,9,9' })).rejects.toThrow(/media type/);
    // How it plays, written as the standard has it, read back, and changed later.
    const set = await run('media.add', { file: clip, fileName: 'loop.mp4', page: 1, rect: '72,72,372,272', repeat: 0, volume: 40, controls: false, fit: 'slice', start: 2, end: 9, autoplay: true });
    const read = (b: Uint8Array) => listMedia(load(b))[0];
    expect(read(set.bytes!).play).toEqual({ autoplay: true, repeat: 0, volume: 40, controls: false, fit: 'slice', start: 2, end: 9 });
    expect((await run('media.extract', { id: read(set.bytes!).id }, set.bytes)).files![0].data).toEqual(clip);
    const changed = await run('media.settings', { id: read(set.bytes!).id, autoplay: false, repeat: 3, volume: 100 }, set.bytes);
    expect(read(changed.bytes!).play).toEqual({ autoplay: false, repeat: 3, volume: 100, controls: false, fit: 'slice', start: 2, end: 9 });
    await expect(run('media.settings', { id: 'nope', repeat: 1 }, set.bytes)).rejects.toThrow(UsageError);
    await expect(run('media.settings', { id: read(set.bytes!).id, volume: 300 }, set.bytes)).rejects.toThrow(/0 to 100/);
    // A clip that plays from an address: nothing is in the file, and nothing is fetched by reading it.
    const stream = await run('media.add', { url: 'https://media.example.com/talk.mp4?x=1', page: 1, rect: '72,72,372,272', title: 'The talk' });
    const listed = read(stream.bytes!);
    expect(listed).toMatchObject({ url: 'https://media.example.com/talk.mp4?x=1', fileName: 'talk.mp4', mimeType: 'video/mp4', title: 'The talk', kind: 'screen' });
    await expect(run('media.extract', { id: listed.id }, stream.bytes)).rejects.toThrow(UsageError);
    await expect(run('media.add', { url: 'file:///c:/secret.mp4', page: 1, rect: '0,0,9,9' })).rejects.toThrow(/web address/);
    // A file can say anything, but only a web address counts as one.
    const named = load(stream.bytes);
    const annots = named.arrayOf(pagesOf(named).page(0).dict.get('Annots'))!;
    const screen = named.dictOf(annots[annots.length - 1])!;
    const rendition = named.dictOf(named.dictOf(screen.get('A'))!.get('R'))!;
    const clipSpec = named.dictOf(named.dictOf(rendition.get('C'))!.get('D'))!;
    clipSpec.set('F', Str('file:///c:/secret.mp4'));
    expect(listMedia(named)[listMedia(named).length - 1].url).toBeUndefined();
    await expect(run('media.add', { page: 1, rect: '0,0,9,9' })).rejects.toThrow(UsageError);
    const o = await openPdf(r.bytes!);
    const img = await renderPage(o, 0, 72);
    await o.close();
    expect(img.data[(600 * img.width + 100) * 4]).toBeLessThan(60);
  });

  it('exports JPEG 2000 that a decoder reads back', async () => {
    const r = await run('export.jp2', { pages: '1', dpi: 40 });
    const jp2 = r.files![0].data;
    expect(r.files![0].name).toMatch(/\.jp2$/);
    expect([...jp2.subarray(4, 8)].map((c) => String.fromCharCode(c)).join('')).toBe('jP  ');
    const d = PdfDocument.create();
    const page = pagesOf(d).addPage([200, 260]);
    const image = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 340, Height: 440, Filter: N('JPXDecode') }), jp2);
    image.dict.set('Length', jp2.length);
    page.dict.set('Resources', new PdfDict({ XObject: new PdfDict({ I: d.alloc(image) }) }));
    pagesOf(d).setContentBytes(page.dict, new TextEncoder().encode('q 200 0 0 260 0 0 cm /I Do Q\n'));
    const o = await openPdf(saveDocument(d));
    const img = await renderPage(o, 0, 72);
    await o.close();
    let dark = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] < 100) dark++;
    expect(dark).toBeGreaterThan(50);
    expect(dark).toBeLessThan(img.data.length / 8);
  }, 60000);

  it('lists and uses the system certificate store, read-only', async () => {
    const extra = { ...host, listStoreCertificates: async () => [{ thumbprint: 'AB', subject: 'CN=x' }], storeSigner: host.storeSigner ?? (async () => {
      throw new Error('none');
    }) };
    expect((await run('sign.storeCertificates', {}, new Uint8Array(0), { host: extra })).report).toHaveLength(1);
    await expect(run('sign.sign', { storeCertificate: 'not-a-thumbprint' }, BYTES, { host: { ...host, storeSigner: extra.storeSigner } })).rejects.toThrow();
    await expect(run('sign.sign', {})).rejects.toThrow(/digital ID file/);
  });
});

describe('ocr', () => {
  it('finds, recognizes, reviews and removes', async () => {
    const pngImage = await run('export.png', { pages: '1', dpi: 150 });
    const scan = (await run('create.fromImages', { files: [pngImage.files![0].data], fit: true }, new Uint8Array(0))).bytes!;
    expect((await run('ocr.analyze', {}, scan)).report).toMatchObject([{ needed: true }]);
    const done = await run('ocr.run', { dpi: 150, deskew: false }, scan);
    expect(textOf(done.bytes!)).toContain('Chapter 1');
    expect((done.report as { recognized: number }).recognized).toBe(1);
    const suspects = (await run('ocr.suspects', { threshold: 101 }, done.bytes)).report as Array<{ wordIndex: number; text: string }>;
    expect(suspects.length).toBeGreaterThan(3);
    const fixed = await run('ocr.correct', { page: 1, word: suspects[0].wordIndex, text: 'Replaced' }, done.bytes);
    expect(textOf(fixed.bytes!)).toContain('Replaced');
    const gone = await run('ocr.remove', {}, fixed.bytes);
    expect((gone.report as { removed: number }).removed).toBe(1);
    expect(textOf(gone.bytes!)).toBe('');
  }, 180000);
});

describe('optimize, standards, accessibility', () => {
  it('optimizes', async () => {
    const r = await run('optimize.run', { preset: 'smallest' });
    expect(r.bytes!.length).toBeLessThan(BYTES.length * 1.2);
    expect((await run('optimize.audit')).report).toBeTruthy();
    expect(new TextDecoder('latin1').decode((await run('optimize.linearize')).bytes)).toContain('/Linearized');
  });

  it('checks and converts standards', async () => {
    expect(((await run('preflight.profiles')).report as Array<{ id: string }>).map((x) => x.id)).toContain('pdfa-2b');
    const bad = await run('preflight.run', { profile: 'pdfa-1b', xml: true });
    expect(bad.failed).toBe(true);
    expect(bad.files![0].name).toMatch(/preflight\.xml$/);
    await expect(run('preflight.run', { profile: 'nope' })).rejects.toThrow(/must be one of/);
    expect((await run('preflight.inventory')).report).toBeTruthy();
    const pdfa = await run('standards.pdfa', { part: '2', conformance: 'B' });
    expect(pdfa.failed).toBe(false);
    expect((await run('preflight.run', { profile: 'pdfa-2b' }, pdfa.bytes)).failed).toBe(false);
    expect((await run('standards.pdfx', { version: 'PDF/X-4' })).bytes).toBeTruthy();
    const ua = await run('standards.pdfua', { title: 'T', language: 'en-GB' });
    expect(((await run('a11y.check', {}, ua.bytes)).report as { checks: Array<{ id: string; status: string }> }).checks.find((c) => c.id === 'doc.tagged')!.status).toBe('passed');
  }, 60000);

  it('handles accessibility work', async () => {
    const check = await run('a11y.check');
    expect(check.failed).toBe(true);
    const tagged = await run('a11y.autotag', { language: 'en-US', title: 'Tagged' });
    expect((tagged.report as { pages: number }).pages).toBe(4);
    const tree = (await run('a11y.tree', {}, tagged.bytes)).report as { children: Array<{ children: Array<{ id: string; role: string }> }> };
    expect(tree.children[0].children.length).toBeGreaterThan(3);
    const figures = (await run('a11y.figures', {}, tagged.bytes)).report as Array<{ id: string }>;
    expect(figures.length).toBe(1);
    const alt = await run('a11y.setTag', { id: figures[0].id, alt: 'A gray square' }, tagged.bytes);
    expect(((await run('a11y.figures', {}, alt.bytes)).report as Array<{ alt: string }>)[0].alt).toBe('A gray square');
    const kids = tree.children[0].children;
    expect((await run('a11y.moveTag', { id: kids[1].id, index: 0 }, tagged.bytes)).bytes).toBeTruthy();
    expect((await run('a11y.deleteTag', { id: kids[1].id }, tagged.bytes)).bytes).toBeTruthy();
    await expect(run('a11y.setTag', { id: 'nope', alt: 'x' }, tagged.bytes)).rejects.toThrow(UsageError);
    expect(((await run('a11y.fix', { title: 'Fixed', language: 'en' })).report as { applied: string[] }).applied.length).toBeGreaterThan(0);
  });
});

describe('compare, search, measure, production, portfolio', () => {
  it('compares', async () => {
    const changed = (await run('edit.stampText', { text: 'A new sentence', pages: '1' })).bytes!;
    const r = await run('compare.run', { old: BYTES, result: 'annotated' }, changed);
    expect((r.report as { identical: boolean }).identical).toBe(false);
    expect(listAnnotations(load(r.bytes)).some((a) => a.subject?.startsWith('Compare'))).toBe(true);
    const s = await run('compare.run', { old: BYTES, result: 'summary', oldName: 'old.pdf' }, changed);
    expect(textOf(s.bytes!)).toContain('Compare');
    expect((await run('compare.run', { old: BYTES }, BYTES)).message).toMatch(/no differences/);
  });

  it('indexes and searches many files', async () => {
    const built = await run('search.indexBuild', { files: [BYTES, new Uint8Array(4)], names: ['good.pdf', 'broken.pdf'] }, new Uint8Array(0));
    expect((built.report as { documents: number; errors: unknown[] }).documents).toBe(1);
    expect((built.report as { errors: unknown[] }).errors).toHaveLength(1);
    const q = await run('search.indexQuery', { index: built.files![0].data, query: 'chapter overview' }, new Uint8Array(0));
    expect((q.report as Array<{ path: string }>)[0].path).toBe('good.pdf');
    // The file is the index itself, and one written before as JSON inside a JSON string still opens.
    const text = new TextDecoder().decode(built.files![0].data);
    expect(JSON.parse(text)).toMatchObject({ version: 1 });
    const older = new TextEncoder().encode(JSON.stringify(text));
    expect(((await run('search.indexQuery', { index: older, query: 'chapter overview' }, new Uint8Array(0))).report as Array<{ path: string }>)[0].path).toBe('good.pdf');
  });

  it('measures to scale', async () => {
    const scale = { paperValue: 1, paperUnit: 'in', worldValue: 10, worldUnit: 'ft', precision: 1 };
    expect((await run('measure.distance', { line: [72, 100, 144, 100], scale })).report).toMatchObject({ label: '10.0 ft' });
    expect((await run('measure.perimeter', { points: [0, 0, 72, 0, 72, 72], scale })).report).toMatchObject({ value: expect.closeTo(20, 3) });
    expect((await run('measure.area', { points: [0, 0, 72, 0, 72, 72, 0, 72], scale })).report).toMatchObject({ value: expect.closeTo(100, 3) });
  });

  it('prepares for print', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('1 0 0 0 k 10 10 50 50 re f 0.05 w 10 100 m 100 100 l S\n'));
    const cmyk = saveDocument(d);
    expect(((await run('production.inks', { page: 1 }, cmyk)).report as Array<{ name: string }>).map((i) => i.name)).toContain('Cyan');
    expect((await run('production.separation', { page: 1, ink: 'Cyan' }, cmyk)).bytes).toBeTruthy();
    expect((await run('production.convertColors', { target: 'DeviceRGB' }, cmyk)).report).toMatchObject({ colorsChanged: expect.any(Number) });
    await run('production.spotsToProcess', {}, cmyk);
    expect((await run('production.hairlines', {}, cmyk)).report).toEqual({ fixed: 1 });
    expect((await run('production.marks', { bleed: 9 }, cmyk)).report).toEqual({ pages: 1 });
    expect((await run('production.trapped', { state: 'False' }, cmyk)).bytes).toBeTruthy();
    expect((await run('production.trapPreset')).report).toBeTruthy();
    expect(Array.isArray((await run('production.transparency')).report)).toBe(true);
  });

  it('builds portfolios', async () => {
    const p = await run('portfolio.create', { files: [new TextEncoder().encode('alpha'), BYTES], names: ['a.txt', 'b.pdf'], view: 'T' }, new Uint8Array(0));
    expect(readPortfolio(load(p.bytes)).items).toHaveLength(2);
    expect(((await run('portfolio.list', {}, p.bytes)).report as { items: unknown[] }).items).toHaveLength(2);
    const added = await run('portfolio.add', { file: new TextEncoder().encode('c'), fileName: 'c.txt', folder: 'Docs' }, p.bytes);
    expect(readPortfolio(load(added.bytes)).folders).toContain('Docs');
    const viewed = await run('portfolio.view', { view: 'D', sortBy: 'Name' }, added.bytes);
    expect(readPortfolio(load(viewed.bytes)).view).toBe('D');
    const looked = await run('portfolio.view', { view: 'T', theme: 'Ocean', colors: { primaryText: '#112233' }, initialDocument: 'c.txt' }, viewed.bytes);
    const look = readPortfolio(load(looked.bytes));
    expect(look.view).toBe('T');
    expect(look.colors).toEqual({ background: '#e6f2f5', cardBackground: '#ffffff', cardBorder: '#a9d3dd', primaryText: '#112233', secondaryText: '#3f6f7c' });
    expect(look.initialDocument).toBe('c.txt');
    await expect(run('portfolio.view', { colors: { background: 'blue' } }, viewed.bytes)).rejects.toThrow(/not a color/);
    const ex = await run('portfolio.extract', {}, viewed.bytes);
    expect(ex.files!.map((f) => f.name).sort()).toEqual(['a.txt', 'b.pdf', 'c.txt']);
    expect(readPortfolio(load((await run('portfolio.remove', { name: 'a.txt' }, viewed.bytes)).bytes)).items).toHaveLength(2);
  });
});

describe('automate', () => {
  it('runs workflows and scripts', async () => {
    expect(((await run('workflow.actions')).report as unknown[]).length).toBeGreaterThan(20);
    expect(((await run('workflow.builtins', {}, new Uint8Array(0))).report as unknown[]).length).toBeGreaterThanOrEqual(6);
    const wf = { name: 't', steps: [{ action: 'watermark', params: { text: 'WF' } }, { action: 'javascript', params: { code: 'this.title = "From script"; console.println("ran");' } }] };
    const r = await run('workflow.run', { workflow: wf });
    expect(r.failed).toBe(false);
    expect(textOf(r.bytes!)).toContain('WF');
    expect(readInfo(load(r.bytes)).title).toBe('From script');
    expect((r.report as { artifacts: Array<{ data: { console: string[] } }> }).artifacts[0].data.console).toEqual(['ran']);
    const named = await run('workflow.run', { builtin: 'Archive Documents' });
    expect((named.report as { results: unknown[] }).results.length).toBeGreaterThan(0);
    await expect(run('workflow.run', {})).rejects.toThrow(/workflow definition/);
    const seq = '<?xml version="1.0"?><Workflow title="S"><Command name="HeaderFooter"/></Workflow>';
    expect(((await run('workflow.importSequence', { file: new TextEncoder().encode(seq) }, new Uint8Array(0))).report as { workflow: { name: string } }).workflow.name).toBe('S');
    const s = await run('script.setDocument', { name: 'lib', code: 'var v = 1;' });
    expect((await run('script.list', {}, s.bytes)).report).toMatchObject([{ name: 'lib' }]);
    expect((await run('script.setAction', { trigger: 'WillSave', code: 'app.alert(1);' })).bytes).toBeTruthy();
    const js = await run('script.run', { code: 'this.numPages * 2' });
    expect((js.report as { value: number }).value).toBe(8);
    expect(js.bytes).toBeUndefined();
    const changed = await run('script.run', { code: 'this.title = "x"; 1' });
    expect(readInfo(load(changed.bytes)).title).toBe('x');
    expect((await run('script.run', { code: 'throw new Error("nope")' })).failed).toBe(true);
  }, 60000);
});

describe('parameter handling', () => {
  it('parses colors and rectangles, and rejects bad values', async () => {
    expect(parseColor('#ff0000')).toEqual([1, 0, 0]);
    expect(parseColor('blue')).toEqual([0, 0, 1]);
    expect(parseColor('0 1 0')).toEqual([0, 1, 0]);
    expect(() => parseColor('plaid')).toThrow(UsageError);
    expect(parseRect('10,20,5,40')).toEqual({ x0: 5, y0: 20, x1: 10, y1: 40 });
    expect(() => parseRect('1,2')).toThrow(UsageError);
    await expect(runCommand('nope.nope', {})).rejects.toThrow(UsageError);
    await expect(runCommand('doc.info', {})).rejects.toThrow(/needs an input PDF/);
    await expect(run('pages.rotate', { degrees: 'many' })).rejects.toThrow(/must be a number/);
    await expect(run('edit.text', {})).rejects.toThrow(/is required/);
    await expect(run('doc.setInitialView', { view: 'not json' })).rejects.toThrow(/not valid JSON/);
  });
});

describe('drawings, inks, layers, speech and policies', () => {
  const wav = (samples: number[]): Uint8Array => {
    const data = new Int16Array(samples);
    const out = new Uint8Array(44 + data.byteLength);
    const v = new DataView(out.buffer);
    out.set(new TextEncoder().encode('RIFF'), 0);
    v.setUint32(4, 36 + data.byteLength, true);
    out.set(new TextEncoder().encode('WAVEfmt '), 8);
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 22050, true);
    v.setUint32(28, 44100, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    out.set(new TextEncoder().encode('data'), 36);
    v.setUint32(40, data.byteLength, true);
    out.set(new Uint8Array(data.buffer), 44);
    return out;
  };

  it('converts an SVG file, and draws one on a page', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200pt" height="100pt"><rect width="200" height="100" fill="#0a0"/><text x="10" y="50" font-size="20">Drawn</text></svg>';
    const made = await run('create.fromFile', { file: strToU8(svg), fileName: 'drawing.svg' });
    const box = pagesOf(load(made.bytes)).mediaBox(pagesOf(load(made.bytes)).page(0).dict);
    expect([box.x1, box.y1]).toEqual([200, 100]);
    expect(textOf(made.bytes!)).toContain('Drawn');
    const placed = await run('edit.addSvg', { page: 2, file: strToU8(svg), rect: { x0: 100, y0: 100, x1: 300, y1: 200 } });
    expect(textOf(placed.bytes!, 1)).toContain('Drawn');
    await expect(run('edit.addSvg', { page: 99, file: strToU8(svg) })).rejects.toThrow(/no such page/);
    await expect(run('edit.addSvg', { page: 1, file: strToU8('<html/>') })).rejects.toThrow(/not an SVG/);
  });

  it('merges layers, and brings a page in as a layer', async () => {
    const withLayer = await run('layers.add', { name: 'Base' });
    const second = await run('layers.add', { name: 'Notes' }, withLayer.bytes);
    const [a, b] = (await run('layers.list', {}, second.bytes)).report as Array<{ id: string; name: string }>;
    const merged = await run('layers.merge', { ids: [a.id, b.id], into: a.id }, second.bytes);
    expect(((await run('layers.list', {}, merged.bytes)).report as unknown[]).length).toBe(1);
    await expect(run('layers.merge', { ids: [a.id], into: '99999' }, second.bytes)).rejects.toThrow(/not in this document/);
    const imported = await run('layers.import', { file: BYTES, name: 'From elsewhere', page: 1, sourcePage: 2, visible: false });
    const list = (await run('layers.list', {}, imported.bytes)).report as Array<{ name: string; visible: boolean }>;
    expect(list.find((l) => l.name === 'From elsewhere')?.visible).toBe(false);
  });

  it('maps inks, and reads job tickets and Distiller settings', async () => {
    const d = load(BYTES);
    const t = pagesOf(d);
    const page = t.page(0).dict;
    t.resources(page).set('ColorSpace', new PdfDict({ S: [N('Separation'), N('Old Ink'), N('DeviceCMYK'), d.alloc(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [1, 0, 0, 0] }))] }));
    t.addContent(page, new TextEncoder().encode('/S cs 1 scn 0 0 10 10 re f'));
    const mapped = await run('production.aliasInks', { aliases: { 'Old Ink': 'New Ink' } }, saveDocument(d));
    const inks = (await run('production.inks', { page: 1 }, mapped.bytes)).report as Array<{ name: string }>;
    expect(inks.map((i) => i.name)).toContain('New Ink');
    const ticket = await run('production.readJobTicket', { file: strToU8('<JDF JobID="J1" Types="DigitalPrinting"><Media Dimension="100 200"/></JDF>') });
    expect(ticket.report).toMatchObject({ jobName: 'J1', media: { width: 100, height: 200 } });
    await expect(run('production.readJobTicket', { file: strToU8('nope') })).rejects.toThrow();
    const settings = await run('production.readJobOptions', { file: strToU8('<< /ColorImageResolution 150 /DownsampleColorImages true >> setdistillerparams') });
    expect(settings.report).toMatchObject({ colorDpi: 150, downsampleColor: true });
    await expect(run('production.readJobOptions', { file: strToU8('nope') })).rejects.toThrow(/joboptions/);
  });

  it('converts colors through a profile given as a file', async () => {
    const out = await run('production.convertColors', { target: 'DeviceRGB', profile: srgbIccProfile(), intent: 'perceptual', blackPoint: true, outputIntent: true });
    const d = load(out.bytes);
    expect(d.arrayOf(d.catalog.get('OutputIntents'))?.length).toBe(1);
    await expect(run('production.convertColors', { target: 'DeviceCMYK', profile: srgbIccProfile() })).rejects.toThrow(/needs a profile/);
    await expect(run('production.convertColors', { target: 'DeviceCMYK', profile: strToU8('not a profile at all') })).rejects.toThrow(/not an ICC profile/);
  });

  it('reads Excel from before 95, which has no container around its records', async () => {
    const record = (id: number, body: number[]): number[] => [id & 255, id >> 8, body.length & 255, body.length >> 8, ...body];
    const u16 = (v: number): number[] => [v & 255, v >> 8];
    const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
    const float = (v: number): number[] => [...new Uint8Array(new Float64Array([v]).buffer)];
    const biff3 = (rows: number[][]): Uint8Array => Uint8Array.from([
      ...record(0x0209, [0, 0, 0x10, 0, 0, 0]),
      ...record(0x001e, [7, ...text('General')]),
      ...record(0x001e, [4, ...text('0.00')]),
      ...record(0x0243, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...record(0x0243, [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...rows.flat(),
      ...record(0x000a, []),
    ]);
    const book = biff3([
      record(0x0204, [...u16(0), ...u16(0), ...u16(0), ...u16(5), ...text('Hello')]),
      record(0x0203, [...u16(0), ...u16(1), ...u16(1), ...float(2.5)]),
      record(0x027e, [...u16(1), ...u16(0), ...u16(0), 0x02, 0x03, 0, 0]),
      record(0x0406, [...u16(1), ...u16(1), ...u16(0), 0, 0, 2, 3, 4, 5, 0xff, 0xff, 0, 0]),
      record(0x0207, [...u16(4), ...text('Made')]),
      record(0x0205, [...u16(2), ...u16(0), ...u16(0), 1, 0]),
      record(0x0205, [...u16(2), ...u16(1), ...u16(0), 7, 1]),
    ]);
    expect(detectFormat('anything', book)).toBe('xls');
    const { sheets } = readXls(book);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Sheet 1');
    expect(sheets[0].cells.map((c) => [c.row, c.col, c.text])).toEqual([[0, 0, 'Hello'], [0, 1, '2.50'], [1, 0, '192'], [1, 1, 'Made'], [2, 0, 'TRUE'], [2, 1, '#DIV/0!']]);
    const pdf = await run('create.fromFile', { file: book, fileName: 'old.xls' }, new Uint8Array(0));
    expect(textOf(pdf.bytes!)).toContain('Hello');
    expect(textOf(pdf.bytes!)).toContain('2.50');
    // One with a password says so, and Excel 2's own records read too.
    const locked = Uint8Array.from([...record(0x0409, [0, 0, 0x10, 0, 0, 0]), ...record(0x002f, [0, 0]), ...record(0x000a, [])]);
    expect(() => readXls(locked)).toThrow(/password/);
    const two = Uint8Array.from([...record(0x0009, [0, 0, 0x10, 0]), ...record(0x0004, [...u16(3), ...u16(4), 0, 0, 0, 2, ...text('Hi')]), ...record(0x0002, [...u16(3), ...u16(5), 0, 0, 0, ...u16(77)]), ...record(0x0003, [...u16(3), ...u16(6), 0, 0, 0, ...float(1.5)]), ...record(0x000a, [])]);
    expect(readXls(two).sheets[0].cells.map((c) => c.text)).toEqual(['Hi', '77', '1.5']);
  });

  it('reviews by email: out with the document, back with a small file of comments, and merged without duplicates', async () => {
    const out = await run('review.emailSend', { to: ['pat@example.com', 'sam@example.com'], from: 'Lee Example <lee@example.com>', message: 'Thoughts welcome', deadline: 'Friday' });
    const mail = readEml(out.files![0].data);
    expect(mail.to).toEqual(['pat@example.com', 'sam@example.com']);
    expect(mail.subject).toMatch(/^Please review/);
    expect(mail.body).toContain('Thoughts welcome');
    expect(mail.body).toContain('Friday');
    expect(new TextDecoder('latin1').decode(out.files![0].data)).toContain('X-Unsent: 1');
    const sent = mail.attachments[0];
    expect(sent.mime).toBe('application/pdf');
    expect(new TextDecoder('latin1').decode(sent.data.subarray(0, 4))).toBe('%PDF');
    // A reviewer adds to their copy, and sends it back.
    const copy = load(sent.data);
    createAnnotation(copy, { pageIndex: 0, type: 'Text', rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'A thought', author: 'Pat' } as never);
    const back = await run('review.emailReturn', { from: 'pat@example.com' }, saveDocument(copy));
    const returned = readEml(back.files![0].data);
    expect(returned.to).toEqual(['Lee Example <lee@example.com>']);
    expect(returned.attachments[0].name).toMatch(/\.fdf$/);
    expect(new TextDecoder('latin1').decode(returned.attachments[0].data.subarray(0, 4))).toBe('%FDF');
    // Back on the first desk, from the message and then from the file alone.
    const merged = await run('review.emailMerge', { file: back.files![0].data }, out.bytes);
    expect(merged.report).toEqual({ added: 1 });
    const comments = listAnnotations(load(merged.bytes!)).filter((a) => a.type === 'Text');
    expect(comments.map((c) => [c.contents, c.author])).toEqual([['A note', 'Reviewer'], ['A thought', 'Pat']]);
    const again = await run('review.emailMerge', { file: returned.attachments[0].data }, merged.bytes);
    expect(again.report).toEqual({ added: 0 });
    await expect(run('review.emailMerge', { file: buildEml({ to: ['a@b'], subject: 'x', body: 'nothing', attachments: [] }) }, merged.bytes)).rejects.toThrow(/no comments file/);
    await expect(run('review.emailReturn', {})).rejects.toThrow(/who to send/);
    // Names beyond plain ASCII survive the trip, and a message from elsewhere reads too.
    const named = readEml(buildEml({ from: 'Zoë <z@example.com>', to: ['Ana <a@example.com>'], subject: 'Résumé', body: 'Café', attachments: [{ name: 'naïve.pdf', mime: 'application/pdf', data: new Uint8Array([1, 2, 3, 4, 5]) }] }));
    expect(named.subject).toBe('Résumé');
    expect(named.from).toBe('Zoë <z@example.com>');
    expect(named.body).toBe('Café');
    expect(named.attachments[0].name).toBe('naïve.pdf');
    // Only the name of an address is coded, and a long one breaks into pieces without changing.
    const raw = new TextDecoder('latin1').decode(buildEml({ from: 'Zoë <z@example.com>', to: ['"Doe, Jan" <j@example.com>', 'Ann Lee <a@example.com>'], subject: 'é'.repeat(60), body: '', attachments: [] }));
    expect(raw).toMatch(/^From: =\?UTF-8\?B\?[^?]+\?= <z@example\.com>\r\n/);
    expect(raw).toContain('"Doe, Jan" <j@example.com>');
    expect(raw).toContain('Ann Lee <a@example.com>');
    for (const line of raw.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
    expect(readEml(new TextEncoder().encode(raw)).subject).toBe('é'.repeat(60));
    // Text cannot add a header of its own.
    const forged = new TextDecoder('latin1').decode(buildEml({ to: ['a@b'], subject: 'x\r\nBcc: evil@example.com', body: '', attachments: [{ name: 'a\r\nX-Evil: 1.pdf', mime: 'application/pdf', data: new Uint8Array(1) }] }));
    expect(forged).not.toMatch(/^Bcc:/m);
    expect(forged).not.toMatch(/^X-Evil:/m);
    // A long name in pieces, and a name in a charset of its own, read as mail programs write them.
    const pieces = new TextEncoder().encode('To: a@b\r\nContent-Type: multipart/mixed; boundary=z\r\n\r\n--z\r\nContent-Type: application/vnd.fdf\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment;\r\n filename*0*=UTF-8\'\'na%C3%AF;\r\n filename*1*=ve%20;\r\n filename*2=part.fdf\r\n\r\nAQID\r\n--z\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="plain.pdf"; filename*=iso-8859-1\'en\'caf%E9.pdf\r\n\r\nAQID\r\n--z--\r\n');
    expect(readEml(pieces).attachments.map((a) => a.name)).toEqual(['naïve part.fdf', 'café.pdf']);
    expect([...named.attachments[0].data]).toEqual([1, 2, 3, 4, 5]);
    const elsewhere = new TextEncoder().encode('From: a@b\r\nTo: c@d, e@f\r\nSubject: =?iso-8859-1?Q?caf=E9?=\r\nContent-Type: multipart/mixed;\r\n boundary=abc\r\n\r\nignored\r\n--abc\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHi=20there\r\n--abc\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=note.txt\r\n\r\nplain\r\n--abc--\r\n');
    const read = readEml(elsewhere);
    expect(read.subject).toBe('café');
    expect(read.to).toEqual(['c@d', 'e@f']);
    expect(read.body).toBe('Hi there');
    expect(new TextDecoder().decode(read.attachments[0].data)).toBe('plain');
  });

  it('keeps a document protected through a server protected, and where its key is held, through an edit', async () => {
    const doc = load(BYTES);
    doc.pendingSecurity = SecurityHandler.fromSpec({ userPassword: 'server-held', ownerPassword: 'thrown-away', cipher: 'aes-256', permissions: { copy: false }, rights: { server: 'https://folio.example', id: 'r-1' } });
    const locked = saveDocument(doc);
    expect(rightsServerOf(locked)).toEqual({ server: 'https://folio.example', id: 'r-1' });
    await expect(run('pages.rotate', { pages: '1', angle: 90 }, locked)).rejects.toThrow(/Folio server at https:\/\/folio.example/);
    const turned = await run('pages.rotate', { pages: '1', angle: 90 }, locked, { password: 'server-held' });
    expect(rightsServerOf(turned.bytes!)).toEqual({ server: 'https://folio.example', id: 'r-1' });
    expect(load(turned.bytes!, 'server-held').security?.P).toBe(load(locked, 'server-held').security?.P);
  });

  it('makes a PDF of what a clipboard holds: a fragment of a web page, as Word and browsers put it there, or rich text', async () => {
    const fragment = '<!doctype html><html><head><meta charset="utf-8"></head><body><!--StartFragment--><p class=MsoNormal><b>Quarterly</b> figures, <i>as agreed</i></p><table><tr><td>North</td><td>12</td></tr><tr><td>South</td><td>9</td></tr></table><!--EndFragment--></body></html>';
    // A web page is laid out by a browser on the machine, where there is one.
    if (findBrowser()) {
      const fromHtml = await run('create.fromFile', { file: new TextEncoder().encode(fragment), fileName: 'Clipboard.html' }, new Uint8Array(0));
      const text = textOf(fromHtml.bytes!);
      for (const word of ['Quarterly', 'as agreed', 'North', 'South', '12']) expect(text).toContain(word);
    }
    const rtf = String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\fswiss Arial;}}\pard\f0\fs24 {\b Minutes} of the {\i spring} meeting\par Second line caf\'e9\par}`;
    const fromRtf = await run('create.fromFile', { file: new TextEncoder().encode(rtf), fileName: 'Clipboard.rtf' }, new Uint8Array(0));
    const words = textOf(fromRtf.bytes!);
    for (const word of ['Minutes', 'spring', 'Second line', 'café']) expect(words).toContain(word);
  }, 120000);

  it('brings a search index up to date: adds new files, reads changed ones again, and takes out those gone', () => {
    const made = (words: string): Uint8Array => {
      const d = PdfDocument.create();
      pagesOf(d).addPage();
      stampText(d, 0, { text: words, fontSize: 12, x: 72, y: 700 } as never);
      return saveDocument(d);
    };
    const disk = new Map<string, { bytes: Uint8Array; modified: number }>([
      ['/a.pdf', { bytes: made('apples and pears'), modified: 1 }],
      ['/b.pdf', { bytes: made('bananas only'), modified: 1 }],
      ['/c.pdf', { bytes: made('cherries'), modified: 1 }],
    ]);
    const listing = () => [...disk].map(([path, f]) => ({ path, modified: f.modified, size: f.bytes.length }));
    const reads: string[] = [];
    const read = (p: string): Uint8Array => {
      reads.push(p);
      return disk.get(p)!.bytes;
    };
    const idx = new SearchIndex();
    expect(refreshSearchIndex(idx, listing(), read)).toEqual({ added: 3, updated: 0, removed: 0, unchanged: 0, errors: [] });
    reads.length = 0;
    // Nothing changed: nothing is read.
    expect(refreshSearchIndex(idx, listing(), read)).toMatchObject({ added: 0, updated: 0, removed: 0, unchanged: 3 });
    expect(reads).toEqual([]);
    disk.set('/b.pdf', { bytes: made('blueberries now'), modified: 2 });
    disk.delete('/c.pdf');
    disk.set('/d.pdf', { bytes: new TextEncoder().encode('not a pdf'), modified: 1 });
    const r = refreshSearchIndex(idx, listing(), read);
    expect(r).toMatchObject({ added: 0, updated: 1, removed: 1, unchanged: 1 });
    expect(r.errors.map((e) => e.path)).toEqual(['/d.pdf']);
    expect(reads.sort()).toEqual(['/b.pdf', '/d.pdf']);
    expect(idx.search('blueberries').map((h) => h.path)).toEqual(['/b.pdf']);
    expect(idx.search('bananas')).toEqual([]);
    expect(idx.search('cherries')).toEqual([]);
    expect(idx.search('pears').map((h) => h.path)).toEqual(['/a.pdf']);
  });

  it('embeds the fonts a file only names', async () => {
    const r = await run('fonts.embed', {}, BYTES);
    expect(r.report).toHaveProperty('embedded');
  });

  it('runs a preflight profile from a file in Acrobat\'s form, and says which rules it cannot answer', async () => {
    const atom = (group: string, token: string, operator: string, data: string): string => `<atom><group>Group::${group}</group><token>${group}::${token}</token><operator>OP::${operator}</operator><data>${data}</data></atom>`;
    const num = (v: number): string => `<num><value>${v}</value><tolerance>0</tolerance></num>`;
    const none = '<text><value></value></text>';
    const conditions: Array<[string, string]> = [
      ['C1', atom('CSTEXT', 'Textsize', 'less', num(30))],
      ['C2', atom('CSCOLOR', 'isDeviceRGB', 'is_true', none)],
      ['C3', atom('PAGE', 'HasTrimBox', 'is_not_true', none)],
      ['C4', atom('DOC', 'PDFVersion', 'greater', num(1.9))],
      ['C5', atom('CSCOLOR', 'isDeviceCMYK', 'is_true', none)],
      ['C6', atom('CSGST_G', 'SomethingNoOneKnows', 'is_true', none)],
      ['C7', atom('CSTEXT', 'Textsize', 'greater', num(1000))],
      ['C8', atom('CSFONT', 'BaseFontName', 'contains', '<text><value>helvetica</value></text>')],
      ['C9', atom('CSFONT', 'BaseFontName', 'is_contained_in', '<list><item>Nothing</item><item>Helvetica</item></list>')],
      ['C10', atom('ANNOT', 'Type', 'equal', '<text><value>Text</value></text>')],
    ];
    const rule = (id: string, name: string, conds: string[], logic = 0): string => `<rule><id1>${id}</id1><name>R_6_${name}</name><flags condition_logic="${logic}"></flags><conditions>${conds.map((c) => `<condition>${c}</condition>`).join('')}</conditions></rule>`;
    const severity = (ids: Array<[string, number]>): string => ids.map(([id, s]) => `<rule check_severity="${s}" check_timing="2">${id}</rule>`).join('');
    const kfp = `<?xml version="1.0" encoding="UTF-8" ?><pdfpreflight version="15.0"><package>
      <conditions>${conditions.map(([id, body]) => `<condition><id1>${id}</id1><name></name>${body}</condition>`).join('')}</conditions>
      <rules>${rule('R1', 'SmallRGBText', ['C1', 'C2'])}${rule('R2', 'NoTrimBox', ['C3'])}${rule('R3', 'TooNew', ['C4'])}${rule('R4', 'CMYK', ['C5'])}${rule('R5', 'Unknown', ['C6'])}${rule('R6', 'SmallOrBig', ['C1', 'C7'], 1)}${rule('R7', 'HelveticaWord', ['C8'])}${rule('R8', 'HelveticaListed', ['C9'])}${rule('R9', 'Notes', ['C10'])}</rules>
      <rulesets><ruleset><id1>S1</id1><rules>${severity([['R1', 3], ['R2', 2], ['R3', 1], ['R4', 3], ['R5', 3], ['R6', 1], ['R7', 2], ['R8', 2], ['R9', 3]])}</rules></ruleset></rulesets>
      <fixups><fixup><id1>F1</id1><name>F_6_One</name><fcfgs><fcfg><ffeat>Halftones</ffeat><fparams><fparam>Remove</fparam></fparams></fcfg></fcfgs></fixup><fixup><id1>F2</id1><name>F_6_Two</name><fcfgs><fcfg><ffeat>RemoveNotdef</ffeat><fparams><fparam>IfEmpty</fparam></fparams></fcfg></fcfgs></fixup></fixups>
      <fixupsets><fixupset><id1>U1</id1><fixups><fixup>F1</fixup><fixup>F2</fixup></fixups></fixupset></fixupsets>
      <profiles><profile><id1>P1</id1><name>P_6_MyProfile</name><rulesets><ruleset>S1</ruleset></rulesets><fixupsets><fixupset>U1</fixupset></fixupsets></profile></profiles>
    </package></pdfpreflight>`;
    const file = strToU8(kfp);
    const listed = await run('preflight.kfpProfiles', { file }, new Uint8Array(0));
    expect((listed.report as { profiles: unknown[] }).profiles).toEqual([{ name: 'MyProfile', rules: 9, canCheck: 8, cannotCheck: 1, fixups: 2 }]);
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([200, 200]);
    stampText(doc, 0, { text: 'Hello', size: 12, color: [1, 0, 0], x: 20, y: 100 } as never);
    const r = (await run('preflight.runKfp', { file, profile: 'MyProfile' }, saveDocument(doc))).report as { findings: Array<{ rule: string; severity: string; count: number; pages: number[] }>; evaluated: number; notEvaluated: Array<{ rule: string; asks: string[] }>; passed: boolean; fixupsNotRun: number };
    const found = Object.fromEntries(r.findings.map((f) => [f.rule, f]));
    expect(r.evaluated).toBe(8);
    expect(r.notEvaluated).toEqual([{ rule: 'Unknown', asks: ['CSGST_G::SomethingNoOneKnows'] }]);
    expect(r.fixupsNotRun).toBe(2);
    expect(found.NoTrimBox).toMatchObject({ severity: 'warning', pages: [0] });
    expect(found.SmallOrBig).toMatchObject({ severity: 'info', pages: [0] });
    expect(found.HelveticaWord).toBeTruthy();
    expect(found.HelveticaListed).toBeTruthy();
    expect(found.TooNew).toBeUndefined();
    expect(found.CMYK).toBeUndefined();
    expect(found.Notes).toBeUndefined();
    await expect(run('preflight.runKfp', { file, profile: 'Nonesuch' }, saveDocument(doc))).rejects.toThrow(/no profile called Nonesuch/);
    await expect(run('preflight.runKfp', { file: strToU8('<other/>'), profile: 'x' }, saveDocument(doc))).rejects.toThrow(/not a preflight profile/);
  });

  it('makes the changes an Acrobat profile asks for, those it can, and names those it cannot', async () => {
    const fixup = (id: string, name: string, ...features: Array<[string, string[]]>): string => `<fixup><id1>${id}</id1><name>F_6_${name}</name><fcfgs>${features.map(([f, ps]) => `<fcfg><ffeat>${f}</ffeat><fparams>${ps.map((x) => `<fparam>${x}</fparam>`).join('')}</fparams></fcfg>`).join('')}</fcfgs></fixup>`;
    const fixups: Array<[string, string, ...Array<[string, string[]]>]> = [
      ['F1', 'RemoveTrapNets', ['Annotation', ['TrapNet', 'Remove', 'All']]],
      ['F2', 'MoveAnnotationsOut', ['Annotation', ['All', 'MoveOutOfBleedBox', 'All']]],
      ['F3', 'FlattenFields', ['Forms', ['All', 'Flatten', 'All']]],
      ['F4', 'Halftones', ['Halftones', ['Remove']]],
      ['F5', 'Transfer', ['TransferCurves', ['Remove']]],
      ['F6', 'Flatness', ['RemoveFlatness', []]],
      ['F7', 'Smoothness', ['RemoveSmoothness', []]],
      ['F8', 'Intents', ['RemoveRenderingIntents', []]],
      ['F9', 'Opi', ['RemoveOPI', []]],
      ['F10', 'Alternates', ['RemoveAlternateImages', []]],
      ['F11', 'Blend', ['SetTransparencyBlendCS', ['sRGB IEC61966-2.1', 'IfMissing', '0']]],
      ['F12', 'Boxes', ['CorrectPageBoxes', []]],
      ['F13', 'Compress', ['UsFltTEncdNnEncddStrms', []]],
      ['F14', 'Version', ['PDFVersion', ['Acrobat6OrHigher']]],
      ['F15', 'Notdef', ['RemoveNotdef', ['IfEmpty']]],
      ['F16', 'Gray', ['CCSettings', ['All', 'UnCRGB', 'ConvertToDest', 'UseFromDoc']], ['CCDestination', ['Dot Gain 15%', '0', 'EmbdAsSrcProf']]],
    ];
    const kfp = `<?xml version="1.0" encoding="UTF-8" ?><pdfpreflight version="15.0"><package>
      <fixups>${fixups.map(([id, name, ...fs]) => fixup(id, name, ...fs)).join('')}</fixups>
      <fixupsets><fixupset><id1>U1</id1><fixups>${fixups.map(([id]) => `<fixup>${id}</fixup>`).join('')}</fixups></fixupset></fixupsets>
      <profiles><profile><id1>P1</id1><name>P_6_Prepare</name><rulesets></rulesets><fixupsets><fixupset>U1</fixupset></fixupsets></profile></profiles>
    </package></pdfpreflight>`;
    // A page with something for each of them to change.
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([200, 200]);
    const page = pagesOf(doc).page(0).dict;
    page.set('CropBox', [-20, -20, 260, 260]);
    page.set('BleedBox', [0, 0, 200, 200]);
    page.set('Group', new PdfDict({ Type: N('Group'), S: N('Transparency') }));
    const picture = doc.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 1, Height: 1, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8, Intent: N('Perceptual'), OPI: new PdfDict({ '1.3': new PdfDict({}) }), Alternates: [] }), Uint8Array.of(255, 0, 0)));
    const gs = new PdfDict({ Type: N('ExtGState'), HT: N('Default'), TR: N('Identity'), FL: 2, SM: 0.1, RI: N('Saturation'), CA: 1 });
    page.set('Resources', new PdfDict({ ExtGState: new PdfDict({ G0: gs }), XObject: new PdfDict({ P0: picture }) }));
    pagesOf(doc).setContentBytes(page, new TextEncoder().encode(`q /G0 gs 0 0 1 rg 10 10 50 50 re f Q q 40 0 0 40 100 100 cm /P0 Do Q ${'% padding to be worth compressing\n'.repeat(4)}`));
    createAnnotation(doc, { type: 'Text', pageIndex: 0, rect: { x0: 50, y0: 50, x1: 70, y1: 70 }, contents: 'Inside' } as never);
    const trap = doc.alloc(new PdfDict({ Type: N('Annot'), Subtype: N('TrapNet'), Rect: [0, 0, 200, 200] }));
    (doc.arrayOf(page.get('Annots')) as unknown[]).push(trap);
    addField(doc, { name: 'who', type: 'text', pageIndex: 0, rect: { x0: 20, y0: 150, x1: 120, y1: 170 }, value: 'Pat' } as never);
    const r = await run('preflight.fixKfp', { file: strToU8(kfp), profile: 'Prepare' }, saveDocument(doc));
    const report = r.report as { ran: Array<{ feature: string; did: string }>; notRun: Array<{ feature: string; why: string }> };
    expect(report.notRun.map((x) => x.feature)).toEqual(['RemoveNotdef']);
    expect(report.notRun[0].why).toMatch(/no counterpart/);
    const out = load(r.bytes!);
    const p0 = pagesOf(out).page(0).dict;
    const kinds = listAnnotations(out).map((a) => a.type);
    expect(kinds).not.toContain('TrapNet');
    expect(kinds).not.toContain('Widget');
    expect(listFields(out)).toEqual([]);
    const note = listAnnotations(out).find((a) => a.type === 'Text')!;
    expect(note.rect.x0).toBeGreaterThanOrEqual(200);
    const states = out.dictOf(out.dictOf(out.dictOf(p0.get('Resources'))!.get('ExtGState'))!.get('G0'))!;
    expect(['HT', 'TR', 'FL', 'SM', 'RI'].filter((k) => states.has(k))).toEqual([]);
    expect(states.get('CA')).toBe(1);
    const image = out.resolve(out.dictOf(out.dictOf(out.dictOf(p0.get('Resources'))!.get('XObject'))!)!.get('P0')) as PdfStream;
    expect(['OPI', 'Alternates', 'Intent'].filter((k) => image.dict.has(k))).toEqual([]);
    expect(out.nameOf(out.arrayOf(out.dictOf(p0.get('Group'))!.get('CS'))![0])).toBe('ICCBased');
    const media = out.arrayOf(pagesOf(out).inherited(p0, 'MediaBox'))!.map(Number);
    const crop = out.arrayOf(p0.get('CropBox'))!.map(Number);
    expect(crop).toEqual(media);
    expect(new TextDecoder('latin1').decode(r.bytes!.subarray(0, 8))).toBe('%PDF-1.5');
    // Colors went to gray, as the profile's destination asked.
    expect(report.ran.find((x) => x.feature === 'CCDestination')!.did).toMatch(/to gray/);
    // A profile that changes nothing, and one that is not there, are said to be so.
    await expect(run('preflight.fixKfp', { file: strToU8(kfp), profile: 'Nonesuch' }, saveDocument(doc))).rejects.toThrow(/No profile "Nonesuch"/);
  });

  it('turns distilling settings on the finished file, and says what it could not', async () => {
    const builtIn: HostCapabilities = { ...host, distill: undefined };
    const out = await run('create.distill', { file: strToU8('%!PS-Adobe-3.0\n/Helvetica findfont 20 scalefont setfont 72 720 moveto (Hi) show showpage'), jobOptions: strToU8('<< /CompatibilityLevel 1.7 /ColorConversionStrategy /LeaveColorUnchanged /Optimize true >> setdistillerparams') }, undefined, { host: builtIn });
    expect(out.bytes).toBeTruthy();
    expect(JSON.stringify(out.report)).toMatch(/compatibility level 1.7/);
    await expect(run('create.distill', { file: strToU8('%!PS\nshowpage'), jobOptions: strToU8('nope') })).rejects.toThrow(/joboptions/);
  });

  it('holds a field to its seed values for time stamps and statements', async () => {
    const id = await generateIdentity({ name: { commonName: 'Seed Signer' }, algorithm: 'ECDSA-P256' });
    const pfx = writePkcs12({ privateKeyPkcs8: id.privateKeyPkcs8, certificate: id.certificate, chain: [] } as never, 'pw');
    const base = PdfDocument.create();
    pagesOf(base).addPage();
    addField(base, { name: 'Sig', type: 'signature', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 200, y1: 60 } });
    const ruled = await run('forms.signatureRules', { name: 'Sig', timeStampUrl: 'https://tsa.test/stamp', requireTimeStamp: true, attestations: ['Fonts are embedded.'], requireAttestation: true }, saveDocument(base));
    await expect(run('sign.sign', { fieldName: 'Sig', identity: pfx, password: 'pw' }, ruled.bytes, { host: {} })).rejects.toThrow(/requires a time stamp, from https:\/\/tsa.test\/stamp/);
    const stamping: HostCapabilities = { timestamp: async (imprint, alg) => issueTimestampToken(imprint, alg, { signer: pfxSigner({ certificate: parseCertificate(id.certificate), chain: [], privateKeyPkcs8: id.privateKeyPkcs8, algorithm: id.algorithm } as never) }) };
    await expect(run('sign.sign', { fieldName: 'Sig', identity: pfx, password: 'pw' }, ruled.bytes, { host: stamping })).rejects.toThrow(/requires one of these statements/);
    const signed = await run('sign.sign', { fieldName: 'Sig', identity: pfx, password: 'pw', attestation: 'Fonts are embedded.', certify: '2' }, ruled.bytes, { host: stamping });
    const d = load(signed.bytes);
    expect(d.textOf(d.dictOf(d.catalog.get('Legal'))?.get('Attestation'))).toBe('Fonts are embedded.');
  });

  it('protects by a saved policy, which holds no passwords', async () => {
    const out = await run('protect.applyPolicy', { policy: { name: 'Internal', cipher: 'aes-256', print: 'low', copy: false }, ownerPassword: 'owner', userPassword: 'open' });
    expect(out.message).toBe('Applied "Internal"');
    const d = load(out.bytes, 'open');
    expect(d.security).toBeTruthy();
    const info = (await run('protect.info', {}, out.bytes, { password: 'open' })).report as { permissions?: { copy?: boolean } };
    expect(info.permissions?.copy).toBe(false);
    await expect(run('protect.applyPolicy', { policy: {} })).rejects.toThrow(/needs a name/);
    await expect(run('protect.applyPolicy', { policy: { name: 'P' } })).rejects.toThrow(/at least one password/);
    await expect(run('protect.applyPolicy', { policy: { name: 'C', kind: 'certificates' } })).rejects.toThrow(/names nobody/);
    const id = await generateIdentity({ name: { commonName: 'Reader' }, algorithm: 'RSA-2048' });
    const recipients = await run('protect.applyPolicy', { policy: { name: 'Readers', kind: 'certificates', recipients: [Buffer.from(id.certificate).toString('base64')] } });
    expect(recipients.message).toBe('Applied "Readers"');
    expect(() => load(recipients.bytes)).toThrow();
  }, 60000);

  it('reads pages aloud, and gives each speaker in a script a voice', async () => {
    const said: Array<{ text: string; voice?: string }> = [];
    const speaking: HostCapabilities = {
      speak: async (text, o) => {
        said.push({ text, voice: o.voice });
        return wav([100, 200, 300, 400]);
      },
      voices: async () => [{ name: 'One' }, { name: 'Two' }],
    };
    expect((await run('speech.voices', {}, undefined, { host: speaking })).report).toHaveLength(2);
    const aloud = await run('speech.readAloud', { pages: '1', voice: 'One', rate: 2 }, undefined, { host: speaking });
    expect(said[0].text).toContain('Chapter 1');
    expect(said[0].voice).toBe('One');
    expect(aloud.files![0]).toMatchObject({ name: 'sample.wav', mime: 'audio/wav' });
    said.length = 0;
    const script = '**Alex:** Welcome back.\nJordan: Thanks (laughs) for having me.\nThis line carries on.\n\nAlex: Goodbye.';
    const cast = await run('speech.podcast', { script }, undefined, { host: speaking });
    expect(said).toEqual([{ text: 'Welcome back.', voice: 'One' }, { text: 'Thanks for having me. This line carries on.', voice: 'Two' }, { text: 'Goodbye.', voice: 'One' }]);
    const info = readWavInfo(cast.files![0].data);
    // Three turns of four samples each, and two pauses of 0.35 seconds.
    expect(info.dataLength).toBe(3 * 8 + 2 * Math.round(0.35 * 22050) * 2);
    await expect(run('speech.podcast', { script: '\n\n' }, undefined, { host: speaking })).rejects.toThrow(/nothing to say/);
    await expect(run('speech.readAloud', {}, undefined, { host: {} })).rejects.toThrow(/no speak support/);
    const blank = PdfDocument.create();
    pagesOf(blank).addPage();
    await expect(run('speech.readAloud', {}, saveDocument(blank), { host: speaking })).rejects.toThrow(/no text to read/);
    expect(() => joinWav([wav([1]), new Uint8Array(4)])).toThrow(/not a WAV/);
  });

  it.runIf(process.platform === 'win32')('says words through the system speech engine, as sound and not silence', async () => {
    const voices = (await run('speech.voices', {}, undefined, { host })).report as Array<{ name: string }>;
    expect(voices.length).toBeGreaterThan(0);
    const out = await run('speech.podcast', { script: 'Alex: Good morning.\nJordan: Good morning to you.', voices: voices.slice(0, 2).map((v) => v.name) }, undefined, { host });
    const data = out.files![0].data;
    const info = readWavInfo(data);
    expect(info.sampleRate).toBe(22050);
    expect(info.bitsPerSample).toBe(16);
    expect(info.dataLength).toBeGreaterThan(22050);
    const samples = new Int16Array(data.buffer, data.byteOffset + info.dataOffset, Math.floor(info.dataLength / 2));
    let loud = 0;
    for (const v of samples) if (Math.abs(v) > 1000) loud++;
    expect(loud / samples.length).toBeGreaterThan(0.02);
  }, 120000);

  it('keeps spoken comments, and plays them back as they went in', async () => {
    const said = wav([100, -200, 300, -400, 500]);
    const out = await run('comments.addSound', { page: 1, audio: said, author: 'Ada' });
    const list = (await run('comments.list', {}, out.bytes)).report as Array<{ id: string; type: string; author?: string }>;
    const comment = list.find((c) => c.type === 'Sound')!;
    expect(comment.author).toBe('Ada');
    const d = load(out.bytes);
    const stream = d.resolve(readAnnotationDict(d, comment.id)!.get('Sound')) as never as { dict: PdfDict };
    // The PDF holds its samples with the high byte first.
    expect([d.numberOf(stream.dict.get('R'), 0), d.numberOf(stream.dict.get('B'), 0), d.nameOf(stream.dict.get('E'))]).toEqual([22050, 16, 'Signed']);
    expect([...d.streamData(stream as never).subarray(0, 4)]).toEqual([0, 100, 0xff, 0x38]);
    const back = await run('comments.readSound', { id: comment.id }, out.bytes);
    expect(Buffer.from(back.files![0].data).equals(Buffer.from(said))).toBe(true);
    await expect(run('comments.readSound', { id: 'nothing' }, out.bytes)).rejects.toThrow(/no spoken comment/);
    await expect(run('comments.addSound', { page: 99, audio: said })).rejects.toThrow(/no such page/);
    await expect(run('comments.addSound', { page: 1, audio: new Uint8Array(10) })).rejects.toThrow(/not a WAV/);
    // Older files hold sound in telephone encodings too.
    const mu = soundToWav({ samples: Uint8Array.of(0xff, 0x7f, 0x00, 0x80), rate: 8000, channels: 1, bits: 8, encoding: 'muLaw' });
    expect([...new Int16Array(mu.slice(44).buffer)]).toEqual([0, 0, -32124, 32124]);
    const a = soundToWav({ samples: Uint8Array.of(0xd5, 0x55), rate: 8000, channels: 1, bits: 8, encoding: 'ALaw' });
    expect([...new Int16Array(a.slice(44).buffer)]).toEqual([8, -8]);
  });

  it('reads an article from box to box', async () => {
    const d = PdfDocument.create();
    const t = pagesOf(d);
    t.addPage([300, 300]);
    t.addPage([300, 300]);
    stampText(d, 0, { text: 'Start of the story', fontSize: 12, anchor: 'top-left', offsetX: 20, offsetY: 20 });
    stampText(d, 0, { text: 'Not in the article', fontSize: 12, anchor: 'top-left', offsetX: 20, offsetY: 200 });
    stampText(d, 1, { text: 'End of the story', fontSize: 12, anchor: 'top-left', offsetX: 20, offsetY: 20 });
    const threaded = await run('threads.add', { title: 'Story', beads: [{ pageIndex: 0, rect: { x0: 10, y0: 250, x1: 290, y1: 295 } }, { pageIndex: 1, rect: { x0: 10, y0: 250, x1: 290, y1: 295 } }] }, saveDocument(d));
    const read = (await run('threads.text', {}, threaded.bytes)).report as Array<{ title: string; boxes: Array<{ page: number; text: string }> }>;
    expect(read).toEqual([{ title: 'Story', boxes: [expect.objectContaining({ page: 1, text: 'Start of the story' }), expect.objectContaining({ page: 2, text: 'End of the story' })] }]);
  });

  it('draws with alternate text and within a share of the page', async () => {
    const svg = strToU8('<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="#f00"/></svg>');
    const out = await run('edit.addSvg', { page: 1, file: svg, share: 0.5, alt: 'A red square' });
    const d = load(out.bytes);
    const content = new TextDecoder('latin1').decode(pagesOf(d).contentBytes(pagesOf(d).page(0).dict));
    expect(content).toContain('/Figure <</Alt');
    expect(content).toContain('Q\nEMC');
  });

  it('exports lines and shapes to PowerPoint as shapes', async () => {
    const d = PdfDocument.create();
    const t = pagesOf(d);
    const page = t.addPage([400, 300]);
    t.setContentBytes(page.dict, new TextEncoder().encode('q 1 0 0 rg 50 50 100 100 re f Q q 0 0 1 RG 4 w 200 50 m 300 150 l S Q q 1 0 0 1 10 10 cm 0 1 0 rg 300 200 m 350 200 l 350 250 350 280 300 250 c h f Q'));
    const out = await run('export.pptx', {}, saveDocument(d));
    const slide = strFromU8(unzipSync(out.files![0].data)['ppt/slides/slide1.xml']);
    expect((slide.match(/<p:sp>/g) ?? []).length).toBe(3);
    expect(slide).toContain('<a:srgbClr val="FF0000"');
    expect(slide).toContain('fill="none"');
    expect(slide).toContain('<a:cubicBezTo>');
    expect(slide).toContain(`w="${4 * 12700}"`);
    // Top left at 50 from the left, and 300 - 150 from the top.
    expect(slide).toContain(`<a:off x="${50 * 12700}" y="${150 * 12700}"/>`);
    expect(slide).toContain(`<a:ext cx="${100 * 12700}" cy="${100 * 12700}"/>`);
    // Overlapping fills stay as shapes of their own, since one shape fills by turns and would leave holes.
    const twoFills = PdfDocument.create();
    const fillPage = pagesOf(twoFills).addPage([200, 200]);
    pagesOf(twoFills).setContentBytes(fillPage.dict, new TextEncoder().encode('1 0 0 rg 10 10 50 50 re f 30 30 50 50 re f 100 100 10 10 re f'));
    const filled = strFromU8(unzipSync((await run('export.pptx', {}, saveDocument(twoFills))).files![0].data)['ppt/slides/slide1.xml']);
    expect((filled.match(/<p:sp>/g) ?? []).length).toBe(2);
    // A gradient goes over the shape it was clipped to.
    const shaded = PdfDocument.create();
    const shadePage = pagesOf(shaded).addPage([200, 200]);
    const fn = shaded.alloc(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [1, 0, 0], C1: [0, 0, 1] }));
    pagesOf(shaded).resources(shadePage.dict).set('Shading', new PdfDict({ G: new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceRGB'), Coords: [0, 0, 200, 0], Function: fn, Extend: [true, true] }) }));
    pagesOf(shaded).setContentBytes(shadePage.dict, new TextEncoder().encode('q 0 0 200 200 re W n /G sh Q'));
    const gradient = strFromU8(unzipSync((await run('export.pptx', {}, saveDocument(shaded))).files![0].data)['ppt/slides/slide1.xml']);
    expect(gradient).toContain('<a:gradFill');
    expect(gradient).toContain('<a:lin ang="0"');
    expect(gradient).toContain('<a:gs pos="0"><a:srgbClr val="FF0000"');
    expect(gradient).toContain('<a:gs pos="100000"><a:srgbClr val="0000FF"');
  });
});

afterAll(() => {
  const missed = allCommands().map((c) => c.id).filter((id) => !exercised.has(id));
  // Every registered command must run in this file: a new command with no test fails here.
  expect(missed, `Commands with no test: ${missed.join(', ')}`).toEqual([]);
});

describe('printing HTML through a browser on this machine', () => {
  const browser = findBrowser();

  it.skipIf(!browser)('lays out HTML as a browser does, with nothing it refers to loading and no scripts running', async () => {
    const secret = join(mkdtempSync(join(tmpdir(), 'folio-html-')), 'secret.txt');
    writeFileSync(secret, 'SECRET-LOCAL-FILE');
    const html = `<!doctype html><title>t</title><style>body{font:20px serif}h1{color:#c00}</style><h1>Printed Heading</h1><p>Words in a browser.</p>
      <p id="js">Scripts did not run</p><script>document.getElementById('js').textContent = 'Scripts ran';</script>
      <iframe src="file:///${secret.split(String.fromCharCode(92)).join('/')}"></iframe><object data="file:///${secret.split(String.fromCharCode(92)).join('/')}"></object>
      <img src="http://example.com/a.png" alt="no picture">`;
    const out = await printHtml(browser!, html);
    const text = textOf(out);
    expect(text).toContain('Printed Heading');
    expect(text).toContain('Scripts did not run');
    expect(text).not.toContain('Scripts ran');
    expect(text).not.toContain('SECRET-LOCAL-FILE');
  }, 120000);

  it.skipIf(!browser)('goes through the command, for a file and for text', async () => {
    const made = await run('create.html', { html: '<h1>From the command</h1>' });
    expect(textOf(made.bytes!)).toContain('From the command');
    const file = await run('create.fromFile', { file: new TextEncoder().encode('<!doctype html><p>From a file</p>'), fileName: 'page.html' });
    expect(textOf(file.bytes!)).toContain('From a file');
  }, 240000);
});

describe('languages for spelling and for recognizing text', () => {
  const homes = mkdtempSync(join(tmpdir(), 'folio-languages-'));
  const saved = { dict: process.env.FOLIO_DICTIONARY_HOME, ocr: process.env.FOLIO_OCR_DATA };
  beforeAll(() => {
    process.env.FOLIO_DICTIONARY_HOME = join(homes, 'dictionaries');
    process.env.FOLIO_OCR_DATA = join(homes, 'ocr');
  });
  afterAll(() => {
    process.env.FOLIO_DICTIONARY_HOME = saved.dict ?? '';
    process.env.FOLIO_OCR_DATA = saved.ocr ?? '';
    rmSync(homes, { recursive: true, force: true });
  });

  // A dictionary of the old kind, not in UTF-8, as many in the wild are.
  const latin1 = (text: string): Uint8Array => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
  const aff = latin1('SET ISO8859-1\nTRY esianrtolcdugmphbyfvkwz\n');
  const dic = latin1('4\nStraße\nHaus\nBäume\ngrün\n');
  const german = (): Uint8Array => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampText(d, 0, { text: 'Die Straße und das Hauz', fontSize: 18, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'Das Hauz ist grün', author: 'R' });
    addField(d, { name: 'where', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 300, x1: 300, y1: 324 }, value: 'Hauz' });
    return saveDocument(d);
  };

  it('keeps a dictionary someone adds, reads its character set, and checks in that language', async () => {
    await run('spell.addDictionary', { language: 'de', aff, dic });
    const listed = (await run('spell.languages', {})).report as { languages: string[] };
    expect(listed.languages).toEqual(expect.arrayContaining(['de', 'en']));
    const issues = (await run('spell.check', { languages: ['de'], comments: false, fields: false }, german())).report as Array<{ word: string; suggestions: string[] }>;
    const words = issues.map((i) => i.word);
    expect(words).toContain('Hauz');
    expect(words).not.toContain('Straße');
    expect(issues.find((i) => i.word === 'Hauz')!.suggestions).toContain('Haus');
    // English and German together: a word is right if either has it.
    const both = (await run('spell.check', { languages: ['de', 'en'], comments: false, fields: false }, german())).report as Array<{ word: string }>;
    expect(both.map((i) => i.word)).not.toContain('Straße');
    expect(both.map((i) => i.word)).not.toContain('and');
    expect(both.map((i) => i.word)).toContain('Hauz');
    await expect(run('spell.addDictionary', { language: '../evil', aff, dic })).rejects.toThrow(/not a language name/);
    await expect(run('spell.check', { languages: ['tlh'] }, german())).rejects.toThrow(/no dictionary for tlh/);
    await expect(run('spell.check', { languages: ['../../secret'] }, german())).rejects.toThrow(/not a language name/);
  });

  it('takes a dictionary for one check only, and leaves alone the words it is told to', async () => {
    const issues = (await run('spell.check', { languages: ['en'], aff, dic, comments: false, fields: false }, german())).report as Array<{ word: string }>;
    expect(issues.map((i) => i.word)).not.toContain('Straße');
    const left = (await run('spell.check', { languages: ['de'], ignoreWords: ['hauz'], comments: true, fields: true }, german())).report as Array<{ word: string }>;
    expect(left.map((i) => i.word)).not.toContain('Hauz');
  });

  it('corrects a word in page text, a comment or a field, whole words only', async () => {
    const start = german();
    const onPage = await run('spell.fix', { word: 'Hauz', replacement: 'Haus', where: 'page', page: 1 }, start);
    expect(textOf(onPage.bytes!)).toContain('Haus');
    expect(textOf(onPage.bytes!)).not.toContain('Hauz');
    const inComment = await run('spell.fix', { word: 'Hauz', replacement: 'Haus', where: 'comment' }, start);
    expect(listAnnotations(PdfDocument.load(inComment.bytes!))[0].contents).toBe('Das Haus ist grün');
    expect(textOf(inComment.bytes!)).toContain('Hauz');
    const inField = await run('spell.fix', { word: 'Hauz', replacement: 'Haus', where: 'field', owner: 'where' }, start);
    expect(listFields(PdfDocument.load(inField.bytes!)).find((f) => f.name === 'where')!.value).toBe('Haus');
    await expect(run('spell.fix', { word: 'Hau', replacement: 'x', where: 'page' }, start)).rejects.toThrow(/was not found/);
  });

  it('gets a recognition language only when asked, checks what came, and reads with it alongside the one built in', async () => {
    const realData = readFileSync(join(dirname(createRequire(import.meta.url).resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int', 'eng.traineddata.gz'));
    let asked = 0;
    const server = createServer((req, res) => {
      asked++;
      if (req.url === '/lang/fra.traineddata.gz') res.end(realData);
      else if (req.url === '/lang/ita.traineddata.gz') res.end('<html>Sorry, there is an error</html>');
      else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const source = `http://127.0.0.1:${(server.address() as { port: number }).port}/lang/{lang}.traineddata.gz`;
    try {
      const before = (await run('ocr.languages', {})).report as { installed: Array<{ code: string }>; available: Array<{ code: string }> };
      expect(before.installed.map((l) => l.code)).toContain('eng');
      expect(before.available.map((l) => l.code)).toContain('fra');
      // Nothing goes out unless the network was allowed, and then only when asked.
      await expect(run('ocr.installLanguage', { language: 'fra', source })).rejects.toThrow(/allow-network/);
      expect(asked).toBe(0);
      const online = await createNodeHost({ allowNetwork: true });
      const asOnline = (id: string, params: Record<string, unknown>) => runCommand(id, { params, host: online });
      const got = (await asOnline('ocr.installLanguage', { language: 'fra', source })).report as { language: string; bytes: number; sha256: string };
      expect(got).toMatchObject({ language: 'fra', bytes: realData.length });
      expect(got.sha256).toMatch(/^[0-9a-f]{64}$/);
      await expect(asOnline('ocr.installLanguage', { language: 'ita', source })).rejects.toThrow(/not usable/);
      await expect(asOnline('ocr.installLanguage', { language: 'spa', source })).rejects.toThrow(/answered 404/);
      await expect(asOnline('ocr.installLanguage', { language: '../../x', source })).rejects.toThrow(/not a language code/);
      await expect(asOnline('ocr.installLanguage', { language: 'deu', source: 'http://example.com/{lang}.gz' })).rejects.toThrow(/over https/);
      const after = (await run('ocr.languages', {})).report as { installed: Array<{ code: string }> };
      expect(after.installed.map((l) => l.code)).toEqual(expect.arrayContaining(['eng', 'fra']));
      expect(existsSync(join(process.env.FOLIO_OCR_DATA!, 'ita.traineddata.gz'))).toBe(false);
      // From a file as well, packed or not.
      const fromFile = (await run('ocr.installLanguage', { language: 'nld', file: realData })).report as { from: string };
      expect(fromFile.from).toBe('a file');
      await expect(run('ocr.installLanguage', { language: 'nld', file: new TextEncoder().encode('nonsense file, not language data') })).rejects.toThrow(/not usable/);
    } finally {
      server.close();
    }
    // A picture of words, read with data kept in two different places.
    const page = await run('create.fromFile', { file: new TextEncoder().encode('Reading the picture of these words\n'.repeat(6)), fileName: 'words.txt' });
    const pdf = await openPdf(page.bytes!);
    const picture = await renderPage(pdf, 0, 150, { background: 'white' });
    await pdf.close();
    const scan = PdfDocument.create();
    pagesOf(scan).addPage();
    stampImage(scan, 0, { image: encodePng({ width: picture.width, height: picture.height, components: 4, data: new Uint8Array(picture.data) }), width: 612, anchor: 'bottom-left', offsetX: 0, offsetY: 0 });
    const read = await run('ocr.run', { languages: ['eng', 'fra'], dpi: 150, deskew: false }, saveDocument(scan));
    expect(textOf(read.bytes!).toLowerCase()).toContain('picture');
    await expect(run('ocr.run', { languages: ['tlh'], dpi: 72, deskew: false }, saveDocument(scan))).rejects.toThrow(/No language data for tlh/);
    await expect(run('ocr.run', { languages: ['../../secret'], dpi: 72, deskew: false }, saveDocument(scan))).rejects.toThrow(/not a language code/);
  }, 120000);
});

describe('clips in files from elsewhere', () => {
  const sample = process.env.FOLIO_PDF_CORPUS ? join(process.env.FOLIO_PDF_CORPUS, 'multimedia_annotations.pdf') : '';
  it.skipIf(!sample || !existsSync(sample))('finds each clip of a real file, whichever form it takes, and each one can be read out', async () => {
    const bytes = new Uint8Array(readFileSync(sample));
    const list = (await run('media.list', {}, bytes)).report as Array<{ id: string; kind: string; fileName: string; mimeType: string }>;
    expect(new Set(list.map((c) => c.kind))).toEqual(new Set(['screen', 'richmedia']));
    expect(new Set(list.map((c) => c.id)).size).toBe(list.length);
    expect(list.map((c) => c.fileName)).toEqual(expect.arrayContaining(['demo.mp4', 'hello.mp3', 'demo.mp3']));
    for (const c of list) {
      const data = (await run('media.extract', { id: c.id }, bytes)).files![0].data;
      expect(data.length).toBeGreaterThan(1000);
      if (c.mimeType === 'video/mp4') expect(new TextDecoder('latin1').decode(data.subarray(4, 8))).toBe('ftyp');
    }
  });
});

describe('preflight profiles people write', () => {
  const page = (): Uint8Array => {
    const d = PdfDocument.create();
    pagesOf(d).addPage([300, 400]);
    stampText(d, 0, { text: 'Very small words', fontSize: 4, anchor: 'top-left', offsetX: 20, offsetY: 20 });
    stampImage(d, 0, { image: encodePng({ width: 8, height: 8, components: 3, data: new Uint8Array(192).fill(90) }), width: 144, anchor: 'bottom-left', offsetX: 20, offsetY: 20 });
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'A note', author: 'R' });
    return saveDocument(d);
  };
  const check = async (rules: unknown[], extra: object = {}) => (await run('preflight.runProfile', { profile: { name: 'Mine', rules, ...extra } }, page())).report as { passed: boolean; findings: Array<{ ruleId: string; severity: string; message: string; pageIndex?: number }>; summary: Record<string, number>; profile: string };

  it('lists its checks, and each one that can apply finds what it should', async () => {
    const listed = (await run('preflight.checks', {})).report as { checks: Array<{ check: string }>; standards: Array<{ id: string }> };
    expect(listed.checks.length).toBeGreaterThan(15);
    expect(listed.standards.map((s) => s.id)).toContain('pdfx-4');
    const messages = async (rule: object) => (await check([rule])).findings.map((f) => f.message).join(' | ');
    expect(await messages({ check: 'pageSize', width: 612, height: 792 })).toContain('300.0 by 400.0');
    expect(await messages({ check: 'pageSize', width: 400, height: 300 })).toBe('');
    expect(await messages({ check: 'pageCount', min: 2 })).toContain('fewer than 2');
    expect(await messages({ check: 'imageResolution', min: 300 })).toContain('4 pixels per inch');
    expect(await messages({ check: 'textSize', min: 6 })).toContain('smaller than 6');
    expect(await messages({ check: 'colorSpaces', allowed: ['DeviceCMYK'] })).toContain('The page uses');
    expect(await messages({ check: 'annotations' })).toContain('1 Text annotation');
    expect(await messages({ check: 'annotations', except: ['Text'] })).toBe('');
    expect(await messages({ check: 'tagged' })).toContain('not tagged');
    expect(await messages({ check: 'bookmarks' })).toContain('no bookmarks');
    expect(await messages({ check: 'metadata', required: ['Keywords'] })).toContain('no Keywords');
    expect(await messages({ check: 'fileSize', maxMb: 0.0001 })).toContain('more than');
    expect(await messages({ check: 'pdfVersion', max: '1.0' })).toContain('above 1.0');
    expect(await messages({ check: 'encryption' })).toBe('');
    expect(await messages({ check: 'javascript' })).toBe('');
    expect(await messages({ check: 'layers' })).toBe('');
    expect(await messages({ check: 'transparency' })).toBe('');
    expect(await messages({ check: 'overprint' })).toBe('');
    expect(await messages({ check: 'attachments' })).toBe('');
    expect(await messages({ check: 'fontsEmbedded' })).toBeTypeOf('string');
    expect(await messages({ check: 'fontNames', forbidden: ['Helvetica'] })).toContain('Helvetica');
    expect(await messages({ check: 'inkCoverage', max: 300 })).toBe('');
  });

  it('builds on a standard, with rules raised, lowered or off, and says what cannot run', async () => {
    const base = (await run('preflight.run', { profile: 'pdfa-2b' }, page())).report as { findings: Array<{ ruleId: string }> };
    const rule = base.findings[0].ruleId;
    const off = await check([], { basedOn: 'pdfa-2b', severity: { [rule]: 'off' } });
    expect(off.findings.map((f) => f.ruleId)).not.toContain(rule);
    const soft = await check([], { basedOn: 'pdfa-2b', severity: { [rule]: 'info' } });
    expect(soft.findings.find((f) => f.ruleId === rule)!.severity).toBe('info');
    const own = await check([{ check: 'textSize', min: 6, severity: 'warning' }]);
    expect(own.passed).toBe(true);
    expect(own.summary.warning).toBe(1);
    expect(own.profile).toBe('Mine');
    await expect(check([{ check: 'nonsense' }])).rejects.toThrow(/no check called/);
    await expect(check([{ check: 'imageResolution' }])).rejects.toThrow(/at least one of its settings/);
    await expect(check([{ check: 'pageCount', min: 'many' }])).rejects.toThrow(/has to be a number/);
    await expect(run('preflight.runProfile', { profile: { name: 'x', basedOn: 'nope' } }, page())).rejects.toThrow(/no standard called/);
    await expect(run('preflight.runProfile', { profile: { name: 'x' } }, page())).rejects.toThrow(/no standard to begin from/);
  });
});

describe('trusted lists', () => {
  const homes = mkdtempSync(join(tmpdir(), 'folio-trust-'));
  const saved = process.env.FOLIO_TRUST_LISTS;
  beforeAll(() => {
    process.env.FOLIO_TRUST_LISTS = homes;
  });
  afterAll(() => {
    process.env.FOLIO_TRUST_LISTS = saved ?? '';
    rmSync(homes, { recursive: true, force: true });
  });

  const b64 = (d: Uint8Array): string => Buffer.from(d).toString('base64');
  const service = (name: string, type: string, status: string, cert: Uint8Array): string => `<TSPService><ServiceInformation><ServiceTypeIdentifier>http://uri.etsi.org/TrstSvc/Svctype/${type}</ServiceTypeIdentifier><ServiceName><Name xml:lang="de">Dienst</Name><Name xml:lang="en">${name}</Name></ServiceName><ServiceDigitalIdentity><DigitalId><X509Certificate>${b64(cert)}</X509Certificate></DigitalId></ServiceDigitalIdentity><ServiceStatus>http://uri.etsi.org/TrstSvc/TrustedList/Svcstatus/${status}</ServiceStatus><StatusStartingTime>2020-01-01T00:00:00Z</StatusStartingTime></ServiceInformation></TSPService>`;
  const body = (o: { type: string; territory: string; pointers?: string; services?: string; next?: string }): string => `<?xml version="1.0" encoding="UTF-8"?>
<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" TSLTag="http://uri.etsi.org/19612/TSLTag">
  <SchemeInformation>
    <TSLVersionIdentifier>5</TSLVersionIdentifier>
    <TSLSequenceNumber>42</TSLSequenceNumber>
    <TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/${o.type}</TSLType>
    <SchemeOperatorName><Name xml:lang="en">The operator &amp; friends</Name></SchemeOperatorName>
    <SchemeTerritory>${o.territory}</SchemeTerritory>
    <ListIssueDateTime>2026-01-01T00:00:00Z</ListIssueDateTime>
    <NextUpdate><dateTime>${o.next ?? '2099-01-01T00:00:00Z'}</dateTime></NextUpdate>
    ${o.pointers ?? ''}
  </SchemeInformation>
  <TrustServiceProviderList><TrustServiceProvider><TSPInformation><TSPName><Name xml:lang="en">A provider</Name></TSPName></TSPInformation><TSPServices>${o.services ?? ''}</TSPServices></TrustServiceProvider></TrustServiceProviderList>
</TrustServiceStatusList>`;

  it('writes canonical XML by the rules', () => {
    const doc = parseXml('<a:root xmlns:a="urn:a" xmlns:b="urn:b" z="1" b:y="2" a:x="3&amp;&lt;&quot;"><!-- gone --><b:kid\n  xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid><empty/></a:root>');
    expect(new TextDecoder().decode(canonicalXml(doc))).toBe('<a:root xmlns:a="urn:a" xmlns:b="urn:b" z="1" a:x="3&amp;&lt;&quot;" b:y="2"><b:kid xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid><empty></empty></a:root>');
    expect(new TextDecoder().decode(canonicalXml(doc, { exclusive: true }))).toBe('<a:root xmlns:a="urn:a" xmlns:b="urn:b" z="1" a:x="3&amp;&lt;&quot;" b:y="2"><b:kid xmlns:b="urn:b" xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid><empty></empty></a:root>'.replace('<b:kid xmlns:b="urn:b" ', '<b:kid '));
    // A part keeps the namespaces from above it, all of them or only those it uses.
    const kid = doc.children.find((c) => typeof c !== 'string' && c.name === 'b:kid') as never;
    expect(new TextDecoder().decode(canonicalXml(kid, { ancestors: [doc] }))).toBe('<b:kid xmlns:a="urn:a" xmlns:b="urn:b" xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid>');
    expect(new TextDecoder().decode(canonicalXml(kid, { exclusive: true, ancestors: [doc] }))).toBe('<b:kid xmlns:b="urn:b" xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid>');
    expect(new TextDecoder().decode(canonicalXml(kid, { exclusive: true, ancestors: [doc], inclusivePrefixes: ['a'] }))).toBe('<b:kid xmlns:a="urn:a" xmlns:b="urn:b" xmlns:c="urn:c" c:k="v">text &amp; &gt;</b:kid>');
    expect(new TextDecoder().decode(canonicalXml(parseXml('<x xmlns="urn:d"><y xmlns=""/></x>')))).toBe('<x xmlns="urn:d"><y xmlns=""></y></x>');
  });

  it('checks a list signature, notices any change, and follows a list of lists from a signature to each country', async () => {
    const eu = await generateIdentity({ name: { commonName: 'List operator' }, algorithm: 'ECDSA-P256' });
    const de = await generateIdentity({ name: { commonName: 'German list operator' }, algorithm: 'ECDSA-P256' });
    const other = await generateIdentity({ name: { commonName: 'Someone else' }, algorithm: 'ECDSA-P256' });
    const qualifiedCa = await generateIdentity({ name: { commonName: 'Qualified CA' }, isCA: true, algorithm: 'ECDSA-P256' });
    const timestamps = await generateIdentity({ name: { commonName: 'Timestamps' }, algorithm: 'ECDSA-P256' });
    const withdrawn = await generateIdentity({ name: { commonName: 'Withdrawn CA' }, algorithm: 'ECDSA-P256' });
    const webCa = await generateIdentity({ name: { commonName: 'Website CA' }, algorithm: 'ECDSA-P256' });
    const signed = (xml: string, id: typeof eu) => signXmlDocument(xml, (d) => signRaw(id.privateKeyPkcs8, 'ECDSA-P256', d), id.certificate, 'ecdsa-sha256');
    const national = await signed(body({ type: 'EUgeneric', territory: 'DE', services: service('Qualified', 'CA/QC', 'granted', qualifiedCa.certificate) + service('Stamps', 'TSA/QTST', 'granted', timestamps.certificate) + service('Old', 'CA/QC', 'withdrawn', withdrawn.certificate) + service('Sites', 'Certstatus/OCSP', 'granted', webCa.certificate) }), de);
    const stranger = await signed(body({ type: 'EUgeneric', territory: 'FR', services: service('Sneaky', 'CA/QC', 'granted', webCa.certificate) }), other);
    const served = new Map([['/de.xml', national], ['/fr.xml', stranger]]);
    const server = createServer((req, res) => {
      const found = served.get(req.url ?? '');
      res.statusCode = found ? 200 : 404;
      res.end(found ?? 'no');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const pointer = (territory: string, at: string, cert: Uint8Array): string => `<OtherTSLPointer><ServiceDigitalIdentities><ServiceDigitalIdentity><DigitalId><X509Certificate>${b64(cert)}</X509Certificate></DigitalId></ServiceDigitalIdentity></ServiceDigitalIdentities><TSLLocation>${at}</TSLLocation><AdditionalInformation><OtherInformation><SchemeTerritory>${territory}</SchemeTerritory></OtherInformation><OtherInformation><MimeType>application/vnd.etsi.tsl+xml</MimeType></OtherInformation></AdditionalInformation></OtherTSLPointer>`;
    const lotl = await signed(body({ type: 'EUlistofthelists', territory: 'EU', pointers: `<PointersToOtherTSL>${pointer('EU', `${base}/lotl.xml`, eu.certificate)}${pointer('DE', `${base}/de.xml`, de.certificate)}${pointer('FR', `${base}/fr.xml`, de.certificate)}${pointer('IT', `${base}/missing.xml`, de.certificate)}</PointersToOtherTSL>` }), eu);
    const asFile = new TextEncoder().encode(lotl);
    const online = await createNodeHost({ allowNetwork: true });
    const onlineRun = (id: string, params: Record<string, unknown>) => runCommand(id, { params, host: online });
    try {
      // On its own terms, it holds up, and reading it says what it is and who signed it.
      const check = await checkXmlSignature(national, [de.certificate]);
      expect(check).toMatchObject({ signed: true, intact: true, signerExpected: true, problems: [] });
      const read = (await run('trust.readList', { file: new TextEncoder().encode(national), expected: [de.certificate] })).report as { territory: string; services: number; byType: Record<string, number>; operator: string; sequence: number; stale: boolean; signature: { intact: boolean; signerExpected: boolean; signerFingerprint: string } };
      expect(read).toMatchObject({ territory: 'DE', services: 4, operator: 'The operator & friends', sequence: 42, stale: false });
      expect(read.byType['CA/QC']).toBe(2);
      expect(read.signature).toMatchObject({ intact: true, signerExpected: true });
      expect(parseTrustList(national).services[0].name).toBe('Qualified');
      // A signature leaves itself out of what it covers, so what is tucked inside it is not part of the list, however it is named.
      const smuggled = national.replace('</ds:KeyInfo>', `</ds:KeyInfo><ds:Object><TrustServiceProvider><TSPInformation><TSPName><Name xml:lang="en">Sneaky</Name></TSPName></TSPInformation><TSPServices>${service('Sneaky', 'CA/QC', 'granted', webCa.certificate)}</TSPServices></TrustServiceProvider></ds:Object>`);
      expect((await checkXmlSignature(smuggled, [de.certificate])).intact).toBe(true);
      expect(parseTrustList(smuggled).services.map((x) => x.name)).not.toContain('Sneaky');
      expect(parseTrustList(smuggled).services).toHaveLength(4);
      // A changed word, a moved certificate, a signature cut off: each is noticed.
      expect((await checkXmlSignature(national.replace('granted', 'withdrawn'))).intact).toBe(false);
      expect((await checkXmlSignature(national.replace('<TSLSequenceNumber>42', '<TSLSequenceNumber>43'))).intact).toBe(false);
      expect((await checkXmlSignature(national.replace(/<ds:SignatureValue>../, '<ds:SignatureValue>AA'))).intact).toBe(false);
      expect((await checkXmlSignature(national, [other.certificate])).signerExpected).toBe(false);
      expect((await checkXmlSignature(body({ type: 'EUgeneric', territory: 'DE' }))).signed).toBe(false);
      await expect(run('trust.readList', { file: new TextEncoder().encode('<not-a-list/>') })).rejects.toThrow(/not a trusted list/);

      // Nothing is taken from a signer no one has said to expect.
      await expect(run('trust.importList', { file: new TextEncoder().encode(national) })).rejects.toThrow(/fingerprint/);
      await expect(run('trust.importList', { file: new TextEncoder().encode(national.replace('granted', 'withdrawn')), expected: [de.certificate] })).rejects.toThrow(/does not hold/);
      await expect(run('trust.importList', { file: new TextEncoder().encode(body({ type: 'EUgeneric', territory: 'DE' })) })).rejects.toThrow(/not signed/);
      // Without the network it says so, and a list of lists alone keeps nothing.
      expect(((await run('trust.importList', { file: asFile, expected: [eu.certificate] })).report as { kept: unknown[] }).kept).toEqual([]);
      await expect(run('trust.importList', { url: `${base}/de.xml` })).rejects.toThrow(/network/);

      const followed = (await onlineRun('trust.importList', { file: asFile, expected: [eu.certificate], follow: true })).report as { kept: Array<{ territory: string; certificates: number }>; skipped: Array<{ territory: string; reason: string }> };
      expect(followed.kept).toEqual([{ territory: 'DE', certificates: 2, stale: false }]);
      expect(followed.skipped.find((s) => s.territory === 'FR')!.reason).toContain('does not name');
      expect(followed.skipped.find((s) => s.territory === 'IT')!.reason).toContain('answered 404');
      const kept = (await run('trust.lists', {})).report as Array<{ id: string; territory: string; signerExpected: boolean; certificates: number }>;
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ territory: 'DE', signerExpected: true, certificates: 2 });

      // A signature that chains to a certificate on the list now counts as trusted, and stops when the list goes.
      const ca = parseCertificate(qualifiedCa.certificate);
      const person = await generateIdentity({ name: { commonName: 'A person' }, algorithm: 'ECDSA-P256', usage: 'signing', issuer: { cert: ca, privateKeyPkcs8: qualifiedCa.privateKeyPkcs8, algorithm: 'ECDSA-P256' } });
      const pfx = writePkcs12({ privateKeyPkcs8: person.privateKeyPkcs8, certificate: person.certificate, friendlyName: 'S' }, 'pw');
      const signedDoc = (await run('sign.sign', { identity: pfx, password: 'pw' }, BYTES)).bytes!;
      const verdict = async () => ((await run('sign.verify', {}, signedDoc)).report as Array<{ verdict: string }>)[0].verdict;
      expect(await verdict()).toBe('valid');
      await run('trust.removeList', { id: kept[0].id });
      expect((await run('trust.lists', {})).report).toEqual([]);
      expect(await verdict()).toBe('valid-unknown-identity');
      await expect(run('trust.removeList', { id: 'nope' })).rejects.toThrow(UsageError);
    } finally {
      server.close();
    }
  }, 60000);
});

describe('cryptography through another module', () => {
  afterAll(() => setCryptoEngine(null));

  it('gives the same answers through OpenSSL as through the built-in code, and files made with either open with the other', async () => {
    const data = new TextEncoder().encode('Some data to run through each of these, a little over two blocks long.');
    const key = new Uint8Array(32).map((_, i) => i * 3);
    const iv = new Uint8Array(16).map((_, i) => i * 7);
    const block = data.subarray(0, 48);
    const built = { md5: md5(data), sha1: sha1(data), sha256: sha256(data), sha384: sha384(data), sha512: sha512(data), cbc: aesCbcEncrypt(key, data, iv), noPad: aesCbcNoPad(key, iv, block, true), ecb: aesEcbNoPad(key, block, true) };
    const madeBuiltIn = (await run('protect.encrypt', { userPassword: 'open', ownerPassword: 'own', algorithm: 'AES-256' })).bytes!;
    const idBuiltIn = writePkcs12({ privateKeyPkcs8: (await generateIdentity({ name: { commonName: 'ID' }, algorithm: 'ECDSA-P256' })).privateKeyPkcs8, certificate: (await generateIdentity({ name: { commonName: 'ID' }, algorithm: 'ECDSA-P256' })).certificate, friendlyName: 'x' }, 'pw');
    setCryptoEngine(nodeCryptoEngine());
    try {
      expect(((await run('protect.cryptoStatus', {})).report as { engine: string }).engine).toMatch(/OpenSSL/);
      expect(md5(data)).toEqual(built.md5);
      expect(sha1(data)).toEqual(built.sha1);
      expect(sha256(data)).toEqual(built.sha256);
      expect(sha384(data)).toEqual(built.sha384);
      expect(sha512(data)).toEqual(built.sha512);
      expect(aesCbcEncrypt(key, data, iv)).toEqual(built.cbc);
      expect(aesCbcDecrypt(key, built.cbc)).toEqual(data);
      expect(aesCbcNoPad(key, iv, block, true)).toEqual(built.noPad);
      expect(aesCbcNoPad(key, iv, built.noPad, false)).toEqual(block);
      expect(aesEcbNoPad(key, block, true)).toEqual(built.ecb);
      expect(aesEcbNoPad(key, built.ecb, false)).toEqual(block);
      // A file protected by the built-in code opens through OpenSSL, and a digital ID too.
      expect(textOf((await run('protect.decrypt', {}, madeBuiltIn, { password: 'own' })).bytes!)).toContain('Chapter 1');
      expect(parsePkcs12(idBuiltIn, 'pw').certificate.raw.length).toBeGreaterThan(0);
      const madeOpenssl = (await run('protect.encrypt', { userPassword: 'open', ownerPassword: 'own', algorithm: 'AES-256' })).bytes!;
      const idOpenssl = writePkcs12({ privateKeyPkcs8: (await generateIdentity({ name: { commonName: 'ID' }, algorithm: 'ECDSA-P256' })).privateKeyPkcs8, certificate: (await generateIdentity({ name: { commonName: 'ID' }, algorithm: 'ECDSA-P256' })).certificate, friendlyName: 'x' }, 'pw');
      setCryptoEngine(null);
      expect(textOf((await run('protect.decrypt', {}, madeOpenssl, { password: 'own' })).bytes!)).toContain('Chapter 1');
      expect(parsePkcs12(idOpenssl, 'pw').certificate.raw.length).toBeGreaterThan(0);
    } finally {
      setCryptoEngine(null);
    }
    expect(((await run('protect.cryptoStatus', {})).report as { fipsInUse: boolean }).fipsInUse).toBe(false);
    // What FIPS mode rules out is refused, not quietly done another way.
    setCryptoEngine({ ...nodeCryptoEngine(), fips: true });
    try {
      expect(() => rc4Fails()).toThrow(/not allowed in FIPS mode/);
    } finally {
      setCryptoEngine(null);
    }
  }, 60000);
});
const rc4Fails = (): void => {
  rc4(new Uint8Array(16), new Uint8Array(16));
};

describe('exporting to Word 97-2003', () => {
  const md = '# Results\n\nThe words before it, with **bold** in them and caf\u00e9.\n\n| Region | Total |\n|---|---|\n| North | 27 |\n| South | 17 |\n\nThe words after it.\n';

  it('writes a compound file with the text, tables and pictures, which reads back', async () => {
    const pdf = (await run('create.fromFile', { file: new TextEncoder().encode(md), fileName: 'a.md' })).bytes!;
    const out = (await run('export.doc', {}, pdf)).files![0];
    expect(out.name).toMatch(/\.doc$/);
    expect(out.mime).toBe('application/msword');
    const parts = readCompoundFile(out.data);
    expect([...parts.keys()].sort()).toEqual(['1Table', 'WordDocument']);
    const word = parts.get('WordDocument')!;
    expect(new DataView(word.buffer, word.byteOffset).getUint16(0, true)).toBe(0xa5ec);
    const back = (await run('create.fromFile', { file: out.data, fileName: 'a.doc' })).bytes!;
    const text = textOf(back);
    for (const part of ['Results', 'The words before it', 'caf\u00e9', 'Region', 'North', '27', 'The words after it.']) expect(text).toContain(part);
    // A picture goes along too, and a long document runs over many formatting pages and through the larger sectors.
    const pictured = PdfDocument.create();
    pagesOf(pictured).addPage();
    stampImage(pictured, 0, { image: png, width: 100, anchor: 'bottom-left', offsetX: 72, offsetY: 72 });
    const withPicture = readCompoundFile((await run('export.doc', {}, saveDocument(pictured))).files![0].data);
    expect(withPicture.get('Data')!.length).toBeGreaterThan(100);
    const long = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} with **bold ${i}** in it.`).join('\n\n');
    const longPdf = (await run('create.fromFile', { file: new TextEncoder().encode(long), fileName: 'b.md' })).bytes!;
    const longOut = (await run('export.doc', {}, longPdf)).files![0];
    const longText = (await run('create.fromFile', { file: longOut.data, fileName: 'b.doc' })).bytes!;
    const pages = pagesOf(load(longText)).count;
    const all = Array.from({ length: pages }, (_, i) => textOf(longText, i)).join(' ');
    expect(all).toContain('Paragraph 399 with bold 399');
  }, 60000);

  it('writes big files with the table of sectors running on past the header', () => {
    const big = new Uint8Array(9 * 1048576).map((_, i) => i & 255);
    const file = writeCompoundFile([['Big', big], ['Small', new Uint8Array(100).fill(7)]], new Uint8Array(16));
    const back = readCompoundFile(file);
    expect(back.get('Big')!.length).toBe(big.length);
    expect(back.get('Big')!.subarray(5000000, 5000010)).toEqual(big.subarray(5000000, 5000010));
    expect(back.get('Small')!.every((v) => v === 7)).toBe(true);
  });
});

describe('print production and dynamic forms, through their commands', () => {
  const inked = (): Uint8Array => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    const gold = [N('Separation'), N('Gold'), N('DeviceCMYK'), new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [0, 0.2, 0.9, 0] })];
    page.dict.set('Resources', new PdfDict({ ColorSpace: new PdfDict({ Gold: gold }) }));
    tree.setContentBytes(page.dict, new TextEncoder().encode('1 0 0 0 k 20 20 100 100 re f /Gold cs 1 sc 80 80 100 100 re f'));
    return saveDocument(d);
  };

  it('shows plates, overprinting, what is at a point, and traps colors', async () => {
    const plates = (await run('production.plates', { page: 1, dpi: 36 }, inked())).report as { inks: Array<{ name: string; coverage: number }> };
    const inks = plates.inks.map((i) => i.name);
    expect(inks).toEqual(expect.arrayContaining(['Cyan', 'Gold']));
    expect(plates.inks.find((i) => i.name === 'Cyan')!.coverage).toBeGreaterThan(0);
    const preview = await run('production.overprintPreview', { page: 1, dpi: 36, inks: ['Gold'] }, inked());
    expect(preview.files?.[0]?.name ?? preview.report).toBeDefined();
    const seen = (await run('production.inspect', { page: 1, x: 100, y: 100 }, inked())).report as Array<{ kind: string; fill?: { inks: Record<string, number> } }>;
    expect(seen).toHaveLength(2);
    expect(seen[0].fill!.inks.Gold).toBe(100);
    const trapped = await run('production.trap', { defaultWidth: 1 }, inked());
    expect((trapped.report as { traps: number }).traps).toBeGreaterThan(0);
    expect(load(trapped.bytes).dictOf(load(trapped.bytes).trailer.get('Info'))?.has('Trapped')).toBe(true);
  });

  it('runs what a dynamic form does, and lists its fields', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    const template = '<template xmlns="http://www.xfa.org/schema/xfa-template/3.0/"><subform name="form1"><field name="a"><value><integer>2</integer></value></field><field name="b"><value><integer>3</integer></value></field><field name="total"><value><integer/></value><calculate><script contentType="application/x-formcalc">a + b</script></calculate></field></subform></template>';
    const data = '<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form1/></xfa:data></xfa:datasets>';
    d.catalog.set('AcroForm', new PdfDict({ Fields: [], XFA: [Str('template'), d.alloc(newStream(new TextEncoder().encode(template))), Str('datasets'), d.alloc(newStream(new TextEncoder().encode(data)))] }));
    const bytes = saveDocument(d);
    const ran = await run('forms.xfaRun', { values: { a: 7 } }, bytes);
    const fields = (await run('forms.xfaFields', {}, ran.bytes)).report as Record<string, unknown>;
    expect(Object.entries(fields).find(([k]) => k.endsWith('total'))![1]).toBe(10);
    await expect(run('forms.xfaFields', {}, BYTES)).rejects.toThrow(/no XFA design/);
  });
});

describe('where there is no Node', () => {
  it('still writes JPEG, as the desktop app has to', () => {
    const g = globalThis as { Buffer?: unknown };
    const saved = g.Buffer;
    delete g.Buffer;
    let out: Uint8Array;
    try {
      out = encodeJpeg(new Uint8Array(16 * 16 * 4).fill(200), 16, 16, 70);
      // And nothing that looks like Node is left behind.
      expect(g.Buffer).toBeUndefined();
    } finally {
      g.Buffer = saved;
    }
    expect([...out.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  });
});

// ------------------------------------------------------------------ printing to a printer and trust from elsewhere

describe('printing straight to a printer', () => {
  // A stand-in printer that keeps what it is sent, as a driver would take it, and says what it can do.
  const sent: Array<{ data: Uint8Array; job: Record<string, unknown> }> = [];
  const opened: string[] = [];
  const standIn = (format: 'xps' | 'pdf'): NonNullable<HostCapabilities['printing']> => ({
    format,
    printers: async () => [{ name: 'Office Laser', isDefault: true, driver: 'Laser Class Driver', xpsDriver: true }, { name: 'Label Printer', isDefault: false }],
    capabilities: async (printer: string) => ({
      printer,
      features: [{ name: 'psk:JobInputBin', label: 'Paper source', standard: true, options: [{ name: 'psk:AutoSelect', label: 'Automatic' }, { name: 'psk:Manual', label: 'Manual feed' }], current: 'psk:AutoSelect' }],
      papers: [{ option: 'psk:NorthAmericaLetter', label: 'Letter', width: 612, height: 792 }, { option: 'psk:NorthAmericaLegal', label: 'Legal', width: 612, height: 1008 }],
      duplex: true,
      color: false,
      maxCopies: 99,
      imageable: [12, 12, 600, 780],
    }),
    print: async (data: Uint8Array, job: Record<string, unknown>) => {
      sent.push({ data, job });
      return { ok: true, status: 'Sent', jobId: sent.length };
    },
    preferences: async (printer: string) => {
      opened.push(printer);
    },
  });
  const fpages = (xps: Uint8Array): string[] => {
    const parts = unzipSync(xps);
    return Object.keys(parts).filter((k) => k.endsWith('.fpage')).sort().map((k) => strFromU8(parts[k]));
  };

  it('lists printers, reads what one can do, and opens its own settings', async () => {
    const h = { ...host, printing: standIn('xps') };
    expect((await run('print.printers', {}, undefined, { host: h })).report).toEqual([{ name: 'Office Laser', isDefault: true, driver: 'Laser Class Driver', xpsDriver: true }, { name: 'Label Printer', isDefault: false }]);
    const caps = (await run('print.capabilities', { printer: 'Office Laser' }, undefined, { host: h })).report as { papers: Array<{ label: string }>; duplex: boolean };
    expect(caps.papers.map((p) => p.label)).toEqual(['Letter', 'Legal']);
    expect(caps.duplex).toBe(true);
    expect((await run('print.printerSettings', { printer: 'Office Laser' }, undefined, { host: h })).message).toBe('Done');
    expect(opened).toEqual(['Office Laser']);
    await expect(run('print.printerSettings', { printer: 'Office Laser' }, undefined, { host: { ...host, printing: { ...standIn('xps'), preferences: undefined } } })).rejects.toThrow(UsageError);
    // Without a way to print here, the commands say so rather than pretend.
    await expect(run('print.printers', {}, undefined, { host: { ...host, printing: undefined } })).rejects.toThrow();
  });

  it('sends XPS with real text and fonts, in the range, copies, sides and settings asked', async () => {
    sent.length = 0;
    const h = { ...host, printing: standIn('xps') };
    const out = await run('print.document', { printer: 'Office Laser', pages: '2-3', copies: 2, collate: true, duplex: 'long', features: { 'psk:JobInputBin': 'psk:Manual' }, jobName: 'Filing copy' }, BYTES, { host: h });
    expect(out.message).toBe('Sent 2 sheets to Office Laser');
    expect(sent).toHaveLength(1);
    expect(sent[0].job).toMatchObject({ printer: 'Office Laser', jobName: 'Filing copy', copies: 2, collate: true, duplex: 'long', features: { 'psk:JobInputBin': 'psk:Manual' }, paper: { width: 612, height: 792 } });
    const pages = fpages(sent[0].data);
    expect(pages).toHaveLength(2);
    // Text goes as text, in the fonts it was set in, not as outlines.
    expect(pages[0]).toMatch(/<Glyphs [^>]*UnicodeString="Chapter 2 Overview"/);
    expect(pages[1]).toMatch(/UnicodeString="Chapter 3 Overview"/);
    expect(Object.keys(unzipSync(sent[0].data)).some((k) => /\.(odttf|ttf)$/i.test(k))).toBe(true);
    // A booklet asks for both sides, flipped on the short edge, unless told otherwise.
    const booklet = await run('print.document', { printer: 'Office Laser', layout: 'booklet' }, BYTES, { host: h });
    expect((booklet.report as { duplex: string; sheets: number }).duplex).toBe('short');
    expect((booklet.report as { sheets: number }).sheets).toBe(2);
    expect(sent[1].job.duplex).toBe('short');
    // A printer that takes PDF is sent PDF.
    await run('print.document', { printer: 'Office Laser', subset: 'odd', gray: true }, BYTES, { host: { ...host, printing: standIn('pdf') } });
    expect(strFromU8(sent[2].data.subarray(0, 5))).toBe('%PDF-');
    expect(sent[2].job.color).toBe('gray');
    expect(pagesOf(load(sent[2].data)).count).toBe(2);
    // A job the printer refuses is reported as refused.
    const refusing = { ...standIn('xps'), print: async () => ({ ok: false, status: 'The printer is offline' }) };
    await expect(run('print.document', { printer: 'Office Laser' }, BYTES, { host: { ...host, printing: refusing } })).rejects.toThrow(/offline/);
  });

  it('lays sheets out as they would print, and writes XPS on its own', async () => {
    const two = await run('print.sheets', { layout: 'multiple', columns: 2, rows: 1 }, BYTES);
    expect((two.report as { sheets: number }).sheets).toBe(2);
    expect(pagesOf(load(two.bytes)).count).toBe(2);
    expect(textOf(two.bytes!, 0)).toMatch(/Chapter 1 Overview[\s\S]*Chapter 2 Overview/);
    const backwards = await run('print.sheets', { reverse: true, subset: 'even' }, BYTES);
    expect(textOf(backwards.bytes!, 0)).toContain('Chapter 4 Overview');
    await expect(run('print.sheets', { pages: '9-12' }, BYTES)).rejects.toThrow(/Choose pages from 1 to 4/);
    await expect(run('print.sheets', { pages: '1', subset: 'even' }, BYTES)).rejects.toThrow(/no pages/);
    const xps = await run('export.xps', {}, BYTES);
    expect(xps.files![0].name).toBe('sample.xps');
    expect(fpages(xps.files![0].data)).toHaveLength(4);
    expect((xps.report as { pages: number }).pages).toBe(4);
  });

  it("keeps to what the document's owner allows", async () => {
    const none = await run('protect.encrypt', { ownerPassword: 'own', print: 'none' });
    await expect(run('print.sheets', {}, none.bytes)).rejects.toThrow(/does not allow it to be printed/);
    await expect(run('print.document', { printer: 'Office Laser' }, none.bytes, { host: { ...host, printing: standIn('xps') } })).rejects.toThrow(/does not allow/);
    // Low quality only: each sheet goes as a picture at 150 dpi.
    const low = await run('protect.encrypt', { ownerPassword: 'own', print: 'low' });
    const pictures = await run('print.sheets', {}, low.bytes);
    expect((pictures.report as { notes: string[] }).notes.join(' ')).toContain('low quality');
    expect(textOf(pictures.bytes!, 0)).toBe('');
  }, 60000);
});

describe('trust from elsewhere', () => {
  const homes = mkdtempSync(join(tmpdir(), 'folio-trust-elsewhere-'));
  const saved = process.env.FOLIO_TRUST_LISTS;
  beforeAll(() => {
    process.env.FOLIO_TRUST_LISTS = homes;
  });
  afterAll(() => {
    process.env.FOLIO_TRUST_LISTS = saved ?? '';
    rmSync(homes, { recursive: true, force: true });
  });
  const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');

  it("trusts what the computer trusts when asked, and says that is why", async () => {
    const root = await generateIdentity({ name: { commonName: 'A root this computer trusts' }, isCA: true, algorithm: 'ECDSA-P256' });
    const person = await generateIdentity({ name: { commonName: 'A team lead' }, algorithm: 'ECDSA-P256', usage: 'signing', issuer: { cert: parseCertificate(root.certificate), privateKeyPkcs8: root.privateKeyPkcs8, algorithm: 'ECDSA-P256' } });
    const pfx = writePkcs12({ privateKeyPkcs8: person.privateKeyPkcs8, certificate: person.certificate, friendlyName: 'S' }, 'pw');
    const signedDoc = (await run('sign.sign', { identity: pfx, password: 'pw' }, BYTES)).bytes!;
    const computer = { ...host, systemTrustAnchors: async () => [root.certificate] };
    type View = { verdict: string; identity: string; identityDetail: string; trustedThrough?: { certificate: string; source: string } };
    const verify = async (params: Record<string, unknown>, h: HostCapabilities = computer): Promise<View> => ((await run('sign.verify', params, signedDoc, { host: h })).report as View[])[0];
    // Not unless asked: trusting a whole store is a choice.
    expect((await verify({})).verdict).toBe('valid-unknown-identity');
    const trusted = await verify({ systemTrust: true });
    expect(trusted).toMatchObject({ verdict: 'valid', identity: 'trusted', trustedThrough: { source: "this computer's trusted root certificates" } });
    expect(trusted.trustedThrough!.certificate).toContain('A root this computer trusts');
    expect(trusted.identityDetail).toContain("from this computer's trusted root certificates");
    // Given by her, the same root says so instead.
    expect((await verify({ trust: [root.certificate], systemTrust: true })).trustedThrough!.source).toBe('your trusted certificates');
    // A host that keeps no store has nothing to add.
    expect((await verify({ systemTrust: true }, { ...host, systemTrustAnchors: undefined })).verdict).toBe('valid-unknown-identity');
    // A root the computer does not trust does not help.
    const other = await generateIdentity({ name: { commonName: 'Some other root' }, isCA: true, algorithm: 'ECDSA-P256' });
    expect((await verify({ systemTrust: true }, { ...host, systemTrustAnchors: async () => [other.certificate] })).verdict).toBe('valid-unknown-identity');
  }, 60000);

  it("brings in identities from Acrobat's files and certificate files, leaving out Adobe's and the EU's lists", async () => {
    const make = (cn: string, ca = false) => generateIdentity({ name: { commonName: cn }, isCA: ca, algorithm: 'ECDSA-P256' });
    const [university, agency, partner, adobeListed, inStream] = await Promise.all([make('Example University', true), make('Example Agency'), make('A partner firm'), make('Listed by Adobe', true), make('Kept in a stream')]);
    const { seq, set, ctx: tagged, oid, integer } = derKit;
    // A .p7c bundle holds certificates only.
    const p7c = seq(oid('1.2.840.113549.1.7.2'), tagged(0, seq(integer(1), set(), seq(oid('1.2.840.113549.1.7.1')), tagged(0, university.certificate, agency.certificate), set())));
    const pem = new TextEncoder().encode(certificatesToPem([partner.certificate, university.certificate]));
    // An FDF and an address book in PDF syntax, as Acrobat writes them: a hex string, a compressed stream, and an entry
    // that says it came from Adobe's list.
    const fdf = new TextEncoder().encode(`%FDF-1.2\n1 0 obj\n<< /FDF << /Contact << /Name (Example Agency) /Cert <${hexOf(agency.certificate)}> >> >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const packed = zlibSync(inStream.certificate);
    const head = `%PDF-1.4\n1 0 obj\n<< /Name (Kept in a stream) /Cert 2 0 R >>\nendobj\n2 0 obj\n<< /Length ${packed.length} /Filter /FlateDecode >>\nstream\n`;
    const tail = `\nendstream\nendobj\n3 0 obj\n<< /Name (Listed by Adobe) /Source (Adobe Approved Trust List) /Cert <${hexOf(adobeListed.certificate)}> >>\nendobj\n%%EOF\n`;
    const book = new Uint8Array([...new TextEncoder().encode(head), ...packed, ...new TextEncoder().encode(tail)]);
    expect((await harvestIdentities(p7c)).format).toBe('PKCS#7');
    expect((await harvestIdentities(fdf)).format).toBe('FDF');
    const fromBook = await harvestIdentities(book, 'addressbook.acrodata');
    expect(fromBook.identities.map((i) => i.subject)).toEqual(['CN=Kept in a stream']);
    expect(fromBook.skipped).toEqual([{ subject: 'Listed by Adobe', reason: expect.stringContaining("Adobe's Approved Trust List") }]);
    const out = await run('trust.importIdentities', { files: [p7c, pem, fdf, book, university.certificate], names: ['university.p7c', 'partner.pem', 'agency.fdf', 'addressbook.acrodata', 'university.cer'] });
    const report = out.report as { identities: Array<{ subject: string; file: string; ca: boolean; selfSigned: boolean; expired: boolean }>; skipped: Array<{ subject: string; file: string }> };
    // Each identity once, from the first file it was in.
    expect(report.identities.map((i) => [i.subject, i.file])).toEqual([['CN=Example University', 'university.p7c'], ['CN=Example Agency', 'university.p7c'], ['CN=A partner firm', 'partner.pem'], ['CN=Kept in a stream', 'addressbook.acrodata']]);
    expect(report.identities[0]).toMatchObject({ ca: true, selfSigned: true, expired: false });
    expect(report.skipped).toEqual([{ file: 'addressbook.acrodata', subject: 'Listed by Adobe', reason: expect.any(String) }]);
    expect(out.message).toBe("Found 4 identities, and left out 1 from Adobe's or the EU's lists");
    // What comes out is a PEM bundle the command line takes with --trust, holding just those four.
    const bundle = fileText(out);
    expect(out.files![0].name).toBe('trusted-identities.pem');
    expect(bundle.match(/BEGIN CERTIFICATE/g)).toHaveLength(4);
    expect((await harvestIdentities(new TextEncoder().encode(bundle))).identities.map((i) => i.sha256).sort()).toEqual([university, agency, partner, inStream].map((c) => createHash('sha256').update(c.certificate).digest('hex')).sort());
    // A file with none in it says so.
    expect((await run('trust.importIdentities', { files: [new TextEncoder().encode('nothing here')], names: ['x.fdf'] })).message).toBe('Found 0 identities');
    // Or straight from where Acrobat keeps them, where the host can look.
    const acrobat = { ...host, acrobatTrustFiles: async () => [{ name: 'DC/addressbook.acrodata', data: book }] };
    const looked = await run('trust.importIdentities', { fromAcrobat: true }, undefined, { host: acrobat });
    expect((looked.report as { identities: Array<{ subject: string; file: string }> }).identities).toEqual([expect.objectContaining({ subject: 'CN=Kept in a stream', file: 'DC/addressbook.acrodata' })]);
    await expect(run('trust.importIdentities', { fromAcrobat: true }, undefined, { host: { ...host, acrobatTrustFiles: async () => [] } })).rejects.toThrow(/No files of Acrobat/);
    await expect(run('trust.importIdentities', { fromAcrobat: true }, undefined, { host: { ...host, acrobatTrustFiles: undefined } })).rejects.toThrow(UsageError);
    await expect(run('trust.importIdentities', {})).rejects.toThrow(/Give the files/);
    // The bundle it writes is what Validate signatures takes as trusted certificates.
    const signer = await generateIdentity({ name: { commonName: 'Signs for the agency' }, algorithm: 'ECDSA-P256', usage: 'signing', issuer: { cert: parseCertificate(university.certificate), privateKeyPkcs8: university.privateKeyPkcs8, algorithm: 'ECDSA-P256' } });
    const signedByAgency = (await run('sign.sign', { identity: writePkcs12({ privateKeyPkcs8: signer.privateKeyPkcs8, certificate: signer.certificate, friendlyName: 'S' }, 'pw'), password: 'pw' }, BYTES)).bytes!;
    const withBundle = ((await run('sign.verify', { trust: [out.files![0].data] }, signedByAgency)).report as Array<{ verdict: string; trustedThrough: { certificate: string } }>)[0];
    expect(withBundle.verdict).toBe('valid');
    expect(withBundle.trustedThrough.certificate).toBe('CN=Example University');
  }, 60000);

  it('checks trusted lists signed with RSA-PSS, and holds the salt to what the method says', async () => {
    const rsa = await generateIdentity({ name: { commonName: 'A list operator using PSS' }, algorithm: 'RSA-2048' });
    const key = await crypto.subtle.importKey('pkcs8', rsa.privateKeyPkcs8 as BufferSource, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
    const pss = (salt: number) => async (d: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: salt }, key, d as BufferSource));
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#"><SchemeInformation><TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/EUgeneric</TSLType><SchemeTerritory>DE</SchemeTerritory></SchemeInformation></TrustServiceStatusList>';
    const signed = await signXmlDocument(xml, pss(32), rsa.certificate, 'sha256-rsa-MGF1');
    expect(signed).toContain('http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1');
    expect(await checkXmlSignature(signed, [rsa.certificate])).toMatchObject({ signed: true, intact: true, signerExpected: true, problems: [] });
    expect((await checkXmlSignature(signed.replace('>DE<', '>FR<'))).intact).toBe(false);
    expect((await checkXmlSignature(await signXmlDocument(xml, pss(20), rsa.certificate, 'sha256-rsa-MGF1'))).intact).toBe(false);
  }, 60000);

  it("takes the EU's list of lists only from a signer the Official Journal names", async () => {
    expect(EU_LOTL_SIGNERS.publication).toBe('OJ C, C/2026/1944, 15.4.2026');
    expect(EU_LOTL_SIGNERS.sha256).toHaveLength(6);
    for (const d of EU_LOTL_SIGNERS.sha256) expect(d).toMatch(/^[0-9a-f]{64}$/);
    const stranger = await generateIdentity({ name: { commonName: 'Not the Commission' }, algorithm: 'ECDSA-P256' });
    const lotl = '<?xml version="1.0" encoding="UTF-8"?>\n<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#"><SchemeInformation><TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/EUlistofthelists</TSLType><SchemeTerritory>EU</SchemeTerritory><NextUpdate><dateTime>2099-01-01T00:00:00Z</dateTime></NextUpdate></SchemeInformation></TrustServiceStatusList>';
    const fake = await signXmlDocument(lotl, (d) => signRaw(stranger.privateKeyPkcs8, 'ECDSA-P256', d), stranger.certificate, 'ecdsa-sha256');
    const { summary } = await summarizeTrustList(fake);
    expect(summary.signature).toMatchObject({ intact: true, signerExpected: false });
    expect(summary.signature.publishedIn).toBeUndefined();
    await expect(run('trust.importList', { file: new TextEncoder().encode(fake) })).rejects.toThrow(/fingerprint/);
  });

  const euLists = process.env.FOLIO_EU_LISTS;
  const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
  it.skipIf(!euLists || !existsSync(join(euLists ?? '', 'eu-lotl.xml')))("takes the real EU lists, and an outside checker finds the same ones sound", async () => {
    const lotl = readFileSync(join(euLists!, 'eu-lotl.xml'), 'utf8');
    const { summary, list } = await summarizeTrustList(lotl);
    expect(summary.signature).toMatchObject({ intact: true, signerExpected: true, publishedIn: EU_LOTL_SIGNERS.publication });
    // Each country's list, from where it was fetched before, served as if from where the list of lists says it is.
    const where = new Map<string, string>();
    const count = new Map<string, number>();
    for (const p of list.pointers) {
      if (!p.territory || p.territory === 'EU' || (p.mimeType && !/xml/i.test(p.mimeType))) continue;
      const n = count.get(p.territory) ?? 0;
      count.set(p.territory, n + 1);
      const file = join(euLists!, `${p.territory}-${n}`, 'list.xml');
      if (existsSync(file)) where.set(p.location, file);
    }
    const local = { ...host, fetch: async (url: string) => {
      const file = where.get(url);
      if (!file) throw new Error('not fetched before');
      return new Uint8Array(readFileSync(file));
    } };
    const followed = (await run('trust.importList', { file: new TextEncoder().encode(lotl), follow: true }, undefined, { host: local })).report as { kept: Array<{ territory: string; certificates: number }>; skipped: Array<{ territory: string; reason: string }> };
    const kept = followed.kept.map((k) => k.territory).sort();
    expect(kept.length).toBeGreaterThan(20);
    // A list can vouch for no one now: Liechtenstein's qualified CAs have all been withdrawn, for one.
    expect(followed.kept.reduce((n, k) => n + k.certificates, 0)).toBeGreaterThan(1000);
    const pydeps = process.env.FOLIO_PYDEPS;
    if (pydeps) {
      // lxml and cryptography, knowing nothing of Folio, check the same files.
      const r = spawnSync('python', ['-I', join(ROOT, 'tools', 'eu_lists_check.py'), pydeps, join(euLists!, 'eu-lotl.xml'), euLists!], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 600000 });
      expect(r.status, r.stderr).toBe(0);
      const outside = JSON.parse(r.stdout) as { lotl: { intact: boolean; signerInOfficialJournal: boolean }; countries: Record<string, { intact?: boolean; signerNamedByLotl?: boolean; anchors?: number }> };
      expect(outside.lotl).toMatchObject({ intact: true, signerInOfficialJournal: true });
      const sound = Object.entries(outside.countries).filter(([, c]) => c.intact && c.signerNamedByLotl).map(([t]) => t).sort();
      expect(kept).toEqual(sound);
      // And each country's list vouches for the same certificates, counted the same way.
      expect(Object.fromEntries(followed.kept.map((k) => [k.territory, k.certificates]))).toEqual(Object.fromEntries(sound.map((t) => [t, outside.countries[t].anchors])));
    }
  }, 900000);
});

describe('signatures as received, against an outside validator', () => {
  // Signed PDFs as they arrive (DocuSign, Acrobat Sign, an agency's own), in a folder named by FOLIO_SIGNED_PDFS.
  const folder = process.env.FOLIO_SIGNED_PDFS;
  const pydeps = process.env.FOLIO_PYDEPS;
  const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
  it.skipIf(!folder || !pydeps)("trusts through this computer's roots exactly the signatures pyHanko does, with the same roots", async () => {
    const files = (readdirSync(folder!, { recursive: true }) as string[]).filter((f) => /\.pdf$/i.test(f)).map((f) => join(folder!, f));
    expect(files.length).toBeGreaterThan(0);
    const r = spawnSync('python', ['-I', join(ROOT, 'tools', 'system_trust_check.py'), pydeps!, ...files], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 600000 });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const outside = JSON.parse(r.stdout) as { files: Record<string, Array<{ field: string; intact?: boolean; trusted?: boolean; root?: string | null; error?: string }>> };
    let compared = 0;
    for (const file of files) {
      const ours = (await run('sign.verify', { systemTrust: true }, new Uint8Array(readFileSync(file)), { fileName: basename(file) })).report as Array<{ field: string; integrityOk: boolean; identity: string; trustedThrough?: { certificate: string } }>;
      const theirs = outside.files[basename(file)];
      expect(theirs.filter((s) => s.error), basename(file)).toEqual([]);
      for (const s of theirs) {
        const mine = ours.find((o) => o.field === s.field)!;
        expect(mine, `${basename(file)} ${s.field}`).toBeTruthy();
        expect(mine.integrityOk, `${basename(file)} ${s.field}`).toBe(s.intact);
        expect(mine.identity === 'trusted', `${basename(file)} ${s.field}`).toBe(s.trusted);
        // The same root, by its common name.
        if (s.trusted) expect(mine.trustedThrough!.certificate).toContain(/Common Name: ([^,]+)/.exec(s.root ?? '')![1]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(0);
  }, 900000);
});

describe("this computer's own trust", () => {
  it('reads the root store the operating system keeps, each a whole certificate, none twice', async () => {
    const roots = systemRootCertificates();
    expect(roots.length).toBeGreaterThan(0);
    for (const r of roots.slice(0, 50)) expect(parseCertificate(r).subjectDN).toBeTruthy();
    expect(new Set(roots.map((r) => Buffer.from(r).toString('base64'))).size).toBe(roots.length);
    // Roots only, each issued by itself, none with a key small enough to forge, though the system also stores those.
    const { X509Certificate: NodeCertificate } = await import('node:crypto');
    for (const r of roots) {
      const c = new NodeCertificate(r);
      expect(c.checkIssued(c), c.subject).toBe(true);
      if (c.publicKey.asymmetricKeyType === 'rsa') expect(c.publicKey.asymmetricKeyDetails!.modulusLength, c.subject).toBeGreaterThanOrEqual(2048);
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')("finds Acrobat's own files of trusted identities, and reads nothing else", () => {
    const home = mkdtempSync(join(tmpdir(), 'folio-acrobat-'));
    const base = process.platform === 'win32' ? join(home, 'Adobe', 'Acrobat') : join(home, 'Library', 'Application Support', 'Adobe', 'Acrobat');
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), text);
    };
    put('DC/Security/addressbook.acrodata', '%PDF-1.4 book');
    put('DC/Security/notes.txt', 'not this');
    put('DC/Security/CertExchangeStaff.fdf', '%FDF-1.2 exported');
    put('DC/Other/elsewhere.fdf', '%FDF-1.2 not this either');
    put('2020/Security/settings.acrobatsecuritysettings', '<xml/>');
    const key = process.platform === 'win32' ? 'APPDATA' : 'HOME';
    const before = process.env[key];
    process.env[key] = home;
    try {
      const found = acrobatTrustFiles();
      expect(found.map((f) => f.name.replace(/\\/g, '/')).sort()).toEqual(['2020/settings.acrobatsecuritysettings', 'DC/CertExchangeStaff.fdf', 'DC/addressbook.acrodata']);
      expect(strFromU8(found.find((f) => f.name.endsWith('acrodata'))!.data)).toBe('%PDF-1.4 book');
    } finally {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ Word page by page, and WordPerfect

/** A PDF laid out as forms are: labels across a line with a wide gap, many rules and boxes, and a landscape page. */
function formLikePdf(): Uint8Array {
  const d = PdfDocument.create();
  const t = pagesOf(d);
  t.addPage([612, 792]);
  t.addPage([792, 612]);
  stampText(d, 0, { text: 'Contact name', fontSize: 9, anchor: 'top-left', offsetX: 72, offsetY: 100 });
  stampText(d, 0, { text: 'Order number', fontSize: 9, anchor: 'top-left', offsetX: 400, offsetY: 100 });
  stampText(d, 0, { text: 'Please attach one receipt for every item in the table below.', fontSize: 10, anchor: 'top-left', offsetX: 72, offsetY: 140 });
  const rules: string[] = ['0.5 w'];
  for (let i = 0; i < 24; i++) rules.push(`72 ${700 - i * 20} m 540 ${700 - i * 20} l S`, `${72 + (i % 6) * 78} 230 70 12 re S`);
  t.addContent(t.page(0).dict, new TextEncoder().encode(rules.join('\n') + '\n'));
  stampText(d, 1, { text: 'Attachment A, set out across a page turned on its side.', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 80 });
  return saveDocument(d);
}

const docxPart = (o: RunOutput, part = 'word/document.xml'): string => strFromU8(unzipSync(o.files![0].data)[part]);

describe('exporting to Word page by page', () => {
  it('keeps a form-like page as laid out: its size, text where it stood, a tab where the gap was, and its rules as shapes', async () => {
    const out = await run('export.docx', {}, formLikePdf());
    const report = out.report as { layout: string; why: string[]; pages: number; textBoxes: number; shapes: number };
    expect(report.layout).toBe('page');
    expect(report.why).toContain('it is drawn with many lines and boxes');
    expect(out.message).toMatch(/^Kept each page as laid out, since /);
    const xml = docxPart(out);
    // A section for each page, at its own size, the second turned.
    expect(xml.match(/<w:pgSz w:w="12240" w:h="15840"\/>/g)).toHaveLength(1);
    expect(xml).toContain('<w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>');
    // The second label starts where it did, 400 points in: by a tab stop on the first label's line, or in a box of its own.
    const anchors = xml.split('<wp:anchor').slice(1);
    const holding = anchors.find((a) => a.includes('Order number'))!;
    const boxX = Number(/<wp:positionH relativeFrom="page"><wp:posOffset>(\d+)</.exec(holding)![1]) / 12700;
    const tab = /<w:tab w:val="left" w:pos="(\d+)"\/>(?:(?!<\/w:p>).)*Order number/.exec(holding);
    expect(Math.abs(boxX + (tab ? Number(tab[1]) / 20 : 0) - 400)).toBeLessThan(1);
    // Text in boxes fixed to the page, and the rules as shapes behind it.
    expect(xml).toContain('<wps:txbx><w:txbxContent>');
    expect(xml).toMatch(/behindDoc="1"[^>]*>(?:(?!<\/wp:anchor>).)*<a:custGeom>/);
    expect(report.shapes).toBeGreaterThan(0);
    // Laid out by the rules of Word 2013 and later, which Folio measured.
    expect(docxPart(out, 'word/settings.xml')).toContain('w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"');
    // Flowing text when asked, or when nothing needs the layout kept.
    const flow = await run('export.docx', { layout: 'flow' }, formLikePdf());
    expect((flow.report as { layout: string }).layout).toBe('flow');
    expect(docxPart(flow)).not.toContain('wps:txbx');
    const letter = (await run('create.fromFile', { file: new TextEncoder().encode('A plain letter.\n\nIts second paragraph, in plain words.\n'), fileName: 'letter.txt' }, new Uint8Array(0))).bytes!;
    expect(((await run('export.docx', {}, letter)).report as { layout: string }).layout).toBe('flow');
    // The shared sample has form fields, which only a page kept as laid out can hold in place.
    expect(((await run('export.docx', {})).report as { why: string[] }).why).toContain('it has form fields');
  });

  it('names fonts as Word knows them', async () => {
    const { wordFontName } = await import('@folio/core');
    const font = (baseFont: string, o: { bold?: boolean; serif?: boolean } = {}) => ({ displayName: baseFont, isBold: !!o.bold, isItalic: false, isSerif: !!o.serif, isFixedPitch: false, isType3: false }) as never;
    expect(wordFontName(font('TimesNewRomanPSMT'))).toBe('Times New Roman');
    expect(wordFontName(font('Arial-BoldMT'))).toBe('Arial');
    expect(wordFontName(font('TwCenMT-Regular'))).toBe('Tw Cen MT');
    expect(wordFontName(font('GillSansMT'))).toBe('Gill Sans MT');
    expect(wordFontName(font('SegoeUI-Semibold'))).toBe('Segoe UI Semibold');
    expect(wordFontName(font('Calibri-Light'))).toBe('Calibri Light');
    expect(wordFontName(font('Helvetica-Bold'))).toBe('Arial');
    expect(wordFontName(font('LiberationSerif-Bold'))).toBe('Times New Roman');
    expect(wordFontName(font('Carlito'))).toBe('Calibri');
    expect(wordFontName(font('Wingdings2'))).toBe('Wingdings 2');
    expect(wordFontName(font('T1_0', { serif: true }))).toBe('Times New Roman');
  });
});

describe("holding to what a document's owner allows when exporting", () => {
  it('refuses to copy the content out of a document whose owner forbids copying, unless opened as its owner', async () => {
    const locked = (await run('protect.encrypt', { ownerPassword: 'own', copy: false, print: 'high' })).bytes!;
    for (const id of ['export.docx', 'export.wpd', 'export.rtf', 'export.text', 'export.html', 'export.images']) await expect(run(id, {}, locked), id).rejects.toThrow(/does not allow its content to be copied out/);
    expect((await run('export.docx', {}, locked, { password: 'own' })).files![0].name).toBe('sample.docx');
    // Printing is still allowed, and PostScript, being for printing, goes where printing may.
    expect((await run('export.ps', { pages: '1' }, locked)).files![0].name).toBe('sample.ps');
    const unprintable = (await run('protect.encrypt', { ownerPassword: 'own', copy: true, print: 'none' })).bytes!;
    await expect(run('export.ps', {}, unprintable)).rejects.toThrow(/PostScript is made for printing/);
    expect((await run('export.text', {}, unprintable)).files![0].name).toBe('sample.txt');
  });
});

/**
 * Reads a WordPerfect file back, strictly: the header, every index entry inside the file, and the text, where each
 * group of codes must carry its length and code at both ends, as WordPerfect and libwpd check.
 */
function readWordPerfect(bytes: Uint8Array): { packets: Array<{ type: number; size: number }>; text: string; codes: Array<[number, number]>; pageBreaks: number } {
  const u16 = (at: number) => bytes[at] | (bytes[at + 1] << 8);
  const u32 = (at: number) => (u16(at) + u16(at + 2) * 65536) >>> 0;
  expect([...bytes.subarray(0, 4)]).toEqual([0xff, 0x57, 0x50, 0x43]);
  expect([bytes[8], bytes[9], bytes[10], bytes[11]]).toEqual([1, 10, 2, 1]);
  const docAt = u32(4);
  const indexAt = u16(14);
  expect(u32(indexAt + 4)).toBe(bytes.length);
  const count = u16(indexAt + 2);
  const packets: Array<{ type: number; size: number }> = [];
  for (let i = 1; i < count; i++) {
    const at = indexAt + 14 * i;
    const size = u32(at + 6);
    const offset = u32(at + 10);
    expect(offset + size).toBeLessThanOrEqual(docAt);
    packets.push({ type: bytes[at + 1], size });
  }
  // Every character Folio's table can give, back to Unicode.
  const back = new Map<string, string>();
  for (let cp = 0xa0; cp < 0x3000; cp++) {
    const wp = wordPerfectCharacter(cp);
    if (wp) back.set(`${wp[0]}.${wp[1]}`, String.fromCodePoint(cp));
  }
  let text = '';
  let pageBreaks = 0;
  const codes: Array<[number, number]> = [];
  for (let i = docAt; i < bytes.length; ) {
    const b = bytes[i];
    if (b >= 0x21 && b <= 0x7e) {
      text += String.fromCharCode(b);
      i++;
    } else if (b === 0x80 || b === 0x81) {
      text += ' ';
      i++;
    } else if (b === 0xcc) {
      text += '\n';
      i++;
    } else if (b === 0xc7) {
      text += '\f';
      pageBreaks++;
      i++;
    } else if (b === 0xf0) {
      expect(bytes[i + 3]).toBe(0xf0);
      text += back.get(`${bytes[i + 2]}.${bytes[i + 1]}`) ?? '�';
      i += 4;
    } else if (b === 0xf2 || b === 0xf3) {
      expect(bytes[i + 2]).toBe(b);
      codes.push([b, bytes[i + 1]]);
      i += 3;
    } else if (b >= 0xd0 && b <= 0xef) {
      const size = u16(i + 2);
      expect(u16(i + size - 3), `group ${b.toString(16)} at ${i}`).toBe(size);
      expect(bytes[i + size - 1]).toBe(b);
      codes.push([b, bytes[i + 1]]);
      i += size;
    } else throw new Error(`An unknown code ${b.toString(16)} at ${i}`);
  }
  return { packets, text, codes, pageBreaks };
}

describe('exporting to WordPerfect', () => {
  it('writes a file whose every code is whole, holding the text, its pages and its fonts', async () => {
    const out = await run('export.wpd', {}, BYTES);
    expect(out.files![0].name).toBe('sample.wpd');
    const r = readWordPerfect(out.files![0].data);
    expect(r.text).toContain('Chapter 1 Overview');
    expect(r.text).toContain('Body text explains the topic in plain words.');
    expect(r.pageBreaks).toBe(3);
    // A font descriptor, the initial font, and the codes that set the page: its size, margins.
    expect(r.packets.map((p) => p.type)).toEqual(expect.arrayContaining([0x55, 0x25]));
    expect(r.codes).toEqual(expect.arrayContaining([[0xd1, 0x11], [0xd1, 0x00], [0xd2, 0x00]]));
    // Bold where the headings are bold.
    expect(r.codes).toContainEqual([0xf2, 12]);
    expect((await run('export.wpd', { pageBreaks: false }, BYTES)).files![0].data.length).toBeLessThan(out.files![0].data.length + 1);
    expect(readWordPerfect((await run('export.wpd', { pageBreaks: false }, BYTES)).files![0].data).pageBreaks).toBe(0);
  });

  it('writes tables, headers, footers, footnotes, attributes and characters beyond ASCII, and says what has no place', () => {
    const doc = {
      width: 612, height: 792, margins: [72, 72, 72, 90] as [number, number, number, number], font: { name: 'Times New Roman', size: 12 },
      header: [{ runs: [{ text: 'Example Workshop' }] }], footer: [{ runs: [{ text: 'Inventory' }], align: 'center' as const }], pageNumbers: 'bottom-center' as const,
      blocks: [
        { runs: [{ text: 'Summary', bold: true, size: 14 }], align: 'center' as const },
        { runs: [{ text: 'She brought her ' }, { text: 'originals', italic: true }, { text: ', which were returned', footnote: [{ runs: [{ text: 'Inventory item № 6409.' }] }] }, { text: ' — “the same day” — ' }, { text: 'café', underline: true, font: 'Arial' }, { text: ' 🙂' }], align: 'full' as const, firstLine: 36, after: 6, lineSpacing: 2 },
        { kind: 'table' as const, widths: [200, 100], rows: [[[{ text: 'Service' }], [{ text: 'Amount' }]], [[{ text: 'Forms' }], [{ text: '150.00' }]]], headerRows: 1 },
      ],
    };
    const w = writeWordPerfect(doc);
    expect(w.missing).toEqual(['🙂']);
    const r = readWordPerfect(w.bytes);
    expect(r.text).toContain('She brought her originals, which were returned — “the same day” — café ?');
    expect(r.text).toContain('ServiceAmountForms150.00');
    // Header and footer text, and the footnote's, are packets of WordPerfect text of their own.
    expect(r.packets.filter((p) => p.type === 0x08)).toHaveLength(3);
    for (const code of [[0xd6, 0x00], [0xd6, 0x02], [0xd7, 0x00], [0xd7, 0x01], [0xd1, 0x03], [0xd4, 0x2a], [0xd4, 0x2c], [0xd4, 0x2b], [0xd0, 0x0b], [0xd0, 0x0a], [0xd0, 0x11], [0xd3, 0x05], [0xd3, 0x0b], [0xd3, 0x01], [0xd3, 0x0a], [0xd4, 0x1a], [0xf2, 8], [0xf2, 14], [0xf3, 14]]) expect(r.codes, code.map((c) => c.toString(16)).join()).toContainEqual(code);
  });

  const soffice = process.env.FOLIO_LIBREOFFICE;
  it.skipIf(!soffice || !process.env.FOLIO_PYDEPS)("is read by LibreOffice's WordPerfect import as it was written", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-wpd-'));
    try {
      const r = await run('create.fromTemplate', { template: 'memo', title: 'Statement', fields: false }, new Uint8Array(0));
      writeFileSync(join(dir, 'statement.pdf'), r.bytes!);
      writeFileSync(join(dir, 'statement.wpd'), (await run('export.wpd', {}, r.bytes!, { fileName: 'statement.pdf' })).files![0].data);
      const doc = {
        width: 612, height: 792, margins: [72, 72, 72, 90] as [number, number, number, number], font: { name: 'Times New Roman', size: 12 },
        header: [{ runs: [{ text: 'Example Workshop' }] }], pageNumbers: 'bottom-center' as const,
        blocks: [
          { runs: [{ text: 'Summary', bold: true, size: 14 }], align: 'center' as const },
          { runs: [{ text: 'She brought her ' }, { text: 'originals', italic: true }, { text: ', which were returned', footnote: [{ runs: [{ text: 'Inventory item 6409.' }] }] }, { text: ' the ' }, { text: 'same day', underline: true }, { text: '.' }], align: 'full' as const },
          { kind: 'table' as const, widths: [200, 100], rows: [[[{ text: 'Service' }], [{ text: 'Amount' }]], [[{ text: 'Forms' }], [{ text: '150.00' }]]] },
        ],
      };
      writeFileSync(join(dir, 'made.wpd'), writeWordPerfect(doc).bytes);
      const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
      const p = spawnSync('python', ['-I', join(ROOT, 'tools', 'wpd_check.py'), soffice!, join(dir, 'check'), join(dir, 'made.wpd'), join(dir, 'statement.wpd'), '--pdf', process.env.FOLIO_PYDEPS!], { encoding: 'utf8', timeout: 600000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      expect(p.status, p.stderr).toBe(0);
      const [made, statement] = p.stdout.trim().split('\n').map((l) => JSON.parse(l)) as Array<{ header: string; footnotes: string[]; tables: Array<{ rows: number; cols: number; cells: string[][] }>; spans: Record<string, number>; aligns: Record<string, number>; pageNumbering: boolean; page: Record<string, string>; wordsShared?: number; fonts: Record<string, number> }>;
      expect(made.header).toBe('Example Workshop');
      expect(made.footnotes).toEqual(['Inventory item 6409.']);
      expect(made.tables[0]).toMatchObject({ rows: 2, cols: 2, cells: [['Service', 'Amount'], ['Forms', '150.00']] });
      expect(made.spans).toMatchObject({ bold: 1, italic: 1, underline: 1 });
      expect(made.aligns).toMatchObject({ center: 1, justify: 1 });
      expect(made.pageNumbering).toBe(true);
      expect(made.page).toMatchObject({ 'page-width': '8.5in', 'page-height': '11in', 'margin-left': '1.25in', 'margin-top': '1in' });
      expect(Object.keys(made.fonts)).toContain('Times New Roman');
      // A paper Folio made, through PDF and back out to WordPerfect, keeps its words.
      expect(statement.wordsShared).toBeGreaterThan(95);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 900000);
});

describe('hybrid forms', () => {
  it('synchronizes nested and globally bound fields in fill-only XFA forms', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    const fullName = 'Contact[0].Page1[0].Name[0]';
    const postcode = 'Contact[0].Page1[0].Address[0].Postcode[0]';
    addField(d, { name: fullName, type: 'text', pageIndex: 0, rect: { x0: 72, y0: 680, x1: 400, y1: 694 } });
    addField(d, { name: postcode, type: 'text', pageIndex: 0, rect: { x0: 72, y0: 640, x1: 400, y1: 654 } });
    const template = '<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="Contact"><field name="Name"><bind match="global"/></field></subform></template>';
    const data = '<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><Contact><Address><Postcode/></Address></Contact></xfa:data></xfa:datasets>';
    d.dictOf(d.catalog.get('AcroForm'))!.set('XFA', [Str('template'), d.alloc(newStream(strToU8(template))), Str('datasets'), d.alloc(newStream(strToU8(data)))]);
    const locked = (await run('protect.encrypt', { ownerPassword: 'own', fillForms: true, modify: false, copy: false }, saveDocument(d))).bytes!;
    const filled = load((await run('forms.fill', { values: { [fullName]: 'Alex Example', [postcode]: '96302' } }, locked)).bytes);
    expect(readXfaPacket(filled, 'datasets')).toContain('<Postcode>96302</Postcode>');
    expect(readXfaPacket(filled, 'datasets')).toContain('<Name>Alex Example</Name>');
    expect(filled.security?.permissions).toMatchObject({ modify: false, fillForms: true });
  });
});
