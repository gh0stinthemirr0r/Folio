# Verification

Use [Run it yourself](#run-it-yourself) to verify the current checkout. Results apply to the stated runs and fixtures only.

## Windows desktop 0.2.2

The Windows x64 build uses PDF.js 6.5.438. The unpacked executable passed 19 of 19 packaged checks, including the in-app icon, merge order, tab state and search. The running window supplied 16- and 32-pixel icons. The latter matched the icon extracted from Folio.exe.

The desktop smoke test passed 65 of 65 checks and the forms and conversion test passed 18 of 18. The viewer passed 43 of 43 checks. Microsoft Print to PDF preserved all 141 words as text on five Letter pages. The README screenshots use the generated budget document. These checks do not exercise installer setup or removal.

## Earlier desktop checks on December 17, 2026

On Windows with Node.js 24.22.2, type checking and the build passed. The test suite recorded 833 passes and 46 skips. The desktop runs used the updated Project Budget sample.

- `tools/electron-smoke.mjs` passed 65 of 65 checks.
- `tools/package-smoke.mjs` passed 17 of 17 checks against the unpacked Windows executable for Folio 0.2.0.
- `tools/electron-view-smoke.mjs` passed 43 of 43 checks. Microsoft Print to PDF produced all five Letter pages and preserved all 141 words as text.
- `tools/electron-convert-smoke.mjs` passed 18 of 18 checks. Changing the workshop count from 12 to 7 updated the estimate to $8,750.00. The draft survived switching tabs, undo and redo, and reopening the saved file. The original sample stayed unchanged. This run did not use the optional signed PDF.
- `tools/a11y-scan.mjs` with axe-core 4.10.3 reported no violations across 65 views. Some checks still require manual review, including text contrast over document pages.

## The idea

The engine never grades its own work. A PDF that Folio's reader accepts proves little if Folio's writer made it, so results go through independent tools wherever one exists.

| Claim | Checked by |
|---|---|
| Pages draw correctly | pdf.js renders, compared by pixels |
| Files are structurally sound | qpdf, through pikepdf |
| Other readers accept what Folio writes | pypdf and pdfminer.six, in `tools/third_opinion.py` |
| Old Excel files are read correctly | xlrd, cell by cell |
| Encrypted files open only with the password | qpdf, for AES-256, AES-128 and RC4 |
| Signatures are valid | OpenSSL `cms -verify` |
| Signed documents meet PAdES, including long-term validation | pyHanko |
| A field lock covers what it says | pyHanko, which flags a change to a locked field and accepts one to a free field |
| Time stamps are valid | OpenSSL `ts -verify` |
| Linearized files are really linearized | qpdf |
| Word, Excel and PowerPoint exports are real files | python-docx, openpyxl and python-pptx, and opened in real Office |
| Word, Excel and PowerPoint files come out as Office makes them | Real Office, page by page, with positions measured |
| Excel's number formats show what Excel shows | 87 formats over 19 values, as recorded from real Excel |
| Conversions to PDF/A and PDF/UA conform | veraPDF, the reference validator, over 300 real PDFs |
| Conversions to PDF/X follow the main rules | A second reading in pikepdf of what each page really draws, in `tools/pdfx_check.py`. No reference validator for PDF/X is at hand |
| Content Credentials hold up | c2pa-python, the C2PA project's reference library |
| ICC color conversions are right | LittleCMS, through Pillow |
| PostScript is read and written correctly | Ghostscript, plate by plate against the PDF it came from |
| PostScript distills as it should | Ghostscript, drawing both the program and Folio's PDF of it, and printing what the program prints |
| Acrobat's settings files and preflight profiles do what they ask | veraPDF, pikepdf and qpdf, over the results |
| Automatic tags agree with what Office tags | Office's own tags in the PDFs it writes, read with pikepdf and pdfminer |
| A file protected through a server opens only with its key | qpdf, through pikepdf, and pdfminer |
| Review messages are real mail | Python's mail parser, and pikepdf for what they carry |
| Separations and overprinting are right | Ghostscript's `tiffsep` device, which separates a PDF by itself |
| Flattening leaves a page looking the same | Ghostscript, before and after |
| XPS comes through as Windows draws it | WPF, in `tools/xps_check.py` |
| XML signatures on trusted lists are read correctly | lxml and cryptography, which sign lists for Folio to check and check what Folio signs |
| The EU's real trusted lists are read as they are | lxml and cryptography, list by list, the list of lists held to the signers the Official Journal publishes |
| Signatures trusted through this computer's roots are trusted rightly | pyHanko, given the roots Python reads from the system's own store |
| Printing goes to the driver as text and paths | Microsoft Print to PDF's output, read by pdfminer; and WPF, which opens the XPS Folio sends |
| Fonts Folio carries for Office files keep Microsoft's widths | fontTools, glyph by glyph |
| Word exports keep their layout in Word | Real Word, saving each as PDF, with word positions measured by pdfminer |
| WordPerfect files are read as written | LibreOffice's WordPerfect import, which is libwpd |
| Filled forms store their values in the expected places | pikepdf for the fields and lxml for XFA data |
| Word 97-2003 files are real | Opened in real Word, which reports their paragraphs, styles, tables, pictures and page size |
| Scans rebuilt in a font of their own say and look the same | pdf.js, pdfminer.six and Ghostscript |
| Edited text changes only what it should | Real PDFs drawn before and after, outside the edited block |
| SVG drawings draw as they should | Pixels, and Edge's picture of the same drawing |
| The browser extension works | Loaded and driven in real Edge |
| Explorer's thumbnail and preview handlers work | Called through their real COM interfaces |
| The app's own screens are accessible | axe-core, in real Electron |
| Emails with a file attached are well formed | Python's mail parser |
| JPEG 2000 exports decode | pdf.js |
| Redaction really removes content | Searching the raw bytes for the secret |
| The app's security settings hold | Attempted from inside the running Electron page |
| Updates are believed only when signed | Tampered, wrongly signed and mismatched updates, in real Electron |
| U3D models are read exactly | U3D written by MeshLab through Intel's reference U3D library, held to the mesh it was written from |
| 3D models written out are real models | MeshLab reads Folio's OBJ and STL back |
| PRC models are read as they were written | PRC written by Asymptote, an independent PRC writer, held to the shapes it was written from; and a SolidWorks assembly in a real 3D PDF, held to that PDF's own bill of materials and pictures |
| A model opens as its PDF's views say | Each view of the SolidWorks assembly laid over the picture SolidWorks drew of it, as Ghostscript draws the page; in real Electron, what WebGL draws set pixel by pixel against the core's own picture from the same camera; and the view Folio writes, read by pikepdf and projected without Folio, against the picture it puts beside it |

## Historical results from November 5–6, 2026

| Suite | Result |
|---|---|
| Unit and integration tests, with every outside tool and the Office collection present | 893 passed (893), in 34 files, with none skipped |
| Tests over Acrobat's own 43 sample PDFs | 88 passed (88) |
| Electron smoke test, including a real server, a document protected through it, and stand-ins for an update host and a WebDAV share | 66 of 66 checks passed |
| Ways of viewing, the debugger, printing to a printer's own driver and arrivals from outside, in real Electron | 43 of 43 checks passed |
| Articles, portfolios, maps, spoken comments, tool sets, policies and speech, in real Electron | 30 of 30 checks passed |
| Spelling, added languages, screen capture, portfolio views, clips, preflight profiles, trapping, plug-ins, and the interface in Arabic and Hebrew, in real Electron | 47 of 47 checks passed, on a display scaled to 150% (screen capture had hung there: see "Found by testing") |
| The browser extension, in real Edge | 16 of 16 checks passed |
| Explorer's handlers, through their real COM interfaces | All passed |
| The app's own screens, by axe-core | 70 views, no violations |
| The packaged app, run from its package | 7 of 7 checks passed |
| Review by email, read by Python's mail parser and pikepdf | Every check passed |
| Acrobat's 20 settings files, through veraPDF, pikepdf and qpdf | All 4 PDF/A-1b results compliant, PDF/X-1a and X-3 results break none of the main rules, all 20 sound |
| Acrobat's preflight profiles that make changes, run on a real file | 249 of 249 ran, and qpdf, pypdf and pdfminer read every result without an error or a disagreement about its pages |
| The clipboard, in real Electron | Each form read, and the clipboard left as it was found |
| Hardening over 1,077 public PDFs | See below |
| Old Office files, 673 from a public collection | See below |
| PDF/A and PDF/UA conversions, by veraPDF | See below |
| Word, Excel and PowerPoint, against real Office | See below |
| Printing, through Windows' own driver path | See below |
| Word export, through real Word | See below |
| WordPerfect export, through LibreOffice | See below |
| Trust: the EU's real lists, this computer's roots, Acrobat's identities | See below |
| Distilling PostScript, against Ghostscript | See below |
| Tagging, against what Office tagged | See below |
| Load, and very large files | See below |
| U3D models written by MeshLab, read by Folio | 15 of 15 exact: see below |
| OBJ and STL written by Folio, read by MeshLab | 30 of 30 read back as their source |
| PDFs with U3D models put on pages, by qpdf, pypdf and pdfminer | Every check passed |
| PRC models written by Asymptote, read by Folio | 14 of 14 match their truth: see below |
| OBJ and STL written by Folio from PRC, read by MeshLab | 26 of 26 read back as Folio drew them |
| PDFs with PRC models put on pages, by qpdf, pypdf and pdfminer | Every check passed |
| A SolidWorks assembly's PRC, in a real 3D PDF, against that PDF's bill of materials, views and pictures | 32 of 32 checks passed: see below |
| The 3D view, in real Electron, each model opened from the camera of its PDF's view and held to the core's picture from it | U3D: 25 of 25 checks passed; PRC: 27 of 27, and 28 of 28 on the SolidWorks PDF itself |

### Hardening

The Mozilla pdf.js test collection contains many deliberately broken files. Each one gets its own process with a time limit, is opened, analyzed, saved and reloaded, and is compared with pdf.js.

| Result | Files |
|---|---:|
| In the collection | 1077 |
| Opened by the engine | 1048 |
| Of those, needing repair first | 27 |
| Need a password | 11 |
| Rejected by pdf.js too | 4 |
| Failed while being analyzed | 0 |
| Failed while being saved | 0 |
| Failed on reloading what was saved | 0 |

Text extraction matched pdf.js with a mean coverage of 0.946, over 241 sampled pages. 19 files scored low. Some of these use fonts with no way to recover text, and others remain unexplained.

What is left over:

- **14 files crash or hang the test run** (11 and 3). These happen while pdf.js draws them under Node, not in Folio's engine, which was run alone over the same files and handled each in milliseconds. In the app, such a file would stall page drawing for that document. On the server, deadlines and worker limits contain it.
- **2 files pdf.js opens and Folio does not** (`issue19484_1` and `_2`). They are encrypted in a way qpdf also refuses.
- **1 file with a different page count** (`issue22011`). Folio and qpdf count 57 pages, which is what the file declares, and pdf.js counts 40.
- **Pixel differences after saving**, in 2 JPEG 2000 files where pdf.js's own output varies between runs, and 2 files with differences under 0.2% that have not been investigated.

### Old Office files

The reader for pre-2007 Word, Excel and PowerPoint files was run over Apache POI's public test files, which come largely from bug reports and fuzzing, and so are hostile by design.

| Result | Files |
|---|---:|
| In the collection | 673 |
| Converted | 614 |
| Refused with a stated reason (passwords, damage, older formats) | 59 |
| Crashed or hung | 0 |

The slowest took about a second. Every Excel value was compared with what xlrd, an independent reader, finds: 365 workbooks and 152,193 cells, with no differences. Folio also reads 8 damaged workbooks that xlrd refuses. xlrd reads 2 very old workbooks (Excel 3 and 4) that Folio refuses.

No such reader was at hand for Word and PowerPoint, so those were checked by reading the extracted text, and by looking at rendered pages from about 40 files. Three files that Microsoft ships with Windows also converted correctly. These are not in the repository: fetch them with `tools/get-office-corpus.py`.

### A second opinion on output

qpdf, pypdf and pdfminer.six checked 11 PDFs, including Office conversions, restyled documents, watermarks, page numbers and image fields. All three readers agreed on page counts. They reported no errors or warnings.

### PDF/A and PDF/UA, by veraPDF

300 PDFs from the public collection went through Folio's conversion, then veraPDF. The last column is the one that matters most: Folio reported success and veraPDF disagreed.

| Flavor | Files converted | veraPDF says they conform | Folio reported success, and veraPDF did not agree | Folio reported a problem, and veraPDF found none |
|---|---:|---:|---:|---:|
| PDF/A-1b | 296 | 273 | 2 | 3 |
| PDF/A-2b | 296 | 276 | 2 | 2 |
| PDF/A-2u | 296 | 267 | 2 | 5 |
| PDF/A-3b | 296 | 276 | 2 | 2 |
| PDF/UA-1 | 296 | 186 | 2 | 16 |

Where Folio reported success and veraPDF did not agree, it is the same two files in every flavor (`c040-bug1308536`, `c240-issue14462_reduced`), for fonts in them that veraPDF cannot parse. Four of the 300 could not be converted at all: three need a password, and one is too damaged to read.

Most of the rest fail on both sides, and Folio's report says why. For PDF/A that is mainly the original's fonts: glyphs a font does not have, or widths that disagree with it, which cannot be repaired without changing the text. For PDF/UA, 64 files have figures with no alternate text, which a person has to write. PDF/X has no reference validator here, and no person reviewed the automatic tags that PDF/UA depends on.

### PDF/X

No reference validator for PDF/X is at hand, so this is the next best thing: `tools/pdfx_check.py` reads each file with pikepdf, which shares nothing with Folio, and follows what each page really draws against the main rules. The same 300 files went through.

| Version | Files converted | Folio says it meets the version | The second reading finds nothing wrong | Folio passed it, and the second reading did not |
|---|---:|---:|---:|---:|
| PDF/X-1a | 296 | 281 | 282 | 1 |
| PDF/X-3 | 296 | 282 | 283 | 1 |
| PDF/X-4 | 296 | 282 | Not run, as the checks are for the older two | |

Almost everything left is 14 files with fonts that are not in the file and cannot be supplied, which Folio reports, and for PDF/X-1a one with inline pictures it could not convert. The one disagreement is a 184-byte scrap with no real page tree, which Folio recovers and qpdf will not open. Nobody has read these against ISO 15930 on a real press, and halftone and trap rules are not evaluated.

### Print production, against Ghostscript

Each file's result drawn by Ghostscript, set against the PDF it came from, by the share of pixels more than a fifth of the range away.

| What | Files | Result |
|---|---:|---|
| Plates, against what Ghostscript separates itself | Samples, including a trapped file | At worst 0.404%, on anti-aliased edges |
| Flattening, before and after | 60 | 47 within 1%, none refused, and nothing transparent left |
| PostScript, against its PDF | 391 | 272 within 1%, no PostScript errors, and 4 of the 400 refused: 3 need a password, and one is damaged |

The worst of the flattening results are a JPEG 2000 file Ghostscript misdraws, and knockout groups, where Ghostscript and pdf.js draw the original differently. The worst of the PostScript results are files with malformed functions, and cases where the two disagree about the PDF itself: on `bug1308536`, pdf.js agrees with Folio's PostScript and Ghostscript's PDF path is the odd one out. Most of the rest under about 10% are small text, where Type 3 and outlined glyphs come out heavier at the low resolution of this comparison, and pdf.js's JBIG2 test files, which Ghostscript cannot decode.

Against WPF, an XPS file drawn by Folio differs by 5.38%, all of it from drawing visual brushes, which WPF left blank when asked to draw the file. Against Edge, an SVG drawing differs by 0.14%. Across 91 text edits on real files, 86 changed nothing outside the edited block.

### Distilling PostScript, against Ghostscript

Folio's own interpreter turns a program into a PDF, Ghostscript draws both the program and that PDF, and the two pictures are set side by side, page by page (`tools/distill_check.py`). Ghostscript draws both, so what differs is what the interpreter did.

| What | Files | Result |
|---|---:|---|
| PostScript Folio itself wrote, from the public PDFs | 400 | All drawn, 396 within 1%, no interpreter errors |
| PostScript from Ghostscript's ps2write, with a PDF reader written in PostScript in front of each file | 300 | 299 drawn, 285 within 1%. One file loops on purpose and stops with an error, and Ghostscript refused one |
| Type 1 fonts from Ghostscript's own set, each drawn as a page of its glyphs | 8 | All within 0.036% |
| What a program prints, over the language, binary encodings included | 901 lines | The same as Ghostscript's, line for line |
| Adobe's pdfmark examples, `PDFMRKEX.PS`, read back with pikepdf | 1 | The same as from Ghostscript's pdfwrite, apart from the dates and three places where pdfwrite is the odd one |
| Acrobat's own settings files | 20 | Each version as asked. veraPDF, pikepdf and qpdf passed the results, as in the table above |

The worst of the first set, at 7.4%, is one where Ghostscript draws a blank page and Folio draws the text the program asks for. In the second set the worst files use TrueType fonts in Type 42 and CID form, which the two draw slightly differently.

Where the two part, Folio follows the PostScript Language Reference. Its integers are 32 bits, where Ghostscript's are 64. `copypage` keeps the page. Marks left at the end of a job make a page. Vertical writing uses the Reference's defaults, and a carriage return and line feed in a string become one line feed. The Reference has `errordict` and `handleerror` at 297 and 307 in its table of system names, and Ghostscript leaves both out.

### Tagging, against what Office tagged

Word, Excel and PowerPoint tag the PDFs they write. `tools/tagging_check.py` takes those 28 files, takes their tags out, has Folio tag them, and reads both sets of tags with pikepdf and the words within them with pdfminer. Each word is then set in the kind of block it sits in, by each, and the two are compared.

| Written by | Files | Words in both | In the same kind of block |
|---|---:|---:|---:|
| Word | 14 | 5,480 | 83% |
| PowerPoint | 6 | 1,311 | 63% |
| Excel | 7 | 2,032 | 7% |

Excel tags every cell as a paragraph, where Folio calls a table a table, so the Excel row says more about Excel. Of the list items Office marked, Folio finds 54%, and nearly every list it finds is one. Where they differ about headings, it is mostly titles and names in large type, which Word calls paragraphs, and slide titles in small type, which PowerPoint calls headings. Folio's tagging was not changed to match Office there.

### Server-held rights, review by email, and checks of who signs

A document protected through a server opens only with the key the server gives each time. The server tests cover each refusal and withdrawal, and the record of each. qpdf, through pikepdf, sees AES-256 and the limits and cannot open the file without the key. pdfminer reads it with the key, and notes that the file asks for its text not to be copied. In real Electron, the person named opens it. Printing and copying are refused, and once its owner withdraws it, it does not open, and the owner's note is shown.

Review by email makes a message any mail program can send, and takes the comments back from the reply. Python's mail parser reads each message with no defects, pikepdf reads the document and the comments, and a comment added outside Folio comes back, merges once, and not again.

Checks of who signs were tested against a stand-in identity service, which checks the server's signature on each request as a real one would. Answers with a wrong signature, an old time, an unknown or reused reference, or another person's name are refused or fail. Three failures lock the signer out.

### Word, Excel and PowerPoint, against real Office

28 files, some made with python-docx, openpyxl and python-pptx to test one thing each, the rest from templates Microsoft ships with Office. Each went through Folio and through real Office, and the two PDFs were compared. `tools/office_compare.py` repeats this on any folder. Only files made here or shipped by Microsoft were opened in Office.

| Result | |
|---|---:|
| The same number of pages | 28 of 28 |
| Words shared with Office's PDF | 100% on 23 files, and 97 to 99.2% on 4 |
| Positions, on the files laid out for measuring | Within 0.1 point |

One file has no words. The four below 100% come from how the text extractor splits runs of dots and small type (99.2% and 97%), a date that changes each day (97%), and a SmartArt saved without its drawing, which comes out as plain boxes (98.7%).

To get here, Office's behavior was measured rather than guessed: Excel's column widths and row heights through its 600 dpi print path, where a column of Calibri 11 prints at 5.64 points a digit, not the 5.25 its grid suggests; PowerPoint's line pitch of 1.2 times the size for any font; Word's line heights from each font's Windows metrics, its rules on spacing around page tops, table borders and wrapping beside floating pictures.

Without any of their fonts, set in the open fonts Folio carries, 26 of the 28 come out at the same number of pages, and where the stand-in is drawn to the same widths, Liberation or Carlito, the words sit where they did. fontTools confirms those widths (`tools/font_metrics_check.py`).

Still different, and said in the coverage report: 3-D bars, pies and shapes with depth are drawn at an angle, without perspective or lighting, while 3-D lines, areas and surfaces come out flat; newer chart types and EMF or WMF pictures are left out with a note; equations are plain text; Word's document grids and right-to-left text are not handled; Excel's print headings are not drawn; one radial vignette in Microsoft's Adjacency report template does not match. Excel's measures follow this machine's printer path, so another machine's Excel could paginate differently too.

### Printing, through Windows' own driver path

On Windows, Folio sends pages to the printer driver as XPS, with text as glyphs in its own fonts and paths as paths, and a print ticket for paper, sides, copies and the driver's own settings. Microsoft Print to PDF, a driver that writes a file, stood in for a printer.

| Result | |
|---|---:|
| PDF forms printed with every word recoverable by pdfminer | 7 of 7, at letter size, fonts embedded |
| XPS files from a corpus that Windows' WPF opens | 198 of 198 |
| Printing driven in real Electron through Microsoft Print to PDF: printers and paper sizes from their drivers, sheets for pages per sheet and booklets, the job sent and written, every page on Letter | 10 of 10 checks, within the view smoke |

`tools/print_check.py` reads what came out; `tools/xps_corpus_check.py` hands each XPS to WPF. No physical printer was used, and the macOS and Linux path through CUPS was not run.

### Word export, against real Word

Folio exported 37 PDFs from several sources, including Office files and forms, to Word. Microsoft Word opened and saved each file as a PDF. pdfminer read the original and the new PDF.

| Result | |
|---|---:|
| Opened by Word, at the same number of pages and page sizes | 37 of 37 |
| Words shared, median | 100% |
| Words within 1 point of where they were, median | 94.8% |
| Words within 3 points, median | 100% |
| The weakest six, decks and letters | 56 to 80% within 3 points |

Positions are measured where each word's first letter starts on its baseline, which is where a font puts it; pdfminer's own boxes for letters depend on each font's idea of its descent, which differ between the PDF's fonts and Word's. Two files have text pdfminer cannot read, so nothing was compared on them. `tools/word_export_check.py` repeats this.

### WordPerfect export, against LibreOffice

No copy of WordPerfect was at hand, so LibreOffice's WordPerfect import, libwpd, read what Folio wrote, and `tools/wpd_check.py` set what it found beside the PDF.

| Result | |
|---|---:|
| Files LibreOffice opened | 38 of 38 |
| The PDF's words in the WordPerfect file, median | 100% |
| Files with 95% or more | 32 of 36 with text |
| A Word-made sample's footnotes, header, page numbering, table, bold, italic and underline, fonts, sizes, alignment and margins | All there |

The files short of 95% have letter-spaced headings, which pdfminer reads as single letters. WordPerfect's characters were taken from what LibreOffice makes of each character of each of its sets (`tools/wpd_charset_probe.py`), 1,910 of them.

### Trust: the EU's lists, this computer's roots, Acrobat's identities

The EU's list of lists, fetched from the Commission, and the 31 national lists it points to were imported by Folio and checked apart by lxml and cryptography (`tools/eu_lists_check.py`): the list of lists signed by a certificate the Official Journal names (OJ C, C/2026/1944), each national list signed by a certificate the list of lists names for it, and the same certificates vouched for, list by list, 2,067 in all. Liechtenstein's list vouches for none just now, as its qualified services have all been withdrawn.

Three signed PDFs as received were validated with this computer's roots, and by pyHanko with the roots Python reads from the system's store (`tools/system_trust_check.py`):

| Signed by | Folio | pyHanko |
|---|---|---|
| U.S. Government Publishing Office | Valid, trusted through DigiCert Assured ID Root CA | Trusted, same root |
| DocuSign | Valid, trusted through DigiCert Trusted Root G4 | Trusted, same root |
| Acrobat Sign | Intact, identity not trusted | Intact, no path to Adobe Root CA G2 |

Acrobat Sign's seals chain to Adobe's own root, which Adobe distributes through its Approved Trust List. Adobe has said that list is not to be downloaded for software other than its own, as copyrighted material and a restricted service for Acrobat and Reader (relayed by a PDF library's maintainer in the PKI Consortium's `ltl` issue 13, January 2022). Folio does not fetch, carry or import it; identities in Acrobat's files that are marked as coming from it are left out.

### ICC color

Every conversion was set against LittleCMS through Pillow, with its optimizing off. On Windows' real press profile (`RSWOP.icm`) and sRGB, in both directions, on all four intents, with and without black point compensation, Folio is within half a level of 255 at every point of the grid. That is rounding. Small profiles written in the test cover each form: 8-bit tables, 16-bit tables, the newer pipelines with parametric curves, matrices and gray. The grid Folio uses for pictures stays within about a level on average of the exact answer.

### The app's own screens

axe-core ran in real Electron over 70 views: the start page, an open document, every tool group with its first form, every side panel, the command palette, preferences, the print dialog, and the states that only appear with a document of the right kind, such as clips, portfolios and 3D models, with the 3D view open, offering its views, and measuring, open on a PRC model of lines alone, and open on one cut short, with what it could not read listed. It ended with no violations. It began with 252, from seven real problems, now fixed: a tab list with buttons nested in its tabs, options with buttons nested in them, form fields in a PDF with no name given to assistive software, close buttons, disclosure triangles and summaries too small to hit, and a page with no main heading. axe left page text to be looked at, since text over a canvas has no color it can measure.

Automated rules catch only part of what matters. No screen reader was used.

### 3D models

There is no reference U3D reader at hand, so the truth is the mesh before it was written. `tools/u3d_samples.py` has MeshLab (pymeshlab 2025.7, whose U3D exporter is Intel's reference library) write 15 models as U3D, and the same meshes as OFF beside them, with MeshLab's own measures: five small shapes with known corners, spheres of 642 and 10,242 positions (the larger in three blocks, long enough for the coder to halve its counts), spheres and an airplane with a color at every vertex, and pymeshlab's cube, cow, bunny (28,088 positions), airplane and bone. `tools/u3d_check.mjs` then holds Folio's reading to them.

| Check | Result |
|---|---|
| Every position on a true vertex | 15 of 15 models, no position off |
| Every face a true face, with its winding | 15 of 15, 56,172 of 56,172 on the bunny |
| Every corner's color its vertex's color | 3 of 3 colored models, 32,388 of 32,388 corners on the airplane |
| Area and volume against MeshLab's measure of the source | Within U3D's quantization: the bunny's area 0.92276 against 0.92269, its volume 0.04855 against 0.04855 |
| Damaged copies of a model, 1,000 of them, cut short or with bytes changed | 784 read as far as they could with the problem stated, 216 refused plainly, none hung (slowest 87 ms) |

The reading follows ECMA-363 (4th edition). Where the reference encoder departs from the standard's text, Folio reads what the encoder writes, as the samples showed:

- **Colors are written blue first.** The standard names red, green, blue and alpha in that order; the encoder writes blue, green, red, alpha. Read in the standard's order, 12 of 960 corners on a sphere had their own color; read blue first, all 960 did, and all 32,388 on the airplane.
- **A face beside one that has been settled takes that face's answer, not its prediction.** The standard says a face with no third position from a new face takes the prediction of a neighbor. The encoder uses what the neighbor actually did, and when one neighbor stayed and another moved, it predicts a move. Read by the standard's words, the sphere lost its place at its 31st position.
- **A face that shares edges with two new faces is settled by the one of right orientation first.** The standard does not say; this decodes every sample.
- **Halving.** A context is halved before the symbol that would take it past 0x1FFF is counted, as the reference code in the standard's Annex A does, and the escape is then given one back. Halving after counting, or rounding otherwise, lost the bunny at its 4,093rd position.

`tools/u3d_flow.mjs` puts each model on a page of a PDF as the Add 3D model command does, and writes each out as OBJ, STL and a picture. MeshLab reads every OBJ and STL back with the faces, area, size and volume of the source, and every colored vertex of an OBJ with its source color (`tools/u3d_exports_check.py`). qpdf finds nothing wrong with the PDF, each page's 3D annotation holds its model byte for byte, marked U3D, with a picture and a default view, and pypdf and pdfminer read every page (`tools/u3d_pdf_check.py`). pdf.js, through Folio's own PNG export, draws the pictures.

In real Electron (`tools/electron-3d-smoke.mjs`), the Edit tools list both models of a document that Folio's command line made, to which the check adds two views of its own: one from the other side and from a point, and one that hides the model's node. The 3D view opens the airplane from the camera of the view Folio wrote for it, and what WebGL draws is what Folio's core draws from that camera, to an overlap of 0.997. It gives the faces, size, area and volume, its colors showing; offers the three views with the one it opens with chosen; draws the view from a point from its own camera (0.9965) and the one hiding the node with nothing in it; turns any way when dragged, zooms with the wheel, returns to the view's camera, and draws its edges. Two clicks on its surface measure 0.59110, which is what the core finds for the same two rays from the view's camera. The dialog, its buttons and its choices have names, Escape closes it, and the page reported no errors.

Each PDF the flow makes is also read without Folio: `tools/u3d_pdf_check.py` takes each default view's camera to world matrix and projection with pikepdf, puts the model's positions (from the OBJ MeshLab read back) through it, and finds them where the picture beside it draws the model: within 0.7 pixels on every side for all 15, and for the 14 PRC models within 0.9 for faces, 1.3 for lines and 2.1 for points, which are drawn a little more than a pixel wide.

#### PRC

No PRC reader was at hand either, and the specification's text is only partly public: Adobe's PRC Format Specification 8137 survives on the Internet Archive in part, without most of its bit-level pages, and ISO 14739-1 is sold. Folio's reading follows the published pages, and where they are silent, the layout Asymptote's PRC writer and its PRC description tool (LGPL-3.0, read for the layout, not copied) use, which Adobe's readers accept. The codes PRC gives its numbers are the specification's own table, as Asymptote transcribed it. The truth is the shapes as they were written: `tools/prc_samples.mjs` has Asymptote 3.15 write 14 models as PRC from sources of known geometry, and has Asymptote print the Bezier control points of the curves it computes itself. `tools/prc_check.mjs` then holds Folio's reading to them.

| Check | Result |
|---|---|
| Tessellated meshes: every position a true vertex, every face a true face with its winding, every corner's color its vertex's | 3 of 3 exact; the octahedron's area 6.928203 (4 times the root of 3) and volume 1.333333 |
| A bicubic Bezier patch written exactly: its control points, and every drawn position on the true surface | Control points exact; every position within 3e-8 of the surface |
| The same patch written compressed, Asymptote's default: its control points against the writer's own rounding, replayed from the true points | Every control point exactly where the writer put it (in steps of 0.005669); every drawn position within 0.0015 of the true surface |
| Spheres written as PRC spheres, and as rational NURBS patches | Every position on its sphere, within 2e-7 of the radius; closed; area within 0.6% and volume within 1.3% of the true sphere's |
| A cylinder and a disc, placed by coordinate systems | Every position on them, within 1e-7 |
| Thin lines: a polyline, and a curve written as NURBS | Every line end on Asymptote's own curve (1e-7), and every point of each path reached |
| Thick lines, which Asymptote draws as tubes | The straight tube's cylinder exactly at its radius from the line; the curved tube's side within 0.034 of its radius of 5, its patches being compressed; nothing beyond the radius |
| Groups, transforms, materials, points, and tessellated rectangles and lines | As the source gives them: the groups' names, the transformed patch on the true one (5e-8), the material's colors and opacity, the two points, the rectangle and the line |
| Damaged copies, 1,120 of them, cut short or with bytes changed | 1,002 read as far as they went with the problem stated, 118 refused plainly, none hung (slowest 0.8 s) |

What the samples showed, where the published pages do not say:

- **A color is referred to by where its red value is.** The index of a color in a style or a material counts in red, green and blue values, three to a color, as the tessellations' indices count in coordinates.
- **Rational control points are written already weighted.** Their x, y and z are multiplied by the weight.
- **A NURBS surface may use only part of its knots.** Asymptote's spheres have knots that are not clamped, so the surface is the span between the degree's knot and the next; outside it the conic carries on round.
- **Compressed Bezier faces** write their first row and column as differences in steps of a fifth of the body's tolerance, and each other control point as its difference from what the parallelogram of the three before it predicts: nothing, along their normal only, in their plane only, or in full. Folio reproduces the writer's rounding exactly.
- **Triangles carry normal indices only where the tessellation has normals,** and a face's colors, given only for the points its triangles list, follow those points in order.

`tools/prc_flow.mjs` puts each model on a page and writes it out. MeshLab reads 26 of 26 OBJ and STL files back with the faces, area, size, volume, colors and lines Folio drew (`tools/prc_exports_check.py`). qpdf finds nothing wrong with the PDF, each page's 3D annotation holds its model byte for byte, marked PRC, with a picture and a default view, and pypdf and pdfminer read every page (`tools/prc_pdf_check.py`). `tools/prc_pdf_check.py` finds each default view framing its model as the picture beside it does, as for U3D. In real Electron the 3D view opens Asymptote's NURBS spheres from their view's camera (overlap 0.9991 with the core's picture), draws them in their colors, gives their size, area and volume, draws the view from a point and the one that hides the model's root, measures between points on them as the core does, and draws the lines of a model with no faces in their colors (27 of 27 checks).

##### A real CAD export

`tools/prc_real_check.mjs` reads the 3D PDF SolidWorks wrote of NIST's container assembly (NIST's test cases FTC 7 to 10), from the SolidWorks forum by way of the Internet Archive: 10,366,230 bytes, with its address and hash in `tools/fixtures/prc-nist-ftc-assembly.json`. It is not Folio's to ship, so the check takes its path. What it should hold comes from the PDF itself: the bill of materials in the form fields of its first page, read with pikepdf, and the pictures SolidWorks drew of its views, drawn with Ghostscript. Its PRC is ten file structures: one for each of the eight parts, a second for the box, which is taller in one configuration, and one for the assembly. It was written by PRC version 15216, for readers of 7095 on; the published pages describe 8137.

| Check | Result |
|---|---|
| The 3D models of its three pages, found as PRC | 3 of 3 |
| Its views, and the one it opens with | 8 views, read with pikepdf too; it opens with "General" |
| Its configurations, and the one drawn first with no view | "Internal components", the file's default, then "Full Size (A)" and "Short (B)"; each drawn whole and closed |
| The view it opens with, against the bill of materials | "General" shows configuration A: the 20 parts it lists and no others, one of each of the four parts, four of each of the four fasteners |
| Colors, against SolidWorks' pictures | The box teal, the board green, the cover in the view's own gray, the screws gray |
| "Internal components", against SolidWorks' picture of it | The board, its bracket and the 8 screws that hold them; no box, cover, cover screws or washers. Read with no view, the configuration's own show flags give the same 10 parts |
| Each configuration chosen while "General" applies, as the 3D view and the commands choose one | Drawn with the parts its own view shows: "Internal components" its 10; "Full Size (A)" the 20 of "General"; "Short (B)" the 20 of "Isometric B", the first view that shows it (21 meshes, its box coming as two) |
| Each view SolidWorks drew a picture of, drawn by Folio and laid over that picture as Ghostscript draws the page | 6 of 6, overlapping by 0.967 to 0.988 once one framing is applied to all; turned half round, the same pictures overlap by 0.49 to 0.75 |
| Time to read and place it | 0.3 s |

In real Electron the check opens the PDF itself, with a second model added. The view opens in "General" from its camera (overlap 0.9991 with the core's picture), with configuration A chosen, 46,800 faces, a white background and its parts outlined, as the view asks; offers the eight views; draws "Internal components" from its own camera (0.9944) with 24,760 faces and no teal left, the box gone; offers the three configurations with the one the view shows chosen, and draws each of the others when it is chosen, with the parts its own view shows ("Short (B)" with its box, cover and screws, 46,830 faces, as in "Isometric B"); measures as the core does from the view's camera; and lists what it did not read (28 of 28 checks). One run here hung when other windows covered the app: Chromium on Windows then counts the page hidden and stops drawing it, and a drag sent to it went unanswered. The check now starts Electron with Chromium's switches against that (not yet seen to work, as no later run was covered), and a page that stops answering fails the run within a minute instead of holding it.

The views were held to SolidWorks' pictures of them like this: Ghostscript draws page 1 at 200 dpi, each button's picture is cut out of it, and Folio draws the same view at twice that size. Thin lines (SolidWorks' markup, dimensions and outlines) are opened away from both. The framing SolidWorks gave its pictures is found once, on "General", as the scale and shift that lay Folio's picture best over SolidWorks', and the five other views must then lie over theirs with no further help. In the two views of configuration B, SolidWorks shows the box teal and Folio does not: the PRC gives that instance of the box no color, where the other two configurations' instances carry theirs as an entity reference, so Folio draws it in the view's gray but for the nine faces the part colors itself. The check expects that, and says why.

Folio does not read this file's exact geometry: its reading of each geometry section loses its place early on. Every part is drawn from the triangles SolidWorks also wrote, so nothing is missing from the picture, and the view does not warn of missing shapes; it lists the geometry among what was not read. The markup (PMI) that four occurrences carry is stepped over, and colors the assembly gives single faces are not shown.

What the file showed, where the published pages do not say:

- **Schemas.** A writer newer than the oldest reader it allows describes, at the start of each file structure, what later versions added to five kinds of entity, version by version. Folio reads the layout of 8137 itself, and reads past what later versions added by following those descriptions.
- **An assembly colors its parts with entity references.** After the reference's graphics come two bits, the second saying a reference follows; then the entity's type, its file structure where that is another, and its identifier, or, for faces and edges, the body and their indices; then a number, and the user data.
- **Configurations.** A product made in several configurations is a container (its product flags 4) whose sons are configurations (8), one of them the default (1), each with instances of its own. SolidWorks hides the others by their show flags, and a view of the PDF chooses one by showing its node and hiding the others'. It also hides the box, cover, cover screws and washers in every configuration by their show flags, and shows each configuration's parts again in that configuration's own views. So a configuration chosen while a view of another applies is drawn as the first of the PDF's views that shows it shows its parts (which of them show, not where they are or how opaque), and with none, as the file gives it.
- **Showing.** An entity whose sons take its show state (SonHeritShow) decides for everything under it: hidden by its own flag, all of it is hidden, and shown by a view, all of it shows, whatever the view says of what is under it. SolidWorks' views list the state of every node as just this reading of the flags gives it, then show the configuration's parts again with their places. The box, cover, cover screws and washers carry SonHeritShow and no show flag of their own, so with no view they are hidden, which is what SolidWorks' own picture of the default configuration shows. The previous reading, which took SonHeritShow to mean the part takes its parent's state, drew them. SolidWorks gives the assembly's root no show flag; Folio draws a model's root whatever its flag says.
- **Views' cameras.** The camera to world matrix's columns are left, up and the way the camera looks, then where it is. Read that way the cover's engraved "NIST" reads the right way round, and every view lies over SolidWorks' picture of it; read with the first column as right, the same pictures come out mirrored, and turned half round they overlap by 0.49 to 0.75.
- **Views' node names.** A part's node is named by its occurrence's name, a dot and a long hexadecimal identifier, and a feature's by its name, its identifier and its part's; the same part in each configuration has the same name with a different identifier. A view lists a node before what is under it, then its parts again with their places. Folio matches a name to its occurrence by the name, by the part whose identifier ends a feature's, and by where the view lists it.
- **SolidWorks framed its own pictures.** One scale (1.225) and one shift (12% of the width to the left) lay Folio's picture of the view the PDF opens with over SolidWorks' picture of it, and the same hold for the five others. The pictures were drawn by SolidWorks, at a framing of its own the PDF does not record, not by a reader from the views.
- **Materials' alphas.** SolidWorks writes 0 for every alpha of every material of an assembly meant to be seen solid. Folio takes how see-through a part is from its style's transparency alone, which is also what makes Asymptote's see-through material see-through.

### Load and very large files

`tools/load-test.mjs` runs a real server process with people listing, reading and uploading documents, adding versions, and running commands, on two worker threads on this machine.

| People at once | Requests a second | Failed | Median, reading | p95, reading | p95, a command | Server memory, start to peak |
|---|---:|---:|---:|---:|---:|---|
| 50 | 282 | 0 | about 50 ms | about 0.15 s | about 1.0 s | 178 to 347 MB |
| 200 | 277 | 0 | about 0.4 s | about 1.3 s | about 2.3 s | 211 to 328 MB |

Commands queue for their workers, and that is where the time goes. It does not fall over, and memory settles.

`tools/large-file-test.mjs` runs the command line on files written for the purpose, each step in a process of its own.

| | 20,000 pages, 7 MB | 1 GB of pictures | 3 GB of pictures |
|---|---:|---:|---:|
| Read properties | 1.6 s | 2.5 s | 6.7 s |
| Extract pages | 1.4 s, a hundred of them | 3.5 s, one | 10.7 s |
| Stamp | 8.4 s, on every page | 35 s | 143 s |
| Shrink | 25 s | 47 s | 184 s |

The 3 GB column is from an earlier run. This one went to 1 GB.

The engine holds a whole file in memory, so a 3 GB file needs several times that. Node's own file call stops at 2 GB, so larger ones are read in pieces. **The desktop app and the server were not run on files this size.** The desktop app reads a file in one call and passes it between processes, so 2 GB is a firm limit there, and the server has `maxUploadMb`, 200 by default.

## End to end, in the running app

Against a real server serving the real web app, and in Electron:

- Sign in, save a document to the server, and open it again.
- Start a review, draw shapes and ink, and sync them. As the reviewer, reply and add a highlight, then sync back. The thread appears in the right place.
- The server refuses a reviewer's attempt to change someone else's comment (403), and malformed comment data (400).
- Follow an invitation link while signed out, sign in, and the review opens by itself.
- Merge a review into a new version.
- Send for signature with marked places. As the signer, with no account, read the pages, draw a signature, consent and sign. The result shows the signature in place, a date, and an audit report page, and validates as certified and time-stamped.
- Trust the server's seal, and see the signature change from "not trusted" to "valid".
- Publish a web form, submit it as a member of the public, and see the response counted.
- Check the audit log, the people list, the outgoing mail list and policy as an administrator.
- Reading mode, the grid, read aloud and pinned tools.
- Fill a real dynamic XFA form, and find what was typed still there after reloading.
- Split view, all three compare views with their marks, and a presentation playing the document's own transition.
- Draw an image field through the naming dialog, and put a picture in it. Draw a callout.
- Send a document with text tags to two signers. The tags are gone from what the signer sees, and the signature place sits where the tag was.
- Save a reusable signature request template, share it and send another request using that template.
- Build an action from steps, with an instruction shown at run time, and see its watermark and rotation land. Run it over a good PDF, a text file and a broken PDF: two finish, and the third says why.
- Use the server API to create a shared space, add a document and search its text by keyword.
- The app in Japanese: the tool rail, side panels and start page.
- In real Electron: the naming dialog, editing an image in another program (with the test acting as that program), signed updates against a stand-in host, and a WebDAV share against a stand-in.
- In real Electron, `tools/electron-view-smoke.mjs`: the loupe, zooming by dragging, the pan and zoom window, rulers and guides with drawing snapping to them, print options with sheets and booklets, every page transition in true full screen, stepping through a script forward and back with breakpoints and watches, a second window, a file arriving from the printer folder, reading order on the page, and drawing a page for Explorer with no window at all.
- In real Electron, `tools/electron-languages-smoke.mjs`: a misspelled word found and corrected on the page, and a document checked in a dictionary someone added; a recognition language added from a file, and a scan rebuilt in a font of its own with it; pages exported as JPEG; choosing Folio's own window to capture, dragging out an area and getting a page of that shape; a portfolio's tiles, colors, sorted list and full view; a clip's volume, repeats and missing controls; a clip on the network left alone until someone says to play it; a preflight profile written, saved and run; an ink's density, a trap preset and trapping; a plug-in changing a document with no way to the network, and one that says why it would not load; and the interface in Swedish and in Traditional Chinese.
- In real Electron, `tools/electron-extras-smoke.mjs`: reading an article from box to box, opening a file from a portfolio in its own tab, the location under the pointer on a map, recording a comment from a stand-in microphone and playing it back, saving and switching tool sets, saving and applying a security policy, and saving pages as sound through the Windows speech engine.
- `tools/electron-convert-smoke.mjs` checks certificate preferences, editing form fields across tabs, undo and redo, saving and reopening a calculated form, Word and WordPerfect exports, font substitution and system fonts for Chinese and Korean. An optional signed PDF exercises validation with the computer's trusted roots.
- In real Edge, `tools/extension-smoke.mjs`: the extension loaded unpacked, printing a tab to a PDF, saving it, signing in and sending it to a server, and refusing what it should.

From the command line and a real server:

- `folio batch` over a folder with a Word file in it, `folio watch` moving originals to `done`, and a plug-in listed and run, both by the command line and through the server's API in a worker.

## Found by testing

These got past unit tests and were found by looking at the running product. They show what kinds of checking matter here.

- **Trusting what this computer trusts would have trusted a forgeable root.** On Windows, Node's list of the system's certificates also has the intermediate CAs Windows keeps, and among them an old self-signed certificate with a 512-bit key, which anyone could forge with. Comparing Node's list with the store as Python reads it found this; only roots with sound keys are taken now.
- **Some filled forms opened with blank values.** A PDF may contain both ordinary form fields and an XFA data packet. Updating just the fields left XFA readers showing old values. `tools/xfa_data_check.py` reads both representations independently.
- **The app set Office files in standard fonts, whatever the document named.** Its engine asked for a document's fonts, and for the system's Chinese, Japanese and Korean ones, at addresses under `vendor/`, where nothing answers; the app answers at its root. Every font by name failed, so neither the document's own fonts nor the open fonts Folio carries in their place were used, and the command line, which reads fonts directly, could not show it. A smoke check that opens a Word file in a font this computer lacks found it, and one that watches the engine's requests while a paper in Chinese and Korean opens now holds the other.
- **Exports ignored a document's ban on copying.** Printing held to its owner's limits; exporting to Word did not. Acrobat refuses, and so does Folio now.
- **Word export spread letters apart.** A form drew a link's text over a row of spaces, and the spaces came between its letters. Measuring every word's place in Word's own output found it, and the gaps between words now have widths of their own.
- **WordPerfect sizes came out four times too small.** LibreOffice reads font sizes in fiftieths of a point, not WordPerfect's usual twelve-hundredths of an inch, which a sample with known sizes showed.

- **Highlights drawn as black bars, hiding the text.** Thumbnails and the main view shared a pdf.js document, and rendering at once in different annotation modes interleaved reads of one appearance stream. A pixel test comparing two copies could not see it, because both were drawn the same way. The smoke test now checks the color.
- **The server queued mail and never sent it.** Signing links went nowhere unless someone read the outbox.
- **Three policy settings did less than they said.** Audit retention did nothing, machine-wide trusted certificates never reached validation, and the allowlist needed a restart. Each now has a test.
- **Any caller of the server could make it contact any address.** With an empty network allowlist, which is the default, a time stamp request fell back to the system's own network access, so the address a caller named was simply fetched. The same gap undid the command line's "network off unless asked". The test written for the allowlist found it.
- **The signing link in emails pointed at a page that did not exist.**
- **Single sign-on ended on a page of raw JSON with the session token in it.**
- **Adding a form field or a link did nothing in the desktop app.** They asked for a name with `window.prompt`, which Electron does not have, so the call failed. The browser used for most testing has it, so nothing looked wrong there. The app now has its own dialog, and the Electron smoke test draws a field through it.
- **Charts inside old Excel sheets were read as cells.** A chart's records use the same numbers as cells. Comparing with xlrd found this, along with formula results lost when a shared formula came between a formula and its text, and an older record number for formulas that was ignored. Those three accounted for all of nearly 800 differences, out of 152,193 cells.
- **PowerPoint files could show slides from before their last edit.** A record at the very end of the file was missed by a length check that was off by four bytes. A test built to look like an edited file found it, since real files mostly fell back to a path that hid the problem.
- **Workflows could reach commands a role was not allowed.** Found on reviewing the code while writing this up, after workflows gained the ability to run any command. Their steps now answer to the same policy.

- **Colors out of gamut were off by a fifth of the range.** Everything else matched LittleCMS. It reads tables indexed by Lab along straight lines rather than tetrahedra, and Folio now does too. The same comparison found how black points work for each kind of profile.
- **A wrong time stamp on Content Credentials looks fine.** The reference library reports no failure for one it cannot match, and just leaves out its success. The test now asks for the success, and that is how the right input to the stamp was found.
- **Nine pages of Excel came out as eleven.** Column widths came from the grid rather than the print path. Stand-in fonts then made numbers look too wide and turned them into hashes.
- **Word's table rows lost lines when they split across pages, and overlapping text appeared after a character-spacing run.** Both found by tests written while comparing with Word, as were the page break at the end of a document and floating objects positioned in percent.
- **Shapes exported to PowerPoint had holes, and a straight line vanished.** Looking at the file in real PowerPoint showed that one shape fills by turns where its parts overlap, and that a clip test dropped anything with no height.
- **Applying a security policy left the document unreadable in the view,** since the view went on using the old password. Found by the Electron test reading the messages on screen.
- **A signature field's bit for statements about the content was the wrong one,** found on reading the standard again while writing the check for it.
- **Text in a scaled form was placed twice over in PostScript,** which sent it off the page. Any PDF placed in another at a different size would have lost its words when printed through PostScript. Comparing each file's PostScript with its PDF across the public collection found it, and the same run found the next three.
- **An encoding written with the operators meant for ToUnicode read as blanks.** Viewers go by those operators anyway, and Folio now does too, in its text and widths as well as its PostScript.
- **Calibrated colors were treated as device colors,** so everything in CalGray and CalRGB came out too dark or too bright, and a DeviceN image whose tint program was not a simple mix of its inks came out empty. PostScript now gets the tint program as the file has it.
- **Pages came out with black panels in the command line and server, though never in the app.** After `restore()`, the canvas library used outside a browser draws in the restored color but goes on reporting the last one set, and pdf.js reads it back when it comes out of a soft mask. Flattening found it, and so did nothing else, since the app's own browser engine has no such trouble.
- **Keeping vectors when flattening cost PDF/A-1 a tenth of its conforming files.** The new flattener left the settings for transparency lying in the resources, where nothing used them any more but PDF/A-1 forbids them anyway, and no test went that way. Running veraPDF again found it, down from 271 to 242. It now finishes the job, and the results are better than before the change.
- **Flattening layers brought what was hidden into view.** It dropped the list of layers, and a viewer draws everything when there is no list saying what is hidden. PDF/A-1 did the same, and so did the optimizer. Removing hidden information did a little better, and still missed hidden content inside forms, memberships of several layers and pictures marked as a layer of their own. Reading the code while adding PDF/X found this, and it all goes through one routine now, tested against pdf.js's pixels and the file's bytes.
- **Converting to PDF/X declared the version and did little else.** It reported success on a file with RGB colors and transparency in it. It now does the work and reports what is left, and a second reading of the rules in pikepdf found what its own rules could not see: gradients in RGB, and comments left on the page.
- **Text with a hard shadow read twice,** so a slide's `A.` came out as `A.A.` when searched or copied. The shadow had been added that same day, and setting the words beside real PowerPoint's was what showed it. It is drawn as shapes now.
- **Pictures inside patterns and bitmap fonts stopped PostScript dead.** A picture read on from the file, and a procedure runs after the file has moved on. Eight files in the collection ended in a syntax error. The comparison tool skipped files that failed outright, so all it showed was a count. Listing them found this, a page with a box of no size, and a miter limit below 1, which PostScript refuses and readers put up with.
- **One page took more than ten minutes to flatten.** It has 1,712 separate overlapping areas, and each got its own drawing of the whole page in each ink. One drawing serves them all, and it now takes about a minute. A page that had been through conversion first took minutes for each ink, against seconds for the original.
- **`folio standards pdfx --version` printed Folio's version and stopped,** so PDF/X could not be chosen from the command line, and `compare run` could not write a marked-up file with `-o`, since its option had the same name. Converting the whole collection with the command line found the first, and a test now keeps commands from wanting names the command line keeps for itself.
- **JPEG could not be written anywhere in the desktop app.** The encoder hands back a Node Buffer, and there is none in a browser engine, so exporting pages to JPEG, shrinking pictures and rebuilding scans all failed there, with every unit test passing under Node. Running OCR in real Electron on a new mode found it.
- **Languages added to the desktop app were served at an address the engine never asked for.** The first test asked for them at that same wrong address, and passed. Choosing one and running with it, as a person would, found it.
- **A review of this pass's own code found three more,** none of which a test had shown: a tint program went out in PostScript as written, so a file could have put any code it liked in front of a printer; a language name from a server caller went into a file path; and a server caller could have added certificates for that server to trust. And something tucked inside a list's signature, which is left out of what the signature covers, would have been believed as part of the list. Each now has a test.
- **Clips in files from elsewhere could not be played, or even listed.** They had no name for a player to ask by, and RichMedia video was not looked for at all. The first real file with clips in it showed both.
- **Underscores in Markdown ate the blanks in templates,** and the `_es_` in e-sign tags. A run of underscores read as bold, and inside a word as emphasis.
- **Letter boxes from the recognizer are too loose to trust.** A font built from them had letters overlapping and text with gaps in it. Finding each letter in the ink itself, and asking the recognizer only which letter it is, cleared both.
- **One old Excel file went from a second to a minute and a half.** Number formats had been rewritten to match Excel, and finding a fraction walked through every denominator. Only the full run over the public collection, with its time limit, showed it. Fractions now take each stretch at once, and a test holds them to the slow answer.

- **Making a PDF from the clipboard could not have worked in the desktop app.** The page asked the clipboard itself, and the app never grants pages that, and Electron 45 had meanwhile dropped the main process's `readHTML`, `readRTF` and `readImage` for the web's asynchronous calls. It now reads in the main process, through those calls, and `tools/clipboard-check.mjs` checks each form against the real clipboard.
- **Printing a web page stopped working when Edge updated itself.** Edge 156, installed as a package, starts through a small program that hands over and ends at once, so the printed PDF arrived after Folio had stopped waiting, and the page source never came back at all. Folio now waits for a whole PDF, and takes links from the printed page when there is no source. The extension's own check broke the same way, waiting for Edge to say where to reach it, and now reads that from the file Edge leaves in its profile.
- **The search index was written as JSON inside a JSON string,** and the query command had come to rely on it, so an index made any other way did not open. Both now read either form, and write plain JSON.
- **A sender's name with an accent hid their address.** The whole `From:` header was coded, address and all, so a mail program saw no address in it. Only the name is coded now, and Python's mail parser reads it back.
- **PostScript's encoding filters that Folio lacked passed their data through as it was,** so a program that encoded with RunLengthEncode got its data back unencoded. Those that are missing are now an error, and RunLengthEncode, LZWEncode and DCTEncode were added. `findcolorrendering` took two operands instead of one.
- **A command that gave a document and other files wrote the files into a folder named after the document.** The command line now puts them beside it.
- **A cube read with the wrong diagonals on four of its sides looked like the file's doing.** It was the check's: a cube matches itself turned 24 ways, and the check had picked one of those turns to match positions by. Held to the one turn MeshLab makes, the same reading is right on every face.
- **OBJ colors written as a bare `1` were read by MeshLab as counted to 255**, which turned that vertex's other channels to nothing: a third of the airplane's vertices came out black or pure red. Colors are now written with their decimals.
- **A position with corners of different colors was written to OBJ with their average.** OBJ gives each vertex one color, so such a position is now written once for each color it has.
- **A U3D file cut short could not be read at all,** because the block it ended inside ran past the end. The reader now keeps what it has and says the rest is missing.
- **Asymptote's lines came out black.** It gives a line a black diffuse color and its color as light given off; a color shown is now the diffuse and emissive colors together.
- **A half see-through sphere came out three quarters see-through.** Its material and its style both said half, and the two were multiplied. The style's now stands.
- **NURBS spheres came out 2.8% short of their area,** their half-circle meridians divided as finely as a flat patch would be. A knot span is now divided by how far its control polygon turns, at most 7.5 degrees to a piece.
- **A model of 4,784 small patches took 612,160 triangles and two seconds.** A small patch of a large model is now divided no more finely than the chord it would leave against the model's size: 93,512 triangles, under a second.
- **The patches of one sphere did not close up,** each being a body of its own, so it had no volume. Meshes of one name and color are now merged, and the positions where they meet joined.
- **Folio's own 3D views would have opened upside down in a reader, and larger than their pictures.** The view Folio wrote took the camera's second column as down; SolidWorks' file shows it is up, the cover's engraved "NIST" reading the right way round only so. It was also a perspective from three radii, which shows more of the model than the picture beside it, cut off at the sides. The view is now the picture's own camera, parallel and bound to the smaller side, and pikepdf, reading it without Folio, finds the model where the picture draws it.
- **A CAD assembly opened with parts its maker hides.** The previous reading of SolidWorks' show flags drew the box, cover, cover screws and washers in "Internal components", whose own picture shows none of them. SolidWorks' views list every node's state, and that list follows one reading of the flags exactly, which Folio now uses.
- **Choosing another configuration left parts out.** That reading hides the box, cover, cover screws and washers in every configuration; SolidWorks shows each configuration's in its own views. With the view the PDF opens with applied, as Folio's 3D view and commands apply it, a configuration that view hides was drawn as the file gives it: "Short (B)" came out as the 10 parts inside, and would have been saved as OBJ or STL without its box. It is now drawn as the first of the PDF's views that shows it shows its parts. The checks had let it through: the real-file check asked only that each configuration draw something, and the Electron check chose only "Internal components". Both now hold each configuration to its own view's parts.
- **A view that hides every part drew them all anyway.** The fallback for a tree that cannot be followed, which draws each part where it lies, took an empty picture for a broken tree. A unit test hiding a whole configuration found it.
- **Screen capture hung on a display scaled to 150%.** Folio asked Electron for a picture as big as the largest screen in device pixels, which on a screen of 1707 by 1067 at 150% is 2560.5 by 1600.5, and Electron never answers a fractional size: the capture, and the main process with it, stopped. A bare Electron app hangs on the same request and answers at once when it is whole. The size is now rounded up. The previous run of the Electron checks was on a display whose sizes came out whole.
- **A PDF's form fields covered the 3D view, and took its clicks.** pdf.js stacks each widget of a page above the last, and on SolidWorks' page, with its bill of materials in form fields, they rose above the dialog, so the view could not be turned, measured on or closed with Escape. They would have covered the find bar and any other dialog the same way. The viewer is now a stacking context of its own. Only the first real PDF with both forms and 3D showed it.

## Not tested

Stated plainly, since a claim is only as good as what stands behind it.

| What | Why | Risk |
|---|---|---|
| Printing to a physical printer, and printing on macOS and Linux | Only a driver that writes files was used; CUPS is not on this machine | Drivers differ in what they make of a print ticket. A booklet's sides depend on the driver turning short-edge duplex on. |
| WordPerfect itself | Not on this machine | LibreOffice reads what Folio writes; WordPerfect may be stricter about parts LibreOffice passes over. |
| Acrobat showing a form's XFA data | Deliberately avoided, as above | lxml finds each value under its field's name, which is how XFA binds; an XFA engine was not run on the result. |
| A real Acrobat address book | None here | Identities are found wherever a file holds them, as checked on files made to look like Acrobat's; a real one may hold them differently. |
| PDF/X against a reference validator, and PDF/UA in PAC | Neither is here | veraPDF covers PDF/A and PDF/UA by its rules. PDF/X has Folio's own rules and a second reading of them in pikepdf, which could share a misunderstanding of the standard. No person has reviewed the tags that PDF/UA depends on. |
| Opening Folio's output in Acrobat itself | Deliberately avoided | Viewers differ. Other tools accept the files, but Acrobat may have its own opinions, especially on signatures and forms. |
| Signing with the Windows certificate store and smart cards | Would mean adding a test certificate to this machine's store | Listing works. Signing is untried. |
| Installing an update | Would change this machine | Finding, checking and downloading ran in real Electron, including tampered files. The last step, opening the installer, was not run. |
| U3D from writers other than MeshLab's | None here: every sample came through the reference library MeshLab uses | Acrobat 3D, CAD exporters and others may use parts of the format these samples do not. A file that goes wrong stops with the problem stated, and keeps what was read before it. |
| U3D normals, texture coordinates and specular colors | MeshLab always leaves normals out, writes no specular colors, and its converter failed on a mesh with texture coordinates | These are read past by the standard's layout, never checked against a file. Folio draws its own normals, and does not draw textures. |
| U3D base meshes | MeshLab writes every mesh as updates from nothing | Read by the standard's layout, never checked against a file. |
| PRC from writers other than Asymptote and SolidWorks | One SolidWorks assembly was tried; Acrobat's own PRC and other CAD exporters' are not at hand | Others may use parts of PRC these do not: highly compressed tessellations, compressed B-rep beyond Bezier faces, markup, views, fill patterns, and shapes stored once and referred to after. An entity of the assembly Folio cannot read is stepped over by finding where the next one starts; elsewhere what Folio does not read stops the section it is in, with the reason said, and what was read before it is drawn. The view warns when shapes may be missing. |
| PRC exact geometry as CAD exporters write it | The SolidWorks assembly's could not be read | Its parts are drawn from the triangles it also holds. A file with exact geometry alone, from a writer other than Asymptote, would be drawn only as far as Folio reads it, with the reason said. |
| PRC cones, tori and trimmed faces | Asymptote does not write them | Written from the specification's description, and tried on faces built in tests: a plane with a hole, from curves in its parameters and from its edges, and half a cylinder. |
| PRC textures | Read past | Not drawn. |
| Folio's 3D annotations in a reader that shows 3D | No such reader is here, and Acrobat is deliberately not used | The picture shows in every reader. The default view is written as SolidWorks writes its own views, whose pictures Folio's reading of them matches, and pikepdf finds it framing the model as the picture does. |
| The size at which a 3D reader shows a PDF's view | SolidWorks drew its pictures of its views with a framing of its own (a scale of 1.225 and a shift of 12% of the width), which the PDF does not record, and no 3D reader is here | Folio shows a view at the size its orthographic scale gives across the side it is bound to, as the standard describes. The pictures fix every view's camera and its size against the others, not the size against the annotation; a reader could show every view larger or smaller by one factor. |
| More of the PDF's 3D views | No file at hand uses them | A camera from a U3D file's own view node is replaced by one fitted to the model; cross sections are not drawn; colored lighting schemes are drawn lit white from the camera; transparent, illustration and bounding box render modes are drawn as the nearest of solid, wire frame, edges and outlines; a view is applied to the model as the file gives it, whatever its NR says. Each is said in what Folio could not show. Views from a point and parallel views bound to each side, and node visibility, opacity and places, were tried on U3D and PRC in tests. |
| Real cloud accounts | None here, and each service needs a registered application | WebDAV ran against a stand-in server. OneDrive, Dropbox and Google Drive were tested against stand-ins built from their documentation, so a misreading of that documentation would not show. |
| A real text message service | None here | A stand-in checks what is sent, and how codes are handled. |
| Translations | Written without native speakers, in 25 languages | A test checks that every string exists in every language and runs in step with the table. Whether they read well is another matter. Command names and many messages are still in English. Have someone read them before shipping any. |
| Real geospatial or 3D files | None to hand | Tested on files made here, against known distances on the earth. A real map may use a coordinate system this does not handle, and only straight-line fits are made. |
| JDF in a print workflow | No press or JDF validator here | Well-formed XML, read back by two parsers. Not checked against the schema. |
| Scanners | None here | Untried. |
| Capturing a whole screen | Would record the screen of the machine this was built on | Choosing, cropping and making the page ran on Folio's own window. Other windows and screens go through the same call. |
| The European lists after their signers change | The real lists were fetched and checked once, on 2026-11-06, while the Official Journal's notice of April 2026 named the list of lists' signers | When the Commission names new signers, a list signed by them is not taken as the EU's until their certificates are given as the ones it should be signed with, or Folio's own set is brought up to date. |
| Fetching recognition languages from their public address | Not fetched in testing | A local server gave the real data under another name, and everything after the address was exercised. |
| Spelling as you type with a downloaded dictionary, through the menu | A native menu cannot be driven from the page | What Chromium reports for a misspelled word was recorded in real Electron, including a download of its German dictionary in a separate trial, and the menu's contents are tested from that. |
| An OpenSSL FIPS provider | None here | The route through OpenSSL gives the same answers as the built-in code, and what FIPS mode refuses was simulated. Real FIPS mode was never on. |
| A real plug-in from outside | None exists yet | Plug-ins written for the tests ran on the command line and in the app. |
| Single sign-on in the desktop app's window | Needs a real identity provider's pages | The server's side is tested against a stand-in. |
| A real mail service | None configured | Tested against a stand-in with real STARTTLS and authentication. |
| Syslog forwarding | No collector here | Untried. |
| Printing to a device | Needs a printer | The options, sheets and booklets run up to the system's dialog, which was cancelled. |
| Installing the printer, registering Explorer's handlers, loading the Office add-in into Office | Each changes this machine | The folder the printer writes to was tested, the handlers ran through direct COM calls, and the add-in's logic ran against a real server. Each is a step for whoever deploys it, and each is untried end to end. |
| A real payment | No account with a provider | A stand-in checks what is sent and rejects forged and repeated messages. |
| A real microphone, and listening to speech | No microphone used, and nobody listened | The fake device went through the real recorder. Speech was measured to be sound and not silence. |
| Speech on macOS and Linux | Built and tested on Windows only | The commands are written from their documentation. |
| Very large files in the desktop app and the server | Not attempted | The command line ran to 3 GB. See above. |
| Running the installers | Installing would change this machine | MSI and NSIS build, and the packaged app passes its own checks. They are unsigned, so Windows will warn. |
| macOS and Linux | Built and tested on Windows only | Code is portable, but untried there. |
| Folio's own interface with a screen reader | Not attempted | axe-core found no violations, and controls are labeled. That is not the same as someone using it with a screen reader. |
| An independent security review | Needs someone else | Have one done before holding sensitive documents. |
| A real identity service for signers | Needs an account with one | A stand-in checks the server's signatures as a real one would. Each real service needs a short adapter to Folio's signed messages. |
| Arabic and Hebrew read by native speakers | Nobody here reads them | The layout was checked in real Electron, mirrored, with nothing running off the window. The words were written without review, like the other languages. |
| The formatting of Word 6 and 95 files, and PowerPoint 95 | The only samples are a public collection of hostile files, which must not be opened in real Office | Word 6 and 95 keep their text only. PowerPoint 95 is refused. |
| Adobe's Approved Trust List | Adobe has said it is not to be downloaded for software other than its own | Not used. Trust comes from certificates given, the European lists, this computer's roots and identities imported from Acrobat, without those marked as from Adobe's list. Seals that chain only to Adobe's root, as Acrobat Sign's do, show as from an identity not trusted. |

## Run it yourself

From the project root with dependencies installed, run the tests and build the applications. The Electron, packaging and accessibility checks use a generated sample in the desktop test folder.

```bash
npm test
npm run build
node tools/run-ts.mjs tools/make-sample.ts apps/desktop/public/test/sample.pdf
```

Optional trust and conversion checks require `FOLIO_PYDEPS` and the relevant tool or data folder. Set `FOLIO_EU_LISTS` to the folder containing `eu-lotl.xml` and the national lists saved by `tools/eu_lists_check.py --fetch`. Set `FOLIO_SIGNED_PDFS` to a folder of signed PDFs and `FOLIO_LIBREOFFICE` to LibreOffice's `soffice.exe`.

Python-based checks need `pikepdf`, `pyhanko`, `python-docx`, `openpyxl`, `python-pptx` and `Pillow` in a folder, named by `FOLIO_PYDEPS`. Without them, those tests skip. So do the checks for veraPDF, for the C2PA library and for Ghostscript, unless they are named.

```bash
FOLIO_PYDEPS=/path/to/pydeps FOLIO_C2PA=/path/to/c2pa-python "FOLIO_VERAPDF=/path/to/java|/path/to/greenfield-apps.jar" FOLIO_GS=/path/to/gswin64c npx vitest run
```

Folio's PostScript interpreter against Ghostscript, and what pdfmarks came to:

```bash
python tools/distill_check.py /path/to/postscript packages/cli/dist/folio.mjs /path/to/gswin64c /path/to/pydeps /path/to/work 400 50
python tools/pdfmark_check.py file.ps packages/cli/dist/folio.mjs /path/to/gswin64c /path/to/pydeps /path/to/work
```

Review by email, read by Python's own mail parser, and automatic tagging set against PDFs that Word, Excel or PowerPoint tagged:

```bash
python tools/mail_review_check.py file.pdf packages/cli/dist/folio.mjs /path/to/pydeps /path/to/work
python tools/tagging_check.py /path/to/tagged-pdfs packages/cli/dist/folio.mjs /path/to/pydeps /path/to/work
```

The clipboard, in real Electron. It runs only when the clipboard is empty, so that it can leave it as it found it:

```bash
node tools/clipboard-check.mjs
```

Printing, the EU's lists, this computer's roots, Word and WordPerfect exports, and filled forms, each against tools that are not Folio's:

```bash
python -I tools/print_check.py /path/to/pydeps /path/to/gswin64c original.pdf printed.pdf /path/to/work
python -I tools/xps_corpus_check.py /path/to/pdfs packages/cli/dist/folio.mjs /path/to/work
python -I tools/font_metrics_check.py /path/to/pydeps packages/render/fonts
python -I tools/eu_lists_check.py /path/to/pydeps /path/to/eu-lotl.xml /path/to/lists --fetch /path/to/lists
python -I tools/system_trust_check.py /path/to/pydeps signed.pdf
python -I tools/word_export_check.py /path/to/pydeps /path/to/work /path/to/pdfs --layout auto --render /path/to/gswin64c
python -I tools/wpd_charset_probe.py /path/to/soffice.exe /path/to/work --json charsets.json
python -I tools/office-fidelity/make_wordperfect_sample.py /path/to/work
python -I tools/wpd_check.py /path/to/soffice.exe /path/to/work file.wpd --pdf /path/to/pydeps
python -I tools/xfa_data_check.py /path/to/pydeps filled.pdf "a value" --fields
```

Against real Office, on files you made or trust, since Office opens them:

```bash
FOLIO_PYDEPS=/path/to/pydeps python tools/office_compare.py /path/to/files /path/to/results --render
```

3D models: samples made by MeshLab with their truth, Folio's reading held to them, the models put on pages and written out, and MeshLab and the PDF readers reading those back. The first needs pymeshlab and numpy in one folder, the last pikepdf, pypdf and pdfminer:

```bash
python -I tools/u3d_samples.py /path/to/pymeshlab-and-numpy /path/to/samples
node tools/u3d_check.mjs /path/to/samples
node tools/u3d_flow.mjs /path/to/samples /path/to/flow
python -I tools/u3d_exports_check.py /path/to/pymeshlab-and-numpy /path/to/flow /path/to/samples
python -I tools/u3d_pdf_check.py /path/to/pydeps /path/to/flow /path/to/samples
node tools/electron-3d-smoke.mjs /path/to/samples/color_airplane.u3d /path/to/samples/cube.u3d
```

PRC models: samples written by Asymptote with their truth, Folio's reading held to them, the models put on pages and written out, and MeshLab and the PDF readers reading those back. The first needs Asymptote, the exports check pymeshlab and numpy, and the PDF check pikepdf, pypdf and pdfminer:

```bash
node tools/prc_samples.mjs /path/to/asymptote /path/to/prc-samples
node tools/prc_check.mjs /path/to/prc-samples
node tools/prc_flow.mjs /path/to/prc-samples /path/to/prc-flow
python -I tools/prc_exports_check.py /path/to/pymeshlab-and-numpy /path/to/prc-flow
python -I tools/prc_pdf_check.py /path/to/pydeps /path/to/prc-flow /path/to/prc-samples
node tools/electron-3d-smoke.mjs /path/to/prc-samples/nurbs_spheres.prc /path/to/prc-samples/wires.prc
```

The SolidWorks assembly, from the address in `tools/fixtures/prc-nist-ftc-assembly.json`, held to its PDF and its views to SolidWorks' pictures of them (Ghostscript draws the page), then the PDF itself opened in real Electron:

```bash
node tools/prc_real_check.mjs /path/to/nist_ftc_assembly_7-8-9-10.pdf tools/fixtures/prc-nist-ftc-assembly.json /path/to/gswin64c /path/to/work
node tools/electron-3d-smoke.mjs /path/to/nist_ftc_assembly_7-8-9-10.pdf /path/to/prc-samples/wires.prc
```

The app's own screens, with `axe.min.js` from the axe-core package:

```bash
node tools/a11y-scan.mjs /path/to/axe.min.js report.json
```

Print production, against Ghostscript, after a build. `print-samples.ts` makes the samples, and `folio production plates` Folio's plates:

```bash
python tools/separations_check.py /path/to/samples /path/to/plates /path/to/gswin64c /path/to/pydeps
```

```bash
python tools/postscript_check.py /path/to/pdfs packages/cli/dist/folio.mjs /path/to/gswin64c /path/to/pydeps /path/to/work 400
```

```bash
python tools/flatten_check.py /path/to/pdfs packages/cli/dist/folio.mjs /path/to/gswin64c /path/to/pydeps /path/to/work 60 72
```

PDF/X, read again from outside, after converting a folder with `folio standards pdfx`. Add `--x3` for PDF/X-3, which allows more colors:

```bash
python tools/pdfx_check.py /path/to/pydeps /path/to/converted
```

Drawings against what Edge and Windows make of them:

```bash
python tools/svg_check.py tools/fixtures/features.svg packages/cli/dist/folio.mjs /path/to/msedge /path/to/pydeps /path/to/work
```

```bash
node tools/run-ts.mjs tools/xps-sample.ts /path/to/work/sample.xps
```

```bash
python tools/xps_check.py /path/to/work/sample.xps packages/cli/dist/folio.mjs /path/to/pydeps /path/to/work
```

Signatures on trusted lists, in both directions, with lxml and cryptography:

```bash
python tools/trustlist_check.py /path/to/pydeps /path/to/work
```

A scan rebuilt each way, and text edited on real files:

```bash
node tools/run-ts.mjs tools/clearscan-check.ts /path/to/work
```

```bash
node tools/run-ts.mjs tools/text-edit-check.ts /path/to/pdfs /path/to/results.json 200
```

Word 97-2003 files, in real Word, on files Folio made:

```bash
python tools/office-fidelity/doc_export_check.py /path/to/file.doc
```

Load and very large files, after a build:

```bash
node tools/load-test.mjs 50 30
```

```bash
node tools/large-file-test.mjs /path/to/scratch 20000 1000
```

The rest of the running app, after a build:

```bash
node tools/electron-view-smoke.mjs /path/to/scratch
```

```bash
node tools/electron-extras-smoke.mjs /path/to/scratch
```

```bash
node tools/electron-languages-smoke.mjs /path/to/scratch
```

To check conversions and fonts, run the script below. Omit `signed.pdf` to skip the optional signature check. If supplied, the PDF should be signed by an identity trusted on this computer.

```bash
node tools/electron-convert-smoke.mjs /path/to/scratch signed.pdf
```

```bash
node tools/extension-smoke.mjs
```

```bash
node tools/shell-smoke.mjs apps/desktop/public/test/sample.pdf
```

Tests over a collection of PDFs need a folder of them, named by `FOLIO_CORPUS`:

```bash
FOLIO_CORPUS=/path/to/pdfs npm run test:corpus
```

Hardening over a folder of PDFs, with ten at a time:

```bash
node tools/hardening/run.mjs /path/to/pdfs report.json 10
```

Old Office files need the collection, fetched once:

```bash
python tools/get-office-corpus.py /path/to/office-files
```

```bash
FOLIO_OFFICE_CORPUS=/path/to/office-files FOLIO_PYDEPS=/path/to/pydeps npx vitest run packages/render/test/legacy-corpus
```

A second opinion on a folder of PDFs, with `pikepdf`, `pypdf` and `pdfminer.six` in the same folder of Python packages:

```bash
python tools/third_opinion.py /path/to/pydeps /path/to/pdfs
```

The Electron smoke test, after a build:

```bash
node tools/electron-smoke.mjs screenshot.png
```

The packaged app, after `npx electron-builder --config electron-builder.yml --dir` in `apps/desktop`:

```bash
node tools/package-smoke.mjs screenshot.png
```

Regenerate the coverage report:

```bash
npm run coverage:matrix
```
