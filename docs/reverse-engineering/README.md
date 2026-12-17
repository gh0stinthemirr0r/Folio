# What Acrobat is made of

This inventory covers the general-purpose PDF features used in Folio's coverage report. It was gathered by inspecting an installed copy of Adobe Acrobat, kept in the `Reference` folder, which is not part of this repository.

## Please read this first

**Adobe's license restricts reverse engineering of its software, subject to applicable exceptions.** The project owner requested this inspection. Before releasing or selling Folio, arrange a qualified review of those restrictions, the inspection, the project name and comparisons with Adobe products.

To keep Folio independent of Adobe's work:

- The inspection recorded what features exist, not how they are built. No code was decompiled.
- Nothing from the installed product was copied into this repository: no code, fonts, color profiles, icons, stamps or interface text. `Reference/` is ignored by git.
- Three things do carry Adobe's name, for good reason. The Adobe Glyph List and Adobe's character maps are resources Adobe publishes under the BSD license, with their notices kept. Identifiers such as `Adobe.PPKLite` and `adbe.pkcs7.detached` are required by the PDF format itself, so that signatures work in other software. See [third-party software](../third-party.md).
- The PDF engine was written from the published ISO 32000 standard and related public standards.
- Everything below is a description in our own words.

Acrobat and Adobe are trademarks of Adobe. Folio has no connection with Adobe.

## How it was inspected

| Source | What it gave |
|---|---|
| The installer's tables | Product name and version, 150 installable features, 6,406 files, file associations and languages |
| PE headers, imports and certificates | Which libraries do what, and the runtime each depends on |
| The plug-in folder | 35 plug-ins, which map to major capabilities |
| Tool definition packages (`.aapp`) | The tool list and the commands in each tool |
| Dialog resources | About 600 dialogs, including every preferences category |
| Configuration files | Print settings presets, stamp sets, action sequences and preflight profiles, by name |

## The product

Adobe Acrobat DC, 64-bit. The base installer is 21.001.20135, patched to 26.002.22031.

Installable features: viewing, browser integration, thumbnail preview, PDF creation, PDFMaker add-ins for Word, Excel, PowerPoint, Outlook, Visio, Project, AutoCAD, Lotus Notes, Internet Explorer and Firefox or Chrome, Distiller, PDF settings, Paper Capture, Autodesk filters, Preflight, and 26 languages.

File types it registers: PDF, FDF, XFDF, XDP, PDF XML, PostScript, portfolios and index files, as well as its own formats for sequences (`.sequ`), security settings, catalogs (`.pdx`, `.bpdx`), custom tool sets, plug-ins (`.api`) and rights management.

An update service keeps it current, and a `FeatureLockDown` registry policy lets administrators turn features off.

## Plug-ins

Accessibility, AcroForm, Annots, Catalog, Checkers, Compare, DigSig, DistillerPI, DropboxStorage, DVA, eBook, EScript, HTML2PDF, IA32, ImageConversion, MakeAccessible, Multimedia, PaperCapture, PDDom, PPKLite, Preflight, ReadOutLoud, reflow, SaveAsRTF, SaveAsXML, Scan, Search, SendMail, Spelling, StorageConnectors, TouchUp, Updater, weblink, WebPDF.

## Tools

- **Create PDF:** a single file, several files, a portfolio, a screen capture, a scanner, a web page with several levels, the clipboard, or a blank page.
- **Combine files, Organize pages, Compress, Optimize.**
- **Edit PDF:** text, images, links, crop, headers and footers, watermarks, page numbering, backgrounds, bookmarks, attachments, article threads, formatting controls and recognition settings.
- **Export:** Word, Word 97-2003, Excel, XML Spreadsheet, PowerPoint, JPEG, JPEG 2000, TIFF, PNG, all images, HTML as one page, several pages or with navigation, RTF, EPS, PostScript, plain and accessible text, and XML.
- **Comment and Stamp:** with dynamic, face, pointer, sign here, standard and business stamp sets.
- **Fill and sign, and Prepare form:** text, check box, radio, list, dropdown, button, image, date, signature and barcode fields. Align, center, match size and distribute. Import, export, distribute, track, and e-sign fields.
- **Sign and certificates:** digital IDs, signing, certifying, time stamps and validation.
- **Protect, Redact and Sanitize.**
- **Scan and OCR.**
- **Print production:** output preview, preflight, object editing, color conversion, transparency flattening, PDF/X, cropping, printer marks, hairlines, ink manager and trap presets.
- **Accessibility, PDF standards, Compare, Measure, Index, Rich media, Action Wizard, JavaScript, and custom tool sets.**
- **Review and share:** shared review, email review, tracker, and approval.

## New in the 26 release

The patched version includes image editing, document templates, custom pages, web forms, bulk signature requests, payment collection, signature branding, reading aloud and a combined conversion tool.

Other components include Content Credentials (C2PA), Microsoft Information Protection and a FIPS cryptography module.

## Dialogs and preferences

Preference categories include 3D, accessibility, annotations, batch processing, browser and internet, 3D capture, color, conversion, display, full screen, grids, international, 2D, 3D and geospatial measuring, options, status, trust manager, collaboration, tracker, forms, JavaScript, multimedia, spelling, signatures, speech and updates.

## Named configurations

- **PDF settings presets:** high quality print, oversized pages, PDF/A-1b in RGB and CMYK, PDF/X-1a, PDF/X-3, press quality, smallest file size and standard.
- **Action sequences:** make accessible, archive documents, publish sensitive information, optimize for web and mobile, optimize scanned documents, and others.
- **Compare:** color schemes, side by side, an overlay slider and a report.
- **Preflight:** output intents, an inventory, reports, droplets and profile files.

## How this was used

Each item above became a row in [the coverage report](../coverage.md), which states what Folio does about it and how that was checked. Features were then designed from these names and from what the PDF standards require, not from Acrobat's internals.
