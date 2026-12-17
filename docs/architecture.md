# Architecture

Folio is one engine with several front ends. A person using the desktop app, an administrator scripting the command line, and a client of the server API all run the same code.

```
                     ┌─────────────┐  ┌─────────────┐  ┌──────────────┐
  Front ends         │ Desktop app │  │ Web app     │  │ Command line │
                     │ (Electron)  │  │ (browser)   │  │ folio ...    │
                     └──────┬──────┘  └──────┬──────┘  └──────┬───────┘
                            │                │                │
                     ┌──────┴────────────────┴────────┐       │
  Shared interface   │ React app, generated tool forms│       │
                     └──────┬─────────────────────────┘       │
                            │                                 │
                     ┌──────┴─────────────────────────────────┴───┐  ┌──────────────┐
  Command registry   │ @folio/commands: each command defined once │──│ Server API   │
                     └──────┬─────────────────────────────────────┘  │ /v1/ops/:id  │
                            │                                        └──────────────┘
                     ┌──────┴──────────────────────────────────────┐
  Engine             │ @folio/core, render, ocr, script, spell     │
                     └─────────────────────────────────────────────┘
```

## Packages

| Package | What it does |
|---|---|
| `packages/core` | The PDF engine: parsing and repair, writing, encryption, fonts, content streams, text extraction, annotations, forms, editing, redaction, signatures, optimization, preflight, accessibility, comparison, conversion, and a PostScript interpreter that distills without Ghostscript. It runs in Node and browsers, and has no native code. |
| `packages/render` | Pixels in Node through pdf.js and a canvas library. It is also the test suite's independent check on the engine. |
| `packages/ocr` | Recognition with Tesseract, placing invisible text over the page. It works offline, on any host that can supply page images. |
| `packages/script` | The Acrobat JavaScript object model, in a QuickJS sandbox with no access to the host. |
| `packages/spell` | Spell checking of page text, comments and fields. |
| `packages/commands` | The registry. Each command states its parameters and what it does, and the CLI, API and forms are generated from that. |
| `packages/cli` | The `folio` command, batches, watched folders, catalogs kept up to date, plug-ins, and what a machine can do that a browser cannot (certificate stores, a browser for printing HTML, Ghostscript when chosen). |
| `packages/server` | The enterprise server: accounts, documents, reviews, signing with checks of who signs, documents whose key it holds, web forms, audit log, mail. |
| `apps/desktop` | The interface, as an Electron app and as a web app. |
| `apps/browser-extension`, `apps/office-addin` | A Chromium extension and an Office task pane, each sending to a Folio server. |
| `deploy/windows`, `deploy/linux` | Group Policy templates, a printer script, Explorer's handlers, and a thumbnailer entry. |

## Decisions that shape the rest

**One definition of each command.** A command declares its parameters once. The app builds its form, the CLI its flags and the server its route from that declaration, so a new command appears everywhere with nothing more to write. `commands.test.ts` fails if a command is never exercised, and `coverage.test.ts` fails if one is not in the coverage report.

**The engine has no native code.** It runs unchanged in a browser, in Electron's worker, in a server's worker thread, and from the command line. Heavy work happens off the interface's thread.

**Isolation first.** Documents are hostile input. See [security](security.md).

**An independent check.** The engine never grades its own work. Tests check its output with pdf.js, qpdf, OpenSSL, pyHanko, python-docx, openpyxl and python-pptx. See [verification](verification.md).

## How the app runs a command

1. A person fills in a form that was generated from the command's parameters.
2. The app sends the document's bytes and the parameters to a worker, which runs the same `runCommand` as the CLI.
3. A command that changes the document returns new bytes. The tab replaces its bytes, keeps the old ones for undo, and the viewer reloads.

Keeping whole documents as immutable bytes makes undo trivial and means an edit can never leave a half-changed document.

The viewer is pdf.js. The thumbnails read their own copy of the document, because pdf.js keeps one stream per annotation appearance, and drawing a page twice at once in different modes can interleave the two readers. That once turned highlights into black bars.

## How a shared review stays in step

Each person has their own copy of the document, and comments travel between copies as plain data. The server hands out sequence numbers, and each copy remembers what it last agreed with the server.

A sync works out four things: what is new here, what changed here, what was deleted here, and what arrived from others. Clashes go to the newer change on the server. Other people's comments cannot be changed or lost by accident, which matters because an undo can remove them locally without anyone meaning to delete them. The rules are in `packages/core/src/annots/shared.ts`, and are tested with real documents in `packages/render/test/shared-comments.test.ts`.

## Server

The optional server runs as a single Node process with SQLite, a local file store and a pool of worker threads for document commands.

- **Commands run in workers** with a deadline and a memory cap, so one bad document costs only its own worker.
- **Document storage** uses AES-256-GCM when `FOLIO_MASTER_KEY` is configured. Without a key, files are stored unencrypted.
- **Mail** waits in an outbox and is retried with growing delays, so a mail server being down delays messages without losing them.
- **The audit log** is hash-chained, so editing or removing a record shows up on verification.
- **Spaces** index extracted page text in the same file store. A search refreshes outdated entries and returns matching snippets with document IDs and page numbers.

SQLite and a local file store mean one server instance. Running several behind a load balancer would need a shared database and store, which is not built. See [deployment](deployment.md).

## Limits of this design

- Whole documents are held in memory. The command line has run to 3 GB, at several times that in memory, and the desktop app stops at 2 GB.
- Pages draw through pdf.js, which covers more of the PDF standard than the engine needs to understand. Dynamic XFA forms draw through it too, without their scripts. 3D models show on the page as their still pictures; U3D and PRC ones open in a 3D view of Folio's own, which reads them in the engine's thread (`packages/core/src/u3d.ts`, `prc.ts`, and `prc-place.ts`, which places a PRC assembly in one of its configurations, as the PDF's views show it, and makes triangles of its exact surfaces) and draws them with WebGL. What a model's reading could not read is kept apart by whether it can leave shapes out, so that the view warns only when the picture may be missing something.
- Current Word, Excel and PowerPoint files are laid out by rules measured from real Office, and need the document's fonts or ones drawn to the same widths. Old Office files and restyling rebuild a document's layout rather than reproduce it, so complex pages come out simpler. Each says what it left out.
- Text editing works on blocks. Reflowing text across a page or between columns is not attempted.
