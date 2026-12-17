import {
  cryptoEngine, DEFAULT_TRUST_STATUSES, DEFAULT_TRUST_TYPES, summarizeTrustList, trustAnchorsFromList, TrustList, readXfaFields, runXfaForm, isStream, readAnnotationDict, soundToWav, wavToSound, PdfDocument, saveDocument, markdownToPdf, listAnnotations, commentThreads, createAnnotation, updateAnnotation, moveAnnotation, deleteAnnotation, replyToAnnotation, flattenAnnotations, exportFdf, importFdf, exportXfdf, importXfdf, STAMP_NAMES, quadsFromRects, findText,
  listFields, setFieldValue, clearForm, addField, removeField, updateFieldProperties, setCalculationOrder, setTabOrder, flattenForm, hasXfa, detectFormFields, detectedToFieldSpecs, exportFieldValues, importFieldValues, exportXmlData, parseXmlData, exportDelimited, parseDelimited, compileFormsToCsv,
  xfaAfterFill, generateIdentity, parseCertificate, fromPem, harvestIdentities, certificatesToPem, type X509Certificate, writePkcs12, parsePkcs12, pagesOf, extractTextInQuads, addCommentsToDocx, readSensitivityLabels, addProvenance, readProvenance, removeProvenance, pfxSigner, signPdf, validateSignatures, addDocumentTimestamp, enableLtv, timestampClient, signatureFields,
  SecurityHandler, applyCertificateSecurity, applyRedactions, marksFromAnnotations, markSearchHits, REDACTION_PATTERNS, inspectHiddenInfo, removeHiddenInfo, SANITIZE_ALL,
  listDocumentScripts, setDocumentScript, setDocumentAction, parsePdfDate, Signer, CommentData, applySharedComments, exportSharedComments, removeSharedComments, FIELD_ARRANGEMENTS, FieldArrangement, arrangeFields, PdfDict, N, Str, markImageField, setButtonImage, setSignatureFieldRules, findTextTags, seedTimeStampUrl, removeTextTags, exportCommentsDocx, exportXdp, importXdp, listXfaPackets, readXfaPacket, linksFromAddresses, listLinks, removeLinks , buildEml, readEml} from '@folio/core';
import { HostCapabilities, loadOptions, PAGES, pluginsLoaded, RunContext, UsageError, asBytes, baseName, custom, edit, pageIndices, read, runCommand, saveAfterEdit, textFile } from './registry';

/**
 * A time stamp request goes through the host, which decides what may be contacted. The address comes from
 * whoever is calling, so with no way out through the host there must be no way out at all.
 */
const timestampFrom = (ctx: { host: HostCapabilities }, url: string): ReturnType<typeof timestampClient> => {
  const { fetch } = ctx.host;
  if (!fetch) throw new UsageError('Contacting a time stamp server is not allowed here. On the command line, add --allow-network. On a server, an administrator adds the host to the network allowlist.');
  return timestampClient(url, (req) => fetch(url, req, 'application/timestamp-query'));
};

// ------------------------------------------------------------------ comments

read({ id: 'comments.list', title: 'List comments', group: 'Comment', summary: 'Every comment, with its author, page and replies.', params: [PAGES, { name: 'threads', type: 'boolean', label: 'Group replies into threads', default: true }] }, (doc, p) => {
  const pages = pageIndices(doc, p.pages);
  const views = (p.threads ? commentThreads(doc, pages) : listAnnotations(doc, pages)).filter((a) => a.type !== 'Widget');
  const plain = (a: (typeof views)[number]): Record<string, unknown> => {
    const { dict: _d, ref: _r, replies, ...rest } = a as typeof a & { dict?: unknown; ref?: unknown; replies?: typeof views };
    return { ...rest, replies: replies?.map(plain) };
  };
  return views.map(plain);
});

edit({ id: 'comments.add', title: 'Add comment', group: 'Comment', summary: 'Adds any markup: sticky note, text box, highlight, shape, line, stamp and more.', params: [
  { name: 'type', type: 'enum', label: 'Type', default: 'Text', choices: ['Text', 'FreeText', 'Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Square', 'Circle', 'Line', 'Polygon', 'PolyLine', 'Ink', 'Stamp', 'Caret', 'Link', 'FileAttachment'] },
  { name: 'page', type: 'number', label: 'Page', default: 1 },
  { name: 'rect', type: 'rect', label: 'Rectangle' },
  { name: 'contents', type: 'text', label: 'Comment' },
  { name: 'author', type: 'string', label: 'Author' },
  { name: 'color', type: 'color', label: 'Color' },
  { name: 'stamp', type: 'enum', label: 'Stamp', choices: [...STAMP_NAMES] },
  { name: 'uri', type: 'string', label: 'Link address' },
  { name: 'spec', type: 'json', label: 'Further settings', help: 'Any annotation setting, such as vertices or line endings.' },
  { name: 'file', type: 'file', label: 'File to attach' },
  { name: 'fileName', type: 'string', label: 'Its name' },
] }, (doc, p) => {
  const { page, stamp, spec, file, ...rest } = p;
  if (rest.type === 'FileAttachment' && !file) throw new UsageError('Choose a file to attach');
  createAnnotation(doc, { ...rest, stampName: stamp, ...(file ? { data: asBytes(file) } : {}), ...(spec as object), pageIndex: (page as number) - 1 } as never);
});

read({ id: 'comments.shared', title: 'Comments as data', group: 'Automate', summary: 'Every comment as plain data, the form that shared reviews exchange.', params: [PAGES] }, (doc, p) => exportSharedComments(doc, pageIndices(doc, p.pages)));

edit({ id: 'comments.applyShared', title: 'Apply comments as data', group: 'Automate', summary: 'Adds or updates comments given as plain data, and removes others by identifier.', params: [{ name: 'comments', type: 'json', label: 'Comments' }, { name: 'remove', type: 'json', label: 'Identifiers to remove' }] }, (doc, p) => {
  const applied = applySharedComments(doc, (p.comments ?? []) as CommentData[]);
  return { ...applied, removed: removeSharedComments(doc, (p.remove ?? []) as string[]) };
});

read({ id: 'links.list', title: 'List links', group: 'Edit', summary: 'Every link in the document, and where it goes.', params: [PAGES] }, (doc, p) => listLinks(doc, pageIndices(doc, p.pages)));

edit({ id: 'links.fromAddresses', title: 'Link web addresses', group: 'Edit', summary: 'Makes the web addresses written in the text into links.', params: [PAGES, { name: 'emails', type: 'boolean', label: 'Email addresses too' }] }, (doc, p) => ({ made: linksFromAddresses(doc, { pages: pageIndices(doc, p.pages), emails: p.emails as boolean | undefined }) }));

edit({ id: 'links.removeAll', title: 'Remove links', group: 'Edit', summary: 'Removes every link on the chosen pages.', params: [PAGES] }, (doc, p) => ({ removed: removeLinks(doc, pageIndices(doc, p.pages)) }));

edit({ id: 'comments.markText', title: 'Highlight found text', group: 'Comment', summary: 'Finds text and marks each place with a highlight, underline or strikethrough.', params: [{ name: 'find', type: 'string', label: 'Find', required: true }, { name: 'type', type: 'enum', label: 'Markup', default: 'Highlight', choices: ['Highlight', 'Underline', 'StrikeOut', 'Squiggly'] }, { name: 'contents', type: 'text', label: 'Comment' }, { name: 'author', type: 'string', label: 'Author' }, PAGES] }, (doc, p) => {
  const hits = findText(doc, { query: p.find as string, pages: pageIndices(doc, p.pages) });
  for (const h of hits) createAnnotation(doc, { type: p.type, pageIndex: h.pageIndex, quads: quadsFromRects(h.rects), contents: p.contents, author: p.author } as never);
  return { marked: hits.length };
});

edit({ id: 'comments.addSound', title: 'Add spoken comment', group: 'Comment', summary: 'Adds a sound comment from a WAV file.', params: [{ name: 'page', type: 'number', label: 'Page', required: true }, { name: 'audio', type: 'file', label: 'Sound (WAV)', required: true, accept: '.wav,audio/wav' }, { name: 'rect', type: 'rect', label: 'Where its icon goes' }, { name: 'author', type: 'string', label: 'Author' }] }, (doc, p) => {
  const index = (p.page as number) - 1;
  const tree = pagesOf(doc);
  if (index < 0 || index >= tree.count) throw new UsageError('There is no such page');
  const box = tree.cropBox(tree.page(index).dict);
  let sound: ReturnType<typeof wavToSound>;
  try {
    sound = wavToSound(asBytes(p.audio));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  return createAnnotation(doc, { type: 'Sound', pageIndex: index, rect: (p.rect as never) ?? { x0: box.x0 + 18, y0: box.y1 - 42, x1: box.x0 + 42, y1: box.y1 - 18 }, samples: sound.samples, rate: sound.rate, channels: sound.channels, bits: sound.bits, encoding: sound.encoding, author: p.author as string | undefined } as never);
});

custom({ id: 'comments.readSound', title: 'Save spoken comment', group: 'Comment', summary: 'Saves the sound of a spoken comment as a WAV file.', params: [{ name: 'id', type: 'string', label: 'Comment id', required: true }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const found = readAnnotationDict(doc, p.id as string);
  const stream = found ? doc.resolve(found.get('Sound')) : undefined;
  if (!stream || !isStream(stream)) throw new UsageError(`There is no spoken comment "${p.id}"`);
  const d = stream.dict;
  try {
    const data = soundToWav({ samples: doc.streamData(stream), rate: doc.numberOf(d.get('R'), 22050), channels: doc.numberOf(d.get('C'), 1), bits: doc.numberOf(d.get('B'), 8), encoding: doc.nameOf(d.get('E')) ?? 'Raw' });
    return { files: [{ name: `comment-${p.id}.wav`, data, mime: 'audio/wav' }] };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'comments.update', title: 'Edit comment', group: 'Comment', summary: 'Changes the text, author or color of a comment.', params: [{ name: 'id', type: 'string', label: 'Comment id', required: true }, { name: 'contents', type: 'text', label: 'Comment' }, { name: 'author', type: 'string', label: 'Author' }, { name: 'color', type: 'color', label: 'Color' }] }, (doc, p) => {
  const { id, ...fields } = p;
  if (!updateAnnotation(doc, id as string, fields as never)) throw new UsageError(`There is no comment "${id}"`);
});

edit({ id: 'comments.move', title: 'Move comment', group: 'Comment', summary: 'Moves or resizes a comment.', params: [{ name: 'id', type: 'string', label: 'Comment id', required: true }, { name: 'rect', type: 'rect', label: 'Rectangle', required: true }] }, (doc, p) => {
  if (!moveAnnotation(doc, p.id as string, p.rect as never)) throw new UsageError(`There is no comment "${p.id}"`);
});

edit({ id: 'comments.delete', title: 'Delete comment', group: 'Comment', summary: 'Deletes a comment and its replies.', params: [{ name: 'id', type: 'string', label: 'Comment id', required: true }] }, (doc, p) => {
  if (!deleteAnnotation(doc, p.id as string)) throw new UsageError(`There is no comment "${p.id}"`);
});

edit({ id: 'comments.reply', title: 'Reply to comment', group: 'Comment', summary: 'Adds a reply, or a review status such as Accepted.', params: [{ name: 'id', type: 'string', label: 'Comment id', required: true }, { name: 'text', type: 'text', label: 'Reply', default: '' }, { name: 'author', type: 'string', label: 'Author' }, { name: 'status', type: 'enum', label: 'Status', choices: ['Accepted', 'Rejected', 'Cancelled', 'Completed', 'None'] }] }, (doc, p) => {
  const state = p.status ? { model: 'Review' as const, value: p.status as string } : undefined;
  if (!replyToAnnotation(doc, p.id as string, p.text as string, p.author as string | undefined, state)) throw new UsageError(`There is no comment "${p.id}"`);
});

edit({ id: 'comments.flatten', title: 'Flatten comments', group: 'Comment', summary: 'Burns comments into page content, so they can no longer be changed.', params: [PAGES, { name: 'includeForms', type: 'boolean', label: 'Also flatten form fields', default: false }] }, (doc, p) => ({ flattened: flattenAnnotations(doc, { pages: pageIndices(doc, p.pages), includeForms: p.includeForms as boolean }) }));

custom({ id: 'comments.toWord', title: 'Put comments into a Word file', group: 'Comment', summary: 'Adds this PDF\'s comments to the Word file it was made from, as Word comments, placed by the text they point at.', params: [{ name: 'word', type: 'file', label: 'Word file (.docx)', required: true, accept: '.docx' }, { name: 'fileName', type: 'string', label: 'Name of the result', default: 'with comments.docx' }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const list = listAnnotations(doc).filter((a) => a.type !== 'Popup' && a.type !== 'Link' && a.type !== 'Widget');
  const comments = list.map((a) => {
    // Text marks point at text, and a note's own place on the page can only say which page.
    const page = pagesOf(doc).page(a.pageIndex).dict;
    const anchor = a.quads?.length ? extractTextInQuads(doc, page, a.pageIndex, a.quads) : undefined;
    return { author: a.author, text: a.contents || a.subject || a.type, anchor, pageIndex: a.pageIndex };
  });
  const r = addCommentsToDocx(asBytes(p.word), comments);
  return { files: [{ name: p.fileName as string, data: r.bytes, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }], report: { placed: r.placed, unplaced: r.unplaced }, message: `${r.placed} comments placed by their text, and ${r.unplaced} on the first paragraph` };
});

custom({ id: 'comments.export', title: 'Export comments', group: 'Comment', summary: 'Saves comments as FDF or XFDF, for sharing without the document, or as a Word document to read.', params: [{ name: 'format', type: 'enum', label: 'Format', default: 'xfdf', choices: ['xfdf', 'fdf', 'docx'] }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const stem = baseName(ctx.fileName);
  if (p.format === 'docx') return { files: [{ name: `${stem} comments.docx`, data: exportCommentsDocx(doc, ctx.fileName ?? 'this document'), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }] };
  if (p.format === 'fdf') return { files: [{ name: `${stem}.fdf`, data: exportFdf(doc, { fileName: ctx.fileName, annotations: true, fields: false }), mime: 'application/vnd.fdf' }] };
  return { files: [textFile(`${stem}.xfdf`, exportXfdf(doc, { fileName: ctx.fileName, annotations: true, fields: false }), 'application/vnd.adobe.xfdf')] };
});

edit({ id: 'comments.import', title: 'Import comments', group: 'Comment', summary: 'Brings in comments from FDF or XFDF.', params: [{ name: 'file', type: 'file', label: 'File', required: true, accept: '.fdf,.xfdf' }] }, (doc, p) => {
  const data = asBytes(p.file);
  return new TextDecoder().decode(data.subarray(0, 1)) === '<' || new TextDecoder().decode(data.subarray(0, 200)).includes('<xfdf') ? importXfdf(doc, new TextDecoder().decode(data)) : importFdf(doc, data);
});

// ------------------------------------------------------------------ review by email

const REVIEW_KEY = 'FolioReview';

custom({ id: 'review.emailSend', title: 'Send for review by email', group: 'Comment', summary: 'Makes a message, ready to send from any mail program, with the document attached and a note of who gets the comments back.', params: [
  { name: 'to', type: 'json', label: 'Reviewers', required: true, help: 'Their addresses, for example ["pat@example.com"]' },
  { name: 'from', type: 'string', label: 'Your address', required: true, help: 'Where comments come back to' },
  { name: 'subject', type: 'string', label: 'Subject' },
  { name: 'message', type: 'string', label: 'Message' },
  { name: 'deadline', type: 'string', label: 'Reply by' },
] }, (bytes, p, ctx) => {
  const to = (Array.isArray(p.to) ? (p.to as unknown[]) : [p.to]).map(String).filter(Boolean);
  if (!to.length) throw new UsageError('Name at least one reviewer');
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const id = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  doc.catalog.set(REVIEW_KEY, new PdfDict({ Id: Str(id), Initiator: Str(String(p.from)), Deadline: p.deadline ? Str(String(p.deadline)) : undefined as never }));
  const copy = saveDocument(doc);
  const name = ctx.fileName ?? 'document.pdf';
  const eml = buildEml({
    from: String(p.from),
    to,
    subject: String(p.subject ?? `Please review: ${name}`),
    body: `${p.message ? `${p.message}\n\n` : ''}Please open the attached document, add your comments and send them back.${p.deadline ? ` Please reply by ${p.deadline}.` : ''}\n\nIn Folio: Comment, then Return comments by email. Your comments go back as a small file, to ${p.from}.\n`,
    attachments: [{ name, mime: 'application/pdf', data: copy }],
  });
  return { bytes: copy, files: [{ name: `${baseName(name)} for review.eml`, data: eml, mime: 'message/rfc822' }], report: { reviewId: id, reviewers: to }, message: `A message to ${to.length} ${to.length === 1 ? 'reviewer' : 'reviewers'} is ready to send` };
});

custom({ id: 'review.emailReturn', title: 'Return comments by email', group: 'Comment', summary: 'Makes a message to whoever sent this document for review, with your comments attached as a small file.', params: [
  { name: 'from', type: 'string', label: 'Your address' },
  { name: 'to', type: 'string', label: 'Send to', help: 'If the document does not say' },
  { name: 'author', type: 'string', label: 'Only the comments by', help: 'Everyone\'s, if left empty' },
  { name: 'message', type: 'string', label: 'Message' },
] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const review = doc.dictOf(doc.catalog.get(REVIEW_KEY));
  const to = String(p.to ?? doc.textOf(review?.get('Initiator')) ?? '');
  if (!to) throw new UsageError('This document does not say who to send comments to. Name the address.');
  const stem = baseName(ctx.fileName);
  const fdf = exportFdf(doc, { fileName: ctx.fileName, annotations: true, fields: false });
  const count = listAnnotations(doc).filter((a) => a.type !== 'Widget' && a.type !== 'Link').length;
  const eml = buildEml({
    from: p.from ? String(p.from) : undefined,
    to: [to],
    subject: `Comments on ${ctx.fileName ?? 'the document'}`,
    body: `${p.message ? `${p.message}\n\n` : ''}The attached file holds ${count} ${count === 1 ? 'comment' : 'comments'} on ${ctx.fileName ?? 'the document'}.\n\nIn Folio: open your copy, then Comment, then Merge returned comments, and choose this message or the attachment.\n`,
    attachments: [{ name: `${stem} comments.fdf`, mime: 'application/vnd.fdf', data: fdf }],
  });
  return { files: [{ name: `${stem} comments.eml`, data: eml, mime: 'message/rfc822' }], report: { to, comments: count }, message: `A message with ${count} ${count === 1 ? 'comment' : 'comments'} is ready to send` };
});

custom({ mutates: true, id: 'review.emailMerge', title: 'Merge returned comments', group: 'Comment', summary: 'Brings into this copy the comments someone sent back, from their message or the file attached to it. Those already here are left as they are.', params: [{ name: 'file', type: 'file', label: 'Message or comments file', required: true, accept: '.eml,.fdf,.xfdf' }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const data = asBytes(p.file);
  let parts: Uint8Array[] = [data];
  const head = new TextDecoder('latin1').decode(data.subarray(0, 512));
  if (!head.startsWith('%FDF') && !head.includes('<xfdf') && !head.startsWith('<?xml')) {
    const mail = readEml(data);
    parts = mail.attachments.filter((a) => /\.x?fdf$/i.test(a.name) || /fdf/i.test(a.mime)).map((a) => a.data);
    if (!parts.length) throw new UsageError('That message has no comments file attached.');
  }
  let added = 0;
  for (const part of parts) {
    const text = new TextDecoder('latin1').decode(part.subarray(0, 512));
    added += (text.includes('<xfdf') ? importXfdf(doc, new TextDecoder().decode(part)) : importFdf(doc, part)).annotations;
  }
  return { bytes: saveDocument(doc), report: { added }, message: added ? `Brought in ${added} ${added === 1 ? 'comment' : 'comments'}` : 'Those comments are already here' };
});

const dateOf = (s: string | undefined): string => {
  const d = parsePdfDate(s);
  return d ? ` (${d.toISOString().slice(0, 10)})` : '';
};

custom({ id: 'comments.summarize', title: 'Summarize comments', group: 'Comment', summary: 'Produces a PDF listing every comment, page by page.', params: [{ name: 'author', type: 'string', label: 'Only this author' }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const threads = commentThreads(doc).filter((a) => !p.author || a.author === p.author);
  const md: string[] = [`# Comments on ${ctx.fileName}`, '', `${threads.length} comments.`, ''];
  let page = -1;
  for (const a of threads) {
    if (a.pageIndex !== page) {
      page = a.pageIndex;
      md.push(`## Page ${page + 1}`, '');
    }
    md.push(`- **${a.type}** by ${a.author ?? 'unknown'}${dateOf(a.modified)}: ${(a.contents ?? '').replace(/\s+/g, ' ') || '(no text)'}`);
    for (const r of (a as typeof a & { replies?: typeof threads }).replies ?? []) md.push(`- Reply from ${r.author ?? 'unknown'}: ${(r.contents ?? '').replace(/\s+/g, ' ')}`);
  }
  return { bytes: saveDocument(markdownToPdf(md.join('\n'))) };
});

// ------------------------------------------------------------------ forms

read({ id: 'forms.list', title: 'List form fields', group: 'Forms', summary: 'Every field, with its type, value, rules and position.', params: [] }, (doc) => ({
  xfa: hasXfa(doc),
  fields: listFields(doc).map((f) => ({ name: f.name, type: f.type, imageField: f.imageField || undefined, value: f.value, defaultValue: f.defaultValue, required: f.required, readOnly: f.readOnly, options: f.options, maxLen: f.maxLen, tooltip: f.tooltip, actions: f.actions, isSigned: f.isSigned, widgets: f.widgets.map((w) => ({ pageIndex: w.pageIndex, rect: w.rect, onState: w.onState })) })),
}));

edit({ id: 'forms.fill', title: 'Fill form', group: 'Forms', summary: 'Enters values, running the form\'s validation, formatting and calculations when scripting is available.', params: [{ name: 'values', type: 'json', label: 'Values', required: true, help: 'For example {"name":"Ada","agree":true}' }] }, (doc, p, ctx) => {
  const values = p.values as Record<string, string | string[] | boolean>;
  // A form that is also XFA shows its XFA copy in Acrobat, which would hide what was entered: the copy goes.
  const noteXfa = (accepted: string[]): string[] => {
    const r = xfaAfterFill(doc, Object.fromEntries(accepted.map((n) => [n, values[n]])));
    return r.note ? [r.note] : [];
  };
  if (ctx.host.script) {
    const r = ctx.host.script.fill(doc, values) as { accepted: string[] };
    return { ...r, notes: noteXfa(r.accepted ?? []) };
  }
  const missing: string[] = [];
  for (const [name, value] of Object.entries(values)) if (!setFieldValue(doc, name, value)) missing.push(name);
  const accepted = Object.keys(values).filter((n) => !missing.includes(n));
  return { accepted, rejected: missing.map((name) => ({ name, reason: 'There is no such field' })), notes: noteXfa(accepted) };
});

edit({ id: 'forms.recalculate', title: 'Recalculate form', group: 'Forms', summary: 'Runs the form\'s calculation scripts.', needs: ['script'], params: [] }, (doc, _p, ctx) => ctx.host.script!.recalculate(doc));

edit({ id: 'forms.clear', title: 'Clear form', group: 'Forms', summary: 'Resets fields to empty.', params: [{ name: 'names', type: 'json', label: 'Only these fields' }] }, (doc, p) => clearForm(doc, p.names as string[] | undefined));

edit({ id: 'forms.flatten', title: 'Flatten form', group: 'Forms', summary: 'Burns field values into page content, removing the fields.', params: [] }, (doc) => flattenForm(doc));

edit({ id: 'forms.add', title: 'Add field', group: 'Forms', summary: 'Adds a text box, check box, radio button, list, dropdown, button, or signature field.', params: [
  { name: 'name', type: 'string', label: 'Name', required: true },
  { name: 'type', type: 'enum', label: 'Type', default: 'text', choices: ['text', 'date', 'checkbox', 'radio', 'combo', 'list', 'pushbutton', 'image', 'signature'] },
  { name: 'page', type: 'number', label: 'Page', default: 1 },
  { name: 'rect', type: 'rect', label: 'Rectangle', required: true },
  { name: 'dateFormat', type: 'string', label: 'Date format', default: 'mm/dd/yyyy', help: 'For date fields.' },
  { name: 'value', type: 'string', label: 'Value' },
  { name: 'tooltip', type: 'string', label: 'Tooltip' },
  { name: 'required', type: 'boolean', label: 'Required' },
  { name: 'readOnly', type: 'boolean', label: 'Read only' },
  { name: 'options', type: 'json', label: 'Choices', help: 'For lists and dropdowns, a list of strings.' },
  { name: 'multiline', type: 'boolean', label: 'Multiple lines' },
  { name: 'calculate', type: 'text', label: 'Calculation script' },
  { name: 'validate', type: 'text', label: 'Validation script' },
  { name: 'format', type: 'text', label: 'Format script' },
  { name: 'keystroke', type: 'text', label: 'Keystroke script' },
] }, (doc, p) => {
  const { page, dateFormat, ...rest } = p;
  // A date field is a text field with date scripts, which is how viewers everywhere understand one.
  if (rest.type === 'date') Object.assign(rest, { type: 'text', format: rest.format ?? `AFDate_FormatEx("${dateFormat}");`, keystroke: rest.keystroke ?? `AFDate_KeystrokeEx("${dateFormat}");` });
  // An image field is a button that shows a picture. In viewers that support it, pressing it asks for one.
  const imageField = rest.type === 'image';
  if (imageField) Object.assign(rest, { type: 'pushbutton', action: new PdfDict({ S: N('JavaScript'), JS: Str('event.target.buttonImportIcon();') }) });
  addField(doc, { ...rest, pageIndex: (page as number) - 1 } as never);
  if (imageField) markImageField(doc, rest.name as string);
});

edit({ id: 'forms.setImage', title: 'Set field image', group: 'Forms', summary: 'Puts a picture in an image field or button.', params: [{ name: 'name', type: 'string', label: 'Field', required: true }, { name: 'image', type: 'file', label: 'Picture', required: true, accept: 'image/png,image/jpeg' }] }, (doc, p) => {
  try {
    setButtonImage(doc, p.name as string, asBytes(p.image));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'forms.signatureRules', title: 'Signature field rules', group: 'Forms', summary: 'Sets which fields signing locks, and what signing it requires, such as a reason or hash method.', params: [
  { name: 'name', type: 'string', label: 'Signature field', required: true },
  { name: 'lock', type: 'enum', label: 'Signing locks', choices: [{ value: 'All', label: 'All fields' }, { value: 'Include', label: 'Only the listed fields' }, { value: 'Exclude', label: 'All but the listed fields' }, { value: 'None', label: 'Nothing' }] },
  { name: 'fields', type: 'json', label: 'Listed fields' },
  { name: 'reasons', type: 'json', label: 'Reasons offered' },
  { name: 'requireReasons', type: 'boolean', label: 'Only these reasons' },
  { name: 'digests', type: 'json', label: 'Hash methods offered', help: 'For example ["SHA-256"].' },
  { name: 'requireDigests', type: 'boolean', label: 'Only these hash methods' },
  { name: 'certify', type: 'enum', label: 'Must certify at level', choices: ['1', '2', '3'] },
  { name: 'certificates', type: 'files', label: 'Only these certificates may sign' },
  { name: 'timeStampUrl', type: 'string', label: 'Time stamp server to use' },
  { name: 'requireTimeStamp', type: 'boolean', label: 'Must be time stamped' },
  { name: 'attestations', type: 'json', label: 'Statements about the content a signer may make', help: 'For example ["The fonts in this file are embedded."].' },
  { name: 'requireAttestation', type: 'boolean', label: 'Must choose a statement' },
] }, (doc, p) => {
  const lock = p.lock === 'None' ? null : p.lock ? { action: p.lock as 'All', fields: p.fields as string[] | undefined } : undefined;
  const seed = p.reasons || p.digests || p.certify || p.certificates || p.timeStampUrl || p.attestations ? { reasons: p.reasons as string[] | undefined, requireReasons: p.requireReasons as boolean | undefined, digests: p.digests as Array<'SHA-256'> | undefined, requireDigests: p.requireDigests as boolean | undefined, certify: p.certify ? (Number(p.certify) as 1) : undefined, certificates: (p.certificates as Uint8Array[] | undefined)?.map(asBytes), timeStampUrl: p.timeStampUrl as string | undefined, requireTimeStamp: p.requireTimeStamp as boolean | undefined, legalAttestations: p.attestations as string[] | undefined, requireAttestation: p.requireAttestation as boolean | undefined } : undefined;
  try {
    setSignatureFieldRules(doc, p.name as string, { lock, seed });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

read({ id: 'forms.textTags', title: 'Find text tags', group: 'Forms', summary: 'Finds e-sign tags typed in the text, such as {{Sig_es_:signer1:signature}}.', params: [] }, (doc) => findTextTags(doc));

edit({ id: 'forms.removeTextTags', title: 'Remove text tags', group: 'Forms', summary: 'Takes e-sign tags out of the page, leaving everything else as it is.', params: [] }, (doc) => ({ removed: removeTextTags(doc) }));

edit({ id: 'forms.update', title: 'Edit field', group: 'Forms', summary: 'Changes a field\'s name, rules, appearance or scripts.', params: [{ name: 'name', type: 'string', label: 'Field', required: true }, { name: 'changes', type: 'json', label: 'Changes', required: true, help: 'For example {"required":true,"tooltip":"Family name"}' }] }, (doc, p) => {
  if (!updateFieldProperties(doc, p.name as string, p.changes as never)) throw new UsageError(`There is no field "${p.name}"`);
});

edit({ id: 'forms.arrange', title: 'Arrange fields', group: 'Forms', summary: 'Aligns, centers, sizes or evenly spaces fields. The first one named is the reference.', params: [{ name: 'names', type: 'json', label: 'Fields', required: true, help: 'A list of field names.' }, { name: 'how', type: 'enum', label: 'How', default: 'left', choices: [...FIELD_ARRANGEMENTS] }] }, (doc, p) => {
  try {
    return { arranged: arrangeFields(doc, p.names as string[], p.how as FieldArrangement) };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

edit({ id: 'forms.xfaRun', title: 'Run XFA form scripts', group: 'Forms', summary: 'Runs what a dynamic form does on opening or on changing: its calculations, validations and events, in FormCalc and JavaScript. Keeps the results in its data.', params: [
  { name: 'values', type: 'json', label: 'Values to enter first', help: 'By name or path, for example {"Quantity":3}' },
  { name: 'opening', type: 'boolean', label: 'Run what happens on opening' },
] }, (doc, p, ctx) => {
  if (!hasXfa(doc)) throw new UsageError('This form has no XFA design');
  const options = { values: p.values, opening: p.opening };
  return ctx.host.script?.xfa ? ctx.host.script.xfa(doc, options) : runXfaForm(doc, options as never);
});

read({ id: 'forms.xfaFields', title: 'List XFA form fields', group: 'Forms', summary: 'The fields of a dynamic form, as its design and data make them, with what they hold.', params: [] }, (doc) => {
  if (!hasXfa(doc)) throw new UsageError('This form has no XFA design');
  return readXfaFields(doc);
});

read({ id: 'forms.xfa', title: 'Read XFA form data', group: 'Forms', summary: 'The XML packets of an XFA form, with its data.', params: [] }, (doc) => ({ packets: listXfaPackets(doc), datasets: readXfaPacket(doc, 'datasets') }));

edit({ id: 'forms.remove', title: 'Remove field', group: 'Forms', summary: 'Deletes a field.', params: [{ name: 'name', type: 'string', label: 'Field', required: true }] }, (doc, p) => {
  if (!removeField(doc, p.name as string)) throw new UsageError(`There is no field "${p.name}"`);
});

edit({ id: 'forms.calcOrder', title: 'Set calculation order', group: 'Forms', summary: 'Sets the order in which calculated fields run.', params: [{ name: 'names', type: 'json', label: 'Field names', required: true }] }, (doc, p) => setCalculationOrder(doc, p.names as string[]));

edit({ id: 'forms.tabOrder', title: 'Set tab order', group: 'Forms', summary: 'Sets the tab order on pages.', params: [PAGES, { name: 'order', type: 'enum', label: 'Order', default: 'S', choices: [{ value: 'R', label: 'Rows' }, { value: 'C', label: 'Columns' }, { value: 'S', label: 'Document structure' }] }] }, (doc, p) => {
  for (const i of pageIndices(doc, p.pages)) setTabOrder(doc, i, p.order as never);
});

edit({ id: 'forms.detect', title: 'Detect form fields', group: 'Forms', summary: 'Finds blanks, boxes and labels on a flat page and turns them into fields.', params: [PAGES, { name: 'preview', type: 'boolean', label: 'Only list what would be added', default: false }] }, (doc, p) => {
  const found = detectFormFields(doc, pageIndices(doc, p.pages));
  if (!p.preview) {
    const taken = new Set(listFields(doc).map((f) => f.name));
    for (const spec of detectedToFieldSpecs(found)) {
      if (!taken.has(spec.name)) addField(doc, spec);
      taken.add(spec.name);
    }
  }
  return { found: found.length, fields: found.map((f) => ({ label: f.label, type: f.type, pageIndex: f.pageIndex, rect: f.rect })) };
});

custom({ id: 'forms.export', title: 'Export form data', group: 'Forms', summary: 'Saves values as FDF, XFDF, XML, CSV or tab-delimited text.', params: [{ name: 'format', type: 'enum', label: 'Format', default: 'fdf', choices: ['fdf', 'xfdf', 'xml', 'csv', 'txt', 'json', 'xdp'] }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const stem = baseName(ctx.fileName);
  switch (p.format) {
    case 'fdf':
      return { files: [{ name: `${stem}.fdf`, data: exportFdf(doc, { fileName: ctx.fileName, fields: true }), mime: 'application/vnd.fdf' }] };
    case 'xfdf':
      return { files: [textFile(`${stem}.xfdf`, exportXfdf(doc, { fileName: ctx.fileName, fields: true }), 'application/vnd.adobe.xfdf')] };
    case 'xdp':
      if (!hasXfa(doc)) throw new UsageError('XDP is for XFA forms. Use XFDF for this form.');
      return { files: [textFile(`${stem}.xdp`, exportXdp(doc, ctx.fileName), 'application/vnd.adobe.xdp+xml')] };
    case 'xml':
      return { files: [textFile(`${stem}.xml`, exportXmlData(doc), 'application/xml')] };
    case 'csv':
      return { files: [textFile(`${stem}.csv`, exportDelimited(doc, ','), 'text/csv')] };
    case 'txt':
      return { files: [textFile(`${stem}.txt`, exportDelimited(doc, '\t'))] };
    default:
      return { files: [textFile(`${stem}.json`, JSON.stringify(exportFieldValues(doc), null, 2), 'application/json')] };
  }
});

edit({ id: 'forms.import', title: 'Import form data', group: 'Forms', summary: 'Fills the form from FDF, XFDF, XML, CSV or tab-delimited text.', params: [{ name: 'file', type: 'file', label: 'File', required: true, accept: '.fdf,.xfdf,.xml,.csv,.txt,.json' }, { name: 'row', type: 'number', label: 'Row, for CSV and text', default: 1 }] }, (doc, p) => {
  const data = asBytes(p.file);
  const text = new TextDecoder().decode(data);
  if (text.startsWith('%FDF')) return importFdf(doc, data);
  if (/<xdp:xdp[\s>]/.test(text.slice(0, 600))) return importXdp(doc, text);
  if (/<xfdf[\s>]/.test(text.slice(0, 400))) return importXfdf(doc, text);
  if (text.trimStart().startsWith('<')) return importFieldValues(doc, parseXmlData(text));
  if (text.trimStart().startsWith('{')) return importFieldValues(doc, JSON.parse(text));
  const rows = parseDelimited(text);
  const row = rows[(p.row as number) - 1];
  if (!row) throw new UsageError(`The file has ${rows.length} rows`);
  return importFieldValues(doc, row);
});

custom({ id: 'forms.compile', title: 'Merge form responses', group: 'Forms', summary: 'Combines returned forms into one spreadsheet, a row for each.', creates: true, params: [{ name: 'files', type: 'files', label: 'Forms', required: true, accept: '.pdf' }, { name: 'names', type: 'json', label: 'Names' }] }, (_b, p) => {
  const files = p.files as Uint8Array[];
  const names = (p.names as string[] | undefined) ?? [];
  return { files: [textFile('responses.csv', compileFormsToCsv(files.map((bytes, i) => ({ name: names[i] ?? `form-${i + 1}.pdf`, bytes: asBytes(bytes) }))), 'text/csv')] };
});

// ------------------------------------------------------------------ sign

custom({ id: 'sign.createIdentity', title: 'Create digital ID', group: 'Sign', summary: 'Creates a self-signed digital ID, saved as a password-protected .pfx file.', creates: true, params: [
  { name: 'name', type: 'string', label: 'Name', required: true },
  { name: 'email', type: 'string', label: 'Email' },
  { name: 'organization', type: 'string', label: 'Organization' },
  { name: 'country', type: 'string', label: 'Country code' },
  { name: 'algorithm', type: 'enum', label: 'Key', default: 'RSA-2048', choices: ['RSA-2048', 'RSA-3072', 'RSA-4096', 'ECDSA-P256', 'ECDSA-P384'] },
  { name: 'years', type: 'number', label: 'Valid for (years)', default: 5 },
  { name: 'usage', type: 'enum', label: 'Use for', default: 'both', choices: ['signing', 'encryption', 'both'] },
  { name: 'password', type: 'password', label: 'Password', required: true },
] }, async (_b, p) => {
  const id = await generateIdentity({ name: { commonName: p.name as string, email: p.email as string | undefined, organization: p.organization as string | undefined, country: p.country as string | undefined }, algorithm: p.algorithm as never, validYears: p.years as number, usage: p.usage as never });
  const pfx = writePkcs12({ privateKeyPkcs8: id.privateKeyPkcs8, certificate: id.certificate, friendlyName: p.name as string }, p.password as string);
  return { files: [{ name: `${String(p.name).replace(/\W+/g, '-')}.pfx`, data: pfx, mime: 'application/x-pkcs12' }, { name: `${String(p.name).replace(/\W+/g, '-')}.cer`, data: id.certificate, mime: 'application/pkix-cert' }] };
});

custom({ mutates: true, id: 'sign.sign', title: 'Sign or certify', group: 'Sign', summary: 'Applies a PAdES digital signature with a digital ID, visible or invisible.', params: [
  { name: 'identity', type: 'file', label: 'Digital ID (.pfx)', accept: '.pfx,.p12' },
  { name: 'password', type: 'password', label: 'Password of the digital ID' },
  { name: 'storeCertificate', type: 'string', label: 'Or a certificate in the system store', help: 'Its thumbprint. The key stays in the store or on the smart card.' },
  { name: 'fieldName', type: 'string', label: 'Signature field' },
  { name: 'reason', type: 'string', label: 'Reason' },
  { name: 'location', type: 'string', label: 'Location' },
  { name: 'contactInfo', type: 'string', label: 'Contact' },
  { name: 'page', type: 'number', label: 'Page for a visible signature' },
  { name: 'rect', type: 'rect', label: 'Rectangle for a visible signature' },
  { name: 'certify', type: 'enum', label: 'Certify', choices: [{ value: '1', label: 'No changes allowed' }, { value: '2', label: 'Form filling and signing' }, { value: '3', label: 'Also comments' }] },
  { name: 'hash', type: 'enum', label: 'Hash', default: 'SHA-256', choices: ['SHA-256', 'SHA-384', 'SHA-512'] },
  { name: 'tsaUrl', type: 'string', label: 'Timestamp server address' },
  { name: 'attestation', type: 'string', label: 'Statement about the content' },
  { name: 'subFilter', type: 'enum', label: 'Format', default: 'ETSI.CAdES.detached', choices: ['ETSI.CAdES.detached', 'adbe.pkcs7.detached'] },
  { name: 'lock', type: 'enum', label: 'Lock fields when signed', choices: [{ value: 'All', label: 'All fields' }, { value: 'Include', label: 'Only the listed fields' }, { value: 'Exclude', label: 'All but the listed fields' }] },
  { name: 'lockFields', type: 'json', label: 'Listed fields' },
] }, async (bytes, p, ctx) => {
  let signer: Signer;
  if (p.storeCertificate) {
    if (!ctx.host.storeSigner) throw new UsageError('This host cannot use the system certificate store');
    signer = await ctx.host.storeSigner(p.storeCertificate as string);
  } else {
    if (!p.identity) throw new UsageError('Give a digital ID file, or a certificate in the system store');
    const id = parsePkcs12(asBytes(p.identity), (p.password as string | undefined) ?? '');
    signer = pfxSigner({ certificate: id.certificate, chain: id.chain, privateKeyPkcs8: id.privateKeyPkcs8, algorithm: id.algorithm });
  }
  const certificate = signer.certificate;
  // A field can name the server it wants, and with fetching available there is no need to ask for it again.
  const named = !p.tsaUrl && ctx.host.fetch ? seedTimeStampUrl(PdfDocument.load(bytes, loadOptions(ctx)), p.fieldName as string | undefined) : undefined;
  const server = (p.tsaUrl as string | undefined) ?? named;
  const timestamp = server ? timestampFrom(ctx, server) : ctx.host.timestamp;
  return {
    bytes: await signPdf(bytes, {
      attestation: p.attestation as string | undefined,
      signer,
      fieldName: p.fieldName as string | undefined,
      reason: p.reason as string | undefined,
      location: p.location as string | undefined,
      contactInfo: p.contactInfo as string | undefined,
      pageIndex: p.page !== undefined ? (p.page as number) - 1 : undefined,
      rect: p.rect as never,
      certify: p.certify ? (Number(p.certify) as 1 | 2 | 3) : undefined,
      lock: p.lock ? { action: p.lock as 'All', fields: p.lockFields as string[] | undefined } : undefined,
      hash: p.hash as never,
      subFilter: p.subFilter as never,
      timestamp: timestamp as never,
      signerName: certificate.subject.CN,
      password: ctx.password,
    }),
    message: `Signed as ${certificate.subject.CN ?? certificate.subjectDN}`,
  };
});

custom({ id: 'plugins.list', title: 'Plug-ins', group: 'Plug-ins', summary: 'Lists the plug-ins an administrator has put in place, what each adds, and any that would not load.', creates: true, params: [] }, async () => ({ report: pluginsLoaded() }));

custom({ id: 'protect.cryptoStatus', title: 'Where cryptography comes from', group: 'Protect', summary: 'Says which module does the cryptography here, and whether it is in FIPS mode.', creates: true, params: [] }, async (_b, _p, ctx) => ({ report: ctx.host.cryptoStatus ? await ctx.host.cryptoStatus() : { engine: cryptoEngine().name, fipsInUse: cryptoEngine().fips, opensslFipsMode: false, signatures: 'The browser engine (BoringSSL), not in FIPS mode', note: 'The desktop app runs on the JavaScript primitives and its browser engine, neither in FIPS mode. For FIPS work, run the server or command line under an OpenSSL FIPS provider.' } }));

const trustFiles = (p: Record<string, unknown>): Uint8Array[] => ((p.expected as Uint8Array[] | undefined) ?? []).map(asBytes);

async function trustListSource(p: Record<string, unknown>, ctx: RunContext): Promise<{ xml: string; from: string }> {
  if (p.file) return { xml: new TextDecoder().decode(asBytes(p.file)), from: 'a file' };
  if (!p.url) throw new UsageError('Give a list as a file, or the address of one');
  if (!ctx.host.fetch) throw new UsageError('Fetching a list uses the network, which is not allowed here. Give it as a file.');
  const address = new URL(p.url as string);
  if (address.protocol !== 'https:' && !(address.protocol === 'http:' && address.hostname === '127.0.0.1')) throw new UsageError('A trusted list has to come over https');
  return { xml: new TextDecoder().decode(await ctx.host.fetch(address.href)), from: address.href };
}

const TRUST_SOURCE = [
  { name: 'file', type: 'file' as const, label: 'List file', accept: '.xml,.xtsl' },
  { name: 'url', type: 'string' as const, label: 'Or its address', help: 'The European list of lists is at https://ec.europa.eu/tools/lotl/eu-lotl.xml' },
  { name: 'expected', type: 'files' as const, label: 'Certificates it should be signed with', help: 'For the European list, those the Commission publishes in the Official Journal' },
];

custom({ id: 'trust.readList', title: 'Read a trusted list', group: 'Sign', summary: 'Says what a trusted list holds, whether its signature is good, and who signed it, without keeping anything.', creates: true, params: TRUST_SOURCE }, async (_b, p, ctx) => {
  const { xml } = await trustListSource(p, ctx);
  try {
    return { report: (await summarizeTrustList(xml, trustFiles(p))).summary };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
});

custom({ id: 'trust.importList', title: 'Import a trusted list', group: 'Sign', summary: 'Keeps the certificates a trusted list vouches for, so that signatures from them count as trusted. Follows a list of lists to each country.', creates: true, needs: ['trustLists'], params: [
  ...TRUST_SOURCE,
  { name: 'acceptSigner', type: 'boolean', label: 'Take its signer without an expected certificate', default: false, help: 'Only after checking the fingerprint this reports some other way' },
  { name: 'follow', type: 'boolean', label: 'For a list of lists, fetch each list it points to', default: false },
  { name: 'territories', type: 'json', label: 'Only these countries', help: 'For example ["DE","FR"]' },
  { name: 'types', type: 'json', label: 'Kinds of service to trust', default: DEFAULT_TRUST_TYPES },
  { name: 'statuses', type: 'json', label: 'Standings to trust', default: DEFAULT_TRUST_STATUSES },
] }, async (_b, p, ctx) => {
  const { xml, from } = await trustListSource(p, ctx);
  let parsed;
  try {
    parsed = await summarizeTrustList(xml, trustFiles(p));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { list, summary } = parsed;
  const refuse = (who: string, s: typeof summary): void => {
    if (!s.signature.signed) throw new UsageError(`${who} is not signed, so it cannot be trusted.`);
    if (!s.signature.intact) throw new UsageError(`${who} has a signature that does not hold: ${s.signature.problems.join(' ')}`);
  };
  refuse('This list', summary);
  if (!summary.signature.signerExpected && !p.acceptSigner) throw new UsageError(`This list was signed by ${summary.signature.signer}, with the fingerprint ${summary.signature.signerFingerprint}, which is not a certificate it was expected to come from. Check that fingerprint with whoever publishes it, then give the certificate, or choose to take the signer.`);
  const options = { types: p.types as string[], statuses: p.statuses as string[] };
  const keep = async (one: TrustList, s: typeof summary, source: string, anchors: Uint8Array[]): Promise<void> => {
    await ctx.host.trustLists!.keep({ id: `${one.territory ?? 'list'}-${s.signature.signerFingerprint?.slice(0, 8)}`, territory: one.territory, operator: one.operator, sequence: one.sequence, issued: one.issued, nextUpdate: one.nextUpdate, signer: s.signature.signer, signerFingerprint: s.signature.signerFingerprint, signerExpected: s.signature.signerExpected, source, certificates: anchors.length, added: new Date().toISOString() }, anchors);
  };
  if (list.kind !== 'list-of-lists') {
    const anchors = trustAnchorsFromList(list, options);
    await keep(list, summary, from, anchors);
    return { report: { kept: [{ territory: list.territory, certificates: anchors.length, stale: summary.stale }], skipped: [] }, message: `Kept ${anchors.length} certificates from ${list.territory ?? 'the list'}` };
  }
  if (!p.follow) return { report: { ...summary, kept: [], skipped: [] }, message: `This is a list of lists, pointing to ${list.pointers.length}. Choose to follow it to fetch them.` };
  if (!ctx.host.fetch) throw new UsageError('Following a list of lists uses the network, which is not allowed here.');
  const wanted = (p.territories as string[] | undefined)?.map((t) => t.toUpperCase());
  const kept: Array<{ territory?: string; certificates: number; stale: boolean }> = [];
  const skipped: Array<{ territory?: string; location: string; reason: string }> = [];
  for (const pointer of list.pointers) {
    if (pointer.mimeType && !/xml/i.test(pointer.mimeType)) continue;
    if (pointer.territory === list.territory) continue;
    if (wanted && !wanted.includes((pointer.territory ?? '').toUpperCase())) continue;
    try {
      const address = new URL(pointer.location);
      // Over plain http too: what vouches for a country's list is its signature, by a certificate the list of lists names.
      if (address.protocol !== 'https:' && address.protocol !== 'http:') throw new Error('It is not a web address.');
      const body = new TextDecoder().decode(await ctx.host.fetch(address.href));
      // A country's list has to be signed with a certificate the list of lists names for it.
      const national = await summarizeTrustList(body, pointer.certificates);
      refuse('The list', national.summary);
      if (!national.summary.signature.signerExpected) throw new Error('It was signed by a certificate the list of lists does not name for it.');
      const anchors = trustAnchorsFromList(national.list, options);
      await keep(national.list, national.summary, address.href, anchors);
      kept.push({ territory: national.list.territory, certificates: anchors.length, stale: national.summary.stale });
    } catch (e) {
      skipped.push({ territory: pointer.territory, location: pointer.location, reason: (e as Error).message });
    }
  }
  return { report: { kept, skipped }, message: `Kept ${kept.reduce((n, k) => n + k.certificates, 0)} certificates from ${kept.length} lists` };
});

custom({ id: 'trust.importIdentities', title: 'Import trusted identities', group: 'Sign', summary: "Finds the certificates in Acrobat's address book or its exports (.fdf, .cer, .p7c, security settings), or any .cer, .pem or .p7b, to trust them. Identities from Adobe's or the EU's lists are left out.", creates: true, params: [
  { name: 'files', type: 'files', label: 'Files', accept: '.acrodata,.fdf,.acrobatsecuritysettings,.cer,.crt,.der,.pem,.p7b,.p7c' },
  { name: 'names', type: 'json', label: 'File names' },
  { name: 'fromAcrobat', type: 'boolean', label: "Look in Acrobat's own folders on this computer", help: 'Its address book and exported settings, where Acrobat keeps them for this user.' },
] }, async (_b, p, ctx) => {
  const files = ((p.files as Uint8Array[] | undefined) ?? []).map(asBytes);
  const names = [...((p.names as string[] | undefined) ?? [])];
  while (names.length < files.length) names.push(`file ${names.length + 1}`);
  if (p.fromAcrobat) {
    if (!ctx.host.acrobatTrustFiles) throw new UsageError("Acrobat's own folders can only be read from the desktop app or the command line.");
    const found = await ctx.host.acrobatTrustFiles();
    if (!found.length) throw new UsageError("No files of Acrobat's trusted identities were found for this user.");
    for (const f of found) {
      files.push(asBytes(f.data));
      names.push(f.name);
    }
  }
  if (!files.length) throw new UsageError("Give the files to look in, or choose to look in Acrobat's own folders.");
  const identities: Array<Record<string, unknown>> = [];
  const skipped: Array<Record<string, unknown>> = [];
  const ders: Uint8Array[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const h = await harvestIdentities(files[i], names[i] ?? '');
    for (const id of h.identities) {
      if (seen.has(id.sha256)) continue;
      seen.add(id.sha256);
      ders.push(id.der);
      identities.push({ file: names[i], format: h.format, subject: id.subject, issuer: id.issuer, sha256: id.sha256, notAfter: id.notAfter, ca: id.ca, selfSigned: id.selfSigned, expired: new Date(id.notAfter).getTime() < Date.now(), der: id.der });
    }
    for (const s of h.skipped) skipped.push({ file: names[i], ...s });
  }
  return {
    report: { identities: identities.map(({ der: _der, ...rest }) => (void _der, rest)), skipped },
    files: ders.length ? [{ name: 'trusted-identities.pem', data: new TextEncoder().encode(certificatesToPem(ders)), mime: 'application/x-pem-file' }] : [],
    message: `Found ${identities.length} ${identities.length === 1 ? 'identity' : 'identities'}${skipped.length ? `, and left out ${skipped.length} from Adobe's or the EU's lists` : ''}`,
  };
});

/** A trusted certificate as given: DER, or PEM text holding one or more, as Import trusted identities writes. */
function certificatesGiven(b: Uint8Array): Uint8Array[] {
  const text = new TextDecoder('latin1').decode(b.subarray(0, Math.min(b.length, 1 << 22)));
  if (!text.includes('-----BEGIN CERTIFICATE-----')) return [b];
  return fromPem(text).filter((x) => x.label === 'CERTIFICATE' || x.label === 'TRUSTED CERTIFICATE').map((x) => x.der);
}

custom({ id: 'trust.lists', title: 'Trusted lists kept here', group: 'Sign', summary: 'Lists the trusted lists kept here, how each was checked, and when a new one is due.', creates: true, needs: ['trustLists'], params: [] }, async (_b, _p, ctx) => ({ report: await ctx.host.trustLists!.list() }));

custom({ id: 'trust.removeList', title: 'Remove a trusted list', group: 'Sign', summary: 'Stops trusting what a kept list vouches for.', creates: true, needs: ['trustLists'], params: [{ name: 'id', type: 'string', label: 'List id', required: true }] }, async (_b, p, ctx) => {
  if (!(await ctx.host.trustLists!.remove(p.id as string))) throw new UsageError(`There is no list "${p.id}" kept here`);
  return { message: 'Removed the list' };
});

custom({ id: 'sign.verify', title: 'Validate signatures', group: 'Sign', summary: 'Checks integrity, identity, time, revocation and what changed since each signature.', params: [
  { name: 'trust', type: 'files', label: 'Trusted certificates' },
  { name: 'systemTrust', type: 'boolean', label: 'Also trust what this computer trusts', help: "The operating system's own root certificates, as browsers use them." },
  { name: 'online', type: 'boolean', label: 'Check revocation online', default: false },
] }, async (bytes, p, ctx) => {
  // Where each trusted certificate came from, so that a valid signature can say why it is trusted.
  const sources = new Map<string, string>();
  const take = (list: Uint8Array[], source: string): X509Certificate[] =>
    list.flatMap((b) => certificatesGiven(asBytes(b))).flatMap((der) => {
      try {
        const c = parseCertificate(der);
        if (!sources.has(c.sha1Fingerprint)) sources.set(c.sha1Fingerprint, source);
        return [c];
      } catch {
        return [];
      }
    });
  const kept = (await ctx.host.trustLists?.list()) ?? [];
  const anchors = [
    ...take((p.trust as Uint8Array[] | undefined) ?? [], 'your trusted certificates'),
    ...take(ctx.host.trustAnchors?.() ?? [], 'your trusted certificates'),
    ...take((await ctx.host.trustLists?.anchors()) ?? [], kept.length ? `the trusted lists kept here (${[...new Set(kept.map((k) => k.territory).filter(Boolean))].join(', ')})` : 'the trusted lists kept here'),
    ...(p.systemTrust && ctx.host.systemTrustAnchors ? take(await ctx.host.systemTrustAnchors(), "this computer's trusted root certificates") : []),
  ];
  const results = await validateSignatures(bytes, { trustAnchors: anchors, password: ctx.password, fetcher: p.online ? ctx.host.fetch : undefined });
  const report = results.map((r) => ({
    field: r.fieldName, verdict: r.verdict, summary: r.summary, kind: r.kind, signer: r.signer?.subjectDN, signerName: r.signerName, identity: r.identity,
    identityDetail: r.trustAnchor && sources.has(r.trustAnchor.sha1Fingerprint) ? `${r.identityDetail}, from ${sources.get(r.trustAnchor.sha1Fingerprint)}` : r.identityDetail,
    trustedThrough: r.trustAnchor ? { certificate: r.trustAnchor.subjectDN, source: sources.get(r.trustAnchor.sha1Fingerprint) } : undefined,
    integrityOk: r.integrityOk, coversWholeDocument: r.coversWholeDocument,
    signingTime: r.signingTime, timeSource: r.timeSource, timestamp: r.timestamp, revocation: r.revocation, ltvEnabled: r.ltvEnabled, certificationLevel: r.certificationLevel, modifications: r.modifications, reason: r.reason, location: r.location, warnings: r.warnings, chain: r.chain.map((c) => c.subjectDN),
  }));
  return { report, failed: results.some((r) => r.verdict === 'invalid' || r.verdict === 'modified'), message: results.length ? `${results.length} signatures checked` : 'The document has no signatures' };
});

custom({ id: 'provenance.read', title: 'Check Content Credentials', group: 'Protect', summary: 'Who signed for this file and how it was made, by the C2PA standard, and whether it has changed since.', params: [{ name: 'trust', type: 'files', label: 'Trusted certificates' }] }, async (bytes, p, ctx) => {
  const anchors = [...((p.trust as Uint8Array[] | undefined) ?? []).map(asBytes), ...(ctx.host.trustAnchors?.() ?? [])].map((b) => parseCertificate(b));
  const report = await readProvenance(bytes, { password: ctx.password, trustAnchors: anchors });
  return { report, failed: report.status === 'invalid' || report.status === 'changed', message: report.summary };
});

custom({ mutates: true, id: 'provenance.sign', title: 'Add Content Credentials', group: 'Protect', summary: 'Signs a statement of how this file was made, by the C2PA standard. Do this last, since later changes break it. It goes on as an update, so signatures already on the file still verify, though they will report a change since signing.', params: [
  { name: 'identity', type: 'file', label: 'Digital ID (.pfx)', required: true, accept: '.pfx,.p12' },
  { name: 'password', type: 'password', label: 'Password of the digital ID' },
  { name: 'title', type: 'string', label: 'Title' },
  { name: 'source', type: 'enum', label: 'How it was made', default: 'digitalCreation', choices: [{ value: 'digitalCreation', label: 'By a person, with software' }, { value: 'trainedAlgorithmicMedia', label: 'Generated with a trained model' }, { value: 'compositeWithTrainedAlgorithmicMedia', label: 'Composite with generated content' }] },
  { name: 'actions', type: 'json', label: 'More actions to state', help: 'For example ["c2pa.edited"].' },
  { name: 'tsaUrl', type: 'string', label: 'Timestamp server address' },
] }, async (bytes, p, ctx) => {
  const id = parsePkcs12(asBytes(p.identity), (p.password as string | undefined) ?? '');
  const client = p.tsaUrl ? timestampFrom(ctx, p.tsaUrl as string) : ctx.host.timestamp;
  const r = await addProvenance(bytes, { timestamp: client as never, signer: { certificate: id.certificate, chain: id.chain, privateKeyPkcs8: id.privateKeyPkcs8, algorithm: id.algorithm }, password: ctx.password, title: p.title as string | undefined, digitalSourceType: p.source as never, actions: p.actions as string[] | undefined });
  return { bytes: r.bytes, report: { warnings: r.warnings }, message: r.warnings.length ? `Added, but validators will not accept this digital ID. ${r.warnings[0]}` : `Added Content Credentials signed by ${id.certificate.subject.CN ?? id.certificate.subjectDN}` };
});

edit({ id: 'provenance.remove', title: 'Remove Content Credentials', group: 'Protect', summary: 'Takes the Content Credentials off the file.', params: [] }, (doc) => ({ removed: removeProvenance(doc) }));

custom({ mutates: true, id: 'sign.timestamp', title: 'Add document timestamp', group: 'Sign', summary: 'Adds an RFC 3161 timestamp covering the whole document.', params: [{ name: 'tsaUrl', type: 'string', label: 'Timestamp server address' }] }, async (bytes, p, ctx) => {
  const client = p.tsaUrl ? timestampFrom(ctx, p.tsaUrl as string) : ctx.host.timestamp;
  if (!client) throw new UsageError('Give a timestamp server address');
  return { bytes: await addDocumentTimestamp(bytes, client as never, loadOptions(ctx)) };
});

custom({ mutates: true, id: 'sign.ltv', title: 'Enable long-term validation', group: 'Sign', summary: 'Embeds certificate chains and revocation answers, so signatures still verify after certificates expire.', needs: ['fetch'], params: [{ name: 'extra', type: 'files', label: 'Further certificates' }, { name: 'tsaUrl', type: 'string', label: 'Timestamp server, for PAdES B-LTA' }] }, async (bytes, p, ctx) => {
  const timestamp = p.tsaUrl ? timestampFrom(ctx, p.tsaUrl as string) : undefined;
  const r = await enableLtv(bytes, { fetcher: ctx.host.fetch!, extraCertificates: ((p.extra as Uint8Array[] | undefined) ?? []).map(asBytes), timestamp: timestamp as never, password: ctx.password });
  const { bytes: out, ...report } = r;
  return { bytes: out, report, failed: !r.complete };
});

custom({ id: 'sign.storeCertificates', title: 'List system certificates', group: 'Sign', summary: 'Digital IDs available in the system certificate store.', creates: true, needs: ['listStoreCertificates'], params: [] }, async (_b, _p, ctx) => ({ report: await ctx.host.listStoreCertificates!() }));

read({ id: 'sign.list', title: 'List signature fields', group: 'Sign', summary: 'Signature fields and whether they are signed.', params: [] }, (doc) => signatureFields(doc).map((f) => ({ name: f.name })));

// ------------------------------------------------------------------ protect

const PERMS = [
  { name: 'print', type: 'enum' as const, label: 'Printing', default: 'high', choices: ['none', 'low', 'high'] },
  { name: 'modify', type: 'boolean' as const, label: 'Allow changes', default: false },
  { name: 'copy', type: 'boolean' as const, label: 'Allow copying', default: false },
  { name: 'annotate', type: 'boolean' as const, label: 'Allow comments', default: false },
  { name: 'fillForms', type: 'boolean' as const, label: 'Allow form filling', default: true },
  { name: 'accessibility', type: 'boolean' as const, label: 'Allow screen readers', default: true },
  { name: 'assemble', type: 'boolean' as const, label: 'Allow page changes', default: false },
];

custom({ mutates: true, id: 'protect.encrypt', title: 'Password protect', group: 'Protect', summary: 'Encrypts with passwords and limits printing, copying and changes.', params: [
  { name: 'userPassword', type: 'password', label: 'Password to open' },
  { name: 'ownerPassword', type: 'password', label: 'Password to change permissions' },
  { name: 'cipher', type: 'enum', label: 'Encryption', default: 'aes-256', choices: ['aes-256', 'aes-128', 'rc4-128', 'rc4-40'] },
  ...PERMS,
  { name: 'encryptMetadata', type: 'boolean', label: 'Encrypt metadata', default: true },
  { name: 'attachmentsOnly', type: 'boolean', label: 'Encrypt only attachments', default: false },
] }, (bytes, p, ctx) => {
  if (!p.userPassword && !p.ownerPassword) throw new UsageError('Give at least one password');
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const permissions = { print: p.print !== 'none', printHighRes: p.print === 'high', modify: p.modify, copy: p.copy, annotate: p.annotate, fillForms: p.fillForms, extractForAccessibility: p.accessibility, assemble: p.assemble };
  doc.pendingSecurity = SecurityHandler.fromSpec({ userPassword: (p.userPassword as string) ?? '', ownerPassword: (p.ownerPassword as string) ?? undefined, cipher: p.cipher as never, permissions: permissions as never, encryptMetadata: p.encryptMetadata as boolean, attachmentsOnly: p.attachmentsOnly as boolean });
  return { bytes: saveDocument(doc), message: 'Encrypted' };
});

interface SecurityPolicy {
  name: string;
  kind?: 'password' | 'certificates';
  cipher?: string;
  print?: string;
  modify?: boolean;
  copy?: boolean;
  annotate?: boolean;
  fillForms?: boolean;
  accessibility?: boolean;
  assemble?: boolean;
  encryptMetadata?: boolean;
  attachmentsOnly?: boolean;
  /** For a certificate policy, who may open the file, as base64 DER. */
  recipients?: string[];
}

/** A named set of protection settings, which an organization can hand out. It holds no passwords, which are given each time. */
custom({ mutates: true, id: 'protect.applyPolicy', title: 'Apply security policy', group: 'Protect', summary: 'Protects the file by a saved policy. Passwords are given each time, and policies do not hold them.', params: [
  { name: 'policy', type: 'json', label: 'Policy', required: true, help: 'For example {"name":"Internal","cipher":"aes-256","print":"low","copy":false}.' },
  { name: 'userPassword', type: 'password', label: 'Password to open' },
  { name: 'ownerPassword', type: 'password', label: 'Password to change permissions' },
] }, async (bytes, p, ctx) => {
  const policy = p.policy as SecurityPolicy;
  if (!policy || typeof policy !== 'object' || !policy.name) throw new UsageError('A security policy needs a name');
  if (policy.kind === 'certificates') {
    if (!policy.recipients?.length) throw new UsageError(`The policy "${policy.name}" names nobody who may open the file`);
    const r = await runCommand('protect.encryptToCertificates', { bytes, fileName: ctx.fileName, password: ctx.password, certificateKey: ctx.certificateKey, host: ctx.host, params: { recipients: policy.recipients.map((x) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0))) } });
    return { ...r, message: `Applied "${policy.name}"` };
  }
  const r = await runCommand('protect.encrypt', { bytes, fileName: ctx.fileName, password: ctx.password, certificateKey: ctx.certificateKey, host: ctx.host, params: {
    userPassword: p.userPassword,
    ownerPassword: p.ownerPassword,
    cipher: policy.cipher ?? 'aes-256',
    print: policy.print ?? 'high',
    modify: policy.modify ?? false,
    copy: policy.copy ?? true,
    annotate: policy.annotate ?? false,
    fillForms: policy.fillForms ?? true,
    accessibility: policy.accessibility ?? true,
    assemble: policy.assemble ?? false,
    encryptMetadata: policy.encryptMetadata ?? true,
    attachmentsOnly: policy.attachmentsOnly ?? false,
  } });
  return { ...r, message: `Applied "${policy.name}"` };
});

custom({ mutates: true, id: 'protect.encryptToCertificates', title: 'Encrypt to certificates', group: 'Protect', summary: 'Encrypts so that only the holders of the given certificates can open the file.', params: [{ name: 'recipients', type: 'files', label: 'Recipient certificates', required: true, accept: '.cer,.crt,.der' }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const recipients = (p.recipients as Uint8Array[]).map((b) => parseCertificate(asBytes(b)));
  applyCertificateSecurity(doc, recipients.map((certificate) => ({ certificate })));
  return { bytes: saveDocument(doc) };
});

custom({ mutates: true, id: 'protect.decrypt', title: 'Remove security', group: 'Protect', summary: 'Removes encryption and permissions. Needs the permissions password.', params: [] }, (bytes, _p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  if (!doc.security) return { bytes, message: 'The file is not encrypted' };
  if (doc.security.authenticatedAs !== 'owner' && !Object.values(doc.security.permissions).every(Boolean)) throw new UsageError('Removing security needs the permissions password');
  doc.pendingSecurity = null;
  return { bytes: saveDocument(doc), message: 'Security removed' };
});

read({ id: 'protect.labels', title: 'Sensitivity labels', group: 'Protect', summary: 'The Microsoft 365 sensitivity labels written in the file, which say how it should be handled.', params: [] }, (doc) => readSensitivityLabels(doc));

read({ id: 'protect.info', title: 'Security settings', group: 'Protect', summary: 'How the file is protected, and what it allows.', params: [] }, (doc) => (doc.security ? { encrypted: true, cipher: doc.security.stmCipher, revision: doc.security.revision, keyBits: doc.security.keyBytes * 8, permissions: doc.security.permissions, openedAs: doc.security.authenticatedAs } : { encrypted: false }));

edit({ id: 'redact.mark', title: 'Mark for redaction', group: 'Protect', summary: 'Marks areas, search hits or patterns such as phone numbers for review.', params: [
  { name: 'query', type: 'string', label: 'Find text' },
  { name: 'pattern', type: 'enum', label: 'Or find a pattern', choices: Object.entries(REDACTION_PATTERNS).map(([value, v]) => ({ value, label: v.label })) },
  { name: 'page', type: 'number', label: 'Or a page' },
  { name: 'rect', type: 'rect', label: 'and a rectangle' },
  { name: 'overlayText', type: 'string', label: 'Text to show over the area' },
  { name: 'fillColor', type: 'color', label: 'Fill color', default: [0, 0, 0] },
  PAGES,
] }, (doc, p) => {
  if (p.rect) {
    createAnnotation(doc, { type: 'Redact', pageIndex: ((p.page as number) ?? 1) - 1, quads: quadsFromRects([p.rect as never]), overlayText: p.overlayText, fillColor: p.fillColor } as never);
    return { marked: 1 };
  }
  if (!p.query && !p.pattern) throw new UsageError('Give text to find, a pattern, or a rectangle');
  const hits = findText(doc, { query: p.query as string | undefined, pattern: p.pattern as never, pages: pageIndices(doc, p.pages) });
  return { marked: markSearchHits(doc, hits, { overlayText: p.overlayText as string | undefined, fillColor: p.fillColor as number[] }) };
});

edit({ id: 'redact.apply', title: 'Apply redactions', group: 'Protect', summary: 'Removes marked content for good: text, image pixels, shapes and form data.', params: [] }, (doc) => {
  const marks = marksFromAnnotations(doc);
  if (!marks.length) throw new UsageError('Nothing is marked for redaction');
  doc.forceFullSave = true;
  return applyRedactions(doc, marks);
});

read({ id: 'sanitize.inspect', title: 'Find hidden information', group: 'Protect', summary: 'Reports metadata, attachments, hidden text, layers, scripts and more.', params: [] }, (doc) => inspectHiddenInfo(doc));

edit({ id: 'sanitize.remove', title: 'Remove hidden information', group: 'Protect', summary: 'Sanitizes the document. With no choices given, removes everything found.', params: [{ name: 'options', type: 'json', label: 'What to remove', help: 'For example {"metadata":true,"attachments":true}. Leave empty for everything.' }] }, (doc, p) => {
  doc.forceFullSave = true;
  return { removed: removeHiddenInfo(doc, (p.options as never) ?? SANITIZE_ALL) };
});

// ------------------------------------------------------------------ scripting

read({ id: 'script.list', title: 'List document scripts', group: 'Automate', summary: 'JavaScript stored in the document, and when it runs.', params: [] }, (doc) => listDocumentScripts(doc));

edit({ id: 'script.setDocument', title: 'Set document script', group: 'Automate', summary: 'Adds, replaces or (with no code) removes a document-level script.', params: [{ name: 'name', type: 'string', label: 'Name', required: true }, { name: 'code', type: 'text', label: 'Code' }] }, (doc, p) => setDocumentScript(doc, p.name as string, (p.code as string | undefined) ?? null));

edit({ id: 'script.setAction', title: 'Set document action', group: 'Automate', summary: 'Runs a script on open, close, save or print.', params: [{ name: 'trigger', type: 'enum', label: 'When', default: 'WillSave', choices: ['WillClose', 'WillSave', 'DidSave', 'WillPrint', 'DidPrint', 'OpenAction'] }, { name: 'code', type: 'text', label: 'Code' }] }, (doc, p) => setDocumentAction(doc, p.trigger as never, (p.code as string | undefined) ?? null));

custom({ id: 'script.debug', title: 'Debug JavaScript', group: 'Automate', summary: 'Runs a script on a copy of the document, and records each statement with its variables, to step through forward and back.', needs: ['script'], params: [{ name: 'code', type: 'text', label: 'Code', required: true }, { name: 'watches', type: 'json', label: 'Expressions to watch' }, { name: 'timeoutMs', type: 'number', label: 'Time limit (ms)', default: 5000 }, { name: 'maxSteps', type: 'number', label: 'Most steps to record', default: 5000 }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  if (!ctx.host.script?.debug) throw new UsageError('This host cannot debug scripts');
  const r = ctx.host.script.debug(doc, p.code as string, { watches: p.watches, timeoutMs: p.timeoutMs, maxSteps: p.maxSteps, fileName: ctx.fileName }) as { ok: boolean };
  return { report: r, failed: !r.ok };
});

custom({ mutates: true, id: 'script.run', title: 'Run JavaScript', group: 'Automate', summary: 'Runs a script against the document in a sandbox, with a time and memory limit.', needs: ['script'], params: [{ name: 'code', type: 'text', label: 'Code', required: true }, { name: 'timeoutMs', type: 'number', label: 'Time limit (ms)', default: 2000 }, { name: 'readOnly', type: 'boolean', label: 'Read only', default: false }] }, (bytes, p, ctx) => {
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  const r = ctx.host.script!.run(doc, p.code as string, { timeoutMs: p.timeoutMs, readOnly: p.readOnly, fileName: ctx.fileName });
  return { bytes: r.modified ? saveAfterEdit(doc) : undefined, report: r, failed: !r.ok };
});

