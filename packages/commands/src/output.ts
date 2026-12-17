import { decodeImageFile, N, ObjectImporter, PdfDict, PdfStream, setStreamData, analyzePage, isName, inspectPoint, trapDocument, addCutPage, addPlatePages, applyFlatten, clearTransparencySettings, compositePlates, documentToPostScript, FlattenTile, planFlatten, PlateRaster, PROCESS_INKS, tileFromPlates, tileFromRgb, totalAreaCoverage, extractPageText, joinWav, splitScript, readJobTicket, readJobOptions, applyJobOptions, complianceOf, aliasInks, readDocx, readPptx, readXlsx, readingOrder, flattenAnnotations, list3D, read3D, modelGeometry, summarize3d, toObj, toStl, drawModel, add3dModel, rayAt, hitModel, distance3d, packGeometry, cameraFor, turntableCamera, drawOptionsOf, type Camera3d, type Geometry3d, type View3d, listGeoViewports, measureGeo, checkInkLimit, buildJobTicket, docToPdf, xlsToPdf, pptToPdf, PdfDocument, saveDocument, pagesOf, convertToPdf, detectFormat, postScriptToPdf, imagesToPdf, encodePng, encodeTiff,
  exportDoc, exportDocx, exportDocxLayout, chooseDocxLayout, exportWordPerfect, exportXlsx, exportPptx, exportText, exportRtf, exportHtml, exportXml, exportCsv, exportXmlSpreadsheet, extractAllImages,
  optimizeDocument, OPTIMIZE_PRESETS, auditSpaceUsage, linearize,
  CUSTOM_CHECKS, CustomProfile, customProfileProblems, runCustomPreflight, readKfp, runKfpProfile, embedMissingFonts, PROFILES, runPreflight, documentInventory, preflightResultToXml, convertToPdfA, convertToPdfX, convertToPdfUA,
  autotagDocument, checkAccessibility, fixAccessibility, readStructureTree, updateStructElem, moveStructElem, deleteStructElem, listFigures,
  compareDocuments, annotateComparison, buildCompareReport, SearchIndex,
  addDistanceMeasure, addPerimeterMeasure, addAreaMeasure,
  convertColors, listInks, convertSpotsToProcess, fixHairlines, setTrapped, addPrinterMarks, analyzeTransparency, DEFAULT_TRAP_PRESET, separationPreview,
  createPortfolio, addPortfolioItem, readPortfolio, setPortfolioView, setPortfolioSort, setPortfolioColors, setPortfolioInitial, PORTFOLIO_THEMES, removePortfolioItem, readAttachment,
  runWorkflow, listWorkflowActions, BUILTIN_WORKFLOWS, importActionSequence,
  pageOcrNeed, listOcrSuspects, correctOcrWord, removeOcrTextLayer, xpsToPdf, addMedia, listMedia, MediaPlay, readMedia, setMediaPlay, markdownToPdf, combineDocuments, detectFormFields, detectedToFieldSpecs, addField,
  flattenPageToImage, OCR_LANGUAGES, OCR_LANGUAGE_SOURCE, listAnnotations, updateAnnotation, listFields, setFieldValue, buildEditModel, applyTextEdit,
  applyPrintMarkup, documentToXps, layoutSheets, printOrder, type PrintMarkup, fontsOf,
} from '@folio/core';
import { addBarcodeField, recomputeBarcodes, stampBarcode } from '@folio/core/barcode';
import { DOCUMENT_TEMPLATES, templateMarkdown } from './templates';
import { loadOptions, PAGES, ParamSpec, RasterPage, RunContext, UsageError, asBytes, baseName, custom, edit, pageIndices, read, textFile } from './registry';
import { allCommands, runCommand } from './registry';

// ------------------------------------------------------------------ create

const PAGE_SETUP = [{ name: 'pageSize', type: 'json' as const, label: 'Page size', help: 'Width and height in points, for example [612,792].' }, { name: 'margin', type: 'number' as const, label: 'Margin' }];

custom({ id: 'create.fromFile', title: 'Create PDF from file', group: 'Convert', summary: 'Converts Word, Excel and PowerPoint (old and new formats), RTF, text, Markdown, CSV, images, SVG drawings, or PostScript to PDF.', creates: true, params: [{ name: 'file', type: 'file', label: 'File', required: true }, { name: 'fileName', type: 'string', label: 'File name', required: true }, ...PAGE_SETUP] }, async (_b, p, ctx) => {
  const data = asBytes(p.file);
  const name = p.fileName as string;
  const kind = detectFormat(name, data);
  // With no browser to hand, the engine's own simpler layout does it.
  if (kind === 'html' && ctx.host.htmlToPdf) return { bytes: await ctx.host.htmlToPdf(new TextDecoder().decode(data), {}) };
  if (/\.(ps|eps)$/i.test(name) || latin(data, 2) === '%!') return distill(data, {}, ctx);
  if (kind === 'doc' || kind === 'xls' || kind === 'ppt') {
    const made = kind === 'doc' ? docToPdf(data, p as never) : kind === 'xls' ? xlsToPdf(data, p as never) : pptToPdf(data);
    const notes = [...made.notes, ...standInNotes(made.doc)];
    return { bytes: saveDocument(made.doc), message: [`Converted from ${kind}`, ...notes].join('. ').replace(/\.\./g, '.'), report: { notes, fonts: [...fontsOf(made.doc).standIns.values()] } };
  }
  if (kind === 'pptx' || kind === 'xlsx' || kind === 'docx') {
    // What a slide, a sheet or a document could not bring along is worth saying.
    const made = kind === 'pptx' ? readPptx(data) : kind === 'docx' ? readDocx(data) : readXlsx(data, xlsxSetup(p));
    const notes = [...made.notes, ...standInNotes(made.doc)];
    return { bytes: saveDocument(made.doc), message: [`Converted from ${kind}`, ...notes].join('. ').replace(/\.\./g, '.'), report: { notes, fonts: [...fontsOf(made.doc).standIns.values()] } };
  }
  return { bytes: saveDocument(convertToPdf(name, data, p as never)), message: `Converted from ${kind}` };
});

/** What stood in for fonts the document named and this machine lacks, and how close each is. */
function standInNotes(doc: PdfDocument): string[] {
  const out: string[] = [];
  for (const s of fontsOf(doc).standIns.values()) {
    if (s.kind === 'same-widths') out.push(`${s.family} is not on this machine, so ${s.usedFamily}, drawn to the same widths, stood in: lines break where they do in Office`);
    else if (s.kind === 'look-alike') out.push(`${s.family} is not on this machine: ${s.usedFamily}, which looks like it but is set to other widths, stood in, so lines may break elsewhere`);
    else out.push(`${s.family} is not on this machine, and no font here is drawn to its widths: ${s.usedFamily} stood in, so lines may break elsewhere`);
  }
  return out;
}

const xlsxSetup = (p: Record<string, unknown>): { size?: [number, number] } => (Array.isArray(p.pageSize) ? { size: p.pageSize as [number, number] } : {});

const latin = (b: Uint8Array, n: number): string => String.fromCharCode(...b.subarray(0, n));

custom({ id: 'create.fromImages', title: 'Create PDF from images', group: 'Convert', summary: 'Turns images into a PDF, one per page.', creates: true, params: [{ name: 'files', type: 'files', label: 'Images', required: true, accept: 'image/*' }, ...PAGE_SETUP, { name: 'fit', type: 'boolean', label: 'Fit the page to each image', default: true }] }, (_b, p) => ({ bytes: saveDocument(imagesToPdf((p.files as Uint8Array[]).map(asBytes), p as never)) }));

custom({ id: 'create.html', title: 'Create PDF from web page', group: 'Convert', summary: 'Renders HTML through a browser engine.', creates: true, needs: ['htmlToPdf'], params: [{ name: 'html', type: 'text', label: 'HTML', required: true }] }, async (_b, p, ctx) => ({ bytes: await ctx.host.htmlToPdf!(p.html as string, {}) }));

custom({ id: 'create.blank', title: 'Create blank PDF', group: 'Convert', summary: 'Starts a new empty document.', creates: true, params: [{ name: 'pages', type: 'number', label: 'Pages', default: 1 }, { name: 'width', type: 'number', label: 'Width', default: 612 }, { name: 'height', type: 'number', label: 'Height', default: 792 }] }, (_b, p) => {
  const doc = PdfDocument.create();
  pagesOf(doc).addBlankPages(p.pages as number, [p.width as number, p.height as number]);
  return { bytes: saveDocument(doc) };
});

custom({ id: 'create.fromTemplate', title: 'Create from template', group: 'Convert', summary: 'Make a fillable letter, invoice, meeting record, timesheet or other document.', creates: true, params: [
  { name: 'template', type: 'enum', label: 'Template', default: 'letter', choices: DOCUMENT_TEMPLATES.map((t) => ({ value: t.id, label: `${t.kind}: ${t.label}` })) },
  { name: 'title', type: 'string', label: 'Title' },
  { name: 'fields', type: 'boolean', label: 'Turn blanks into form fields', default: true },
  { name: 'forSigning', type: 'boolean', label: 'Mark who signs where, for sending out to sign', default: false, help: 'Places to sign become e-sign tags, which Send for signature can read.' },
] }, (_b, p) => {
  const template = DOCUMENT_TEMPLATES.find((t) => t.id === p.template)!;
  const bytes = saveDocument(markdownToPdf(templateMarkdown(template.id, (p.title as string | undefined) || template.label, !!p.forSigning)!));
  if (!p.fields) return { bytes };
  const doc = PdfDocument.load(bytes);
  for (const spec of detectedToFieldSpecs(detectFormFields(doc))) addField(doc, spec);
  return { bytes: saveDocument(doc) };
});

custom({ id: 'create.webPage', title: 'Create PDF from web page', group: 'Convert', summary: 'Captures a web page, and optionally the pages it links to.', creates: true, needs: ['webPageToPdf'], params: [{ name: 'url', type: 'string', label: 'Address', required: true }, { name: 'levels', type: 'number', label: 'Levels of links to follow', default: 0 }, { name: 'maxPages', type: 'number', label: 'Most pages to capture', default: 200 }, { name: 'otherSites', type: 'boolean', label: 'Follow links to other sites' }] }, async (_b, p, ctx) => {
  const parts = await ctx.host.webPageToPdf!(p.url as string, p.levels as number, { maxPages: p.maxPages as number, otherSites: !!p.otherSites });
  if (parts.length === 1) return { bytes: parts[0] };
  return { bytes: saveDocument(combineDocuments(parts.map((bytes, i) => ({ bytes, title: `Page ${i + 1}` })), { bookmarkEachFile: true })), message: `Captured ${parts.length} pages` };
});

custom({ id: 'create.screenshot', title: 'Create PDF from screenshot', group: 'Convert', summary: 'Captures the screen, a window, or an area of either into a new PDF.', creates: true, needs: ['captureScreen'], params: [
  { name: 'source', type: 'string', label: 'Screen or window', help: 'The whole screen if left out' },
  { name: 'area', type: 'json', label: 'Area', help: 'Left, top, width and height, in pixels of the capture, for example [100,50,800,600]' },
  { name: 'picture', type: 'file', label: 'A picture already captured', accept: '.png' },
] }, async (_b, p, ctx) => {
  const png = p.picture ? asBytes(p.picture) : await ctx.host.captureScreen!(p.source as string | undefined);
  return { bytes: saveDocument(imagesToPdf([p.area ? cropPicture(png, p.area as number[]) : png], { fit: true })) };
});

custom({ id: 'create.scan', title: 'Create PDF from scanner', group: 'Convert', summary: 'Scans a page through the system scanner dialog.', creates: true, needs: ['scanPage'], params: [{ name: 'pages', type: 'number', label: 'Pages to scan', default: 1 }] }, async (_b, p, ctx) => {
  const images: Uint8Array[] = [];
  for (let i = 0; i < (p.pages as number); i++) images.push(await ctx.host.scanPage!());
  return { bytes: saveDocument(imagesToPdf(images, { fit: true })), message: `Scanned ${images.length} pages` };
});

custom({ id: 'create.xps', title: 'Create PDF from XPS', group: 'Convert', summary: 'Converts an XPS document, keeping vectors, text and fonts.', creates: true, params: [{ name: 'file', type: 'file', label: 'XPS file', required: true, accept: '.xps,.oxps' }] }, (_b, p) => {
  const r = xpsToPdf(asBytes(p.file));
  return { bytes: saveDocument(r.doc), report: { pages: r.pages, warnings: r.warnings } };
});

async function distill(ps: Uint8Array, options: Record<string, unknown>, ctx: RunContext): Promise<{ bytes: Uint8Array; report?: unknown; message?: string }> {
  const fileText = options.jobOptions ? new TextDecoder('latin1').decode(asBytes(options.jobOptions)) : '';
  if (fileText) {
    try {
      readJobOptions(fileText);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }
  const preset = options.preset as string | undefined;
  if (options.engine === 'ghostscript') {
    if (!ctx.host.distill) throw new UsageError('Ghostscript is not available here. Put it on the path, or name it with FOLIO_GS, or leave the engine as it is.');
    const full = await ctx.host.distill(ps, { ...options, jobOptions: options.jobOptions ? asBytes(options.jobOptions) : undefined });
    if (!full) throw new UsageError('Ghostscript could not run this file.');
    return { bytes: preset && OPTIMIZE_PRESETS[preset] ? optimizeDocument(full, OPTIMIZE_PRESETS[preset]).bytes : full, report: { engine: 'external', warnings: [] }, message: 'Distilled' };
  }
  const r = postScriptToPdf(ps, { defaultPageSize: options.pageSize as never, settings: options.jobOptions ? asBytes(options.jobOptions) : undefined });
  let bytes = saveDocument(r.doc);
  if (preset && OPTIMIZE_PRESETS[preset]) bytes = optimizeDocument(bytes, OPTIMIZE_PRESETS[preset]).bytes;
  let warnings = r.warnings;
  // The settings in a file come first, and those a program sets while it runs have the last word, as in a Distiller.
  const own = Object.entries(r.distillerParams).map(([k, v]) => `/${k} ${typeof v === 'string' && !/^[-\d.]+$/.test(v) ? `/${v}` : v}`).join('\n');
  const settingsText = fileText + (own ? `\n${own}\n` : '');
  if (settingsText.trim()) {
    const applied = applyJobOptions(bytes, readJobOptions(settingsText), true);
    bytes = applied.bytes;
    warnings = [...warnings, ...applied.notApplied.map((x) => `Not applied from the settings: ${x}`)];
    if (applied.applied.length) warnings = [...warnings, `Applied from the settings: ${applied.applied.join(', ')}`];
  }
  // What a settings file says to hold the result to, such as those for PDF/A and PDF/X.
  const compliance: Array<Record<string, unknown>> = [];
  for (const want of complianceOf(fileText)) {
    const made = want.pdfa ? await makePdfA(bytes, { part: String(want.pdfa.part), conformance: want.pdfa.conformance }, ctx) : await makePdfX(bytes, want.pdfx!, undefined, ctx);
    bytes = made.bytes;
    compliance.push({ standard: want.pdfa ? `PDF/A-${want.pdfa.part}${want.pdfa.conformance.toLowerCase()}` : want.pdfx, passed: !made.failed });
  }
  const count = `${r.pages} ${r.pages === 1 ? 'page' : 'pages'}`;
  return { bytes, report: { engine: 'built-in', pages: r.pages, warnings, error: r.error, log: r.log, compliance: compliance.length ? compliance : undefined }, message: r.error ? `Distilled ${count} before the program stopped with an error: ${r.error}` : warnings.length ? `Distilled ${count}, with ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}` : `Distilled ${count}` };
}

custom({ id: 'create.distill', title: 'Distill PostScript', group: 'Convert', summary: 'Converts PostScript or EPS to PDF, with Distiller-style settings.', creates: true, params: [{ name: 'file', type: 'file', label: 'PostScript file', required: true, accept: '.ps,.eps,.prn' }, { name: 'preset', type: 'enum', label: 'Settings', choices: Object.keys(OPTIMIZE_PRESETS) }, { name: 'jobOptions', type: 'file', label: 'Distiller settings file', accept: '.joboptions' }, { name: 'engine', type: 'enum', label: 'Run it with', choices: ['built-in', 'ghostscript'], default: 'built-in' }] }, (_b, p, ctx) => distill(asBytes(p.file), p, ctx));

// ------------------------------------------------------------------ spoken audio

custom({ id: 'speech.voices', title: 'List voices', group: 'Accessibility', summary: 'The voices the system\'s speech engine offers.', creates: true, needs: ['voices'], params: [] }, async (_b, _p, ctx) => ({ report: await ctx.host.voices!() }));

custom({ id: 'speech.readAloud', title: 'Save as audio', group: 'Accessibility', summary: 'Reads pages aloud into a sound file, through the system\'s speech engine.', needs: ['speak'], params: [PAGES, { name: 'voice', type: 'string', label: 'Voice' }, { name: 'rate', type: 'number', label: 'Speed, from -10 to 10', default: 0 }] }, async (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const pages = pageIndices(doc, p.pages);
  const text = pages.map((i) => extractPageText(doc, pagesOf(doc).page(i).dict).text).join('\n\n').trim();
  if (!text) throw new UsageError('These pages have no text to read. Recognize the text first if they are scanned.');
  const data = await ctx.host.speak!(text, { voice: p.voice as string | undefined, rate: p.rate as number | undefined });
  return { files: [{ name: `${baseName(ctx.fileName)}.wav`, data, mime: 'audio/wav' }], message: `Read ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} aloud` };
});

custom({ id: 'speech.podcast', title: 'Podcast audio', group: 'Accessibility', summary: 'Says a script of lines like "Alex: Hello" with a different voice for each speaker.', creates: true, needs: ['speak'], params: [{ name: 'script', type: 'string', label: 'Script', required: true }, { name: 'voices', type: 'json', label: 'Voices', help: 'A list of voices to go through, for example ["Microsoft David Desktop","Microsoft Zira Desktop"].' }, { name: 'rate', type: 'number', label: 'Speed, from -10 to 10', default: 0 }, { name: 'name', type: 'string', label: 'File name', default: 'podcast' }] }, async (_b, p, ctx) => {
  const turns = splitScript(String(p.script ?? ''));
  if (!turns.length) throw new UsageError('The script has nothing to say');
  let voices = (p.voices as string[] | undefined) ?? [];
  if (!voices.length && ctx.host.voices) voices = (await ctx.host.voices()).map((v) => v.name);
  const speakers = [...new Set(turns.map((t) => t.speaker))];
  const parts: Uint8Array[] = [];
  for (const t of turns) {
    const voice = voices.length ? voices[speakers.indexOf(t.speaker) % voices.length] : undefined;
    parts.push(await ctx.host.speak!(t.text, { voice, rate: p.rate as number | undefined }));
  }
  return { files: [{ name: `${String(p.name ?? 'podcast').replace(/[\\/:*?"<>|]/g, '-')}.wav`, data: joinWav(parts), mime: 'audio/wav' }], report: { speakers, turns: turns.length, voices: voices.slice(0, speakers.length) }, message: `Said ${turns.length} turns by ${speakers.length} ${speakers.length === 1 ? 'speaker' : 'speakers'}` };
});

// ------------------------------------------------------------------ export

const pagesOption = { ...PAGES };

/**
 * Taking a document's content out to another form copies it, as Acrobat holds it too, so a document whose owner forbids
 * copying is not exported unless it was opened with its permissions password.
 */
function holdToCopyLimit(doc: PdfDocument): PdfDocument {
  const sec = doc.security;
  if (sec && sec.authenticatedAs !== 'owner' && !sec.permissions.copy) throw new UsageError("The document's owner does not allow its content to be copied out, as exporting it would. Open it with its permissions password to export it.");
  return doc;
}

const exportCommand = (id: string, title: string, summary: string, ext: string, mime: string, fn: (doc: PdfDocument, o: Record<string, unknown>) => Uint8Array | string, extra: never[] = []): void =>
  custom({ id, title, group: 'Convert', summary, params: [pagesOption, ...extra] }, (bytes, p, ctx) => {
    const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
    const o = { ...p, pages: pageIndices(doc, p.pages) };
    const out = fn(doc, o);
    const name = `${baseName(ctx.fileName)}.${ext}`;
    return { files: [typeof out === 'string' ? textFile(name, out, mime) : { name, data: out, mime }] };
  });

custom({ id: 'export.docx', title: 'Export to Word', group: 'Convert', summary: 'Makes an editable Word file: each page as laid out, with its text, lines, boxes and pictures where they were, or flowing headings, paragraphs, lists and tables.', params: [
  pagesOption,
  { name: 'layout', type: 'enum', label: 'Layout', default: 'auto', choices: [{ value: 'auto', label: 'As the document needs' }, { value: 'page', label: 'Keep each page as laid out' }, { value: 'flow', label: 'Flowing text, to edit freely' }], help: 'Forms, columns and pages drawn with lines and boxes keep their layout only as laid out.' },
] }, (bytes, p, ctx) => {
  const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
  const pages = pageIndices(doc, p.pages);
  const name = `${baseName(ctx.fileName)}.docx`;
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const chosen = p.layout === 'page' || p.layout === 'flow' ? { layout: p.layout as 'page' | 'flow', why: [] as string[] } : chooseDocxLayout(doc, pages);
  if (chosen.layout === 'flow') return { files: [{ name, data: exportDocx(doc, { ...p, pages }), mime }], report: { layout: 'flow' } };
  const r = exportDocxLayout(doc, { pages });
  return {
    files: [{ name, data: r.bytes, mime }],
    report: { layout: 'page', why: chosen.why, pages: r.pages, textBoxes: r.textBoxes, shapes: r.shapes, pictures: r.pictures, notes: r.notes },
    message: chosen.why.length ? `Kept each page as laid out, since ${chosen.why.join(', and ')}.` : undefined,
  };
});
custom({ id: 'export.wpd', title: 'Export to WordPerfect', group: 'Convert', summary: 'Writes a WordPerfect document (.wpd), for WordPerfect 6.1 and later: flowing text with its fonts, bold and italic, alignment and spacing, tables, the running header and footer, page numbering and footnotes.', params: [
  pagesOption,
  { name: 'pageBreaks', type: 'boolean', label: 'Keep the pages as they were', default: true, help: 'A hard page break where each page of the PDF ends.' },
] }, (bytes, p, ctx) => {
  const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
  const r = exportWordPerfect(doc, { pages: pageIndices(doc, p.pages), keepPageBreaks: p.pageBreaks !== false });
  return { files: [{ name: `${baseName(ctx.fileName)}.wpd`, data: r.bytes, mime: 'application/vnd.wordperfect' }], report: r.report, message: `Wrote ${r.report.paragraphs} paragraphs, ${r.report.tables} tables and ${r.report.footnotes} footnotes` };
});

exportCommand('export.doc', 'Export to Word 97-2003', 'Rebuilds headings, paragraphs, tables and pictures as an editable .doc file, for systems that still ask for one.', 'doc', 'application/msword', exportDoc);
exportCommand('export.xlsx', 'Export to Excel', 'Finds tables and writes them to a workbook, with numbers as numbers.', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', exportXlsx);
exportCommand('export.pptx', 'Export to PowerPoint', 'Rebuilds pages as slides with editable text, images and shapes.', 'pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', exportPptx);
exportCommand('export.rtf', 'Export to Rich Text', 'Writes text and basic formatting as RTF.', 'rtf', 'application/rtf', exportRtf);
exportCommand('export.text', 'Export to text', 'Writes the page text in reading order.', 'txt', 'text/plain', exportText);
exportCommand('export.xml', 'Export to XML', 'Writes the document structure as XML.', 'xml', 'application/xml', exportXml);
exportCommand('export.csv', 'Export to CSV', 'Writes tables as comma-separated values.', 'csv', 'text/csv', exportCsv);
exportCommand('export.xmlSpreadsheet', 'Export to XML Spreadsheet', 'Writes tables as XML Spreadsheet 2003.', 'xml', 'application/xml', exportXmlSpreadsheet);

custom({ id: 'export.html', title: 'Export to HTML', group: 'Convert', summary: 'Writes one page or many, flowing or fixed-layout, with navigation.', params: [pagesOption, { name: 'mode', type: 'enum', label: 'Pages', default: 'single', choices: ['single', 'multi'] }, { name: 'layout', type: 'enum', label: 'Layout', default: 'flow', choices: ['flow', 'fixed'] }, { name: 'navigation', type: 'enum', label: 'Navigation', default: 'none', choices: ['none', 'headings'] }] }, (bytes, p, ctx) => {
  const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
  const out = exportHtml(doc, { ...p, pages: pageIndices(doc, p.pages) } as never);
  return { files: Object.entries(out.files).map(([name, content]) => (typeof content === 'string' ? textFile(name, content, 'text/html') : { name, data: content as Uint8Array, mime: 'application/octet-stream' })) };
});

custom({ id: 'export.images', title: 'Export all images', group: 'Convert', summary: 'Saves every image in the file, at its original resolution.', params: [pagesOption, { name: 'minWidth', type: 'number', label: 'Smallest width', default: 0 }, { name: 'minHeight', type: 'number', label: 'Smallest height', default: 0 }] }, (bytes, p, ctx) => {
  const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
  const images = extractAllImages(doc, { minWidth: p.minWidth as number, minHeight: p.minHeight as number, pages: pageIndices(doc, p.pages) });
  return { files: images.map((im, i) => ({ name: `${baseName(ctx.fileName)}-p${im.pageIndex + 1}-${i + 1}.${im.format === 'jpeg' ? 'jpg' : im.format}`, data: im.bytes, mime: `image/${im.format}` })), message: `${images.length} images` };
});

async function rasters(bytes: Uint8Array, p: Record<string, unknown>, ctx: RunContext): Promise<Array<{ pageIndex: number; page: RasterPage; widthPt: number; heightPt: number }>> {
  const doc = holdToCopyLimit(PdfDocument.load(bytes, loadOptions(ctx)));
  const tree = pagesOf(doc);
  const out = [];
  for (const i of pageIndices(doc, p.pages)) {
    const size = tree.displaySize(tree.page(i).dict);
    out.push({ pageIndex: i, page: await ctx.host.rasterize!(bytes, i, p.dpi as number, ctx.password), widthPt: size.width, heightPt: size.height });
  }
  return out;
}

const rgbOf = (page: RasterPage): Uint8Array => {
  const out = new Uint8Array(page.width * page.height * 3);
  for (let i = 0, j = 0; i < page.data.length; i += 4, j += 3) {
    out[j] = page.data[i];
    out[j + 1] = page.data[i + 1];
    out[j + 2] = page.data[i + 2];
  }
  return out;
};

const RASTER_PARAMS = [pagesOption, { name: 'dpi', type: 'number' as const, label: 'Resolution (dpi)', default: 150 }];

custom({ id: 'export.png', title: 'Export pages to PNG', group: 'Convert', summary: 'Renders pages as PNG images.', needs: ['rasterize'], params: RASTER_PARAMS }, async (bytes, p, ctx) => {
  const list = await rasters(bytes, p, ctx);
  return { files: list.map(({ pageIndex, page }) => ({ name: `${baseName(ctx.fileName)}-${pageIndex + 1}.png`, data: encodePng({ width: page.width, height: page.height, components: 4, data: new Uint8Array(page.data) }), mime: 'image/png' })) };
});

custom({ id: 'export.jpeg', title: 'Export pages to JPEG', group: 'Convert', summary: 'Renders pages as JPEG images.', needs: ['rasterize', 'encodeJpeg'], params: [...RASTER_PARAMS, { name: 'quality', type: 'number', label: 'Quality', default: 85 }] }, async (bytes, p, ctx) => {
  const list = await rasters(bytes, p, ctx);
  const files = [];
  for (const { pageIndex, page } of list) files.push({ name: `${baseName(ctx.fileName)}-${pageIndex + 1}.jpg`, data: await ctx.host.encodeJpeg!(page, p.quality as number), mime: 'image/jpeg' });
  return { files };
});

custom({ id: 'export.thumbnail', title: 'Make a thumbnail', group: 'Convert', summary: 'Draws one page as a PNG no larger than the size given, for file managers and the like.', needs: ['rasterize'], params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'size', type: 'number', label: 'Longest side, in pixels', default: 256 }] }, async (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const index = (p.page as number) - 1;
  const tree = pagesOf(doc);
  if (index < 0 || index >= tree.count) throw new UsageError(`The document has ${tree.count} pages`);
  const { width, height } = tree.displaySize(tree.page(index).dict);
  const size = Math.max(16, Math.min(4096, p.size as number));
  const drawn = await ctx.host.rasterize!(bytes, index, (size * 72) / Math.max(width, height, 1), ctx.password);
  const rgb = new Uint8Array(drawn.width * drawn.height * 3);
  for (let i = 0, o = 0; o < rgb.length; i += 4, o += 3) {
    rgb[o] = drawn.data[i];
    rgb[o + 1] = drawn.data[i + 1];
    rgb[o + 2] = drawn.data[i + 2];
  }
  return { files: [{ name: `${baseName(ctx.fileName ?? 'document')}.png`, data: encodePng({ width: drawn.width, height: drawn.height, components: 3, data: rgb }), mime: 'image/png' }], report: { width: drawn.width, height: drawn.height } };
});

custom({ id: 'export.tiff', title: 'Export pages to TIFF', group: 'Convert', summary: 'Renders pages into a single multi-page TIFF.', needs: ['rasterize'], params: RASTER_PARAMS }, async (bytes, p, ctx) => {
  const list = await rasters(bytes, p, ctx);
  return { files: [{ name: `${baseName(ctx.fileName)}.tiff`, data: encodeTiff(list.map(({ page }) => ({ width: page.width, height: page.height, components: 3 as const, data: rgbOf(page), dpi: p.dpi as number }))), mime: 'image/tiff' }] };
});

const PS_PARAMS = [
  pagesOption,
  { name: 'separations', type: 'boolean' as const, label: 'One page for each ink' },
  { name: 'inks', type: 'json' as const, label: 'Inks to write', help: 'Their names, when separating. All of them if left out.' },
  { name: 'screens', type: 'json' as const, label: 'Screens', help: 'For example {"Cyan":{"frequency":150,"angle":15}}' },
  { name: 'negative', type: 'boolean' as const, label: 'Negative' },
  { name: 'mirror', type: 'boolean' as const, label: 'Emulsion down' },
  { name: 'comments', type: 'boolean' as const, label: 'Print comments and form fields', default: true },
  { name: 'dpi', type: 'number' as const, label: 'Resolution for transparency (dpi)', default: 300 },
];

/** A copy ready for PostScript: comments in the page, and nothing transparent. */
async function readyForPostScript(bytes: Uint8Array, p: Record<string, unknown>, ctx: RunContext): Promise<{ doc: PdfDocument; indices: number[]; notes: string[] }> {
  let doc = PdfDocument.load(bytes, loadOptions(ctx));
  // PostScript is for printing, so it goes only where printing may.
  const sec = doc.security;
  if (sec && sec.authenticatedAs !== 'owner' && !sec.permissions.print) throw new UsageError("The document's owner does not allow it to be printed, and PostScript is made for printing.");
  const indices = pageIndices(doc, p.pages);
  if (p.comments !== false) flattenAnnotations(doc, { pages: indices, includeForms: true, forPrint: true });
  else for (const i of indices) pagesOf(doc).page(i).dict.delete('Annots');
  const notes: string[] = [];
  const transparent = analyzeTransparency(doc).filter((r) => r.usesTransparency && indices.includes(r.pageIndex) && r.objects > 0).map((r) => r.pageIndex);
  if (transparent.length && !ctx.host.rasterize) notes.push('Transparency is left out: PostScript cannot show it, and nothing here can draw it to flatten it.');
  if (transparent.length && ctx.host.rasterize) {
    const flat = await flattenKeepingVectors(saveDocument(doc), transparent, (p.dpi as number) ?? 300, ctx);
    doc = PdfDocument.load(flat.bytes, loadOptions(ctx));
    if (flat.report.some((r) => r.tiles)) notes.push(`Transparency on ${flat.report.filter((r) => r.tiles).length} pages was flattened at ${p.dpi ?? 300} dpi where it overlaps other things.`);
  }
  await readHardImages(doc, indices, ctx);
  return { doc, indices, notes };
}

custom({ id: 'export.ps', title: 'Export to PostScript', group: 'Convert', summary: 'Writes pages as PostScript 3 with their paths, fonts, images, spot colors and overprinting, in all colors or one page for each ink.', params: PS_PARAMS }, async (bytes, p, ctx) => {
  const { doc, indices, notes } = await readyForPostScript(bytes, p, ctx);
  const r = documentToPostScript(doc, { pages: indices, title: ctx.fileName, separations: !!p.separations, inks: p.inks as string[] | undefined, screens: p.screens as never, negative: !!p.negative, mirror: !!p.mirror });
  return { files: [{ name: `${baseName(ctx.fileName)}.ps`, data: r.data, mime: 'application/postscript' }], report: { pages: r.pages, notes: [...notes, ...r.notes] } };
});

custom({ id: 'export.jp2', title: 'Export pages to JPEG 2000', group: 'Convert', summary: 'Renders pages as lossless JPEG 2000 images.', needs: ['rasterize', 'encodeJp2'], params: RASTER_PARAMS }, async (bytes, p, ctx) => {
  const list = await rasters(bytes, p, ctx);
  const files = [];
  for (const { pageIndex, page } of list) files.push({ name: `${baseName(ctx.fileName)}-${pageIndex + 1}.jp2`, data: await ctx.host.encodeJp2!(page), mime: 'image/jp2' });
  return { files };
});

custom({ id: 'export.eps', title: 'Export to EPS', group: 'Convert', summary: 'Writes each page as Encapsulated PostScript, with its paths, fonts, images, spot colors and overprinting.', params: [pagesOption, { name: 'comments', type: 'boolean', label: 'Print comments and form fields', default: true }, { name: 'dpi', type: 'number', label: 'Resolution for transparency (dpi)', default: 300 }] }, async (bytes, p, ctx) => {
  const { doc, indices, notes } = await readyForPostScript(bytes, p, ctx);
  const files = [];
  const all = [...notes];
  for (const i of indices) {
    const r = documentToPostScript(doc, { pages: [i], title: ctx.fileName, eps: true });
    files.push({ name: `${baseName(ctx.fileName)}-${i + 1}.eps`, data: r.data, mime: 'application/postscript' });
    all.push(...r.notes);
  }
  return { files, report: { pages: files.length, notes: [...new Set(all)] } };
});

// ------------------------------------------------------------------ printing

const SHEET_PARAMS: ParamSpec[] = [
  pagesOption,
  { name: 'subset', type: 'enum', label: 'Odd or even pages', default: 'all', choices: [{ value: 'all', label: 'All pages in the range' }, { value: 'odd', label: 'Odd pages only' }, { value: 'even', label: 'Even pages only' }] },
  { name: 'reverse', type: 'boolean', label: 'Reverse the order' },
  { name: 'markup', type: 'enum', label: 'Comments and forms', default: 'documentAndMarkups', choices: [{ value: 'documentAndMarkups', label: 'Document and markups' }, { value: 'document', label: 'Document' }, { value: 'documentAndStamps', label: 'Document and stamps' }, { value: 'formFieldsOnly', label: 'Form fields only' }] },
  { name: 'paper', type: 'json', label: 'Paper', help: 'Width and height in points, for example [612,792] for Letter, which is used if left out.' },
  { name: 'sizing', type: 'enum', label: 'Size', default: 'fit', choices: [{ value: 'fit', label: 'Fit to the printable area' }, { value: 'actual', label: 'Actual size' }, { value: 'shrink', label: 'Shrink pages too large' }, { value: 'custom', label: 'Custom scale' }] },
  { name: 'scale', type: 'number', label: 'Custom scale, percent', default: 100 },
  { name: 'orientation', type: 'enum', label: 'Orientation', default: 'auto', choices: [{ value: 'auto', label: 'Turn each page to suit the paper' }, { value: 'portrait', label: 'Portrait' }, { value: 'landscape', label: 'Landscape' }] },
  { name: 'layout', type: 'enum', label: 'On each sheet', default: 'single', choices: [{ value: 'single', label: 'One page' }, { value: 'multiple', label: 'Several pages' }, { value: 'booklet', label: 'Booklet, for folding' }] },
  { name: 'columns', type: 'number', label: 'Pages across', default: 2 },
  { name: 'rows', type: 'number', label: 'Pages down', default: 1 },
  { name: 'order', type: 'enum', label: 'Page order', default: 'across', choices: [{ value: 'across', label: 'Across, then down' }, { value: 'down', label: 'Down, then across' }, { value: 'acrossFromRight', label: 'Across from the right' }, { value: 'downFromRight', label: 'Down, from the right' }] },
  { name: 'border', type: 'boolean', label: 'Border round each page' },
  { name: 'binding', type: 'enum', label: 'Booklet binding', default: 'left', choices: [{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }] },
  { name: 'sides', type: 'enum', label: 'Booklet sides', default: 'both', choices: [{ value: 'both', label: 'Both sides' }, { value: 'front', label: 'Front sides only' }, { value: 'back', label: 'Back sides only' }] },
  { name: 'unprintable', type: 'json', label: 'Margins the printer cannot print', help: 'Left, bottom, right and top, in points. The printer says, when one is named.' },
  { name: 'dpi', type: 'number', label: 'Resolution for transparency (dpi)', default: 300 },
  { name: 'asImage', type: 'boolean', label: 'Print as a picture', help: 'For a file a printer has trouble with. Text is then no longer text.' },
  { name: 'imageDpi', type: 'number', label: 'Resolution of the picture (dpi)', default: 300 },
];

/** The sheets a print job is made of, ready to go: comments placed as asked, transparency flattened, then laid out. */
async function sheetsForPrint(bytes: Uint8Array, p: Record<string, unknown>, ctx: RunContext): Promise<{ sheets: PdfDocument; count: number; duplexHint?: 'short' | 'long'; notes: string[]; lowQuality: boolean }> {
  let doc = PdfDocument.load(bytes, loadOptions(ctx));
  const sec = doc.security;
  // A file's owner can forbid printing, or allow it in low quality only, and that holds here as it does in any reader.
  if (sec && sec.authenticatedAs !== 'owner' && !sec.permissions.print) throw new UsageError("The document's owner does not allow it to be printed.");
  const lowQuality = !!sec && sec.authenticatedAs !== 'owner' && !sec.permissions.printHighRes;
  const count = pagesOf(doc).count;
  const chosen = p.pages ? pageIndices(doc, p.pages) : undefined;
  const order = printOrder(count, { pages: chosen, subset: p.subset as never, reverse: !!p.reverse });
  if (!order.length) throw new UsageError('There are no pages to print in that range.');
  const unique = [...new Set(order)].sort((a, b) => a - b);
  applyPrintMarkup(doc, (p.markup as PrintMarkup) ?? 'documentAndMarkups', unique);
  const notes: string[] = [];
  const transparent = analyzeTransparency(doc).filter((r) => r.usesTransparency && unique.includes(r.pageIndex) && r.objects > 0).map((r) => r.pageIndex);
  if (transparent.length && ctx.host.rasterize) {
    const flat = await flattenKeepingVectors(saveDocument(doc), transparent, (p.dpi as number) ?? 300, ctx);
    doc = PdfDocument.load(flat.bytes, loadOptions(ctx));
    if (flat.report.some((r) => r.tiles)) notes.push(`Transparency on ${flat.report.filter((r) => r.tiles).length} pages was flattened at ${p.dpi ?? 300} dpi where it overlaps other things.`);
  } else if (transparent.length) notes.push('Transparency is printed as XPS can say it: see-through colors stay, blending and soft masks do not.');
  await readHardImages(doc, unique, ctx);
  const paper = Array.isArray(p.paper) && p.paper.length === 2 ? (p.paper as [number, number]) : undefined;
  const laid = layoutSheets(doc, {
    pages: order,
    paper,
    unprintable: Array.isArray(p.unprintable) && p.unprintable.length === 4 ? (p.unprintable as [number, number, number, number]) : undefined,
    orientation: p.orientation as never,
    sizing: p.sizing as never,
    scale: p.scale as number,
    layout: p.layout as never,
    columns: p.columns as number,
    rows: p.rows as number,
    order: p.order as never,
    border: !!p.border,
    binding: p.binding as never,
    sides: p.sides as never,
  });
  let sheets = laid.doc;
  const asImage = !!p.asImage || lowQuality;
  if (asImage && ctx.host.rasterize) {
    // Low quality printing, as the owner allows: each sheet as a picture at 150 dpi. Or every sheet as a picture when
    // asked, for a file a printer has trouble with.
    const dpi = lowQuality ? 150 : Math.max(72, Math.min(1200, (p.imageDpi as number) || 300));
    const file = saveDocument(sheets);
    const tree = pagesOf(sheets);
    const pictures: Uint8Array[] = [];
    for (let i = 0; i < tree.count; i++) pictures.push(encodePng(rgbPage(await ctx.host.rasterize(file, i, dpi))));
    const sizes = tree.list().map((pg) => tree.displaySize(pg.dict));
    sheets = imagesToPdf(pictures, { fit: true });
    pagesOf(sheets).list().forEach((pg, i) => pg.dict.set('MediaBox', [0, 0, sizes[i].width, sizes[i].height]));
    notes.push(lowQuality ? "The document's owner allows printing in low quality only, so the pages print as pictures at 150 dpi." : `The pages print as pictures at ${dpi} dpi, as asked.`);
  }
  return { sheets, count: laid.sheets, duplexHint: laid.duplexHint, notes: [...notes, ...laid.notes], lowQuality };
}

const rgbPage = (page: RasterPage): { width: number; height: number; components: number; data: Uint8Array } => ({ width: page.width, height: page.height, components: 3, data: rgbOf(page) });

custom({ id: 'print.sheets', title: 'Lay out for printing', group: 'Print Production', summary: 'Makes a PDF of exactly what would print: the pages chosen, scaled to the paper, several to a sheet, or as a booklet.', params: SHEET_PARAMS }, async (bytes, p, ctx) => {
  const r = await sheetsForPrint(bytes, p, ctx);
  return { bytes: saveDocument(r.sheets), report: { sheets: r.count, duplex: r.duplexHint, notes: r.notes } };
});

custom({ id: 'export.xps', title: 'Export to XPS', group: 'Convert', summary: 'Writes the pages as XPS, the form Windows printers take, with real fonts and text.', params: [...SHEET_PARAMS, { name: 'gray', type: 'boolean', label: 'In grayscale' }] }, async (bytes, p, ctx) => {
  const r = await sheetsForPrint(bytes, { sizing: 'actual', ...p }, ctx);
  const x = documentToXps(r.sheets, { title: ctx.fileName, gray: !!p.gray });
  return { files: [{ name: `${baseName(ctx.fileName)}.xps`, data: x.data, mime: 'application/vnd.ms-xpsdocument' }], report: { pages: x.pages, fonts: x.fonts, notes: [...r.notes, ...x.notes] } };
});

custom({ id: 'print.printers', title: 'List printers', group: 'Print Production', summary: 'The printers here, with the default marked.', creates: true, needs: ['printing'], params: [] }, async (_b, _p, ctx) => ({ report: await ctx.host.printing!.printers() }));

custom({ id: 'print.capabilities', title: 'Printer settings', group: 'Print Production', summary: 'What a printer can do: its paper, duplex, color, and the settings its own driver offers.', creates: true, needs: ['printing'], params: [{ name: 'printer', type: 'string', label: 'Printer', required: true }] }, async (_b, p, ctx) => {
  const caps = await ctx.host.printing!.capabilities(p.printer as string);
  return { report: caps };
});

custom({ id: 'print.printerSettings', title: "Open the printer's own settings", group: 'Print Production', summary: "Opens the printer driver's own settings, which then hold for later jobs.", creates: true, needs: ['printing'], params: [{ name: 'printer', type: 'string', label: 'Printer', required: true }] }, async (_b, p, ctx) => {
  if (!ctx.host.printing!.preferences) throw new UsageError("The printer's own settings open from the system here.");
  await ctx.host.printing!.preferences(p.printer as string);
  return { message: 'Done' };
});

custom({ id: 'print.document', title: 'Print', group: 'Print Production', summary: 'Prints straight to a printer, with text and paths kept sharp, on both sides, in any range, scaled, several to a sheet or as a booklet, with the printer\'s own settings.', needs: ['printing'], params: [
  { name: 'printer', type: 'string', label: 'Printer', required: true },
  { name: 'copies', type: 'number', label: 'Copies', default: 1 },
  { name: 'collate', type: 'boolean', label: 'Collate', default: true },
  { name: 'duplex', type: 'enum', label: 'Both sides', default: 'auto', choices: [{ value: 'auto', label: "As the layout needs, or the printer's own setting" }, { value: 'none', label: 'One side' }, { value: 'long', label: 'Both sides, flip on the long edge' }, { value: 'short', label: 'Both sides, flip on the short edge' }] },
  { name: 'gray', type: 'boolean', label: 'Print in grayscale' },
  { name: 'features', type: 'json', label: "The printer's own settings", help: 'Feature to option, by the names the printer gives, for example {"psk:JobInputBin":"psk:Manual"}.' },
  { name: 'outputFile', type: 'string', label: 'Write to this file', help: 'For printers that write files, such as a PDF printer, so that no dialog asks where.' },
  { name: 'jobName', type: 'string', label: 'Name of the job' },
  ...SHEET_PARAMS,
] }, async (bytes, p, ctx) => {
  const printing = ctx.host.printing!;
  const r = await sheetsForPrint(bytes, p, ctx);
  const duplex = p.duplex === 'auto' || p.duplex === undefined ? r.duplexHint : (p.duplex as string);
  const tree = pagesOf(r.sheets);
  const first = tree.displaySize(tree.page(0).dict);
  const job: Record<string, unknown> = {
    printer: p.printer,
    jobName: (p.jobName as string) || ctx.fileName,
    copies: p.copies,
    collate: p.collate,
    duplex,
    color: p.gray ? 'gray' : undefined,
    paper: { width: first.width, height: first.height },
    orientation: 'portrait',
    features: p.features,
    outputFile: p.outputFile,
  };
  let data: Uint8Array;
  let fonts: unknown;
  const notes = [...r.notes];
  if (printing.format === 'xps') {
    const x = documentToXps(r.sheets, { title: ctx.fileName, gray: !!p.gray });
    data = x.data;
    fonts = x.fonts;
    notes.push(...x.notes);
  } else data = saveDocument(r.sheets);
  const sent = await printing.print(data, job);
  if (!sent.ok) throw new UsageError(`The printer did not take the job: ${sent.status}`);
  return { message: `Sent ${r.count} ${r.count === 1 ? 'sheet' : 'sheets'} to ${p.printer}`, report: { sheets: r.count, duplex, status: sent.status, jobId: sent.jobId, conflicts: sent.conflicts, fonts, notes } };
});

// ------------------------------------------------------------------ OCR

read({ id: 'ocr.analyze', title: 'Find scanned pages', group: 'OCR', summary: 'Reports which pages need text recognition.', params: [PAGES] }, (doc, p) => pageIndices(doc, p.pages).map((pageIndex) => ({ pageIndex, ...pageOcrNeed(doc, pageIndex) })));

custom({ mutates: true, id: 'ocr.run', title: 'Recognize text', group: 'OCR', summary: 'Makes scans searchable, straightening crooked pages; can rebuild pages as editable text.', needs: ['ocr'], params: [
  PAGES,
  { name: 'mode', type: 'enum', label: 'Output', default: 'searchable', choices: [{ value: 'searchable', label: 'Searchable image' }, { value: 'clearscan', label: 'Sharp text, in a font made from the scan' }, { value: 'editable', label: 'Editable text in a standard font' }] },
  { name: 'languages', type: 'json', label: 'Languages', default: ['eng'], help: 'For example ["eng","deu"]. Get other languages with "Get a recognition language".' },
  { name: 'dpi', type: 'number', label: 'Resolution (dpi)', default: 300 },
  { name: 'deskew', type: 'boolean', label: 'Straighten pages', default: true },
  { name: 'clean', type: 'boolean', label: 'Clean up background', default: false },
  { name: 'force', type: 'boolean', label: 'Also pages that have text', default: false },
  { name: 'minConfidence', type: 'number', label: 'Lowest confidence kept', default: 30 },
] }, async (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const r = await ctx.host.ocr!(bytes, { ...p, pages: pageIndices(doc, p.pages), password: ctx.password });
  return { bytes: r.bytes, report: r.report };
});

custom({ id: 'ocr.languages', title: 'Recognition languages', group: 'OCR', summary: 'Lists the languages text can be recognized in here, and the others there is data for.', creates: true, needs: ['ocrLanguages'], params: [] }, async (_b, _p, ctx) => {
  const installed = await ctx.host.ocrLanguages!();
  return { report: { installed: installed.map((code) => ({ code, name: OCR_LANGUAGES.find((l) => l.code === code)?.name ?? code })), available: OCR_LANGUAGES.filter((l) => !installed.includes(l.code)) } };
});

custom({ id: 'ocr.installLanguage', title: 'Get a recognition language', group: 'OCR', summary: 'Downloads the data for a language, or takes it from a file, and keeps it for later. Nothing is downloaded until this is asked for.', creates: true, needs: ['installOcrLanguage'], params: [
  { name: 'language', type: 'string', label: 'Language code', required: true, help: 'For example deu, fra or chi_sim' },
  { name: 'file', type: 'file', label: 'Data file, instead of downloading', accept: '.traineddata,.gz' },
  { name: 'source', type: 'string', label: 'Address to get it from', help: `{lang} stands for the code. Unset, it is ${OCR_LANGUAGE_SOURCE}` },
] }, async (_b, p, ctx) => {
  const r = await ctx.host.installOcrLanguage!(String(p.language).trim(), { source: p.source as string | undefined, data: p.file ? asBytes(p.file) : undefined });
  return { report: r, message: `Added ${r.language}` };
});

read({ id: 'ocr.suspects', title: 'Review suspect words', group: 'OCR', summary: 'Lists words the recognizer was unsure of.', params: [{ name: 'threshold', type: 'number', label: 'Below confidence', default: 70 }] }, (doc, p) => listOcrSuspects(doc, p.threshold as number));

edit({ id: 'ocr.correct', title: 'Correct recognized word', group: 'OCR', summary: 'Fixes one recognized word.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'word', type: 'number', label: 'Word index', required: true }, { name: 'text', type: 'string', label: 'Correct text', required: true }] }, (doc, p) => correctOcrWord(doc, (p.page as number) - 1, p.word as number, p.text as string));

edit({ id: 'ocr.remove', title: 'Remove recognized text', group: 'OCR', summary: 'Removes the invisible text layer.', params: [PAGES] }, (doc, p) => ({ removed: pageIndices(doc, p.pages).filter((i) => removeOcrTextLayer(doc, i)).length }));

// ------------------------------------------------------------------ optimize

custom({ mutates: true, id: 'optimize.run', title: 'Reduce file size', group: 'Optimize', summary: 'Downsamples images, removes waste, and packs objects, with presets or full control.', params: [{ name: 'preset', type: 'enum', label: 'Preset', default: 'balanced', choices: Object.keys(OPTIMIZE_PRESETS) }, { name: 'options', type: 'json', label: 'Further settings' }] }, (bytes, p, ctx) => {
  const r = optimizeDocument(bytes, { ...OPTIMIZE_PRESETS[p.preset as string], ...(p.options as object) }, ctx.password);
  return { bytes: r.bytes, report: r.report, message: `${bytes.length} bytes to ${r.bytes.length} bytes` };
});

read({ id: 'optimize.audit', title: 'Audit space usage', group: 'Optimize', summary: 'Shows what takes up room in the file.', params: [] }, (doc) => auditSpaceUsage(doc));

custom({ mutates: true, id: 'optimize.linearize', title: 'Fast web view', group: 'Optimize', summary: 'Linearizes the file, so that the first page shows while the rest downloads.', params: [] }, (bytes, _p, ctx) => ({ bytes: linearize(bytes, ctx.password) }));

// ------------------------------------------------------------------ standards

const PROFILE_CHOICES = PROFILES.map((x) => ({ value: x.id, label: x.name }));

read({ id: 'preflight.profiles', title: 'List preflight profiles', group: 'Standards', summary: 'The standards Folio can check.', params: [] }, () => PROFILES.map(({ id, name, group, description }) => ({ id, name, group, description })));

custom({ id: 'preflight.run', title: 'Preflight', group: 'Standards', summary: 'Checks against PDF/A, PDF/X, PDF/UA, PDF/E, PDF/VT and more, listing every problem.', params: [{ name: 'profile', type: 'enum', label: 'Standard', required: true, choices: PROFILE_CHOICES }, { name: 'xml', type: 'boolean', label: 'Also give an XML report', default: false }] }, (bytes, p, ctx) => {
  const r = runPreflight(PdfDocument.load(bytes, loadOptions(ctx)), p.profile as string);
  return { report: r, failed: !r.passed, files: p.xml ? [textFile(`${baseName(ctx.fileName)}-preflight.xml`, preflightResultToXml(r), 'application/xml')] : undefined, message: r.passed ? `Conforms to ${PROFILES.find((x) => x.id === r.profile)?.name ?? r.profile}` : `${r.findings.length} problems found` };
});

custom({ id: 'preflight.checks', title: 'Checks for your own profile', group: 'Standards', summary: 'Lists the checks a preflight profile can use, with their settings, and the standards it can begin from.', creates: true, params: [] }, async () => ({ report: { checks: CUSTOM_CHECKS, standards: PROFILES.map(({ id, name }) => ({ id, name })) } }));

custom({ id: 'preflight.runProfile', title: 'Preflight with your own profile', group: 'Standards', summary: 'Checks against a profile you wrote: a standard to begin from, its rules turned up, down or off, and checks of your own with your own limits.', params: [
  { name: 'profile', type: 'json', label: 'Profile', required: true, help: 'For example {"name":"Our print shop","basedOn":"pdfx-4","severity":{"metadata.xmp-missing":"off"},"rules":[{"check":"imageResolution","min":300},{"check":"textSize","min":6,"severity":"warning"}]}' },
] }, async (bytes, p, ctx) => {
  const profile = p.profile as CustomProfile;
  const problems = customProfileProblems(profile);
  if (problems.length) throw new UsageError(problems.join(' '));
  const r = runCustomPreflight(PdfDocument.load(bytes, loadOptions(ctx)), profile, { size: bytes.length });
  return { report: r, failed: !r.passed, message: r.passed ? `Meets ${profile.name}` : `${r.findings.length} problems against ${profile.name}` };
});

read({ id: 'preflight.inventory', title: 'Document inventory', group: 'Standards', summary: 'Fonts, images, color spaces, inks and transparency, page by page.', params: [] }, (doc) => documentInventory(doc));

/** The PDF/A conversion, for the command and for a settings file that asks for it. */
async function makePdfA(bytes: Uint8Array, p: { part?: unknown; conformance?: unknown }, ctx: RunContext): Promise<{ bytes: Uint8Array; report: Record<string, unknown>; failed: boolean }> {
  const options = { part: Number(p.part) as never, conformance: p.conformance as never };
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  // The accessible level asks for tags, which is what the file needs first if it has none.
  const tagged = p.conformance === 'A' && !doc.catalog.has('StructTreeRoot') ? autotagDocument(doc, { title: doc.textOf(doc.info.get('Title')) }) : undefined;
  // PDF/A-1 has no JPEG 2000, which the renderer can read when the engine alone cannot.
  if (p.part === '1') await readHardImages(doc, pagesOf(doc).list().map((_, i) => i), ctx, ['JPXDecode']);
  const asGiven = p.part === '1' ? saveDocument(doc) : bytes;
  let r = convertToPdfA(doc, options);
  let out = saveDocument(doc);
  // PDF/A-1 has no transparency at all, so what overlaps on a page that uses it becomes a picture, and the rest stays as it was.
  // The file as it was given is what gets drawn: once converted, some pages took minutes a plate to draw, against seconds.
  let flattened: number[] = [];
  const transparentPages = (): number[] => [...new Set(r.remaining.filter((f) => f.ruleId === 'graphics.transparency' && f.pageIndex !== undefined).map((f) => f.pageIndex!))];
  const transparent = transparentPages();
  if (p.part === '1' && ctx.host.rasterize && transparent.length) {
    // Pages can share these settings, so all of them are flattened before any of the settings go.
    const again = await flattenTransparentPages(asGiven, undefined, 300, ctx, { comments: true, only: transparent, everyPage: true });
    flattened = again.flattened;
    const second = PdfDocument.load(again.bytes, loadOptions(ctx));
    clearTransparencySettings(second);
    r = convertToPdfA(second, options);
    // What the operators of a page do not show, such as a pattern with transparency inside it, takes a picture of the whole page.
    const stubborn = transparentPages();
    if (stubborn.length) {
      const before = PdfDocument.load(again.bytes, loadOptions(ctx));
      flattenAnnotations(before, { pages: stubborn });
      const source = saveDocument(before);
      flattenAnnotations(second, { pages: stubborn });
      for (const i of stubborn) flattenPageToImage(second, i, await ctx.host.rasterize(source, i, 300));
      r = convertToPdfA(second, options);
    }
    out = saveDocument(second);
  }
  return { bytes: out, report: { ...r, tagged, flattened }, failed: !r.passed };
}

/** The PDF/X conversion, for the command and for a settings file that asks for it. */
async function makePdfX(bytes: Uint8Array, version: 'PDF/X-1:2001' | 'PDF/X-3:2002' | 'PDF/X-4', icc: { bytes: Uint8Array; identifier: string } | undefined, ctx: RunContext): Promise<{ bytes: Uint8Array; report: Record<string, unknown>; failed: boolean }> {
  let source = bytes;
  let flattened: number[] = [];
  // Only PDF/X-4 has transparency and JPEG 2000.
  if (version !== 'PDF/X-4' && ctx.host.rasterize) {
    const given = PdfDocument.load(bytes, loadOptions(ctx));
    // What prints of the comments has to be dealt with along with the page.
    flattenAnnotations(given, { forPrint: true, includeForms: true, includeLinks: true });
    await readHardImages(given, pagesOf(given).list().map((_, i) => i), ctx, ['JPXDecode']);
    source = saveDocument(given);
    const transparent = analyzeTransparency(given).filter((r) => r.usesTransparency).map((r) => r.pageIndex);
    if (transparent.length) {
      const flat = await flattenTransparentPages(source, undefined, 300, ctx, { comments: true, only: transparent, everyPage: true });
      flattened = flat.flattened;
      source = flat.bytes;
    }
  }
  const doc = PdfDocument.load(source, loadOptions(ctx));
  if (version !== 'PDF/X-4' && ctx.host.rasterize) clearTransparencySettings(doc);
  const applied = convertToPdfX(doc, version, icc);
  const out = saveDocument(doc);
  // Judged as it will exist on disk, by the rules of the version it says it is.
  const check = runPreflight(PdfDocument.load(out), version === 'PDF/X-1:2001' ? 'pdfx-1a' : version === 'PDF/X-3:2002' ? 'pdfx-3' : 'pdfx-4');
  return { bytes: out, report: { applied, flattened, remaining: check.findings, passed: check.passed }, failed: !check.passed };
}

custom({ mutates: true, id: 'fonts.embed', title: 'Embed missing fonts', group: 'Standards', summary: 'Puts into the file each font it only names, from the fonts on this system or close ones.', params: [] }, (bytes, _p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const embedded = embedMissingFonts(doc);
  return { bytes: saveDocument(doc), report: { embedded }, message: embedded ? `Embedded ${embedded} ${embedded === 1 ? 'font' : 'fonts'}` : 'No font needed embedding' };
});

custom({ id: 'preflight.kfpProfiles', title: 'List profiles in a preflight file', group: 'Standards', summary: 'Reads an Acrobat .kfp or .kfpx profile file, and says what each profile in it could be checked for here.', creates: true, params: [{ name: 'file', type: 'file', label: 'Profile file', required: true, accept: '.kfp,.kfpx' }] }, (_b, p) => {
  const file = readKfp(asBytes(p.file));
  const blank = PdfDocument.create();
  pagesOf(blank).addPage([612, 792]);
  return { report: { version: file.version, profiles: file.profiles.map((profile) => {
    const tried = runKfpProfile(blank, file, profile.id);
    return { name: profile.name, rules: profile.rules.length, canCheck: tried.evaluated, cannotCheck: tried.notEvaluated.length, fixups: profile.fixups };
  }) } };
});

custom({ id: 'preflight.runKfp', title: 'Run an Acrobat preflight profile', group: 'Standards', summary: 'Checks the file against a profile from an Acrobat .kfp file, as far as its rules can be answered here. It says which could not be.', params: [{ name: 'file', type: 'file', label: 'Profile file', required: true, accept: '.kfp,.kfpx' }, { name: 'profile', type: 'string', label: 'Profile', required: true }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  let file;
  try {
    file = readKfp(asBytes(p.file));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  let r;
  try {
    r = runKfpProfile(doc, file, String(p.profile), { size: bytes.length });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  return { report: r, failed: !r.passed, message: `${r.evaluated} rules checked, ${r.notEvaluated.length} could not be, ${r.findings.length} found something` };
});

custom({ mutates: true, id: 'standards.pdfa', title: 'Convert to PDF/A', group: 'Standards', summary: 'Converts for archiving, reporting whatever it could not fix.', params: [{ name: 'part', type: 'enum', label: 'Part', default: '2', choices: ['1', '2', '3'] }, { name: 'conformance', type: 'enum', label: 'Level', default: 'B', choices: ['A', 'B', 'U'] }] }, async (bytes, p, ctx) => {
  return makePdfA(bytes, p, ctx);
});

custom({ mutates: true, id: 'standards.pdfx', title: 'Convert to PDF/X', group: 'Standards', summary: 'Converts for print exchange, reporting whatever it could not fix.', params: [{ name: 'version', type: 'enum', label: 'Version', default: 'PDF/X-4', choices: ['PDF/X-1:2001', 'PDF/X-3:2002', 'PDF/X-4'] }, { name: 'icc', type: 'file', label: 'Output profile (ICC)', accept: '.icc,.icm' }, { name: 'identifier', type: 'string', label: 'Output condition', default: 'CGATS TR 001' }] }, async (bytes, p, ctx) => {
  return makePdfX(bytes, p.version as 'PDF/X-1:2001' | 'PDF/X-3:2002' | 'PDF/X-4', p.icc ? { bytes: asBytes(p.icc), identifier: p.identifier as string } : undefined, ctx);
});

custom({ mutates: true, id: 'standards.pdfua', title: 'Convert to PDF/UA', group: 'Standards', summary: 'Tags the file and declares it for universal accessibility, reporting what still needs a person.', params: [{ name: 'title', type: 'string', label: 'Title' }, { name: 'language', type: 'string', label: 'Language', default: 'en-US' }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const tagged = autotagDocument(doc, { language: p.language as string, title: p.title as string | undefined });
  const applied = convertToPdfUA(doc, { title: p.title as string | undefined, language: p.language as string });
  const out = saveDocument(doc);
  const check = runPreflight(PdfDocument.load(out), 'pdfua-1');
  return { bytes: out, report: { tagged, applied, remaining: check.findings, passed: check.passed }, failed: !check.passed };
});

// ------------------------------------------------------------------ accessibility

custom({ id: 'a11y.check', title: 'Accessibility check', group: 'Accessibility', summary: 'Runs the full check, saying which rules pass, fail, or need a person to judge.', params: [] }, (bytes, _p, ctx) => {
  const r = checkAccessibility(PdfDocument.load(bytes, loadOptions(ctx)));
  const failed = r.checks.filter((c) => c.status === 'failed').length;
  return { report: r, failed: failed > 0, message: `${r.checks.length} rules: ${failed} failed` };
});

edit({ id: 'a11y.autotag', title: 'Autotag', group: 'Accessibility', summary: 'Adds a tag tree by analyzing page layout: headings, lists, tables, figures, links and fields.', params: [{ name: 'language', type: 'string', label: 'Language', default: 'en-US' }, { name: 'title', type: 'string', label: 'Title' }, { name: 'replaceExisting', type: 'boolean', label: 'Replace existing tags', default: false }] }, (doc, p) => autotagDocument(doc, p as never));

edit({ id: 'a11y.fix', title: 'Fix accessibility problems', group: 'Accessibility', summary: 'Applies the automatic fixes.', params: [{ name: 'fixes', type: 'json', label: 'Fixes', default: ['title', 'language', 'displayTitle', 'tooltips', 'tabOrder'] }, { name: 'title', type: 'string', label: 'Title' }, { name: 'language', type: 'string', label: 'Language' }] }, (doc, p) => ({ applied: fixAccessibility(doc, p.fixes as never, { title: p.title as string | undefined, language: p.language as string | undefined }) }));

read({ id: 'a11y.tree', title: 'Read tag tree', group: 'Accessibility', summary: 'The document\'s structure tree.', params: [] }, (doc) => readStructureTree(doc));

read({ id: 'a11y.figures', title: 'List figures', group: 'Accessibility', summary: 'Figures and their alternate text.', params: [] }, (doc) => listFigures(doc));

edit({ id: 'a11y.setTag', title: 'Edit tag', group: 'Accessibility', summary: 'Changes a tag\'s role, alternate text, actual text, title or language.', params: [{ name: 'id', type: 'string', label: 'Tag id', required: true }, { name: 'role', type: 'string', label: 'Role' }, { name: 'alt', type: 'text', label: 'Alternate text' }, { name: 'actualText', type: 'text', label: 'Actual text' }, { name: 'title', type: 'string', label: 'Title' }, { name: 'lang', type: 'string', label: 'Language' }] }, (doc, p) => {
  const { id, ...changes } = p;
  if (!updateStructElem(doc, id as string, changes as never)) throw new UsageError(`There is no tag "${id}"`);
});

read({ id: 'a11y.readingOrder', title: 'Reading order of a page', group: 'Accessibility', summary: 'The tags that show on a page, in the order a screen reader meets them, with where each is.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }] }, (doc, p) => readingOrder(doc, (p.page as number) - 1));

edit({ id: 'a11y.moveTag', title: 'Move tag', group: 'Accessibility', summary: 'Changes reading order.', params: [{ name: 'id', type: 'string', label: 'Tag id', required: true }, { name: 'index', type: 'number', label: 'New position', required: true }] }, (doc, p) => {
  if (!moveStructElem(doc, p.id as string, p.index as number)) throw new UsageError(`There is no tag "${p.id}"`);
});

edit({ id: 'a11y.deleteTag', title: 'Delete tag', group: 'Accessibility', summary: 'Removes a tag, leaving page content alone.', params: [{ name: 'id', type: 'string', label: 'Tag id', required: true }] }, (doc, p) => {
  if (!deleteStructElem(doc, p.id as string)) throw new UsageError(`There is no tag "${p.id}"`);
});

// ------------------------------------------------------------------ compare, measure, production

custom({ id: 'compare.run', title: 'Compare files', group: 'Compare', summary: 'Finds text, image, annotation and format changes, and moved text. Can mark up the new file and write a report.', params: [
  { name: 'old', type: 'file', label: 'Older file', required: true, accept: '.pdf' },
  { name: 'result', type: 'enum', label: 'Result', default: 'report', choices: [{ value: 'report', label: 'List of changes' }, { value: 'annotated', label: 'Marked-up new file' }, { value: 'summary', label: 'Summary PDF' }] },
  { name: 'oldName', type: 'string', label: 'Name of the older file', default: 'Older' },
] }, (bytes, p, ctx) => {
  const a = PdfDocument.load(asBytes(p.old));
  const b = PdfDocument.load(bytes, loadOptions(ctx));
  const report = compareDocuments(a, b);
  const out: { report: unknown; bytes?: Uint8Array; message: string } = { report: { identical: report.identical, summary: report.summary, pageAlignment: report.pageAlignment, changes: report.changes }, message: report.identical ? 'The files have no differences' : `${report.changes.length} changes` };
  if (p.result === 'annotated') {
    annotateComparison(b, a, report);
    out.bytes = saveDocument(b);
  } else if (p.result === 'summary') out.bytes = saveDocument(buildCompareReport(report, { oldName: p.oldName as string, newName: ctx.fileName }));
  return out;
});

custom({ id: 'search.indexBuild', title: 'Build search index', group: 'Search', summary: 'Indexes many PDFs for instant full-text search.', creates: true, params: [{ name: 'files', type: 'files', label: 'Files', required: true, accept: '.pdf' }, { name: 'names', type: 'json', label: 'Names', required: true }, { name: 'existing', type: 'file', label: 'Existing index' }] }, (_b, p) => {
  const idx = p.existing ? SearchIndex.fromJSON(new TextDecoder().decode(asBytes(p.existing))) : new SearchIndex();
  const names = p.names as string[];
  const errors: Array<{ name: string; error: string }> = [];
  (p.files as Uint8Array[]).forEach((f, i) => {
    try {
      idx.addDocument(names[i], asBytes(f));
    } catch (e) {
      errors.push({ name: names[i], error: (e as Error).message });
    }
  });
  return { files: [textFile('folio-index.json', idx.toJSON(), 'application/json')], report: { ...idx.stats, errors } };
});

custom({ id: 'search.indexQuery', title: 'Search index', group: 'Search', summary: 'Searches a built index, ranked by relevance.', creates: true, params: [{ name: 'index', type: 'file', label: 'Index', required: true, accept: '.json' }, { name: 'query', type: 'string', label: 'Search for', required: true }, { name: 'phrase', type: 'boolean', label: 'Exact phrase', default: false }, { name: 'matchAll', type: 'boolean', label: 'All words', default: false }, { name: 'limit', type: 'number', label: 'Most results', default: 25 }] }, (_b, p) => ({ report: SearchIndex.fromJSON(new TextDecoder().decode(asBytes(p.index))).search(p.query as string, { phrase: p.phrase as boolean, matchAll: p.matchAll as boolean, limit: p.limit as number }) }));

const SCALE = { name: 'scale', type: 'json' as const, label: 'Scale', help: 'For example {"paperValue":1,"paperUnit":"in","worldValue":10,"worldUnit":"ft"}' };

edit({ id: 'measure.distance', title: 'Measure distance', group: 'Measure', summary: 'Adds a to-scale dimension line.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'line', type: 'json', label: 'Line', required: true, help: '[x0,y0,x1,y1]' }, SCALE] }, (doc, p) => addDistanceMeasure(doc, (p.page as number) - 1, p.line as never, p.scale as never));
edit({ id: 'measure.perimeter', title: 'Measure perimeter', group: 'Measure', summary: 'Adds a to-scale path length.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'points', type: 'json', label: 'Points', required: true, help: '[x0,y0,x1,y1,...]' }, SCALE] }, (doc, p) => addPerimeterMeasure(doc, (p.page as number) - 1, p.points as number[], p.scale as never));
edit({ id: 'measure.area', title: 'Measure area', group: 'Measure', summary: 'Adds a to-scale area.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'points', type: 'json', label: 'Points', required: true, help: '[x0,y0,x1,y1,...]' }, SCALE] }, (doc, p) => addAreaMeasure(doc, (p.page as number) - 1, p.points as number[], p.scale as never));

read({ id: 'production.inks', title: 'List inks', group: 'Print Production', summary: 'Process and spot inks, as in the Ink Manager.', params: [{ name: 'page', type: 'number', label: 'Page' }] }, (doc, p) => listInks(doc, p.page !== undefined ? (p.page as number) - 1 : undefined));

custom({ id: 'production.separation', title: 'Separation preview', group: 'Print Production', summary: 'Produces one ink\'s plate of a page, as Output Preview shows.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'ink', type: 'string', label: 'Ink', required: true }] }, (bytes, p, ctx) => ({ bytes: separationPreview(bytes, (p.page as number) - 1, p.ink as string, ctx.password) }));

/**
 * Turns images in compressions only the renderer can read, JBIG2, JPEG 2000 and fax, into plain samples, in a copy that is
 * about to go to a press. Each is drawn on a page of its own, one pixel to the point.
 */
async function readHardImages(doc: PdfDocument, pages: number[], ctx: RunContext, filters = ['JBIG2Decode', 'JPXDecode', 'CCITTFaxDecode', 'CCF']): Promise<number> {
  if (!ctx.host.rasterize) return 0;
  const hard: PdfStream[] = [];
  const seen = new Set<PdfStream>();
  for (const i of pages) {
    for (const im of analyzePage(doc, pagesOf(doc).page(i).dict).images) {
      const stream = im.stream;
      if (!stream || seen.has(stream)) continue;
      seen.add(stream);
      const filter = doc.resolve(stream.dict.get('Filter'));
      const last = doc.resolve(Array.isArray(filter) ? filter[filter.length - 1] : filter);
      if (isName(last) && filters.includes(last.name)) hard.push(stream);
    }
  }
  if (!hard.length) return 0;
  const temp = PdfDocument.create();
  const importer = new ObjectImporter(doc, temp);
  hard.forEach((stream) => {
    const w = doc.numberOf(stream.dict.get('Width'), 1);
    const h = doc.numberOf(stream.dict.get('Height'), 1);
    const page = pagesOf(temp).addPage([w, h]).dict;
    pagesOf(temp).resources(page).set('XObject', new PdfDict({ I: temp.alloc(importer.importValue(stream)) }));
    pagesOf(temp).addContent(page, new TextEncoder().encode(`0 g q ${w} 0 0 ${h} 0 0 cm /I Do Q\n`));
  });
  const file = saveDocument(temp);
  for (let n = 0; n < hard.length; n++) {
    const stream = hard[n];
    const picture = await ctx.host.rasterize(file, n, 72);
    const w = picture.width;
    const h = picture.height;
    const dict = stream.dict;
    const mask = doc.resolve(dict.get('ImageMask')) === true;
    for (const key of ['Filter', 'DecodeParms', 'Decode']) dict.delete(key);
    dict.set('Width', w);
    dict.set('Height', h);
    if (mask) {
      const rowBytes = (w + 7) >> 3;
      const bits = new Uint8Array(rowBytes * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (picture.data[(y * w + x) * 4] > 127) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      dict.set('BitsPerComponent', 1);
      setStreamData(stream, bits);
      continue;
    }
    let gray = true;
    for (let i = 0; i < w * h && gray; i++) gray = picture.data[i * 4] === picture.data[i * 4 + 1] && picture.data[i * 4] === picture.data[i * 4 + 2];
    const data = new Uint8Array(w * h * (gray ? 1 : 3));
    for (let i = 0; i < w * h; i++) {
      if (gray) data[i] = picture.data[i * 4];
      else {
        data[i * 3] = picture.data[i * 4];
        data[i * 3 + 1] = picture.data[i * 4 + 1];
        data[i * 3 + 2] = picture.data[i * 4 + 2];
      }
    }
    dict.set('BitsPerComponent', 8);
    dict.set('ColorSpace', N(gray ? 'DeviceGray' : 'DeviceRGB'));
    setStreamData(stream, data);
  }
  return hard.length;
}

/** A part of a picture, as a picture. */
function cropPicture(png: Uint8Array, area: number[]): Uint8Array {
  const picture = decodeImageFile(png);
  const channels = picture.components;
  const [left, top, width, height] = area.map((v) => Math.max(0, Math.round(v)));
  const w = Math.min(width, picture.width - left);
  const h = Math.min(height, picture.height - top);
  if (w <= 0 || h <= 0) throw new UsageError('That area lies outside the capture');
  const data = new Uint8Array(w * h * channels);
  for (let y = 0; y < h; y++) data.set(picture.data.subarray((top + y) * picture.width * channels + left * channels, (top + y) * picture.width * channels + (left + w) * channels), y * w * channels);
  return encodePng({ width: w, height: h, components: channels, data });
}

/** Draws a page's plates: one gray picture for each ink, in which more ink is darker. */
async function drawPlates(bytes: Uint8Array, page: number, dpi: number, ctx: RunContext): Promise<{ width: number; height: number; plates: PlateRaster[]; notes: string[] }> {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  await readHardImages(doc, [page], ctx);
  // All the process inks go through, since a pattern or a gradient can use them without saying so. Empty plates drop out.
  const listed = listInks(doc, page);
  const process = PROCESS_INKS.map((name) => ({ name, kind: 'process' as const }));
  const made = addPlatePages(doc, page, [...process, ...listed.filter((i) => i.kind === 'spot')]);
  const file = saveDocument(doc);
  const plates: PlateRaster[] = [];
  let width = 0;
  let height = 0;
  for (const plate of made.plates) {
    const picture = await ctx.host.rasterize!(file, plate.page, dpi);
    width = picture.width;
    height = picture.height;
    const data = new Uint8Array(width * height);
    let used = plate.kind === 'spot';
    for (let i = 0; i < data.length; i++) {
      data[i] = 255 - picture.data[i * 4];
      if (data[i]) used = true;
    }
    if (used) plates.push({ name: plate.name, kind: plate.kind, alternate: plate.alternate, data });
  }
  return { width, height, plates, notes: made.notes };
}

custom({ id: 'production.plates', title: 'Separations', group: 'Print Production', summary: 'Draws the plate of each ink on a page, with overprinting, and says how much ink each puts down.', needs: ['rasterize'], params: [
  { name: 'page', type: 'number', label: 'Page', default: 1 },
  { name: 'dpi', type: 'number', label: 'Resolution (dpi)', default: 100 },
] }, async (bytes, p, ctx) => {
  const { width, height, plates, notes } = await drawPlates(bytes, (p.page as number) - 1, p.dpi as number, ctx);
  const inks = plates.map((plate) => {
    let total = 0;
    let most = 0;
    for (const v of plate.data) {
      total += v;
      if (v > most) most = v;
    }
    return { name: plate.name, kind: plate.kind, alternate: plate.alternate, coverage: Math.round((total / (plate.data.length || 1) / 255) * 10000) / 100, highest: Math.round((most / 255) * 100) };
  });
  // Black shows full ink on the pictures, as on film.
  const ink = totalAreaCoverage(plates.map((plate) => plate.data.map((v) => 255 - v)), width, height);
  const stem = baseName(ctx.fileName);
  return {
    files: plates.map((plate) => ({ name: `${stem}-${plate.name.replace(/[^\w.-]+/g, '_')}.png`, data: encodePng({ width, height, components: 1, data: plate.data.map((v) => 255 - v) }), mime: 'image/png' })),
    report: { width, height, dpi: p.dpi, inks, totalInk: { highest: Math.round(ink.max * 10) / 10, average: Math.round(ink.avg * 10) / 10 }, notes },
  };
});

custom({ id: 'production.overprintPreview', title: 'Overprint preview', group: 'Print Production', summary: 'Shows a page as its plates print together, with overprinting and with only the inks chosen.', needs: ['rasterize'], params: [
  { name: 'page', type: 'number', label: 'Page', default: 1 },
  { name: 'dpi', type: 'number', label: 'Resolution (dpi)', default: 100 },
  { name: 'inks', type: 'json', label: 'Inks to show', help: 'Their names. All of them if left out.' },
] }, async (bytes, p, ctx) => {
  const { width, height, plates } = await drawPlates(bytes, (p.page as number) - 1, p.dpi as number, ctx);
  const wanted = p.inks as string[] | undefined;
  const shown = wanted ? plates.filter((plate) => wanted.includes(plate.name)) : plates;
  const rgba = compositePlates(width, height, shown);
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    rgb[i * 3] = rgba[i * 4];
    rgb[i * 3 + 1] = rgba[i * 4 + 1];
    rgb[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return { files: [{ name: `${baseName(ctx.fileName)}-preview.png`, data: encodePng({ width, height, components: 3, data: rgb }), mime: 'image/png' }], report: { width, height, inks: shown.map((plate) => plate.name) } };
});

edit({ id: 'production.aliasInks', title: 'Map inks', group: 'Print Production', summary: 'Prints one spot ink on another\'s plate, as in the Ink Manager.', params: [{ name: 'aliases', type: 'json', label: 'Inks to map', required: true, help: 'For example {"PANTONE 185 C":"Red"}.' }] }, (doc, p) => ({ changed: aliasInks(doc, p.aliases as Record<string, string>) }));

const textOfFile = (file: unknown): string => new TextDecoder('utf-8', { fatal: false }).decode(asBytes(file));

custom({ id: 'production.readJobTicket', title: 'Read job ticket', group: 'Print Production', summary: 'Reads a JDF job ticket: what it asks for, on what, and how many.', creates: true, params: [{ name: 'file', type: 'file', label: 'JDF file', required: true, accept: '.jdf,.xml' }] }, (_b, p) => {
  try {
    return { report: readJobTicket(textOfFile(p.file)) };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

custom({ id: 'production.readJobOptions', title: 'Read Distiller settings', group: 'Print Production', summary: 'Reads a .joboptions file, saying what it asks for.', creates: true, params: [{ name: 'file', type: 'file', label: 'Settings file', required: true, accept: '.joboptions' }] }, (_b, p) => {
  try {
    return { report: readJobOptions(textOfFile(p.file)) };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'production.convertColors', title: 'Convert colors', group: 'Print Production', summary: 'Converts colors and images to CMYK, RGB or gray, through an ICC profile if one is given.', params: [PAGES, { name: 'target', type: 'enum', label: 'To', default: 'DeviceCMYK', choices: ['DeviceCMYK', 'DeviceRGB', 'DeviceGray'] }, { name: 'profile', type: 'file', label: 'ICC profile to convert to', accept: '.icc,.icm' }, { name: 'intent', type: 'enum', label: 'Rendering intent', default: 'relative', choices: [{ value: 'relative', label: 'Relative colorimetric' }, { value: 'perceptual', label: 'Perceptual' }, { value: 'saturation', label: 'Saturation' }, { value: 'absolute', label: 'Absolute colorimetric' }] }, { name: 'blackPoint', type: 'boolean', label: 'Black point compensation', default: true }, { name: 'assumeCmyk', type: 'file', label: 'Profile for CMYK colors in the file', accept: '.icc,.icm' }, { name: 'assumeRgb', type: 'file', label: 'Profile for RGB colors in the file', accept: '.icc,.icm' }, { name: 'outputIntent', type: 'boolean', label: 'Record as the output intent' }, { name: 'preserveSpots', type: 'boolean', label: 'Keep spot colors', default: true }, { name: 'images', type: 'boolean', label: 'Also images', default: true }, { name: 'preserveBlack', type: 'boolean', label: 'Keep pure black', default: true }] }, (doc, p) => {
  const file = (v: unknown): Uint8Array | undefined => (v ? asBytes(v) : undefined);
  try {
    return convertColors(doc, { ...p, pages: pageIndices(doc, p.pages), profile: file(p.profile), assumeCmyk: file(p.assumeCmyk), assumeRgb: file(p.assumeRgb), blackPointCompensation: p.blackPoint } as never);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'production.spotsToProcess', title: 'Convert spots to process', group: 'Print Production', summary: 'Replaces spot inks with process builds, with optional ink aliases.', params: [{ name: 'aliases', type: 'json', label: 'Ink aliases', help: 'For example {"PMS 185":"PANTONE 185 C"}' }] }, (doc, p) => ({ converted: convertSpotsToProcess(doc, (p.aliases as never) ?? {}) }));

edit({ id: 'production.hairlines', title: 'Fix hairlines', group: 'Print Production', summary: 'Thickens lines too thin to print.', params: [PAGES, { name: 'threshold', type: 'number', label: 'Thinner than', default: 0.25 }, { name: 'replaceWith', type: 'number', label: 'Make', default: 0.5 }] }, (doc, p) => ({ fixed: fixHairlines(doc, { threshold: p.threshold as number, replaceWith: p.replaceWith as number, pages: pageIndices(doc, p.pages) }) }));

edit({ id: 'production.marks', title: 'Add printer marks', group: 'Print Production', summary: 'Adds trim and bleed marks, registration, color bars and page information.', params: [{ name: 'trimMarks', type: 'boolean', label: 'Trim marks', default: true }, { name: 'bleedMarks', type: 'boolean', label: 'Bleed marks', default: true }, { name: 'registrationMarks', type: 'boolean', label: 'Registration marks', default: true }, { name: 'colorBars', type: 'boolean', label: 'Color bars', default: true }, { name: 'pageInfo', type: 'boolean', label: 'Page information', default: true }, { name: 'bleed', type: 'number', label: 'Bleed', default: 9 }] }, (doc, p) => ({ pages: addPrinterMarks(doc, p as never) }));

edit({ id: 'production.trapped', title: 'Set trapping state', group: 'Print Production', summary: 'Records whether the file has been trapped.', params: [{ name: 'state', type: 'enum', label: 'State', default: 'False', choices: ['True', 'False', 'Unknown'] }] }, (doc, p) => setTrapped(doc, p.state as never));

edit({ id: 'production.trap', title: 'Trap colors', group: 'Print Production', summary: 'Closes the gaps a slip of the plates would show between colors, by the settings of a trap preset, and marks the file as trapped.', params: [
  PAGES,
  { name: 'defaultWidth', type: 'number', label: 'Trap width in points', default: DEFAULT_TRAP_PRESET.defaultWidth },
  { name: 'blackWidth', type: 'number', label: 'Trap width by black, in points', default: DEFAULT_TRAP_PRESET.blackWidth },
  { name: 'stepLimit', type: 'number', label: 'How different colors must be, percent', default: DEFAULT_TRAP_PRESET.stepLimit },
  { name: 'blackColorLimit', type: 'number', label: 'Black from this much ink, percent', default: DEFAULT_TRAP_PRESET.blackColorLimit },
  { name: 'blackDensityLimit', type: 'number', label: 'Black from this density', default: DEFAULT_TRAP_PRESET.blackDensityLimit },
  { name: 'trapColorReduction', type: 'number', label: 'Trap color kept, percent', default: DEFAULT_TRAP_PRESET.trapColorReduction },
  { name: 'imageTrap', type: 'enum', label: 'Traps by images', default: DEFAULT_TRAP_PRESET.imageTrap, choices: ['Neutral', 'Normal', 'Spread', 'Choke'] },
  { name: 'join', type: 'enum', label: 'Corners', default: DEFAULT_TRAP_PRESET.join, choices: ['Miter', 'Round', 'Bevel'] },
  { name: 'end', type: 'enum', label: 'Ends', default: DEFAULT_TRAP_PRESET.end, choices: ['Miter', 'Overlap'] },
  { name: 'inks', type: 'json', label: 'Ink density and type', help: 'For example {"PANTONE 185 C":{"density":0.9,"type":"Normal"},"Varnish":{"type":"Transparent"}}' },
] }, (doc, p) => {
  const { pages, inks, ...settings } = p;
  return trapDocument(doc, { ...DEFAULT_TRAP_PRESET, ...settings } as never, { pages: pageIndices(doc, pages), inks: inks as never });
});

read({ id: 'production.inspect', title: 'Object inspector', group: 'Print Production', summary: 'What is painted at a point of a page, from the top down, with its colors, inks and overprinting.', params: [
  { name: 'page', type: 'number', label: 'Page', default: 1 },
  { name: 'x', type: 'number', label: 'X in points', required: true },
  { name: 'y', type: 'number', label: 'Y in points', required: true },
] }, (doc, p) => inspectPoint(doc, (p.page as number) - 1, p.x as number, p.y as number));

read({ id: 'production.trapPreset', title: 'Default trap preset', group: 'Print Production', summary: 'The default trapping settings.', params: [] }, () => DEFAULT_TRAP_PRESET);

read({ id: 'production.transparency', title: 'Analyze transparency', group: 'Print Production', summary: 'Shows which pages use transparency, as Flattener Preview does.', params: [] }, (doc) => analyzeTransparency(doc));

/**
 * Flattens pages, keeping what is not transparent as it was. Pictures take the place of what overlaps, in the page's inks
 * if it has them, and the plates or pictures for them come from the renderer.
 */
async function flattenKeepingVectors(bytes: Uint8Array, pages: number[], dpi: number, ctx: RunContext): Promise<{ bytes: Uint8Array; report: Array<{ page: number; solid: number; tiles: number; area: number }> }> {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const report: Array<{ page: number; solid: number; tiles: number; area: number }> = [];
  for (const pageIndex of pages) {
    const plan = planFlatten(doc, pageIndex);
    if (!plan.solid.length && !plan.clusters.length && !plan.unseen.length) continue;
    const tiles: FlattenTile[] = [];
    if (plan.clusters.length) {
      // The pictures come from a copy with only the page itself in it, comments and fields staying live.
      const copy = PdfDocument.load(saveDocument(doc), loadOptions(ctx));
      pagesOf(copy).page(pageIndex).dict.delete('Annots');
      if (plan.printColors) await readHardImages(copy, [pageIndex], ctx);
      const spots = listInks(copy, pageIndex).filter((i) => i.kind === 'spot');
      const process = PROCESS_INKS.map((name) => ({ name, kind: 'process' as const }));
      // One drawing, up to the last of them, serves them all, however many a page has. Anything drawn later over an earlier
      // area is opaque, or it would be part of that area, so it comes out the same when drawn on top of the picture again.
      const cutPage = addCutPage(copy, pageIndex, Math.max(...plan.clusters.map((c) => c.cut)));
      const plateList = plan.printColors ? addPlatePages(copy, cutPage, [...process, ...spots]).plates : [];
      const file = saveDocument(copy);
      const pictures = [];
      for (const plate of plateList) pictures.push({ plate, picture: await ctx.host.rasterize!(file, plate.page, dpi) });
      const whole = plan.printColors ? null : await ctx.host.rasterize!(file, cutPage, dpi);
      const crop = pagesOf(doc).cropBox(pagesOf(doc).page(pageIndex).dict);
      const k = dpi / 72;
      for (let n = 0; n < plan.clusters.length; n++) {
        const r = plan.clusters[n].rect;
        const px0 = Math.max(0, Math.floor((r.x0 - crop.x0) * k));
        const py0 = Math.max(0, Math.floor((crop.y1 - r.y1) * k));
        const px1 = Math.ceil((Math.min(r.x1, crop.x1) - crop.x0) * k);
        const py1 = Math.ceil((crop.y1 - Math.max(r.y0, crop.y0)) * k);
        const w = Math.max(1, px1 - px0);
        const h = Math.max(1, py1 - py0);
        const rect = { x0: crop.x0 + px0 / k, y0: crop.y1 - (py0 + h) / k, x1: crop.x0 + (px0 + w) / k, y1: crop.y1 - py0 / k };
        const area = (source: { width: number; data: Uint8Array | Uint8ClampedArray }, channel: number, invert: boolean): Uint8Array => {
          const out = new Uint8Array(w * h);
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const v = source.data[((py0 + y) * source.width + px0 + x) * 4 + channel] ?? 255;
              out[y * w + x] = invert ? 255 - v : v;
            }
          }
          return out;
        };
        let image;
        if (whole) {
          const rgb = new Uint8Array(w * h * 3);
          for (let c = 0; c < 3; c++) {
            const channel = area(whole, c, false);
            for (let i = 0; i < w * h; i++) rgb[i * 3 + c] = channel[i];
          }
          image = tileFromRgb(doc, w, h, rgb);
        } else {
          image = tileFromPlates(doc, { width: w, height: h, plates: pictures.map(({ plate, picture }) => ({ name: plate.name, kind: plate.kind, alternate: plate.alternate, data: area(picture, 0, true) })) });
        }
        tiles.push({ image, rect });
      }
    }
    applyFlatten(doc, plan, tiles);
    report.push({
      page: pageIndex + 1,
      solid: plan.solid.length,
      tiles: tiles.length,
      area: Math.round(tiles.reduce((a, t) => a + (t.rect.x1 - t.rect.x0) * (t.rect.y1 - t.rect.y0), 0)),
    });
  }
  return { bytes: saveDocument(doc), report };
}

async function flattenTransparentPages(bytes0: Uint8Array, pages: unknown, dpi: number, ctx: RunContext, opts: { comments?: boolean; only?: number[]; everyPage?: boolean } = {}): Promise<{ bytes: Uint8Array; flattened: number[]; skipped: number[] }> {
  let bytes = bytes0;
  if (opts.comments && opts.only?.length) {
    // Comments may have their own transparency, so where that matters they become part of the page.
    const merged = PdfDocument.load(bytes, loadOptions(ctx));
    flattenAnnotations(merged, { pages: opts.only });
    bytes = saveDocument(merged);
  }
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const chosen = new Set(pageIndices(doc, pages));
  const targets = opts.only ?? analyzeTransparency(doc).filter((r) => r.usesTransparency && chosen.has(r.pageIndex)).map((r) => r.pageIndex);
  if (!targets.length) return { bytes, flattened: [], skipped: [] };
  const flat = await flattenKeepingVectors(bytes, opts.everyPage ? pagesOf(doc).list().map((_, i) => i) : targets, dpi, ctx);
  // A group on a page with nothing transparent in it has nothing left to flatten, but it should go all the same.
  const done = PdfDocument.load(flat.bytes, loadOptions(ctx));
  for (const i of targets) pagesOf(done).page(i).dict.delete('Group');
  const changed = new Set([...targets, ...flat.report.map((r) => r.page - 1)]);
  return { bytes: saveDocument(done), flattened: [...changed].sort((a, b) => a - b).map((i) => i + 1), skipped: [] };
}

custom({ mutates: true, id: 'production.flatten', title: 'Flatten transparency', group: 'Print Production', summary: 'Removes transparency, turning into pictures only what overlaps, and keeping everything else as paths and text, in the same inks.', needs: ['rasterize'], params: [
  PAGES,
  { name: 'dpi', type: 'number', label: 'Resolution of what becomes pictures (dpi)', default: 300 },
  { name: 'wholePage', type: 'boolean', label: 'Turn whole pages into pictures' },
] }, async (bytes, p, ctx) => {
  if (p.wholePage) {
    const doc = PdfDocument.load(bytes, loadOptions(ctx));
    const chosen = new Set(pageIndices(doc, p.pages));
    const targets = analyzeTransparency(doc).filter((r) => r.usesTransparency && chosen.has(r.pageIndex)).map((r) => r.pageIndex);
    if (!targets.length) return { bytes, report: { flattened: [], skipped: [] }, message: 'No page needs flattening' };
    const bare = PdfDocument.load(bytes, loadOptions(ctx));
    for (const i of targets) pagesOf(bare).page(i).dict.delete('Annots');
    const source = saveDocument(bare);
    const flattened: number[] = [];
    const skipped: number[] = [];
    for (const i of targets) {
      const picture = await ctx.host.rasterize!(source, i, p.dpi as number);
      (flattenPageToImage(doc, i, picture) ? flattened : skipped).push(i + 1);
    }
    return { bytes: saveDocument(doc), report: { flattened, skipped }, message: `Flattened ${flattened.length} of ${targets.length} pages${skipped.length ? `. Rotated pages were left alone: ${skipped.join(', ')}` : ''}` };
  }
  const r = await flattenTransparentPages(bytes, p.pages, p.dpi as number, ctx);
  if (!r.flattened.length) return { bytes, report: { flattened: [], skipped: [] }, message: 'No page needs flattening' };
  return { bytes: r.bytes, report: { flattened: r.flattened, skipped: r.skipped }, message: `Flattened ${r.flattened.length} pages` };
});

// ------------------------------------------------------------------ rich media

const MEDIA_SETTINGS = [
  { name: 'autoplay', type: 'boolean' as const, label: 'Start when the page opens', help: 'Readers can refuse this. Folio does, unless someone allows it in Preferences.' },
  { name: 'repeat', type: 'number' as const, label: 'Times through', help: '0 for as long as it stays on the page' },
  { name: 'volume', type: 'number' as const, label: 'Volume, 0 to 100' },
  { name: 'controls', type: 'boolean' as const, label: 'Show controls' },
  { name: 'fit', type: 'enum' as const, label: 'Fit', choices: [{ value: 'meet', label: 'Show all of it' }, { value: 'slice', label: 'Fill the box, cropping' }, { value: 'fill', label: 'Stretch to the box' }, { value: 'scroll', label: 'Actual size' }, { value: 'hidden', label: 'Sound only' }] },
  { name: 'start', type: 'number' as const, label: 'Begin at, in seconds' },
  { name: 'end', type: 'number' as const, label: 'End at, in seconds' },
];

const mediaSettings = (p: Record<string, unknown>): Partial<MediaPlay> => {
  const out: Record<string, unknown> = {};
  for (const { name } of MEDIA_SETTINGS) if (p[name] !== undefined) out[name] = p[name];
  if (out.volume !== undefined && (Number(out.volume) < 0 || Number(out.volume) > 100)) throw new UsageError('Volume goes from 0 to 100');
  if (out.repeat !== undefined && Number(out.repeat) < 0) throw new UsageError('Times through cannot be below 0');
  return out as Partial<MediaPlay>;
};

edit({ id: 'media.add', title: 'Add video or sound', group: 'Edit', summary: 'Places a clip on the page, in the file or playing from a web address, with a poster and settings for how it plays.', params: [{ name: 'file', type: 'file', label: 'Clip', accept: 'video/*,audio/*' }, { name: 'url', type: 'string', label: 'Or a web address to play from' }, { name: 'fileName', type: 'string', label: 'File name' }, { name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }, { name: 'title', type: 'string', label: 'Title' }, ...MEDIA_SETTINGS] }, (doc, p) => {
  if (!p.file && !p.url) throw new UsageError('Give a clip, or a web address to play one from');
  if (p.file && !p.fileName) throw new UsageError('A clip needs a file name, which is how its kind is known');
  return { id: addMedia(doc, (p.page as number) - 1, p.rect as never, { fileName: p.fileName as string | undefined, data: p.file ? asBytes(p.file) : undefined, url: p.file ? undefined : (p.url as string), title: p.title as string | undefined, play: mediaSettings(p) }) };
});

edit({ id: 'media.settings', title: 'Change how a clip plays', group: 'Edit', summary: 'Sets whether a clip starts by itself, repeats, shows controls, how loud it is, and which part of it plays.', params: [{ name: 'id', type: 'string', label: 'Clip id', required: true }, ...MEDIA_SETTINGS] }, (doc, p) => {
  if (!setMediaPlay(doc, p.id as string, mediaSettings(p))) throw new UsageError(`There is no clip "${p.id}"`);
});

read({ id: 'media.list', title: 'List video and sound', group: 'Edit', summary: 'Clips placed on pages.', params: [] }, (doc) => listMedia(doc));

read({ id: 'media.list3d', title: 'List 3D models', group: 'Edit', summary: 'U3D and PRC models in the document, with their views.', params: [] }, (doc) => list3D(doc));

custom({ id: 'media.extract3d', title: 'Save a 3D model', group: 'Edit', summary: 'Saves a 3D model as a file, for a 3D viewer.', params: [{ name: 'id', type: 'string', label: 'Model id', required: true }] }, (bytes, p, ctx) => {
  const model = read3D(PdfDocument.load(bytes, loadOptions(ctx)), p.id as string);
  if (!model) throw new UsageError(`There is no 3D model with the id ${p.id as string}`);
  return { files: [{ name: model.fileName ?? `model.${model.format.toLowerCase()}`, data: model.bytes, mime: 'application/octet-stream' }], message: `Saved a ${model.format} model` };
});

/** A 3D model of the document read into world-placed meshes as one of the PDF's views shows it (the one it opens with, unless another
 * is named), in a configuration where one is named, with the camera and how the view draws it; or a plain reason it cannot be. */
function model3dOf(doc: PdfDocument, id: string, configuration?: unknown, viewName?: unknown): { geometry: Geometry3d; format: string; fileName?: string; view?: View3d; camera: Camera3d } {
  const model = read3D(doc, id);
  if (!model) throw new UsageError(`There is no 3D model with the id ${id}`);
  const wanted = typeof configuration === 'string' && configuration !== '' ? configuration : undefined;
  const named = typeof viewName === 'string' && viewName !== '' ? viewName : undefined;
  let view: View3d | undefined = model.defaultView >= 0 ? model.views[model.defaultView] : undefined;
  if (named !== undefined) {
    view = model.views.find((v) => v.name === named) ?? model.views.find((v) => v.internalName === named);
    if (!view) throw new UsageError(model.views.length ? `The model has no view "${named}"; it has ${model.views.map((v) => `"${v.name}"`).join(', ')}` : 'The PDF gives the model no views to choose from');
  }
  let geometry: Geometry3d;
  try {
    geometry = modelGeometry(model.bytes, model.format, { configuration: wanted, view, views: model.views });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (wanted !== undefined && !geometry.configurations?.includes(wanted))
    throw new UsageError(geometry.configurations?.length ? `The model has no configuration "${wanted}"; it has ${geometry.configurations.map((c) => `"${c}"`).join(', ')}` : 'The model has no configurations to choose from');
  const camera = cameraFor(view, geometry);
  geometry.presentation = { views: model.views.map((v) => v.name), camera };
  if (view) Object.assign(geometry.presentation, { view: view.name, background: view.background, renderMode: view.renderMode, crease: view.crease, lighting: view.lighting });
  for (const k of Object.keys(geometry.presentation) as Array<keyof typeof geometry.presentation>) if (geometry.presentation[k] === undefined) delete geometry.presentation[k];
  return { geometry, format: model.format, fileName: model.fileName, view, camera };
}

const MODEL_ID: ParamSpec = { name: 'id', type: 'string', label: 'Model id', required: true, help: 'As List 3D models gives it' };
const MODEL_CONFIGURATION: ParamSpec = { name: 'configuration', type: 'string', label: 'Configuration', help: 'For a model made in several configurations, as Describe a 3D model lists them; else the one the view shows, else the default one. One the view hides shows its parts as the first of the other views that shows it does' };
const MODEL_VIEW_NAME: ParamSpec = { name: 'view', type: 'string', label: 'View', help: 'One of the views the PDF gives the model, as List 3D models names them; the one it opens with otherwise. It sets the camera, which parts show and where, and the configuration' };
const MODEL_PICTURE: ParamSpec[] = [
  { name: 'width', type: 'number', label: 'Width, pixels', default: 800 },
  { name: 'height', type: 'number', label: 'Height, pixels', default: 600 },
  { name: 'yaw', type: 'number', label: 'Turn, degrees', help: 'With Tilt, a camera turned about the model’s Z axis, in place of the view’s camera (35 if only Tilt is given)' },
  { name: 'pitch', type: 'number', label: 'Tilt, degrees', help: 'With Turn, a camera raised above the model, in place of the view’s camera (25 if only Turn is given)' },
];

/** The camera a picture of the model is drawn from: one turned and tilted where either is given, else the view's. */
const pictureCamera = (m: { geometry: Geometry3d; camera: Camera3d }, p: Record<string, unknown>): Camera3d =>
  typeof p.yaw === 'number' || typeof p.pitch === 'number' ? turntableCamera(m.geometry, typeof p.yaw === 'number' ? p.yaw : 35, typeof p.pitch === 'number' ? p.pitch : 25) : m.camera;

read({ id: 'media.model3d', title: 'Describe a 3D model', group: 'Edit', summary: 'Reads a U3D or PRC model as a view of the PDF shows it, and gives its size, surface area, volume, whether it has colors, and its lines and points.', params: [MODEL_ID, MODEL_VIEW_NAME, MODEL_CONFIGURATION] }, (doc, p) => {
  const m = model3dOf(doc, p.id as string, p.configuration, p.view);
  return { id: p.id, fileName: m.fileName, ...summarize3d(m.geometry), views: m.geometry.presentation?.views ?? [], camera: m.camera };
});

custom({ id: 'media.export3d', title: 'Save a 3D model as OBJ or STL', group: 'Edit', summary: 'Writes a U3D or PRC model out for other 3D tools, each part where the model, or a view of the PDF, puts it.', params: [MODEL_ID, { name: 'as', type: 'enum', label: 'Format', default: 'obj', choices: ['obj', 'stl'] }, MODEL_VIEW_NAME, MODEL_CONFIGURATION] }, (bytes, p, ctx) => {
  const m = model3dOf(PdfDocument.load(bytes, loadOptions(ctx)), p.id as string, p.configuration, p.view);
  const as = p.as === 'stl' ? 'stl' : 'obj';
  const data = as === 'stl' ? toStl(m.geometry) : new TextEncoder().encode(toObj(m.geometry));
  const s = summarize3d(m.geometry);
  return { files: [{ name: `${(m.fileName ?? 'model').replace(/\.[^.]+$/, '')}.${as}`, data, mime: as === 'stl' ? 'model/stl' : 'model/obj' }], message: `Saved ${s.faces} faces as ${as.toUpperCase()}${m.view ? `, as the view "${m.view.name}" shows them` : ''}${s.partial ? ', as far as the model could be read' : ''}` };
});

custom({ id: 'media.picture3d', title: 'Picture a 3D model', group: 'Edit', summary: 'Draws a U3D or PRC model as a view of the PDF shows it, or turned and tilted, shaded, as a PNG picture.', params: [MODEL_ID, MODEL_VIEW_NAME, ...MODEL_PICTURE, MODEL_CONFIGURATION] }, (bytes, p, ctx) => {
  const m = model3dOf(PdfDocument.load(bytes, loadOptions(ctx)), p.id as string, p.configuration, p.view);
  const width = Math.max(16, Math.min(4096, Math.round(p.width as number)));
  const height = Math.max(16, Math.min(4096, Math.round(p.height as number)));
  const picture = drawModel(m.geometry, width, height, pictureCamera(m, p), drawOptionsOf(m.geometry.presentation));
  return { files: [{ name: `${(m.fileName ?? 'model').replace(/\.[^.]+$/, '')}.png`, data: encodePng({ width, height, components: 3, data: picture.data }), mime: 'image/png' }] };
});

custom({ id: 'media.geometry3d', title: 'Model faces for the 3D view', group: 'Edit', summary: "A model's faces, lines, colors and size as a view of the PDF shows them, with its camera, packed for Folio's 3D view.", params: [MODEL_ID, MODEL_VIEW_NAME, MODEL_CONFIGURATION] }, (bytes, p, ctx) => {
  const m = model3dOf(PdfDocument.load(bytes, loadOptions(ctx)), p.id as string, p.configuration, p.view);
  return { files: [{ name: 'model.f3d', data: packGeometry(m.geometry), mime: 'application/octet-stream' }] };
});

read({ id: 'measure.model3d', title: 'Measure on a 3D model', group: 'Measure', summary: 'Finds the points of a 3D model under places in a picture of it, as a view of the PDF shows it or turned and tilted, and the distances between them.', params: [MODEL_ID, { name: 'points', type: 'json', label: 'Places', required: true, help: '[x0,y0,x1,y1,...] in pixels of the picture' }, MODEL_VIEW_NAME, ...MODEL_PICTURE, MODEL_CONFIGURATION] }, (doc, p) => {
  const m = model3dOf(doc, p.id as string, p.configuration, p.view);
  const xy = p.points as number[];
  if (!Array.isArray(xy) || xy.length < 2 || xy.length % 2) throw new UsageError('Places are pairs of numbers: x and y in pixels of the picture');
  const camera = pictureCamera(m, p);
  const points = [];
  for (let i = 0; i < xy.length; i += 2) {
    const ray = rayAt(m.geometry, camera, p.width as number, p.height as number, xy[i], xy[i + 1]);
    const hit = hitModel(m.geometry, ray.from, ray.dir);
    points.push(hit ? { at: [xy[i], xy[i + 1]], point: hit.point, mesh: m.geometry.meshes[hit.mesh].name } : { at: [xy[i], xy[i + 1]], point: null });
  }
  const legs: Array<{ units: number; metres?: number }> = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].point;
    const b = points[i].point;
    if (a && b) legs.push(distance3d(a as [number, number, number], b as [number, number, number], m.geometry.unitsScale));
  }
  return { points, legs, total: legs.reduce((s, l) => s + l.units, 0), unitsScale: m.geometry.unitsScale, view: m.view?.name, camera };
});

edit({ id: 'media.add3d', title: 'Add a 3D model', group: 'Edit', summary: 'Puts a U3D or PRC model on a page, with a picture of it for readers that do not show 3D.', params: [{ name: 'file', type: 'file', label: 'U3D or PRC model', accept: '.u3d,.prc', required: true }, { name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }, { name: 'title', type: 'string', label: 'Title' }] }, (doc, p) => {
  try {
    return { id: add3dModel(doc, (p.page as number) - 1, p.rect as never, asBytes(p.file), { title: p.title as string | undefined }) };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

read({ id: 'measure.geoMaps', title: 'List maps', group: 'Measure', summary: 'Parts of pages registered to the earth, with their reference points.', params: [{ name: 'page', type: 'number', label: 'Page' }] }, (doc, p) => listGeoViewports(doc, p.page !== undefined ? (p.page as number) - 1 : undefined));

read({ id: 'measure.geo', title: 'Measure on a map', group: 'Measure', summary: 'Gives latitude and longitude for points on a map, with the distance along them and the area inside.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'points', type: 'json', label: 'Points', required: true, help: '[x0,y0,x1,y1,...] in page coordinates' }] }, (doc, p) => {
  try {
    return measureGeo(doc, (p.page as number) - 1, p.points as number[]);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

read({ id: 'production.inkLimit', title: 'Check total ink', group: 'Print Production', summary: 'Finds text, shapes and pictures given more ink in CMYK than a limit.', params: [{ name: 'limit', type: 'number', label: 'Limit, percent', default: 300 }, PAGES] }, (doc, p) => checkInkLimit(doc, p.limit as number, pageIndices(doc, p.pages)));

custom({ id: 'media.extract', title: 'Save a clip', group: 'Edit', summary: 'Saves an embedded clip as a file.', params: [{ name: 'id', type: 'string', label: 'Clip id', required: true }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const item = listMedia(doc).find((m) => m.id === p.id);
  const data = item && readMedia(doc, item.id);
  if (!item || !data) throw new UsageError(`There is no clip "${p.id}"`);
  return { files: [{ name: item.fileName, data, mime: item.mimeType }] };
});

// ------------------------------------------------------------------ barcodes

const SYMBOLOGIES = ['PDF417', 'QRCode', 'DataMatrix', 'Code128', 'Code39', 'EAN13', 'UPCA', 'Aztec', 'ITF14'];

edit({ id: 'forms.barcode', title: 'Add barcode field', group: 'Forms', summary: 'Adds a field drawn as a barcode, filled from other fields if wanted.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'page', type: 'number', label: 'Page', default: 1 }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }, { name: 'symbology', type: 'enum', label: 'Symbology', default: 'PDF417', choices: SYMBOLOGIES }, { name: 'value', type: 'string', label: 'Value' }, { name: 'sources', type: 'json', label: 'Source fields' }] }, (doc, p) => addBarcodeField(doc, { name: p.name as string, pageIndex: (p.page as number) - 1, rect: p.rect as never, symbology: p.symbology as never, value: p.value as string | undefined, sources: p.sources as string[] | undefined }));

edit({ id: 'forms.barcodeRecompute', title: 'Update barcodes', group: 'Forms', summary: 'Re-encodes barcode fields from their source fields.', params: [] }, (doc) => ({ updated: recomputeBarcodes(doc) }));

edit({ id: 'edit.stampBarcode', title: 'Stamp barcode', group: 'Edit', summary: 'Places a fixed barcode on pages.', params: [{ name: 'symbology', type: 'enum', label: 'Symbology', default: 'Code128', choices: SYMBOLOGIES }, { name: 'text', type: 'string', label: 'Text', required: true }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }, PAGES] }, (doc, p) => {
  for (const i of pageIndices(doc, p.pages)) stampBarcode(doc, i, p.symbology as never, p.text as string, { rect: p.rect as never });
});

// ------------------------------------------------------------------ portfolio

custom({ id: 'portfolio.create', title: 'Create portfolio', group: 'Portfolio', summary: 'Bundles files of any type into one PDF package.', creates: true, params: [{ name: 'files', type: 'files', label: 'Files', required: true }, { name: 'names', type: 'json', label: 'Names', required: true }, { name: 'view', type: 'enum', label: 'Opening view', default: 'D', choices: [{ value: 'D', label: 'Details' }, { value: 'T', label: 'Tile' }, { value: 'H', label: 'Hidden' }] }, { name: 'coverText', type: 'string', label: 'Cover text' }] }, (_b, p) => {
  const doc = PdfDocument.create();
  createPortfolio(doc, { view: p.view as never, coverText: p.coverText as string | undefined });
  const names = p.names as string[];
  (p.files as Uint8Array[]).forEach((f, i) => addPortfolioItem(doc, names[i], asBytes(f)));
  return { bytes: saveDocument(doc) };
});

read({ id: 'portfolio.list', title: 'List portfolio files', group: 'Portfolio', summary: 'The files in a portfolio, with folders and fields.', params: [] }, (doc) => {
  const r = readPortfolio(doc);
  return { ...r, items: r.items.map(({ name, fileName, folder, description, size, values, mimeType }) => ({ name, fileName, folder, description, size, values, mimeType })) };
});

edit({ id: 'portfolio.add', title: 'Add file to portfolio', group: 'Portfolio', summary: 'Adds a file, optionally into a folder.', params: [{ name: 'file', type: 'file', label: 'File', required: true }, { name: 'fileName', type: 'string', label: 'Name', required: true }, { name: 'folder', type: 'string', label: 'Folder' }, { name: 'description', type: 'string', label: 'Description' }] }, (doc, p) => addPortfolioItem(doc, p.fileName as string, asBytes(p.file), { folder: p.folder as string | undefined, description: p.description as string | undefined }));

edit({ id: 'portfolio.remove', title: 'Remove from portfolio', group: 'Portfolio', summary: 'Removes a file.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }] }, (doc, p) => removePortfolioItem(doc, p.name as string));

edit({ id: 'portfolio.view', title: 'Set portfolio look', group: 'Portfolio', summary: 'Sets how a portfolio opens and sorts, its layout, and its colors.', params: [
  { name: 'view', type: 'enum', label: 'Layout', choices: [{ value: 'D', label: 'List, with details' }, { value: 'T', label: 'Tiles' }, { value: 'H', label: 'Cover page first' }] },
  { name: 'sortBy', type: 'string', label: 'Sort by' },
  { name: 'ascending', type: 'boolean', label: 'Ascending', default: true },
  { name: 'theme', type: 'enum', label: 'Theme', choices: Object.keys(PORTFOLIO_THEMES).map((value) => ({ value, label: value })) },
  { name: 'colors', type: 'json', label: 'Colors', help: 'Background, card background, card border, primary text and secondary text, as #rrggbb: {"background":"#102030"}' },
  { name: 'initialDocument', type: 'string', label: 'File to show first' },
] }, (doc, p) => {
  if (p.view) setPortfolioView(doc, p.view as never);
  if (p.sortBy) setPortfolioSort(doc, p.sortBy as string, p.ascending as boolean);
  if (p.theme || p.colors) setPortfolioColors(doc, { ...(p.theme ? PORTFOLIO_THEMES[p.theme as string] : {}), ...((p.colors as Record<string, string>) ?? {}) });
  if (p.initialDocument) setPortfolioInitial(doc, p.initialDocument as string);
});

custom({ id: 'portfolio.extract', title: 'Extract portfolio files', group: 'Portfolio', summary: 'Saves every file from a portfolio.', params: [] }, (bytes, _p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const items = readPortfolio(doc).items;
  return { files: items.flatMap((it) => {
    const data = readAttachment(doc, it.name);
    return data ? [{ name: it.fileName ?? it.name, data, mime: it.mimeType ?? 'application/octet-stream' }] : [];
  }) };
});

// ------------------------------------------------------------------ automate

custom({ id: 'workflow.actions', title: 'List workflow actions', group: 'Automate', summary: 'Steps available to a workflow.', creates: true, params: [] }, () => ({ report: listWorkflowActions() }));

custom({ id: 'workflow.builtins', title: 'List ready-made workflows', group: 'Automate', summary: 'Workflows that come with Folio.', creates: true, params: [] }, () => ({ report: BUILTIN_WORKFLOWS }));

custom({ mutates: true, id: 'workflow.run', title: 'Run workflow', group: 'Automate', summary: 'Runs a sequence of steps on a document, like an Action Wizard action.', params: [{ name: 'workflow', type: 'json', label: 'Workflow', help: 'A definition with "name" and "steps"; or give a ready-made name below.' }, { name: 'builtin', type: 'enum', label: 'Ready-made workflow', choices: BUILTIN_WORKFLOWS.map((w) => w.name) }] }, async (bytes, p, ctx) => {
  const wf = (p.workflow as never) ?? BUILTIN_WORKFLOWS.find((w) => w.name === p.builtin);
  if (!wf) throw new UsageError('Give a workflow definition or a ready-made workflow');
  const artifacts: Array<{ step: string; data: unknown }> = [];
  const host: Record<string, (b: Uint8Array, params: Record<string, unknown>) => Promise<Uint8Array>> = {};
  if (ctx.host.ocr) host.ocr = async (b, params) => (await ctx.host.ocr!(b, params)).bytes;
  if (ctx.host.script) {
    host.javascript = async (b, params) => {
      const doc = PdfDocument.load(b, loadOptions(ctx));
      const r = ctx.host.script!.run(doc, params.code as string, { fileName: ctx.fileName });
      if (!r.ok) throw new Error(r.error);
      artifacts.push({ step: 'javascript', data: { console: r.console, alerts: r.alerts, value: r.value } });
      return r.modified ? saveDocument(doc) : b;
    };
  }
  // Any command that changes a document can be a step, with the same settings as anywhere else.
  for (const c of allCommands()) {
    if (c.mutates && c.id !== 'workflow.run' && !c.needs?.some((n) => !ctx.host[n])) {
      host[c.id] = async (b, params) => (await runCommand(c.id, { bytes: b, params, fileName: ctx.fileName, password: ctx.password, host: ctx.host })).bytes ?? b;
    }
  }
  const r = await runWorkflow(bytes, wf, { fileName: ctx.fileName, password: ctx.password, log: () => {}, artifacts, host } as never);
  return { bytes: r.bytes, report: { ok: r.ok, results: r.results, artifacts }, failed: !r.ok };
});

custom({ id: 'production.jobTicket', title: 'Create job ticket', group: 'Print Production', summary: 'Writes a JDF job definition for sending this document to a print shop.', params: [
  { name: 'jobName', type: 'string', label: 'Job name' },
  { name: 'customer', type: 'string', label: 'Customer' },
  { name: 'quantity', type: 'number', label: 'Copies', default: 1 },
  { name: 'sides', type: 'enum', label: 'Sides', default: 'OneSided', choices: ['OneSided', 'TwoSidedHeadToHead', 'TwoSidedHeadToFoot'] },
  { name: 'binding', type: 'enum', label: 'Binding', default: 'None', choices: ['None', 'Saddle', 'Perfect', 'Spiral', 'Staple'] },
  { name: 'colorants', type: 'enum', label: 'Color', default: 'CMYK', choices: ['CMYK', 'Black'] },
] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const xml = buildJobTicket(doc, { ...p, fileName: ctx.fileName } as never);
  const stem = ctx.fileName.replace(/\.[^.]+$/, '');
  return { files: [{ name: `${stem}.jdf`, data: new TextEncoder().encode(xml), mime: 'application/vnd.cip4-jdf+xml' }], message: 'Wrote the job ticket' };
});

custom({ id: 'workflow.importSequence', title: 'Import action sequence', group: 'Automate', summary: 'Reads an Acrobat .sequ action file into a Folio workflow.', creates: true, params: [{ name: 'file', type: 'file', label: 'Sequence file', required: true, accept: '.sequ' }] }, (_b, p) => ({ report: importActionSequence(new TextDecoder().decode(asBytes(p.file))) }));

custom({ id: 'spell.check', title: 'Check spelling', group: 'Edit', summary: 'Finds misspellings in page text, comments and form fields.', needs: ['spell'], params: [PAGES, { name: 'languages', type: 'json', label: 'Languages', default: ['en'], help: 'For example ["en","de"]. A word is right if any of them has it.' }, { name: 'ignoreWords', type: 'json', label: 'Words to leave alone', default: [] }, { name: 'aff', type: 'file', label: 'Dictionary rules, for this check only', accept: '.aff' }, { name: 'dic', type: 'file', label: 'Dictionary words, for this check only', accept: '.dic' }, { name: 'comments', type: 'boolean', label: 'Comments', default: true }, { name: 'fields', type: 'boolean', label: 'Form fields', default: true }, { name: 'pageText', type: 'boolean', label: 'Page text', default: true }] }, async (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  return { report: await ctx.host.spell!(doc, { ...p, pages: pageIndices(doc, p.pages) }) };
});

custom({ id: 'spell.languages', title: 'Spelling dictionaries', group: 'Edit', summary: 'Lists the languages there are dictionaries for.', creates: true, needs: ['spellLanguages'], params: [] }, async (_b, _p, ctx) => ({ report: { languages: await ctx.host.spellLanguages!() } }));

custom({ id: 'spell.addDictionary', title: 'Add a spelling dictionary', group: 'Edit', summary: 'Keeps a Hunspell dictionary from .aff and .dic files for later checks.', creates: true, needs: ['installDictionary'], params: [
  { name: 'language', type: 'string', label: 'Language', required: true, help: 'A short name for it, such as de or pt-BR' },
  { name: 'aff', type: 'file', label: 'Rules (.aff)', required: true, accept: '.aff' },
  { name: 'dic', type: 'file', label: 'Words (.dic)', required: true, accept: '.dic' },
] }, async (_b, p, ctx) => {
  const language = String(p.language).trim();
  if (!/^[A-Za-z]{2,8}([-_][A-Za-z0-9]{2,8})*$/.test(language)) throw new UsageError(`"${language}" is not a language name. Use one such as de or pt-BR.`);
  await ctx.host.installDictionary!(language, asBytes(p.aff), asBytes(p.dic));
  return { report: { language }, message: `Added a dictionary for ${language}` };
});

edit({ id: 'spell.fix', title: 'Correct a word', group: 'Edit', summary: 'Changes a misspelled word in page text, a comment or a form field, here or everywhere.', params: [
  { name: 'word', type: 'string', label: 'Word', required: true },
  { name: 'replacement', type: 'string', label: 'Change to', required: true },
  { name: 'where', type: 'enum', label: 'Where it is', default: 'page', choices: [{ value: 'page', label: 'Page text' }, { value: 'comment', label: 'A comment' }, { value: 'field', label: 'A form field' }] },
  { name: 'page', type: 'number', label: 'Page', help: 'Every page if left out' },
  { name: 'owner', type: 'string', label: 'Comment id or field name' },
] }, (doc, p) => {
  const word = String(p.word);
  const replacement = String(p.replacement);
  // Whole words only, so that correcting "teh" leaves "tehran" alone.
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\d])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{M}\\d])`, 'gu');
  const swap = (text: string): { text: string; count: number } => {
    let count = 0;
    return { text: text.replace(pattern, () => (count++, replacement)), count };
  };
  let changed = 0;
  if (p.where === 'comment') {
    for (const a of listAnnotations(doc)) {
      if (p.owner && a.id !== p.owner) continue;
      if (p.page !== undefined && a.pageIndex !== (p.page as number) - 1) continue;
      const r = swap(a.contents ?? '');
      if (r.count && updateAnnotation(doc, a.id, { contents: r.text })) changed += r.count;
    }
  } else if (p.where === 'field') {
    for (const f of listFields(doc)) {
      if (f.type !== 'text' || typeof f.value !== 'string' || (p.owner && f.name !== p.owner)) continue;
      const r = swap(f.value);
      if (r.count && setFieldValue(doc, f.name, r.text)) changed += r.count;
    }
  } else {
    for (const i of pageIndices(doc, p.page === undefined ? undefined : String(p.page))) {
      for (const block of buildEditModel(doc, i).blocks) {
        const r = swap(block.text);
        if (r.count && applyTextEdit(doc, i, block.id, { text: r.text })) changed += r.count;
      }
    }
  }
  if (!changed) throw new UsageError(`"${word}" was not found there`);
  return { changed };
});
