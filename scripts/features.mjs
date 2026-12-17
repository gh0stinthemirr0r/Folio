// Acrobat features in scope for a general-purpose PDF editor, and how Folio handles them.
// docs/coverage.md is generated from this list, and a test keeps it honest: every command it names must
// exist, and every command Folio has must appear here.
//
// full      Does the job of the Acrobat feature for ordinary use. Output is not claimed to match Acrobat's byte for byte.
// partial   Works, but narrower than Acrobat. `gap` says how.
// external  The code is in Folio, but it depends on something outside it. `gap` says what, and whether that path was tried.
// none      Not in Folio.

const f = (name, status, commands = [], checked = '', gap = '') => ({ name, status, commands, checked, gap });

const UNIT = 'Unit test against the engine and the pdf.js oracle';
const LIVE_APP = 'Driven in the running app';

export const FEATURES = {
  'Viewing and navigation': [
    f('Open and read PDFs, including damaged ones', 'full', ['doc.info'], '1,077-file public corpus: every file that pdf.js opens also opens in the engine, apart from the exceptions in docs/verification.md'),
    f('Zoom, fit page, fit width, rotate view, single and two-page layout', 'full', [], LIVE_APP),
    f('Thumbnails, bookmarks, attachments, layers, comments and signature panels', 'full', ['bookmarks.list', 'attachments.list', 'layers.list', 'sign.list'], LIVE_APP),
    f('Find in document', 'full', ['search.find'], LIVE_APP),
    f('Search across files, with a built index (Catalog)', 'partial', ['search.indexBuild', 'search.indexQuery'], 'Unit tests, and folio catalog left running with --every 1m over a folder: at the next minute it took in a file added and dropped one deleted, and a query found the new one', 'Folio builds and queries its own index file, and folio catalog keeps one up to date over folders, on a schedule if asked, reading only what changed. It does not read or write Acrobat .pdx catalogs.'),
    f('Reading mode (reflow)', 'full', ['doc.text'], LIVE_APP),
    f('Read aloud', 'partial', ['speech.voices', 'speech.readAloud'], 'Saving as sound ran through the Windows speech engine, and what came back was measured to be sound and not silence. Nobody listened to it, and marking words as they are read was not exercised with a voice', 'Reads from the current page, with a pause and a choice of voice and speed, and marks words where the voice says which one it is on. Saving as a sound file goes through the system\'s engine. Windows was run. The macOS and Linux paths were not.'),
    f('Full screen and page transitions', 'full', ['pages.transition', 'pages.transitions'], 'Every transition style played in real Electron, in true full screen'),
    f('Grid', 'full', [], LIVE_APP),
    f('Rulers and guides', 'full', [], 'In real Electron: the unit changes, a click adds a guide, and what is drawn near one lands on it'),
    f('Split view and new window on the same document', 'full', [], 'In real Electron: a new window opens on the same document'),
    f('Marquee and dynamic zoom, loupe, pan and zoom window', 'full', [], 'Each one driven with the pointer in real Electron'),
    f('Replace document colors for low vision', 'full', [], 'Checked in the Electron smoke test'),
    f('Initial view settings', 'full', ['doc.initialView', 'doc.setInitialView'], UNIT),
    f('Print', 'partial', ['print.document', 'print.sheets', 'print.printers', 'print.capabilities', 'print.printerSettings', 'export.xps'], 'Printed through Windows to Microsoft Print to PDF and read back by pdfminer: seven PDF forms with every word as text, at letter size, with their fonts embedded (tools/print_check.py). Windows\' own WPF opens all 198 XPS files Folio wrote from a corpus (tools/xps_corpus_check.py). Unit tests of ranges, odd and even pages, booklets, pages a sheet, sizing and print tickets. Driven in real Electron through to a printer that writes a file. PostScript for a press compared with its PDF in Ghostscript, plate by plate', 'On Windows, pages go straight to the printer driver as XPS, with text as text in its own fonts and paths as paths, on both sides, in any range, scaled, several to a sheet or as a booklet, with the driver\'s own settings. On macOS and Linux they go to CUPS as PDF, which was not run. No physical printer was used. Documents their owners allow to print in low quality only print as pictures at 150 dpi.'),
    f('Open from recent files, drag and drop, tabs', 'full', [], LIVE_APP),
  ],

  'Create PDF': [
    f('From Word, Excel and PowerPoint files', 'partial', ['create.fromFile'], '28 files, made by independent libraries or taken from Microsoft\'s own templates, against real Word, Excel and PowerPoint: all 28 at the same number of pages, and 97 to 100% of words shared. Positions within 0.1 point on the files laid out for measuring. With none of their fonts, 26 of 28 at the same number of pages, and where a stand-in has the same widths, words at the same places; fontTools confirms the stand-ins\' widths (tools/font_metrics_check.py). In real Electron, a Word file in a font this computer lacks opened set in its stand-in, and the app said which. 3-D charts and shapes set beside PowerPoint\'s and looked at (tools/office-fidelity/make_3d.py). tools/office_compare.py repeats this', 'Folio reads the file itself, by rules measured from real Office. A document whose fonts are missing is set in open fonts that Folio carries: Liberation and Carlito, drawn to the same widths as Arial, Times New Roman, Courier New and Calibri, and Caladea and TeX Gyre, which only look alike, so lines may break elsewhere. Each conversion says which stood in. EMF and WMF pictures, equations, the newer chart types, shadows, reflections, glows and soft edges are drawn, and 3-D bars, pies and shapes with depth, at an angle, without perspective or lighting. Not drawn: the walls of 3-D charts, 3-D lines, areas and surfaces, which come out flat, and map charts. SmartArt saved without its drawing shows as plain boxes.'),
    f('From legacy .doc, .xls and .ppt files', 'partial', ['create.fromFile'], '673 real files from Apache POI\'s test data and 3 from Microsoft: no crashes, 612 converted, 61 refused with a reason. 152,193 Excel cells compared with xlrd, with no differences, and Excel 2 to 4 records read in unit tests. Pages looked at by eye', 'Folio reads these formats itself, with floating shapes, headers and footers, backgrounds, drawn shapes, slide masters and metafile pictures. Excel 2, 3 and 4 files are read too. Word 6 and 95 keep their text only. PowerPoint 95 and password-protected files are refused. Each conversion says what it left out.'),
    f('From text, Markdown, CSV and RTF', 'full', ['create.fromFile'], UNIT),
    f('From HTML', 'full', ['create.html'], 'Laid out by a real browser on the machine, Edge in testing, with scripts and local files shown not to run or load. With no browser there, the built-in simpler layout stands in, and says so'),
    f('From a web page, following links to several levels', 'full', ['create.webPage'], 'Against a local site, in the command line and the app: levels, a limit on pages, and staying on the site unless told otherwise. It needs a browser on the machine, and the network allowed'),
    f('From images', 'full', ['create.fromImages'], UNIT),
    f('From the clipboard', 'full', [], 'tools/clipboard-check.mjs reads each form from the real clipboard through Electron: a web page, rich text and plain text put there by Electron, and a picture put there by Windows itself. It runs only when the clipboard is empty, and leaves it so. The conversions each form goes through are unit tested', 'Formatted text as Word, Excel and browsers put it there, then rich text, then a picture, then plain text. The desktop app reads the clipboard in its main process, and only when asked, as its pages may not. In a browser, the browser asks the person first. Files copied in a file manager are opened by dropping them on the window instead.'),
    f('From a screen capture', 'full', ['create.screenshot'], 'In real Electron: choosing from screens and windows, dragging out an area, and the page that comes of it. Only Folio\'s own window was captured in testing, so as not to record the screen of the machine it was built on'),
    f('From a scanner', 'external', ['create.scan'], 'Not exercised: no scanner here', 'Goes through Windows Image Acquisition. No TWAIN, and nothing on other systems.'),
    f('From XPS', 'full', ['create.xps'], 'Pages drawn by Windows\' own WPF set beside Folio\'s with tools/xps_check.py, with gradients, tiles, masks and glyph details. 5.4% of pixels differ, and all from WPF drawing visual brushes blank here'),
    f('From SVG drawings', 'full', ['create.fromFile', 'edit.addSvg'], 'Compared with Edge\'s picture of the same drawing with tools/svg_check.py: 0.14% of pixels differ. Style sheets, use, nested drawings, clip paths, masks, patterns, markers and shadows covered. Scripts and links shown to come to nothing, on purpose'),
    f('Distill PostScript and EPS (Distiller)', 'full', ['create.distill'], 'Drawn beside Ghostscript: 400 PostScript files written by Folio, 396 within 1% of its pixels, and 299 written by Ghostscript\'s ps2write, which puts a PDF reader written in PostScript in front of each, 285 within 1%. Eight real Type 1 fonts within 0.04%. What a program prints, binary encodings included, matches Ghostscript\'s output line for line over 901 lines. Adobe\'s PDFMRKEX.PS and all 20 of Acrobat\'s own settings files ran: tools/distill_check.py', 'Folio\'s own interpreter of the language, Levels 1 to 3, needing nothing installed, and Ghostscript can still be chosen. Where the two differ it follows the PostScript Language Reference, as docs/verification.md lists. Halftone screens are not carried into the PDF, a form is drawn in place each time it is used, files on disk cannot be read, and CCITTFaxEncode is not there. The Display PostScript operators are not either, as in Ghostscript.'),
    f('PDF settings presets (joboptions)', 'full', ['create.distill', 'optimize.run', 'production.readJobOptions'], 'Unit tests, and all 20 settings files that come with Acrobat run on real PostScript: the PDF version asked for is the one written. veraPDF finds the four PDF/A-1b results compliant, pikepdf finds the PDF/X-1a and PDF/X-3 results break none of the main rules, and qpdf finds no fault in the structure of any of the 20', 'Five presets of Folio\'s own, and .joboptions files from Acrobat. The built-in interpreter honors pages, rotation, font embedding and subsetting, what to do with a font that cannot be embedded, overprint, transfer functions, document information from comments, the version, and the standard asked for. Picture resolution, color conversion and fast web view are applied to the finished file. UseDeviceIndependentColor and halftone settings are not applied, and the result says what was left.'),
    f('Blank page', 'full', ['create.blank'], LIVE_APP),
    f('Combine files', 'full', ['pages.merge'], UNIT),
    f('Portfolios', 'full', ['portfolio.create', 'portfolio.list', 'portfolio.add', 'portfolio.remove', 'portfolio.view', 'portfolio.extract'], 'Unit tests, and in real Electron: tiles and list, a theme\'s colors, sorting, and a full view', 'Layouts are the ones the file format names. Acrobat\'s old Flash navigators do not run anywhere now.'),
    f('Document templates', 'partial', ['create.fromTemplate'], 'Unit tests create and reopen the built-in templates and check fillable fields', 'Fifteen built-in templates for personal and business use. No online template catalog.'),
    f('Office add-ins (PDFMaker for Word, Excel, PowerPoint, Outlook, Visio, Project, AutoCAD, Lotus Notes)', 'external', [], 'Its logic by tests against a real server. The manifest was not loaded into Office, since that changes this machine', 'An add-in for Word, Excel and PowerPoint that sends the open file to a Folio server as a PDF. It needs loading into Office, and a server. Nothing for Outlook, Visio, Project, AutoCAD or Lotus Notes.'),
    f('Virtual PDF printer', 'external', [], 'A file arriving in the folder opened by itself in real Electron. The script that adds the printer was not run, since it changes this machine', 'deploy/windows/folio-printer.ps1 adds a printer through Windows\' own PDF driver, writing to a folder the app watches. It needs an administrator. Windows only, with no driver of Folio\'s own, so Folio\'s settings do not show in the print dialog.'),
    f('Browser extensions', 'external', [], 'Loaded and driven in real Edge: printing a tab to a PDF, saving it, and sending it to a server', 'For Chromium browsers, loaded by an administrator or by hand. Not published in any store, and nothing for Firefox or Safari.'),
  ],

  'Edit PDF': [
    f('Edit text in place', 'full', ['edit.model', 'edit.text', 'edit.addText'], '30 unit tests, and 91 blocks edited across real PDFs, 86 of them clean, and 5 where something outside the block moved or the new word was not found, mostly on files with scrambled or stacked text. Lines that do not change stay as they were, and tags and stacking order stay. Driven in real Electron'),
    f('Find and replace text', 'full', ['edit.replaceText'], UNIT),
    f('Add, replace, move, resize, crop, rotate, flip and delete images and objects', 'full', ['edit.addImage', 'edit.objectDelete', 'edit.objectMove', 'edit.objectRotate', 'edit.objectFlip', 'edit.objectResize', 'edit.objectCrop', 'edit.objectReplaceImage', 'edit.objectOpacity'], UNIT),
    f('Align objects', 'full', ['edit.objectsAlign'], UNIT),
    f('Edit an image in another program', 'partial', ['edit.objectImage', 'edit.objectReplaceImage'], 'The round trip ran in real Electron, with the test standing in for the other program', 'Opens an image in whichever program handles its type, and each save comes back into the document. Desktop app only.'),
    f('Links: add, make from addresses in the text, remove all', 'full', ['links.list', 'links.fromAddresses', 'links.removeAll', 'comments.add'], UNIT),
    f('Named destinations', 'full', ['destinations.list', 'destinations.set', 'destinations.remove'], UNIT),
    f('Header and footer: add and remove', 'full', ['edit.headerFooter', 'edit.removeAdded'], 'Unit tests, with pixels back to the original on removal'),
    f('Watermark: add and remove', 'full', ['edit.watermark'], 'Unit tests, including removing what another program marked as the standard describes'),
    f('Background: add and remove', 'full', ['edit.background'], 'Unit tests'),
    f('Number pages within one PDF or across files', 'full', ['edit.pageNumbers', 'edit.numberFiles'], 'Unit tests for page numbering across multiple PDFs'),
    f('Stamp text, images and barcodes on pages', 'full', ['edit.stampText', 'edit.stampImage', 'edit.stampBarcode'], UNIT),
    f('Bookmarks: edit, and build from headings', 'full', ['bookmarks.set', 'bookmarks.fromHeadings'], UNIT),
    f('Attachments', 'full', ['attachments.add', 'attachments.remove', 'attachments.extract'], UNIT),
    f('Article threads', 'full', ['threads.list', 'threads.add', 'threads.text'], 'Unit tests, and an article read from box to box in real Electron'),
    f('Document properties and XMP metadata', 'full', ['doc.setInfo', 'doc.xmp', 'doc.text', 'doc.fonts'], UNIT),
    f('Page labels', 'full', ['labels.list', 'labels.set'], UNIT),
    f('Layers', 'full', ['layers.setVisible', 'layers.add', 'layers.flatten', 'layers.merge', 'layers.import'], 'Unit tests, on what the layers hold as well as their names. Flattening drawn by pdf.js before and after, with what was hidden gone from the file\'s bytes'),
    f('Page templates', 'full', ['templates.list', 'templates.add', 'templates.setHidden', 'templates.spawn', 'templates.remove'], UNIT),
    f('Spell check', 'full', ['spell.check', 'spell.languages', 'spell.addDictionary', 'spell.fix'], 'Unit tests with a dictionary in an old character set, and in real Electron: a check of the document, a word corrected on the page. Right-click corrections as you type checked by their menu, with what Chromium really reports', 'English comes with Folio, and any language can be added from Hunspell files. As you type, a language Windows does not already have is fetched from Google\'s servers when someone chooses it, which policy can turn off or point at a mirror.'),
    f('Restyle a document', 'partial', ['edit.restyle'], 'Unit tests cover built-in and custom themes and scanned pages', 'Rebuilds headings, paragraphs, lists, tables and pictures in the selected theme. Complex layouts may change. The result omits drawn graphics and form fields and reports those omissions.'),
  ],

  'Organize pages': [
    f('Rotate, delete, extract, insert, replace, reorder and reverse pages', 'full', ['pages.rotate', 'pages.delete', 'pages.extract', 'pages.insert', 'pages.insertBlank', 'pages.replace', 'pages.reorder', 'pages.reverse'], 'Unit tests and driven in the running app'),
    f('Split by pages, size, bookmarks or ranges', 'full', ['pages.split'], UNIT),
    f('Crop and page boxes', 'full', ['pages.crop'], UNIT),
    f('Resize pages', 'full', ['pages.resize'], 'Unit tests'),
    f('Shrink content for margins, N-up and booklets', 'full', ['pages.shrink', 'pages.nup', 'pages.booklet'], UNIT),
    f('Page grid with drag to reorder', 'full', [], LIVE_APP),
  ],

  'Comment and review': [
    f('Sticky notes and text boxes', 'full', ['comments.add'], 'Unit tests and driven in the running app'),
    f('Callouts', 'full', ['comments.add'], 'Drawn and checked in the running app'),
    f('Highlight, underline, strikeout and squiggly on selected or found text', 'full', ['comments.add', 'comments.markText'], LIVE_APP),
    f('Shapes, lines, arrows, polygons and freehand drawing', 'full', ['comments.add'], LIVE_APP),
    f('Stamps: standard, business, sign here, dynamic and from an image', 'full', ['comments.add'], 'Unit tests, and each picture stamp drawn by pdf.js and checked where its features fall', 'Faces and pointing hands are drawn by Folio itself rather than copied from Adobe. Stamps from an image cover anything else.'),
    f('Replies, review status and filtering', 'full', ['comments.reply', 'comments.list', 'comments.update', 'comments.move', 'comments.delete'], LIVE_APP),
    f('Attach a file or a sound as a comment', 'full', ['comments.add', 'comments.addSound', 'comments.readSound'], 'Recorded from a stand-in microphone in real Electron, placed in the file and played back. A real microphone was not used'),
    f('Flatten comments', 'full', ['comments.flatten'], UNIT),
    f('Import and export comments as FDF and XFDF', 'full', ['comments.export', 'comments.import'], UNIT),
    f('Comment summary', 'full', ['comments.summarize'], UNIT),
    f('Export comments to Word', 'full', ['comments.export', 'comments.toWord'], 'Unit tests, and real Word reads the comment back, with its author and the paragraph it belongs to'),
    f('Shared review with comments that sync between people', 'full', ['comments.shared', 'comments.applyShared'], 'Two simulated copies in tests, and a reviewer and an owner against a running server'),
    f('Review tracker, deadlines, and merging into a new version', 'full', [], 'Driven in the running app against a running server'),
    f('Approval workflows in order', 'full', [], 'Server tests'),
    f('Email-based review', 'full', ['review.emailSend', 'review.emailReturn', 'review.emailMerge'], 'Unit tests, and tools/mail_review_check.py: Python\'s mail parser reads each message with no defects, pikepdf reads the document and the comments, a comment added outside Folio comes back, merges once and not twice, and a message written by Python\'s own mail library merges too', 'A message ready to send from any mail program, with the document attached and a note of who gets the comments. Comments come back as a small FDF file, and merging leaves alone those already there. Invitations can also go through a Folio server, with the comments kept there.'),
  ],

  'Measure': [
    f('Distance, perimeter and area, with a scale', 'full', ['measure.distance', 'measure.perimeter', 'measure.area'], 'Unit tests and driven in the running app'),
    f('Geospatial and 3D measuring', 'partial', ['measure.geoMaps', 'measure.geo', 'measure.model3d'], 'Unit tests against known distances on the earth, and the location under the pointer in real Electron. 3D: two clicks on a model in real Electron, U3D or PRC, measure the distance the core finds for the same rays from the camera of the view the PDF opens it with, on a SolidWorks assembly too; size, area and volume match MeshLab on 15 U3D models, and on 14 PRC models of known shape every drawn position lies on the true surface. No real map file was tried', 'Latitude, longitude, distance and area on maps registered in the file, by a straight fit to their reference points, and a readout on the page. On U3D and PRC models, as any of the PDF\'s views shows them or turned and tilted, the distance between points picked on the surface, and the size, surface area and volume of the model.'),
  ],

  'Forms': [
    f('Fill forms in the viewer, with calculations and formats', 'full', ['forms.list', 'forms.fill', 'forms.recalculate', 'forms.clear'], 'Unit tests and driven in the running app'),
    f('Detect fields automatically', 'full', ['forms.detect'], UNIT),
    f('Text, check box, radio, list, dropdown, button, date and signature fields', 'full', ['forms.add', 'forms.update', 'forms.remove'], 'Unit tests and driven in the running app'),
    f('Image fields', 'full', ['forms.add', 'forms.setImage'], 'Pixels checked with pdf.js, and placed and filled in the running app'),
    f('Barcode fields that track other fields', 'full', ['forms.barcode', 'forms.barcodeRecompute'], UNIT),
    f('Align, center, size and space fields', 'full', ['forms.arrange'], UNIT),
    f('Calculation and tab order', 'full', ['forms.calcOrder', 'forms.tabOrder'], UNIT),
    f('Flatten a form', 'full', ['forms.flatten'], UNIT),
    f('Import and export data as FDF, XFDF, XML, CSV, text and JSON', 'full', ['forms.export', 'forms.import'], UNIT),
    f('Merge responses from many filled forms', 'full', ['forms.compile'], UNIT),
    f('Publish a web form, and collect and track responses', 'full', [], 'Driven in the running app, and a real submission'),
    f('Dynamic XFA forms', 'partial', ['forms.xfa', 'forms.xfaRun', 'forms.xfaFields', 'forms.export', 'forms.import'], '17 tests, and a real government form: 701 JavaScript and 10 FormCalc scripts in about 1.5 seconds, 8 script errors, 94 of 95 filled values unchanged. Filled and reloaded in the running app', 'Scripts run, in JavaScript and FormCalc, with data binding, calculations, validations and events. pdf.js draws the form, so calls that depend on layout, such as page counts, are approximate. XFA forms cannot be designed here.'),
    f('E-sign fields in a form (text tags)', 'full', ['forms.textTags', 'forms.removeTextTags'], 'Server tests of validations and conditions at signing, including a condition that goes by what an earlier signer entered, and the signing page with and without its script'),
  ],

  'Fill and sign': [
    f('Type and place text, check marks and dates', 'full', ['edit.addText'], LIVE_APP),
    f('Add a drawn, typed or image signature to the page', 'full', ['edit.stampImage', 'edit.stampText'], LIVE_APP),
  ],

  'Digital signatures': [
    f('Create a digital ID, and use PKCS#12 files', 'full', ['sign.createIdentity'], 'Keys and files read back, and signatures checked by OpenSSL and pyHanko'),
    f('Sign and certify, with visible appearances', 'full', ['sign.sign', 'sign.list'], 'OpenSSL cms -verify and pyHanko validation'),
    f('Time stamps', 'full', ['sign.timestamp'], 'OpenSSL ts -verify'),
    f('Long-term validation, with revocation data stored', 'full', ['sign.ltv'], 'pyHanko LTV validation'),
    f('Validate signatures, including revocation', 'partial', ['sign.verify', 'trust.readList', 'trust.importList', 'trust.lists', 'trust.removeList', 'trust.importIdentities'], 'Unit tests. The real European list of lists and its 31 national lists: Folio and an outside checker, lxml and cryptography, agree on every list\'s signature and on the certificates each vouches for, 2,067 in all (tools/eu_lists_check.py). Three signed PDFs as received, from the U.S. Government Publishing Office, through DocuSign and through Acrobat Sign, validated with this computer\'s roots as pyHanko validates them with the same roots (tools/system_trust_check.py), and in real Electron the Government Publishing Office\'s shown as trusted through them. Identities found in Acrobat-style address books, FDF and PKCS#7 files in unit tests', 'Trust comes from certificates a person or administrator adds, trusted lists in the European form, kept only if their signature holds, this computer\'s own roots if chosen, and identities brought in from Acrobat\'s files, which no real Acrobat address book was there to test. Adobe\'s Approved Trust List is not fetched, carried or imported: Adobe says it is not to be downloaded for other software. So Acrobat Sign\'s seals, which chain to Adobe\'s own root, show as intact with an identity not yet trusted, unless that root is trusted by hand. Windows keeps only the roots it has needed so far.'),
    f('Sign with a certificate in the Windows store, including smart cards', 'external', ['sign.storeCertificates'], 'Listing was run. Signing was not, to avoid adding a test certificate to the store here', 'Windows only, through the system\'s own crypto. No direct PKCS#11 for tokens on other systems.'),
    f('Signature seed values and field locking', 'full', ['forms.signatureRules', 'sign.sign'], 'Unit tests of each rule being enforced. pyHanko independently agrees on which later changes break a lock'),
  ],

  'Send for signature': [
    f('Send to signers in order, with marked places, reminders and cancellation', 'full', [], 'Driven in the running app, and signed on the real page'),
    f('A signing page with no account: draw or type, consent, decline', 'full', [], 'Signed in a browser. Server tests'),
    f('Access codes for signers, with limits on guessing', 'full', [], 'Server tests'),
    f('Sealed result with an audit report', 'full', [], 'Certified, time-stamped seal validated, and shown as valid in the app'),
    f('Send in bulk from a list', 'full', [], 'Server tests'),
    f('Email delivery', 'external', [], 'Tested against a stand-in mail server with real STARTTLS; not against a real mail service', 'Needs an SMTP server or a mail web service to be configured. Until then, links wait in the outbox and show in the app.'),
    f('Branding', 'full', [], 'Server tests, and a screen in the running app'),
    f('Reusable signature request templates', 'full', [], 'Server tests, then saved and used in the running app'),
    f('Collect payments', 'external', [], 'Server tests against a stand-in for the provider, including forged and repeated messages. No real payment was made', 'People pay on the provider\'s own page, and a payment counts only when the provider says so in a signed message. Needs an account with a provider, set up by an administrator.'),
    f('SMS, knowledge-based or government ID checks of signers', 'external', [], 'Server tests: a stand-in message service, and a stand-in identity service that checks the server\'s signature on each request as a real one would. Answers with a wrong signature, an old time, an unknown or reused reference, or another person\'s name are refused or fail, and three failures lock the signer out', 'Codes by text message and access codes, and checks by government ID or by questions through an identity service, on its own page, before the signer sees the document. What was checked, how, by whom and under what name goes into the signing record. Each needs an account with such a service, set up by an administrator, and an identity service needs a short adapter to Folio\'s signed messages, described in docs/deployment.md.'),
  ],

  'Protect': [
    f('Password protection with permissions (AES-256, AES-128, legacy RC4)', 'full', ['protect.encrypt', 'protect.decrypt', 'protect.info'], 'Opened by qpdf and pdf.js'),
    f('Encrypt to certificates', 'full', ['protect.encryptToCertificates'], UNIT),
    f('Redaction: mark areas, text and patterns, and apply', 'full', ['redact.mark', 'redact.apply'], 'The secret text is confirmed absent from the raw bytes'),
    f('Find and remove hidden information (sanitize)', 'full', ['sanitize.inspect', 'sanitize.remove'], UNIT),
    f('Microsoft Information Protection and Adobe rights management', 'partial', ['protect.labels'], 'Unit tests on labels written the way Microsoft documents them. No real tenant was used', 'Reads the sensitivity labels written in a file and says how they ask it to be treated. Opening files protected by Microsoft or Adobe rights management needs their services, and is not built. Folio\'s own server-held protection does the same job for files Folio protects: see Saved security policies.'),
    f('Saved security policies', 'full', ['workflow.run', 'protect.applyPolicy'], 'Unit and server tests, saved and applied in real Electron, and a protected file opened, refused for printing and copying, and refused once withdrawn in real Electron. qpdf, through pikepdf, sees AES-256 and the limits and cannot open the file without the key, and pdfminer reads it with the key and notes the copying limit', 'Named settings for passwords or certificates, saved in the app or handed out by an administrator or a Folio server, holding no passwords. A Folio server can also hold a file\'s key itself: it gives it only to the people named, each time the file is opened, until its owner withdraws the file or its date passes, and keeps a record of each open and refusal. Folio holds to the printing, copying and change limits. A program that had the key once could keep it, which is the limit of every scheme of this kind.'),
    f('Protected mode and trust settings', 'full', ['script.list'], 'Electron smoke test', 'Different in kind: the viewer always runs sandboxed, with no Node access, a strict content policy, scripts in a separate sandbox, attachments that are saved and never launched, and links that are confirmed or blocked by policy.'),
    f('FIPS mode', 'external', ['protect.cryptoStatus'], 'Unit and server tests. The same answers through OpenSSL as through the built-in code, and files made by each open with the other. No FIPS provider was on this machine, so FIPS mode itself was not run', 'A policy refuses to produce anything with algorithms outside the approved set. Run under an OpenSSL FIPS provider, the command line and server send all their cryptography through it. Folio ships no validated module, and the desktop app stays on its browser engine and JavaScript, which are not in FIPS mode.'),
    f('Content Credentials (C2PA)', 'full', ['provenance.read', 'provenance.sign', 'provenance.remove'], 'The C2PA project\'s own reference library calls the result Trusted, through a chain of changes and with a time stamp, and catches tampering'),
  ],

  'Automate': [
    f('Action sequences (Action Wizard)', 'full', ['workflow.actions', 'workflow.builtins', 'workflow.run', 'workflow.importSequence'], 'Unit tests, an action built and run in the running app, and all six sequences that come with Acrobat import with every step understood', 'A visual builder with any command as a step, questions at run time, and import and export. Acrobat .sequ files import, with each step mapped to Folio\'s command for it, and a step of a kind Folio does not know is named rather than dropped.'),
    f('JavaScript: document scripts, actions, and a console', 'full', ['script.list', 'script.setDocument', 'script.setAction', 'script.run'], 'Unit tests, in a QuickJS sandbox with limits on memory and time'),
    f('JavaScript debugger', 'full', ['script.debug'], 'In real Electron: stepping in, over, out and back, breakpoints, variables and watches', 'Different in kind: a script runs once in its sandbox with each step recorded, and the debugger moves through that record. So it can step backward, but a change made while paused does not feed back in.'),
    f('Custom tool sets', 'full', [], 'In real Electron: saved by name, switched between, and moved between machines as a file'),
    f('Batch processing', 'full', ['workflow.run'], 'Unit tests, the real command line over a mixed folder, and a batch in the running app, with one file failing on purpose'),
    f('Plug-in SDK', 'partial', ['plugins.list'], 'Unit tests with real plug-in files, the real command line, and in real Electron: a plug-in\'s command changes a document, it shows no way to the network, and one that fails says why', 'Plug-ins add commands, from a folder an administrator names. In the desktop app they run sandboxed, so they cannot reach files or the network. They cannot add to the interface beyond their commands, and Acrobat plug-ins (.api) do not load.'),
  ],

  'Export': [
    f('Word', 'partial', ['export.docx', 'export.doc'], '37 PDFs from several sources, including Word, Excel, PowerPoint and Folio, exported and then saved as PDF by real Word: all opened, at the same number of pages and page sizes; a median of 100% of words, 94.8% of them within 1 point of where they were and 100% within 3 points. The weakest six, decks and letters, have 56 to 80% within 3 points (tools/word_export_check.py). Exported from the running app. .docx read back with python-docx. .doc opened in real Word, which found the paragraphs, styles, tables, pictures and page size, on files up to 1,453 paragraphs: tools/office-fidelity/doc_export_check.py', 'Forms, columns, turned text and pages drawn with lines and boxes are kept as laid out: each page at its size, text in boxes fixed where it stood, lines and boxes as shapes, pictures in place, all of it editable, though text does not flow from box to box. Other documents flow, with headings, paragraphs, lists and tables rebuilt. A document whose owner forbids copying is not exported, as Acrobat holds too. Word 97-2003 files flow only.'),
    f('WordPerfect', 'partial', ['export.wpd'], 'LibreOffice\'s WordPerfect import opens all 38 files made from a corpus: a median of 100% of the PDF\'s words, and 32 of 36 at 95% or more, the rest letter-spaced headings counted apart. A Word-made sample comes back with its footnotes, header, page numbering, table, bold, italic and underline, its fonts, sizes, alignment and margins (tools/wpd_check.py). Characters go by WordPerfect\'s own sets as LibreOffice reads them (tools/wpd_charset_probe.py). Exported from the running app', 'WordPerfect 6.1 and later files: flowing text with its fonts, sizes, bold, italic, underline, alignment, indents and spacing as direct formatting, tables, the running header and footer, page numbering and footnotes. The export omits named styles, pictures, lines and boxes. Checked through LibreOffice only, as no copy of WordPerfect was there.'),
    f('Excel, and XML Spreadsheet', 'partial', ['export.xlsx', 'export.xmlSpreadsheet'], 'Read back with openpyxl', 'Tables are found from layout, so unusual tables may split wrongly.'),
    f('PowerPoint', 'partial', ['export.pptx'], 'Read back with python-pptx, and through real PowerPoint and Ghostscript to look at', 'Text, pictures, lines, shapes and gradients, each one that can be selected and changed, in the order they were painted. Text stays in a box for each block. Patterns and mesh shadings do not carry over, and clips only shape gradients.'),
    f('RTF, plain text and XML', 'full', ['export.rtf', 'export.text', 'export.xml'], UNIT),
    f('CSV', 'full', ['export.csv'], UNIT),
    f('HTML: single page, multiple pages, with navigation', 'full', ['export.html'], UNIT),
    f('JPEG, PNG and TIFF', 'full', ['export.jpeg', 'export.png', 'export.tiff'], UNIT),
    f('JPEG 2000', 'full', ['export.jp2'], 'Decoded back by pdf.js'),
    f('Export all images', 'full', ['export.images'], UNIT),
    f('PostScript and EPS', 'full', ['export.ps', 'export.eps'], 'Each Ghostscript drew from Folio\'s PostScript compared with its PDF, plate by plate on samples and across 391 real files, none ending in a PostScript error: tools/postscript_check.py', 'Fonts go as outlines, not as the original font programs. Transparent areas are flattened first.'),
  ],

  'OCR and scanning': [
    f('Recognize text, keeping the page image', 'full', ['ocr.analyze', 'ocr.run'], 'Offline in Node and in the browser, on real renders'),
    f('Deskew and clean up', 'full', ['ocr.run'], UNIT),
    f('Review and correct suspect words', 'full', ['ocr.suspects', 'ocr.correct'], UNIT),
    f('Remove recognized text', 'full', ['ocr.remove'], UNIT),
    f('Recognition languages', 'full', ['ocr.run', 'ocr.languages', 'ocr.installLanguage'], 'Against a local server: fetched only when asked and only where the network is allowed, what is not language data refused, and text read with data kept in two places. In real Electron from a file. The public address itself was not fetched in testing', 'English comes with Folio, and the others are fetched when someone asks, or taken from a file.'),
    f('ClearScan (font-matched editable output)', 'full', ['ocr.run'], 'A noisy 300 dpi page rebuilt from its own letters: every word read the same in pdf.js and pdfminer, Ghostscript draws it, and it came out closer to the clean page than the scan itself, at a seventh of its size: tools/clearscan-check.ts'),
  ],

  'Optimize': [
    f('Reduce file size, with presets and detailed settings', 'full', ['optimize.run'], 'Sizes compared, and pixel differences bounded'),
    f('Audit space usage', 'full', ['optimize.audit'], UNIT),
    f('Fast web view (linearization)', 'full', ['optimize.linearize'], 'qpdf reports the result as linearized'),
  ],

  'Standards': [
    f('Preflight against PDF/A, PDF/X, PDF/UA, PDF/E and PDF/VT', 'partial', ['preflight.profiles', 'preflight.run', 'preflight.checks', 'preflight.runProfile', 'preflight.kfpProfiles', 'preflight.runKfp', 'preflight.fixKfp', 'fonts.embed'], 'Set beside veraPDF, the reference validator, on 300 real PDFs for PDF/A and PDF/UA. See docs/verification.md for where they differ. PDF/X, PDF/E and PDF/VT have no such check. Profiles written, kept and run in real Electron. Acrobat\'s own eight .kfp packages load, with 2,800 of their 3,544 rule uses answered, and all 249 of their profiles that make changes ran on a real file, with qpdf, pypdf and pdfminer reading every result without fault', 'Folio\'s own rule sets, and profiles people write from them, with 21 checks of their own and every rule raised, lowered or turned off. Acrobat .kfp profiles load and run, and say which rules they could not answer. Their fixups run where Folio has a counterpart, which is 844 of the 1,333 uses in Acrobat\'s packages, among them removing and flattening annotations and fields, colors, pictures, fonts, transparency, versions and boxes. The rest, such as replacing missing glyphs, overprint settings and spot color names, are named in the report rather than skipped.'),
    f('Document inventory', 'full', ['preflight.inventory'], UNIT),
    f('Convert to PDF/A', 'partial', ['standards.pdfa'], 'veraPDF on 300 real PDFs: see docs/verification.md for the counts, by flavor', 'Reports what it could not fix, and says so rather than claiming success. An sRGB output intent is built in, and a CMYK one too. For PDF/A-1, what overlaps becomes a picture, and everything else stays as it was. Two fonts in that sample could not be read by veraPDF itself.'),
    f('Convert to PDF/X', 'partial', ['standards.pdfx'], 'The 300 real PDFs through each version, and read again by pikepdf against the main rules: tools/pdfx_check.py. No reference validator for PDF/X is at hand. See docs/verification.md', 'Embeds fonts, flattens transparency and merges layers for the versions without them, and turns colors, gradients, patterns and pictures into press inks for PDF/X-1a. Comments that print join the page. Reports what is left, rather than declaring what the file does not meet. With no profile given it states a generic one that stands for no real press, so a printer\'s own should be used. Halftone rules are not evaluated.'),
    f('Convert to PDF/UA', 'partial', ['standards.pdfua'], 'veraPDF on 300 real PDFs: 184 of 296 conform, and most others have figures that need alternate text from a person. Not run through PAC, and no person reviewed the tags', 'As good as its automatic tags. A person should review the result.'),
    f('Droplets', 'full', [], 'Unit tests and the real command line, with the droplet\'s script run on a file', 'Different in kind: a small script to drop files on, or folio watch on a folder.'),
  ],

  'Accessibility': [
    f('Read a script with multiple voices', 'partial', ['speech.podcast'], 'Unit tests exercise speaker assignment and check the audio from the Windows speech engine', 'Reads a script you provide using installed voices and saves it as WAV. Voice availability depends on the operating system.'),
    f('Full check with a report', 'full', ['a11y.check'], 'Unit tests and driven in the running app'),
    f('Automatic tagging', 'partial', ['a11y.autotag'], 'Unit tests, and set against the tags real Word, Excel and PowerPoint wrote into 28 PDFs, with those tags taken out first and pikepdf and pdfminer reading both (tools/tagging_check.py). Word by word, 83% land in the same kind of block as Word put them in, and 63% for PowerPoint. Excel tags every cell as a paragraph where Folio says table cell, so 7% agree there', 'Heuristics for headings, lists, tables and figures. Of the list items Office marked, Folio finds 54%, and nearly every list it finds is one. Where the two disagree about headings, it is mostly titles and names in large type, which Word tags as paragraphs and Folio as headings, and slide titles in small type, which PowerPoint tags as headings and Folio does not. A person should review the result.'),
    f('Fix common problems', 'full', ['a11y.fix'], UNIT),
    f('Edit tags and reading order', 'full', ['a11y.tree', 'a11y.setTag', 'a11y.moveTag', 'a11y.deleteTag', 'a11y.readingOrder'], 'Unit tests, and numbered boxes on the page in real Electron'),
    f('Alternate text for figures', 'full', ['a11y.figures', 'a11y.setTag'], 'Unit tests set alternate text and read it back'),
    f('Make Accessible sequence', 'full', ['workflow.run'], UNIT),
  ],

  'Compare': [
    f('Compare two versions, with a report', 'full', ['compare.run'], 'Unit tests, and all three views driven in the running app'),
  ],

  'Print production': [
    f('Inks and separation preview', 'full', ['production.inks', 'production.separation', 'production.inkLimit', 'production.plates', 'production.overprintPreview', 'production.inspect'], 'Plates against Ghostscript\'s on samples: at worst 0.4% of pixels, on anti-aliased edges only: tools/separations_check.py. Driven in real Electron'),
    f('Convert colors', 'full', ['production.convertColors'], 'Against LittleCMS, the reference color engine, on a real press profile and on each kind of profile: within half a level of 255 on every intent, with and without black point compensation', 'True ICC conversions when a profile is given, and simple device conversions otherwise. Pictures come out losslessly compressed, so a JPEG grows.'),
    f('Ink manager', 'full', ['production.spotsToProcess', 'production.aliasInks'], 'Unit tests. Densities and kinds of ink set in real Electron, where they go into trapping'),
    f('Fix hairlines', 'full', ['production.hairlines'], UNIT),
    f('Printer marks', 'full', ['production.marks'], UNIT),
    f('Trapping', 'full', ['production.trapped', 'production.trapPreset', 'production.trap'], 'Unit tests, the plates of a trapped file against Ghostscript\'s, and presets and trapping driven in real Electron', 'Traps are worked out where colors meet, and drawn into the file. Where a press\'s own software traps, it can be left to that, as Acrobat does.'),
    f('Transparency flattening', 'full', ['production.transparency', 'production.flatten'], 'Each page drawn before and after in Ghostscript: of 60 real files with transparency, 47 within 1%, and the rest differ by how Ghostscript and pdf.js draw the original: tools/flatten_check.py', 'Parts with no transparency stay vector, and the rest becomes pictures at a chosen resolution, keeping its text searchable. Knockout groups are drawn as ordinary groups.'),
    f('JDF job definitions', 'partial', ['production.jobTicket', 'production.readJobTicket'], 'Read back by Folio\'s and Python\'s XML parsers. Not checked against the JDF schema or a press workflow', 'Writes a job ticket for a document, and reads what one asks for. Nothing submits them to a press.'),
  ],

  'Rich media': [
    f('Embed video and sound', 'full', ['media.add', 'media.list', 'media.extract', 'media.settings'], 'Settings round-tripped. In real Electron: volume, repeats and missing controls honored, and a clip on the network untouched until someone says to play it. RichMedia and rendition clips of a real file listed and read out', 'Plays what the browser engine can, so Flash and older video formats are offered to save instead. Clips from the network need the desktop app.'),
    f('3D content (U3D, PRC)', 'partial', ['media.list3d', 'media.extract3d', 'media.model3d', 'media.export3d', 'media.picture3d', 'media.geometry3d', 'media.add3d'], 'U3D: 15 models written by MeshLab through the reference U3D library read exactly, every position, face with its winding and corner color, with the source mesh as truth. PRC: 14 models written by Asymptote, an independent PRC writer, held to their sources: tessellations position by position and face by face, patches by their control points (compressed ones as the writer rounds them), spheres, cylinders, discs and tubes by every position\'s distance from the true shape, lines against Asymptote\'s own curves; 1,120 damaged copies read as far as they went or refused plainly. OBJ and STL written from both read back in MeshLab with the same faces, area, size, volume, colors and lines. PDFs with models put on pages are sound to qpdf, pypdf and pdfminer. The 3D view was driven in real Electron with both, each model opening from the camera of the view its PDF gives it, what WebGL draws matching the core\'s own picture from that camera (overlap 0.997 or more), and other views chosen by name, from a point and parallel, one hiding a part. PDFs Folio writes give the default view the picture\'s own camera, which pikepdf reads and projects to where the picture draws the model. One real CAD export was tried: SolidWorks\' 3D PDF of NIST\'s container assembly reads in its three configurations; it opens in its own view, "General", showing the full configuration with exactly the 20 parts of the PDF\'s own bill of materials in the colors of SolidWorks\' own pictures; each of the six views SolidWorks drew a picture of lies over that picture, drawn by Ghostscript, by 0.967 to 0.988 once one framing is applied to all, "Internal components" hiding the enclosure as its picture does; and its view in real Electron passed 28 checks, choosing views and configurations among them. Cones, tori and trimmed faces, which Asymptote does not write, were tried only on faces built in tests, and no U3D file from another writer was tried', 'Reads U3D (ECMA-363) and PRC (ISO 14739-1) models with their colors, opens them as the PDF\'s view says (ISO 32000 13.6.4: the camera, parallel or from a point; which parts show, how opaque and where; the configuration; the background, render mode and lighting), offers the PDF\'s other views by name, in the 3D view and to every command that reads a model, and draws them in 3D: turning any way, zooming, wire frame and outlines, size, area, volume, and measuring between points. From PRC: the assembly with its placements, the colors it gives its parts and the configurations it is made in (the one the view shows, or another chosen in the view or by command, drawn with the parts its own view shows), the data newer writers describe in their schemas, the writer\'s tessellations, and exact B-rep faces on NURBS, planes, spheres, cylinders, cones, tori, ruled and swept surfaces, trimmed or not, with the compressed Bezier faces Asymptote writes, and wires and points. Writes models out as OBJ or STL and as pictures, and puts U3D and PRC models on pages with a picture for other readers. Not read: PRC\'s highly compressed tessellations, compressed B-rep beyond Bezier faces, the exact B-rep of the CAD export tried (its parts are drawn from the triangles it also holds), PMI markup, PRC\'s own views, fill patterns, and colors an assembly gives single faces, which are stepped over or stop the section they are in, with the reason said; U3D normals, specular colors and texture coordinates are read past; textures are not drawn. Of the PDF\'s views, not drawn: a camera taken from a U3D file\'s own view node (a camera fitted to the model stands in), cross sections, colored lighting schemes (all are lit white from the camera, None unlit), and render modes beyond solid, wire frame, edges and outlines; views are applied to the model as the file gives it, whatever NR says. The size at which a 3D reader shows a view was not compared with one: SolidWorks\' pictures of its views are framed by SolidWorks.'),
  ],

  'Enterprise and administration': [
    f('Lock features by policy (FeatureLockDown)', 'full', [], 'Parser tested, and the policy file used by the Electron smoke test', 'Different in kind: Group Policy templates and a machine policy file, with Folio\'s own settings.'),
    f('Server: roles, documents, versions and sharing', 'full', [], 'Server tests'),
    f('Search documents in a shared space', 'partial', [], 'Server tests cover access, indexing and search after a document update', 'The server API matches words in extracted page text. Scanned pages need text recognition first.'),
    f('Single sign-on with OpenID Connect', 'full', [], 'Tested against a stand-in identity provider, with the desktop window path not exercised'),
    f('Audit log that shows tampering, with retention', 'full', [], 'Server tests and driven in the running app'),
    f('Encryption of stored documents', 'full', [], 'Server tests, including detection of altered files'),
    f('Metrics and health checks', 'full', [], 'Server tests'),
    f('Administration screens', 'full', [], LIVE_APP),
    f('Installers (MSI, NSIS, DMG, AppImage, DEB)', 'external', [], 'MSI and NSIS built on Windows, and the packaged app run and checked. The installers themselves were not run', 'Unsigned, so Windows will warn until a code signing certificate is used. DMG, AppImage and DEB must be built on those systems, and have not been.'),
    f('Automatic updates', 'external', [], 'Checking signatures and downloads ran in real Electron against a stand-in host, including tampered files. Installing was not run, to avoid changing this machine', 'Needs a place to publish releases and a signing key, set by policy. See docs/deployment.md.'),
    f('Interface in 28 languages', 'partial', [], 'A test checks every string in every language, and that each list runs in step with the table. Driven in Japanese, Swedish and Chinese in the running app, and in Arabic and Hebrew, where the window mirrors with the tool rail at the right edge, the pages keep their own direction, and nothing runs off the window. Not reviewed by native speakers', 'Twenty-seven languages besides English, for the app\'s main words, with Arabic and Hebrew read from the right. Command names, and many messages, stay in English, and an English sentence keeps its own direction among Arabic or Hebrew ones.'),
    f('Shell thumbnails, preview handler and browser plug-ins', 'external', ['export.thumbnail'], 'The thumbnail and preview handlers ran by direct calls, through their real interfaces. They were not registered with Explorer, since that changes this machine', 'Windows handlers in deploy/windows/shell, which need building and registering by an administrator, and a thumbnailer entry for Linux desktops. Browsers show PDFs themselves, and the extension sends them on.'),
    f('Cloud storage connectors (Dropbox, OneDrive and others)', 'external', [], 'WebDAV ran in real Electron against a stand-in. OneDrive, Dropbox and Google Drive are unit-tested against stand-ins built from their documentation. No real account was used', 'WebDAV, Nextcloud and ownCloud work with an address and password. The others need an application registered with each service. Desktop app only.'),
    f('Send by email from the app', 'full', [], 'Server tests, with the message taken apart by Python\'s own mail parser, and the file forgotten once it is sent', 'Sends a copy as an attachment up to a size an administrator sets, or a link by sharing. Delivery depends on the mail settings under Email delivery.'),
    f('Full preferences set', 'partial', [], LIVE_APP, 'The settings that apply to Folio\'s features. Acrobat has many more categories.'),
  ],
};

/** Things Folio does that the inspected Acrobat does not, or does differently by design. */
export const BEYOND = [
  ['Shared commands', 'Each command is defined once, and that gives the app\'s form, the command line and the server API. Some commands require desktop features or a configured server.'],
  ['Runs in a browser with no install', 'The same engine and interface run in a browser tab, on the same document code path as the desktop app.'],
  ['Self-hosted', 'Organizations can host shared reviews, signature requests, forms and document search on their own server.'],
  ['Evidence in the audit log', 'Every record is chained to the one before it, so an altered or removed record shows up on verification.'],
  ['Isolation by default', 'Server commands run in worker threads with deadlines and memory limits, and document scripts run in QuickJS with no host objects.'],
  ['The desktop page never holds a sign-in', 'Server tokens stay in the main process, encrypted at rest, and the page reaches only the signed-in server\'s API.'],
  ['Signers\' pages work without scripts', 'Signing needs no account and no plug-in, and works with scripts off. Drawing a signature is an addition when scripts are on.'],
  ['Open formats for everything it saves', 'Workflows are JSON, search indexes are plain files, and exports are standard formats.'],
  ['A coverage report that fails its build', 'This table is checked by a test against the commands that exist.'],
];
