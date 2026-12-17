import {
  readPageTransitions, AddedKind, removeAddedContent, PdfDocument, saveDocument, pagesOf, PAGE_SIZES, combineDocuments, extractPages, insertPages, replacePages, splitDocument, setPageBox, rotatePages, reverseOrder, nUp, booklet, shrinkPage, resizePages,
  addWatermark, addBackground, addHeaderFooter, addPageNumbers, formatPageNumber, stampText, stampImage, addTextBox, addImage, buildEditModel, applyTextEdit, editTextBlock, deleteObject, moveObject, rotateObject, flipObject, resizeObject, cropObject, replaceImage, setObjectOpacity, alignObjects, findText,
  readBookmarks, writeBookmarks, bookmarksFromHeadings, readPageLabelRanges, writePageLabelRanges, pageLabels, readNamedDestinations, setNamedDestination, removeNamedDestination,
  listAttachments, addAttachment, removeAttachment, readAttachment, listLayers, setLayerVisibility, addLayer, flattenLayers, mergeLayers, importLayer, drawSvgOnPage, readInitialView, writeInitialView, setPageTransition, readThreads, addThread,
  readInfo, writeInfo, readXmp, summarize, fontInventory, parsePageRange, extractPageText,
  listPageTemplates, addPageTemplate, setPageTemplateHidden, spawnPageFromTemplate, removePageTemplate, readImageObject, restyleDocument, DOCUMENT_THEMES,
} from '@folio/core';
import { loadOptions, type ParamSpec, PAGES, UsageError, asBytes, baseName, custom, edit, pageIndices, read, saveAfterEdit } from './registry';

const NEEDS_PDF = { accept: '.pdf,application/pdf' };

// ------------------------------------------------------------------ document

read({ id: 'doc.info', title: 'Document properties', group: 'Document', summary: 'Title, author, page sizes, fonts, security and PDF version.', params: [] }, (doc) => ({ ...summarize(doc), info: readInfo(doc), version: doc.report.pdfVersion, linearized: doc.report.linearized, revisions: doc.report.revisions, recovered: doc.report.recovered, warnings: doc.report.warnings }));

read({ id: 'doc.text', title: 'Read page text', group: 'Document', summary: 'The text of each page, in reading order.', params: [PAGES] }, (doc, p) => {
  const tree = pagesOf(doc);
  return { pages: pageIndices(doc, p.pages).map((i) => extractPageText(doc, tree.page(i).dict, i).lines.map((l) => l.text).join('\n')) };
});

read({ id: 'doc.fonts', title: 'List fonts', group: 'Document', summary: 'Every font in the file, whether embedded, and its encoding.', params: [] }, (doc) => fontInventory(doc));

read({ id: 'doc.xmp', title: 'Read XMP metadata', group: 'Document', summary: 'The XMP metadata packet.', params: [] }, (doc) => readXmp(doc));

edit({ id: 'doc.setInfo', title: 'Edit document properties', group: 'Document', summary: 'Sets title, author, subject and keywords, keeping XMP in step.', params: [
  { name: 'title', type: 'string', label: 'Title' },
  { name: 'author', type: 'string', label: 'Author' },
  { name: 'subject', type: 'string', label: 'Subject' },
  { name: 'keywords', type: 'string', label: 'Keywords' },
] }, (doc, p) => writeInfo(doc, p as never));

read({ id: 'doc.initialView', title: 'Read initial view', group: 'Document', summary: 'How the file asks to open: page layout, panel, zoom and window options.', params: [] }, (doc) => readInitialView(doc));

edit({ id: 'doc.setInitialView', title: 'Set initial view', group: 'Document', summary: 'Sets how the file opens.', params: [{ name: 'view', type: 'json', label: 'View settings', required: true, help: 'For example {"pageLayout":"TwoColumnLeft","pageMode":"UseOutlines","fitWindow":true}' }] }, (doc, p) => writeInitialView(doc, p.view as never));

read({ id: 'bookmarks.list', title: 'List bookmarks', group: 'Document', summary: 'The bookmark tree.', params: [] }, (doc) => readBookmarks(doc));

edit({ id: 'bookmarks.set', title: 'Replace bookmarks', group: 'Document', summary: 'Writes a new bookmark tree.', params: [{ name: 'items', type: 'json', label: 'Bookmarks', required: true, help: 'A list of {"title","pageIndex","children"}' }] }, (doc, p) => writeBookmarks(doc, p.items as never));

edit({ id: 'bookmarks.fromHeadings', title: 'Bookmarks from headings', group: 'Document', summary: 'Builds bookmarks from the headings found in page text.', params: [{ name: 'levels', type: 'number', label: 'Heading levels', default: 3 }] }, (doc, p) => {
  const items = bookmarksFromHeadings(doc, p.levels as number);
  writeBookmarks(doc, items);
  return { added: items.length };
});

read({ id: 'destinations.list', title: 'List named destinations', group: 'Document', summary: 'Named link targets in the file.', params: [] }, (doc) => readNamedDestinations(doc));

edit({ id: 'destinations.set', title: 'Add named destination', group: 'Document', summary: 'Creates or moves a named link target.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'page', type: 'number', label: 'Page', required: true }] }, (doc, p) => setNamedDestination(doc, p.name as string, (p.page as number) - 1));

edit({ id: 'destinations.remove', title: 'Remove named destination', group: 'Document', summary: 'Deletes a named link target.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }] }, (doc, p) => removeNamedDestination(doc, p.name as string));

read({ id: 'labels.list', title: 'List page labels', group: 'Document', summary: 'The label shown for each page.', params: [] }, (doc) => ({ ranges: readPageLabelRanges(doc), labels: pageLabels(doc) }));

edit({ id: 'labels.set', title: 'Set page labels', group: 'Document', summary: 'Numbers pages with roman numerals, letters, prefixes or restarts.', params: [{ name: 'ranges', type: 'json', label: 'Ranges', required: true, help: 'For example [{"startPage":0,"style":"r"},{"startPage":4,"style":"D","start":1}]' }] }, (doc, p) => writePageLabelRanges(doc, p.ranges as never));

read({ id: 'attachments.list', title: 'List attachments', group: 'Document', summary: 'Files attached to the document.', params: [] }, (doc) => listAttachments(doc).map(({ name, fileName, description, size, mimeType, modified, created }) => ({ name, fileName, description, size, mimeType, modified, created })));

edit({ id: 'attachments.add', title: 'Add attachment', group: 'Document', summary: 'Attaches a file to the document.', params: [{ name: 'file', type: 'file', label: 'File', required: true }, { name: 'fileName', type: 'string', label: 'Name in the document', required: true }, { name: 'description', type: 'string', label: 'Description' }] }, (doc, p) => addAttachment(doc, p.fileName as string, asBytes(p.file), { description: p.description as string | undefined }));

edit({ id: 'attachments.remove', title: 'Remove attachment', group: 'Document', summary: 'Removes an attached file.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }] }, (doc, p) => {
  if (!removeAttachment(doc, p.name as string)) throw new UsageError(`There is no attachment named "${p.name}"`);
});

custom({ id: 'attachments.extract', title: 'Save attachment', group: 'Document', summary: 'Writes an attached file out.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const data = readAttachment(doc, p.name as string);
  if (!data) throw new UsageError(`There is no attachment named "${p.name}"`);
  return { files: [{ name: p.name as string, data, mime: 'application/octet-stream' }] };
});

read({ id: 'layers.list', title: 'List layers', group: 'Document', summary: 'Optional content layers and their visibility.', params: [] }, (doc) => listLayers(doc));

edit({ id: 'layers.setVisible', title: 'Show or hide layer', group: 'Document', summary: 'Changes the default visibility of a layer.', params: [{ name: 'id', type: 'string', label: 'Layer id', required: true }, { name: 'visible', type: 'boolean', label: 'Visible', default: true }] }, (doc, p) => setLayerVisibility(doc, p.id as string, p.visible as boolean));

edit({ id: 'layers.add', title: 'Add layer', group: 'Document', summary: 'Adds an empty layer.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'visible', type: 'boolean', label: 'Visible', default: true }] }, (doc, p) => void addLayer(doc, p.name as string, { visible: p.visible as boolean }));

edit({ id: 'layers.merge', title: 'Merge layers', group: 'Document', summary: 'Folds layers into one, so that what was on them shows and hides together.', params: [{ name: 'ids', type: 'json', label: 'Layers to fold in', required: true, help: 'Ids from the layer list, for example ["12","15"].' }, { name: 'into', type: 'string', label: 'Into layer', required: true }] }, (doc, p) => {
  try {
    return { merged: mergeLayers(doc, (p.ids as unknown[]).map(String), String(p.into)) };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'layers.import', title: 'Import as layer', group: 'Document', summary: 'Brings a page of another PDF in as a new layer over a page of this one.', params: [{ name: 'file', type: 'file', label: 'PDF to bring in', required: true, ...NEEDS_PDF }, { name: 'name', type: 'string', label: 'Layer name', required: true }, { name: 'page', type: 'number', label: 'Onto page', default: 1 }, { name: 'sourcePage', type: 'number', label: 'From page', default: 1 }, { name: 'visible', type: 'boolean', label: 'Visible', default: true }] }, (doc, p) => ({
  id: importLayer(doc, PdfDocument.load(asBytes(p.file)), { name: p.name as string, pageIndex: ((p.page as number | undefined) ?? 1) - 1, sourcePage: ((p.sourcePage as number | undefined) ?? 1) - 1, visible: p.visible as boolean | undefined }),
}));

edit({ id: 'layers.flatten', title: 'Flatten layers', group: 'Document', summary: 'Merges all visible layers into the page, and removes hidden ones.', params: [] }, (doc) => flattenLayers(doc));

read({ id: 'pages.transitions', title: 'List page transitions', group: 'Document', summary: 'What each page asks for in full screen.', params: [] }, (doc) => readPageTransitions(doc));

edit({ id: 'pages.transition', title: 'Page transitions', group: 'Document', summary: 'Sets a full-screen transition, with optional auto-advance.', params: [PAGES, { name: 'style', type: 'enum', label: 'Style', default: 'Dissolve', choices: ['Split', 'Blinds', 'Box', 'Wipe', 'Dissolve', 'Glitter', 'R', 'Fly', 'Push', 'Cover', 'Uncover', 'Fade'] }, { name: 'duration', type: 'number', label: 'Duration (seconds)', default: 1 }, { name: 'dimension', type: 'enum', label: 'Across or down, for Split and Blinds', choices: ['H', 'V'] }, { name: 'motion', type: 'enum', label: 'Inward or outward, for Split, Box and Fly', choices: ['I', 'O'] }, { name: 'direction', type: 'number', label: 'Direction in degrees, for Wipe, Glitter, Fly, Cover, Uncover and Push' }, { name: 'autoAdvance', type: 'number', label: 'Advance after (seconds)' }] }, (doc, p) => setPageTransition(doc, pageIndices(doc, p.pages), p.style as string, { duration: p.duration as number, autoAdvance: p.autoAdvance as number | undefined, dimension: p.dimension as 'H' | undefined, motion: p.motion as 'I' | undefined, direction: p.direction as number | undefined }));

read({ id: 'threads.list', title: 'List article threads', group: 'Document', summary: 'Article threads and their boxes.', params: [] }, (doc) => readThreads(doc));

read({ id: 'threads.text', title: 'Read article threads', group: 'Document', summary: 'The text of each article, box by box, in reading order.', params: [] }, (doc) => {
  const tree = pagesOf(doc);
  const lines = new Map<number, ReturnType<typeof extractPageText>['lines']>();
  return readThreads(doc).map((thread) => ({
    title: thread.title,
    boxes: thread.beads.map((b) => {
      if (!lines.has(b.pageIndex)) lines.set(b.pageIndex, extractPageText(doc, tree.page(b.pageIndex).dict, b.pageIndex).lines);
      const inside = lines.get(b.pageIndex)!.filter((l) => {
        const cx = (l.rect.x0 + l.rect.x1) / 2;
        const cy = (l.rect.y0 + l.rect.y1) / 2;
        return cx >= b.rect.x0 && cx <= b.rect.x1 && cy >= b.rect.y0 && cy <= b.rect.y1;
      });
      return { page: b.pageIndex + 1, rect: b.rect, text: inside.map((l) => l.text).join(' ').replace(/- (?=[a-z])/g, '').trim() };
    }),
  }));
});

edit({ id: 'threads.add', title: 'Add article thread', group: 'Document', summary: 'Links boxes across pages into a reading thread.', params: [{ name: 'title', type: 'string', label: 'Title', required: true }, { name: 'beads', type: 'json', label: 'Boxes', required: true, help: 'A list of {"pageIndex","rect":{"x0","y0","x1","y1"}}' }] }, (doc, p) => addThread(doc, p.title as string, p.beads as never));

// ------------------------------------------------------------------ organize

custom({ id: 'pages.merge', title: 'Combine files', group: 'Organize', summary: 'Joins PDFs into one, keeping their bookmarks and links.', creates: true, params: [{ name: 'files', type: 'files', label: 'Files', required: true, ...NEEDS_PDF }, { name: 'bookmarks', type: 'boolean', label: 'Add a bookmark for each file', default: false }, { name: 'names', type: 'json', label: 'Bookmark titles' }] }, (_b, p) => {
  const files = p.files as Uint8Array[];
  const names = (p.names as string[] | undefined) ?? [];
  const doc = combineDocuments(files.map((bytes, i) => ({ bytes: asBytes(bytes), title: names[i] ?? `File ${i + 1}` })), { bookmarkEachFile: p.bookmarks as boolean });
  return { bytes: saveDocument(doc), message: `Combined ${files.length} files into ${pagesOf(doc).count} pages` };
});

custom({ id: 'pages.extract', title: 'Extract pages', group: 'Organize', summary: 'Copies pages into a new document.', params: [{ ...PAGES, required: true }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const out = extractPages(doc, pageIndices(doc, p.pages));
  return { bytes: saveDocument(out), message: `Extracted ${pagesOf(out).count} pages` };
});

edit({ id: 'pages.delete', title: 'Delete pages', group: 'Organize', summary: 'Removes pages.', params: [{ ...PAGES, required: true }] }, (doc, p) => {
  const list = pageIndices(doc, p.pages);
  if (list.length >= pagesOf(doc).count) throw new UsageError('A document must keep at least one page');
  pagesOf(doc).removePages(list);
  return { removed: list.length };
});

edit({ id: 'pages.rotate', title: 'Rotate pages', group: 'Organize', summary: 'Turns pages by multiples of 90 degrees.', params: [PAGES, { name: 'degrees', type: 'number', label: 'Degrees', default: 90 }] }, (doc, p) => {
  if ((p.degrees as number) % 90) throw new UsageError('Pages rotate in multiples of 90 degrees');
  rotatePages(doc, pageIndices(doc, p.pages), p.degrees as number);
});

edit({ id: 'pages.reorder', title: 'Reorder pages', group: 'Organize', summary: 'Puts pages into a new order.', params: [{ name: 'order', type: 'pages', label: 'New order', required: true, help: 'Every page exactly once, for example 3,1,2,4-10.' }] }, (doc, p) => {
  const count = pagesOf(doc).count;
  const order = Array.isArray(p.order) ? (p.order as number[]) : parsePageRange(String(p.order), count);
  if (order.length !== count || new Set(order).size !== count) throw new UsageError(`The order must list each of the ${count} pages exactly once`);
  pagesOf(doc).reorder(order);
});

edit({ id: 'pages.reverse', title: 'Reverse pages', group: 'Organize', summary: 'Reverses the page order.', params: [] }, (doc) => reverseOrder(doc));

edit({ id: 'pages.insert', title: 'Insert from file', group: 'Organize', summary: 'Inserts pages from another PDF.', params: [{ name: 'file', type: 'file', label: 'File', required: true, ...NEEDS_PDF }, { name: 'after', type: 'number', label: 'After page', default: 0, help: '0 inserts at the front.' }, { name: 'fromPages', type: 'pages', label: 'Pages to insert' }] }, (doc, p) => {
  const src = PdfDocument.load(asBytes(p.file));
  insertPages(doc, src, p.after as number, pageIndices(src, p.fromPages));
});

edit({ id: 'pages.insertBlank', title: 'Insert blank page', group: 'Organize', summary: 'Adds an empty page.', params: [{ name: 'after', type: 'number', label: 'After page', default: 0 }, { name: 'size', type: 'enum', label: 'Size', default: 'Letter', choices: Object.keys(PAGE_SIZES) }] }, (doc, p) => void pagesOf(doc).addPage(PAGE_SIZES[p.size as keyof typeof PAGE_SIZES], p.after as number));

edit({ id: 'pages.replace', title: 'Replace pages', group: 'Organize', summary: 'Swaps pages for pages from another PDF, keeping comments and links on the page.', params: [{ name: 'file', type: 'file', label: 'File', required: true, ...NEEDS_PDF }, { ...PAGES, required: true }, { name: 'fromPages', type: 'pages', label: 'Replacement pages' }] }, (doc, p) => {
  const src = PdfDocument.load(asBytes(p.file));
  const dst = pageIndices(doc, p.pages);
  const from = pageIndices(src, p.fromPages).slice(0, dst.length);
  if (from.length !== dst.length) throw new UsageError(`${dst.length} replacement pages are needed; the file has ${from.length}`);
  replacePages(doc, src, dst, from);
});

custom({ id: 'pages.split', title: 'Split document', group: 'Organize', summary: 'Splits into several files, by page count, file size, top-level bookmarks or ranges.', params: [
  { name: 'mode', type: 'enum', label: 'Split by', default: 'pages', choices: [{ value: 'pages', label: 'Number of pages' }, { value: 'size', label: 'File size' }, { value: 'bookmarks', label: 'Bookmarks' }, { value: 'ranges', label: 'Ranges' }] },
  { name: 'pagesPerFile', type: 'number', label: 'Pages per file', default: 1 },
  { name: 'maxMegabytes', type: 'number', label: 'Largest file (MB)', default: 10 },
  { name: 'level', type: 'number', label: 'Bookmark level', default: 1 },
  { name: 'ranges', type: 'json', label: 'Ranges', help: 'For example ["1-3","4-7"]' },
] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const parts = splitDocument(doc, { mode: p.mode as never, pagesPerFile: p.pagesPerFile as number, maxBytes: (p.maxMegabytes as number) * 1048576, level: p.level as number, ranges: p.ranges as string[] | undefined });
  const stem = baseName(ctx.fileName);
  return { files: parts.map((part, i) => ({ name: `${stem}-${part.name || i + 1}.pdf`, data: part.bytes, mime: 'application/pdf' })), message: `Split into ${parts.length} files` };
});

edit({ id: 'pages.resize', title: 'Resize pages', group: 'Organize', summary: 'Fit pages to a paper size while keeping their orientation, text, form fields and comments.', params: [
  PAGES,
  { name: 'size', type: 'enum', label: 'Paper size', default: 'Letter', choices: Object.keys(PAGE_SIZES) },
] }, (doc, p) => resizePages(doc, pageIndices(doc, p.pages), PAGE_SIZES[p.size as string]));

edit({ id: 'pages.crop', title: 'Crop pages', group: 'Organize', summary: 'Sets a page box, by margins or by an exact rectangle.', params: [
  PAGES,
  { name: 'box', type: 'enum', label: 'Box', default: 'CropBox', choices: ['CropBox', 'TrimBox', 'BleedBox', 'ArtBox', 'MediaBox'] },
  { name: 'left', type: 'number', label: 'Left margin', default: 0 },
  { name: 'right', type: 'number', label: 'Right margin', default: 0 },
  { name: 'top', type: 'number', label: 'Top margin', default: 0 },
  { name: 'bottom', type: 'number', label: 'Bottom margin', default: 0 },
  { name: 'rect', type: 'rect', label: 'Exact rectangle', help: 'x0,y0,x1,y1. Overrides the margins.' },
] }, (doc, p) => setPageBox(doc, pageIndices(doc, p.pages), p.box as never, (p.rect as never) ?? { left: p.left, right: p.right, top: p.top, bottom: p.bottom } as never));

edit({ id: 'pages.shrink', title: 'Shrink page content', group: 'Organize', summary: 'Scales content to make room at the top and bottom.', params: [PAGES, { name: 'top', type: 'number', label: 'Top', default: 36 }, { name: 'bottom', type: 'number', label: 'Bottom', default: 36 }] }, (doc, p) => {
  for (const i of pageIndices(doc, p.pages)) shrinkPage(doc, i, p.top as number, p.bottom as number);
});

custom({ id: 'pages.nup', title: 'N-up', group: 'Organize', summary: 'Places several pages on each sheet.', params: [{ name: 'columns', type: 'number', label: 'Across', default: 2 }, { name: 'rows', type: 'number', label: 'Down', default: 1 }, { name: 'margin', type: 'number', label: 'Margin', default: 18 }, { name: 'gutter', type: 'number', label: 'Gutter', default: 9 }, { name: 'border', type: 'boolean', label: 'Draw borders', default: false }] }, (bytes, p, ctx) => ({ bytes: saveDocument(nUp(PdfDocument.load(bytes, loadOptions(ctx)), p as never)) }));

custom({ id: 'pages.booklet', title: 'Booklet', group: 'Organize', summary: 'Imposes pages for folding into a booklet.', params: [{ name: 'rightToLeft', type: 'boolean', label: 'Right to left', default: false }] }, (bytes, p, ctx) => ({ bytes: saveDocument(booklet(PdfDocument.load(bytes, loadOptions(ctx)), { rightToLeft: p.rightToLeft as boolean })) }));

read({ id: 'templates.list', title: 'List page templates', group: 'Organize', summary: 'Named page templates.', params: [] }, (doc) => listPageTemplates(doc).map(({ name, hidden, pageIndex }) => ({ name, hidden, pageIndex })));

edit({ id: 'templates.add', title: 'Add page template', group: 'Organize', summary: 'Names a page as a template.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'page', type: 'number', label: 'Page', required: true }, { name: 'hidden', type: 'boolean', label: 'Hide the page', default: false }] }, (doc, p) => addPageTemplate(doc, p.name as string, (p.page as number) - 1, { hidden: p.hidden as boolean }));

edit({ id: 'templates.setHidden', title: 'Show or hide template', group: 'Organize', summary: 'Moves a template in or out of the page order.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'hidden', type: 'boolean', label: 'Hidden', default: true }] }, (doc, p) => setPageTemplateHidden(doc, p.name as string, p.hidden as boolean));

edit({ id: 'templates.spawn', title: 'Spawn page from template', group: 'Organize', summary: 'Adds a new page from a template; fields can stay linked or get their own names.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'after', type: 'number', label: 'After page' }, { name: 'renameFields', type: 'boolean', label: 'Give fields their own names', default: true }] }, (doc, p) => ({ pageIndex: spawnPageFromTemplate(doc, p.name as string, { at: p.after as number | undefined, renameFields: p.renameFields as boolean }) }));

edit({ id: 'templates.remove', title: 'Remove page template', group: 'Organize', summary: 'Removes a template name.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }] }, (doc, p) => removePageTemplate(doc, p.name as string));

// ------------------------------------------------------------------ edit

const ANCHORS = ['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right', 'bottom-left', 'bottom-center', 'bottom-right'];

const REPLACE = { name: 'replace', type: 'boolean', label: 'Replace what is already there', default: false } as const;

edit({ id: 'edit.watermark', title: 'Add watermark', group: 'Edit', summary: 'Adds text, an image or a PDF page across pages.', params: [
  REPLACE,
  { name: 'text', type: 'string', label: 'Text' },
  { name: 'image', type: 'file', label: 'Image', accept: 'image/*' },
  { name: 'pdf', type: 'file', label: 'PDF page', ...NEEDS_PDF },
  { name: 'fontSize', type: 'number', label: 'Size', default: 48 },
  { name: 'color', type: 'color', label: 'Color', default: [0.6, 0.6, 0.6] },
  { name: 'opacity', type: 'number', label: 'Opacity', default: 0.3 },
  { name: 'rotation', type: 'number', label: 'Rotation', default: 45 },
  { name: 'behind', type: 'boolean', label: 'Behind the page', default: false },
  PAGES,
] }, (doc, p) => {
  if (!p.text && !p.image && !p.pdf) throw new UsageError('Give text, an image or a PDF page');
  if (p.replace) removeAddedContent(doc, 'watermark', pageIndices(doc, p.pages));
  addWatermark(doc, { ...p, image: p.image ? asBytes(p.image) : undefined, pdf: p.pdf ? { bytes: asBytes(p.pdf) } : undefined, pages: pageIndices(doc, p.pages) } as never);
});

edit({ id: 'edit.background', title: 'Add background', group: 'Edit', summary: 'Puts a color, image or PDF page behind pages.', params: [
  REPLACE,
  { name: 'color', type: 'color', label: 'Color' },
  { name: 'image', type: 'file', label: 'Image', accept: 'image/*' },
  { name: 'pdf', type: 'file', label: 'PDF page', ...NEEDS_PDF },
  { name: 'opacity', type: 'number', label: 'Opacity', default: 1 },
  PAGES,
] }, (doc, p) => {
  if (!p.color && !p.image && !p.pdf) throw new UsageError('Give a color, an image or a PDF page');
  if (p.replace) removeAddedContent(doc, 'background', pageIndices(doc, p.pages));
  addBackground(doc, { ...p, image: p.image ? asBytes(p.image) : undefined, pdf: p.pdf ? { bytes: asBytes(p.pdf) } : undefined, pages: pageIndices(doc, p.pages) } as never);
});

const HF_TOKENS = 'Use <<page>> for the page in the document, <<number>> for the sequence in your selection, or <<pages>>, <<label>>, <<date:yyyy-mm-dd>>, <<file>>.';

edit({ id: 'edit.headerFooter', title: 'Header and footer', group: 'Edit', summary: 'Adds running headers and footers with page numbers and dates.', params: [
  REPLACE,
  { name: 'topLeft', type: 'string', label: 'Top left', help: HF_TOKENS },
  { name: 'topCenter', type: 'string', label: 'Top center' },
  { name: 'topRight', type: 'string', label: 'Top right' },
  { name: 'bottomLeft', type: 'string', label: 'Bottom left' },
  { name: 'bottomCenter', type: 'string', label: 'Bottom center' },
  { name: 'bottomRight', type: 'string', label: 'Bottom right' },
  { name: 'fontSize', type: 'number', label: 'Size', default: 10 },
  { name: 'shrinkContent', type: 'boolean', label: 'Shrink pages to make room', default: false },
  PAGES,
] }, (doc, p, ctx) => {
  if (!['topLeft', 'topCenter', 'topRight', 'bottomLeft', 'bottomCenter', 'bottomRight'].some((key) => p[key])) throw new UsageError('Enter header or footer text');
  if (p.replace) removeAddedContent(doc, 'headerFooter', pageIndices(doc, p.pages));
  addHeaderFooter(doc, { ...p, fileName: ctx.fileName, pages: pageIndices(doc, p.pages) } as never);
});

const NUMBER_OPTIONS: ParamSpec[] = [
  { name: 'prefix', type: 'string', label: 'Prefix', default: '' },
  { name: 'suffix', type: 'string', label: 'Suffix', default: '' },
  { name: 'start', type: 'number', label: 'Start at', default: 1 },
  { name: 'digits', type: 'number', label: 'Minimum digits', default: 1, help: 'Use 3 for 001, 002, 003.' },
  { name: 'position', type: 'enum', label: 'Position', default: 'bottomCenter', choices: [
    { value: 'topLeft', label: 'Top left' }, { value: 'topCenter', label: 'Top center' }, { value: 'topRight', label: 'Top right' },
    { value: 'bottomLeft', label: 'Bottom left' }, { value: 'bottomCenter', label: 'Bottom center' }, { value: 'bottomRight', label: 'Bottom right' },
  ] },
];

edit({ id: 'edit.pageNumbers', title: 'Add page numbers', group: 'Edit', summary: 'Number selected pages in order. Choose the position, starting number and format.', params: [
  ...NUMBER_OPTIONS, PAGES,
] }, (doc, p) => addPageNumbers(doc, { ...p, pages: pageIndices(doc, p.pages) }));

custom({ id: 'edit.numberFiles', title: 'Number pages across files', group: 'Edit', summary: 'Continue page numbers across several PDFs and save a numbered copy of each file.', creates: true, params: [
  { name: 'files', type: 'files', label: 'Documents', required: true, accept: '.pdf' },
  { name: 'names', type: 'json', label: 'Names' },
  ...NUMBER_OPTIONS,
] }, (_bytes, p, ctx) => {
  const names = (p.names as string[] | undefined) ?? [];
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) throw new UsageError('Use a list of file names');
  let next = p.start as number;
  const series: Array<{ name: string; first: string; last: string; pages: number }> = [];
  const label = (n: number): string => formatPageNumber(n, p);
  const files = (p.files as Uint8Array[]).map((data, i) => {
    const name = names[i] ?? `document-${i + 1}.pdf`;
    const doc = PdfDocument.load(asBytes(data), loadOptions(ctx));
    const pages = pagesOf(doc).count;
    addPageNumbers(doc, { ...p, start: next });
    series.push({ name, first: label(next), last: label(next + pages - 1), pages });
    next += pages;
    const stem = (baseName(name) || 'document-' + (i + 1)) + '-numbered';
    return { name: `${stem}.pdf`, data: saveAfterEdit(doc), mime: 'application/pdf' };
  });
  return { files, report: series, message: `Numbered ${series.length} ${series.length === 1 ? 'file' : 'files'}, ${series[0]?.first} to ${series[series.length - 1]?.last}` };
});

edit({ id: 'edit.removeAdded', title: 'Remove watermark, background or header', group: 'Edit', summary: 'Removes watermarks, backgrounds, headers, footers and page numbers, whichever program added them, as long as it marked them as the standard describes.', params: [{ name: 'kind', type: 'enum', label: 'What', default: 'watermark', choices: [{ value: 'watermark', label: 'Watermarks' }, { value: 'background', label: 'Backgrounds' }, { value: 'headerFooter', label: 'Headers, footers and page numbers' }] }, PAGES] }, (doc, p) => {
  const removed = removeAddedContent(doc, p.kind as AddedKind, pageIndices(doc, p.pages));
  if (!removed) throw new UsageError('Nothing marked as one of those was found on those pages. A program that drew it as ordinary content left no way to tell it apart.');
  return { removed };
});

edit({ id: 'edit.stampText', title: 'Stamp text', group: 'Edit', summary: 'Places text at a position on pages.', params: [
  { name: 'text', type: 'text', label: 'Text', required: true },
  { name: 'fontSize', type: 'number', label: 'Size', default: 12 },
  { name: 'fontFamily', type: 'string', label: 'Font', default: 'Helvetica' },
  { name: 'color', type: 'color', label: 'Color', default: [0, 0, 0] },
  { name: 'anchor', type: 'enum', label: 'Anchor', default: 'top-left', choices: ANCHORS },
  { name: 'offsetX', type: 'number', label: 'Offset X', default: 36 },
  { name: 'offsetY', type: 'number', label: 'Offset Y', default: 36 },
  { name: 'rotation', type: 'number', label: 'Rotation', default: 0 },
  { name: 'opacity', type: 'number', label: 'Opacity', default: 1 },
  PAGES,
] }, (doc, p) => {
  for (const i of pageIndices(doc, p.pages)) stampText(doc, i, p as never);
});

edit({ id: 'edit.stampImage', title: 'Stamp image', group: 'Edit', summary: 'Places an image on pages.', params: [
  { name: 'image', type: 'file', label: 'Image', required: true, accept: 'image/*' },
  { name: 'width', type: 'number', label: 'Width', default: 144 },
  { name: 'anchor', type: 'enum', label: 'Anchor', default: 'center', choices: ANCHORS },
  { name: 'offsetX', type: 'number', label: 'Offset X', default: 0 },
  { name: 'offsetY', type: 'number', label: 'Offset Y', default: 0 },
  { name: 'opacity', type: 'number', label: 'Opacity', default: 1 },
  PAGES,
] }, (doc, p) => {
  for (const i of pageIndices(doc, p.pages)) stampImage(doc, i, { ...p, image: asBytes(p.image) } as never);
});

read({ id: 'edit.model', title: 'Read editable objects', group: 'Edit', summary: 'The text blocks, images and shapes on a page, with their ids.', params: [{ name: 'page', type: 'number', label: 'Page', default: 1 }] }, (doc, p) => buildEditModel(doc, (p.page as number) - 1));

edit({ id: 'edit.text', title: 'Edit text block', group: 'Edit', summary: 'Rewrites a text block. Its text flows, and what does not change stays as it was.', params: [
  { name: 'page', type: 'number', label: 'Page', required: true },
  { name: 'block', type: 'string', label: 'Block id', required: true },
  { name: 'text', type: 'text', label: 'New text', help: 'One paragraph to a line', required: true },
  { name: 'fontFamily', type: 'string', label: 'Font' },
  { name: 'fontSize', type: 'number', label: 'Size' },
  { name: 'color', type: 'color', label: 'Color' },
  { name: 'bold', type: 'boolean', label: 'Bold' },
  { name: 'italic', type: 'boolean', label: 'Italic' },
  { name: 'underline', type: 'boolean', label: 'Underline' },
  { name: 'strike', type: 'boolean', label: 'Strikethrough' },
  { name: 'superscript', type: 'boolean', label: 'Superscript' },
  { name: 'subscript', type: 'boolean', label: 'Subscript' },
  { name: 'spans', type: 'json', label: 'Formatting for parts of the text', help: 'For example [{"from":4,"to":9,"bold":true}]' },
  { name: 'align', type: 'enum', label: 'Alignment', choices: ['left', 'center', 'right', 'justify'] },
  { name: 'lineHeight', type: 'number', label: 'Line spacing in points' },
  { name: 'paragraphSpacing', type: 'number', label: 'Paragraph spacing in points' },
  { name: 'characterSpacing', type: 'number', label: 'Letter spacing in points' },
  { name: 'horizontalScale', type: 'number', label: 'Width of letters, percent' },
  { name: 'leftIndent', type: 'number', label: 'Left indent in points' },
  { name: 'firstLineIndent', type: 'number', label: 'First line indent in points' },
  { name: 'rightIndent', type: 'number', label: 'Right indent in points' },
  { name: 'list', type: 'enum', label: 'List', choices: ['bullet', 'number', 'letter', 'roman', 'none'] },
  { name: 'listMarker', type: 'string', label: 'Bullet' },
  { name: 'listStart', type: 'number', label: 'Number to start from' },
  { name: 'rect', type: 'rect', label: 'New box' },
  { name: 'flowInto', type: 'json', label: 'Blocks that text runs on into', help: 'Their ids, in order. Their own text follows it.' },
  { name: 'pushBelow', type: 'boolean', label: 'Move what is below' },
] }, (doc, p) => {
  const { page, block, ...change } = p;
  const result = editTextBlock(doc, (page as number) - 1, block as string, change as never);
  if (!result.ok) throw new UsageError(`There is no text block "${block}" on page ${page}`);
  return result;
});

edit({ id: 'edit.replaceText', title: 'Replace text', group: 'Edit', summary: 'Finds text in page content and rewrites each block that holds it.', params: [{ name: 'find', type: 'string', label: 'Find', required: true }, { name: 'replace', type: 'string', label: 'Replace with', required: true }, { name: 'caseSensitive', type: 'boolean', label: 'Match case', default: false }, PAGES] }, (doc, p) => {
  const find = p.find as string;
  const pattern = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), p.caseSensitive ? 'g' : 'gi');
  let replaced = 0;
  for (const i of pageIndices(doc, p.pages)) {
    for (const block of buildEditModel(doc, i).blocks) {
      if (pattern.test(block.text)) {
        pattern.lastIndex = 0;
        const n = (block.text.match(pattern) ?? []).length;
        if (applyTextEdit(doc, i, block.id, { text: block.text.replace(pattern, p.replace as string) })) replaced += n;
      }
      pattern.lastIndex = 0;
    }
  }
  return { replaced };
});

edit({ id: 'edit.addText', title: 'Add text box', group: 'Edit', summary: 'Adds a new block of page text.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }, { name: 'text', type: 'text', label: 'Text', required: true }, { name: 'fontSize', type: 'number', label: 'Size', default: 12 }, { name: 'fontFamily', type: 'string', label: 'Font', default: 'Helvetica' }, { name: 'color', type: 'color', label: 'Color', default: [0, 0, 0] }] }, (doc, p) => addTextBox(doc, (p.page as number) - 1, p as never));

edit({ id: 'edit.addImage', title: 'Add image', group: 'Edit', summary: 'Adds an image to a page.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'image', type: 'file', label: 'Image', required: true, accept: 'image/*' }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }] }, (doc, p) => addImage(doc, (p.page as number) - 1, asBytes(p.image), p.rect as never));

edit({ id: 'edit.addSvg', title: 'Add drawing', group: 'Edit', summary: 'Draws an SVG picture on a page as vector graphics. Only drawing elements are read, and scripts and links are passed over.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'file', type: 'file', label: 'SVG drawing', required: true, accept: '.svg,image/svg+xml' }, { name: 'rect', type: 'rect', label: 'Rectangle', help: 'The whole page if left out.' }, { name: 'share', type: 'number', label: 'Share of the page, if no rectangle', default: 1 }, { name: 'alt', type: 'string', label: 'Alternate text' }] }, (doc, p) => {
  const index = (p.page as number) - 1;
  const tree = pagesOf(doc);
  if (index < 0 || index >= tree.count) throw new UsageError('There is no such page');
  const whole = tree.mediaBox(tree.page(index).dict);
  const share = Math.max(0.05, Math.min(1, (p.share as number | undefined) ?? 1));
  const [w, h] = [(whole.x1 - whole.x0) * share, (whole.y1 - whole.y0) * share];
  const r = (p.rect as { x0: number; y0: number; x1: number; y1: number } | undefined) ?? { x0: whole.x0 + (whole.x1 - whole.x0 - w) / 2, y0: whole.y0 + (whole.y1 - whole.y0 - h) / 2, x1: whole.x0 + (whole.x1 - whole.x0 + w) / 2, y1: whole.y0 + (whole.y1 - whole.y0 + h) / 2 };
  try {
    drawSvgOnPage(doc, index, new TextDecoder().decode(asBytes(p.file)), { x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 }, { alt: p.alt as string | undefined });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

const OBJECT = [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'id', type: 'string', label: 'Object id', required: true }] as const;
const mustExist = (ok: boolean, id: unknown): void => {
  if (!ok) throw new UsageError(`There is no object "${id}" on that page`);
};

edit({ id: 'edit.objectDelete', title: 'Delete object', group: 'Edit', summary: 'Removes an image, shape or text block.', params: [...OBJECT] }, (doc, p) => mustExist(deleteObject(doc, (p.page as number) - 1, p.id as string), p.id));
edit({ id: 'edit.objectMove', title: 'Move object', group: 'Edit', summary: 'Moves an object.', params: [...OBJECT, { name: 'dx', type: 'number', label: 'Across', default: 0 }, { name: 'dy', type: 'number', label: 'Up', default: 0 }] }, (doc, p) => mustExist(moveObject(doc, (p.page as number) - 1, p.id as string, p.dx as number, p.dy as number), p.id));
edit({ id: 'edit.objectRotate', title: 'Rotate object', group: 'Edit', summary: 'Rotates an object around its center.', params: [...OBJECT, { name: 'degrees', type: 'number', label: 'Degrees', default: 90 }] }, (doc, p) => mustExist(rotateObject(doc, (p.page as number) - 1, p.id as string, p.degrees as number), p.id));
edit({ id: 'edit.objectFlip', title: 'Flip object', group: 'Edit', summary: 'Mirrors an object.', params: [...OBJECT, { name: 'axis', type: 'enum', label: 'Axis', default: 'horizontal', choices: ['horizontal', 'vertical'] }] }, (doc, p) => mustExist(flipObject(doc, (p.page as number) - 1, p.id as string, p.axis as never), p.id));
edit({ id: 'edit.objectResize', title: 'Resize object', group: 'Edit', summary: 'Fits an object to a rectangle.', params: [...OBJECT, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }] }, (doc, p) => mustExist(resizeObject(doc, (p.page as number) - 1, p.id as string, p.rect as never), p.id));
edit({ id: 'edit.objectCrop', title: 'Crop object', group: 'Edit', summary: 'Clips an object to a rectangle.', params: [...OBJECT, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }] }, (doc, p) => mustExist(cropObject(doc, (p.page as number) - 1, p.id as string, p.rect as never), p.id));
edit({ id: 'edit.objectReplaceImage', title: 'Replace image', group: 'Edit', summary: 'Swaps an image for another, in the same place.', params: [...OBJECT, { name: 'image', type: 'file', label: 'Image', required: true, accept: 'image/*' }] }, (doc, p) => mustExist(replaceImage(doc, (p.page as number) - 1, p.id as string, asBytes(p.image)), p.id));
edit({ id: 'edit.objectOpacity', title: 'Object opacity', group: 'Edit', summary: 'Sets how see-through an object is.', params: [...OBJECT, { name: 'opacity', type: 'number', label: 'Opacity', default: 1 }] }, (doc, p) => mustExist(setObjectOpacity(doc, (p.page as number) - 1, p.id as string, p.opacity as number), p.id));
edit({ id: 'edit.objectsAlign', title: 'Align objects', group: 'Edit', summary: 'Lines objects up by an edge or center.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'ids', type: 'json', label: 'Object ids', required: true }, { name: 'edge', type: 'enum', label: 'Edge', default: 'left', choices: ['left', 'right', 'top', 'bottom', 'hcenter', 'vcenter'] }] }, (doc, p) => alignObjects(doc, (p.page as number) - 1, p.ids as string[], p.edge as never));

custom({ id: 'edit.objectImage', title: 'Get image', group: 'Edit', summary: 'Gives an image from the page as a file, to edit elsewhere.', params: [...OBJECT] }, (bytes, p, ctx) => {
  const image = readImageObject(PdfDocument.load(bytes, loadOptions(ctx)), (p.page as number) - 1, p.id as string);
  if (!image) throw new UsageError(`There is no image with the id ${p.id as string} on that page`);
  return { files: [{ name: `image.${image.extension}`, data: image.bytes, mime: image.extension === 'jpg' ? 'image/jpeg' : 'image/png' }], message: 'Got the image' };
});

custom({ id: 'edit.restyle', title: 'Restyle document', group: 'Edit', summary: 'Lays the document out again in a new design. The words stay; headings, lists, tables and pictures are rebuilt. The original is left as it is.', params: [
  { name: 'theme', type: 'enum', label: 'Theme', default: 'modern', choices: Object.entries(DOCUMENT_THEMES).map(([value, t]) => ({ value, label: t.name })) },
  { name: 'custom', type: 'json', label: 'Your own design', help: 'Instead of a theme, settings such as {"bodyFont":"Times","headingColor":"#882255","margin":60}.' },
] }, (bytes, p, ctx) => {
  const { doc, notes } = restyleDocument(PdfDocument.load(bytes, loadOptions(ctx)), (p.custom as Record<string, unknown> | undefined) ?? (p.theme as string | undefined));
  return { bytes: saveDocument(doc), report: { notes }, message: ['Restyled', ...notes].join('. ').replace(/\.\./g, '.') };
});

read({ id: 'search.find', title: 'Find text', group: 'Search', summary: 'Finds text in the document, with its position on the page.', params: [{ name: 'query', type: 'string', label: 'Find', required: true }, { name: 'caseSensitive', type: 'boolean', label: 'Match case', default: false }, { name: 'wholeWord', type: 'boolean', label: 'Whole words', default: false }, PAGES] }, (doc, p) => findText(doc, { query: p.query as string, caseSensitive: p.caseSensitive as boolean, wholeWord: p.wholeWord as boolean, pages: pageIndices(doc, p.pages) }).map(({ pageIndex, text, rects, context }) => ({ pageIndex, text, rects, context })));
