<p align="center">
  <img src="apps/desktop/build/icon.png" alt="" width="96" height="96">
</p>

<h1 align="center">Folio</h1>
<p align="center">A desktop PDF editor for people who want to work offline.</p>
<p align="center">
  <a href="https://github.com/gh0stinthemirr0r/Folio/releases/latest"><strong>Download for Windows</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="docs/coverage.md">Feature coverage</a>
</p>

[![Windows build and tests](https://github.com/gh0stinthemirr0r/Folio/actions/workflows/ci.yml/badge.svg)](https://github.com/gh0stinthemirr0r/Folio/actions/workflows/ci.yml)

Folio lets you edit text and images, combine files, fill and sign forms, make scans searchable, and convert PDFs to other formats. **Work locally without an account, subscription, AI assistant or server.** The desktop app, browser interface and command line use the same PDF engine.

![Folio Home with shortcuts for editing, combining, exporting, signing, compressing, recognizing text, comparing and redacting PDFs](docs/screenshots/home.png)

## Install on Windows

Choose one installer from the [latest release](https://github.com/gh0stinthemirr0r/Folio/releases/latest). Both include the 64-bit application and English OCR data. The installed editor runs without Node.js or a separate PDF reader.

| Download | Purpose |
| --- | --- |
| `Folio-<version>-x64.exe` | Interactive setup with a choice of installation directory |
| `Folio-<version>-x64.msi` | Windows Installer deployment, including managed machines |
| `SHA256SUMS.txt` | SHA-256 checksums for the downloadable files |
| `THIRD-PARTY-NOTICES.txt` | Notices for runtime dependencies, fonts and data |

The installers are unsigned and install for all users. Windows may display a publisher warning and request administrator permission. Download from this repository's Releases page. To check a download, run the following in PowerShell from the download folder and compare the result with the matching line in `SHA256SUMS.txt`.

```powershell
Get-FileHash .\Folio-0.2.2-x64.exe -Algorithm SHA256
```

## Quick start

1. Drop a document onto **Home** or press **Ctrl+O**. Use **Ctrl+N** for a blank PDF.
2. Choose a tool on the left or press **Ctrl+K** and type a task, such as “resize pages”.
3. Use **Ctrl+F** to search the document. **Enter** and **Shift+Enter** step through matches.
4. Press **Ctrl+Shift+S** to save a copy or **Ctrl+S** to save. The Home button beside the tabs lets you start another task while keeping your work open.

![A five-page project budget in Folio with page thumbnails, a highlighted expense, fillable fields and the Comment tools](docs/screenshots/editor.png)

### Common workflows

In **Combine files**, add two or more PDFs. Use the arrows to arrange them, then choose whether to bookmark each file. The combined PDF opens in a new tab so you can check it before saving.

| Task | Tool to look for |
|---|---|
| Join several PDFs in order | Combine files |
| Keep just the pages you need | Extract pages |
| Fit mixed page sizes to the same paper | Resize pages |
| Continue a sequence across separate PDFs | Number pages across files |
| Make a scan searchable | Recognize text |
| Compress a copy for email | Reduce file size |
| Create an editable Word file | Export to Word |

For a scan, run **Recognize text** and check a few names and numbers with **Ctrl+F**. When redacting a document, mark the material, apply the redactions and save a new copy. Reopen it, check search results and inspect metadata and attachments before sharing.

## Other tools

- **Read and review** with bookmarks, layers, audio, highlights, annotations and document comparison.
- **Create and convert** PDFs from Office files, images, text, HTML, SVG, XPS and PostScript. Export to Word, Excel, PowerPoint, WordPerfect, HTML, images and other formats. Complex layouts can change during conversion.
- **Edit and protect** with headers, footers, links, watermarks, redaction, metadata removal, passwords and certificates.
- **Prepare forms and signatures** with fillable templates, field detection, calculations, data import and export, digital IDs and signature validation.
- **Check accessibility and print output** with tags, reading order, preflight, color conversion, separations and printer marks.
- **Automate repetitive work** with batch commands, watched folders, scripts and plug-ins.

See [feature coverage](docs/coverage.md) for the scope and limits of the comparison with Adobe Acrobat. Folio is independent of Adobe.

## Local files and optional services

English OCR and spelling data ship with the application. Downloading additional languages, connecting storage accounts and using online services involve network access.

For teams, the optional self-hosted server adds shared reviews, version history, document search and signature requests. Review the [security notes](docs/security.md) before using Folio with sensitive documents or exposing a server.

`node tools/e2e-server.mjs` starts a temporary test server with the fixed credentials in [the script](tools/e2e-server.mjs). Use only test documents. For a persistent deployment, follow the [deployment guide](docs/deployment.md).

## Build from source

Use a current **Node.js 24** release with npm. The Windows test workflow also uses **Python 3.12** on the PATH.

```sh
git clone https://github.com/gh0stinthemirr0r/Folio.git
cd Folio
npm ci
npm run build
npm run electron -w @folio/desktop
```

The initial installation and first Electron launch can download dependencies. For a local browser session, run `npm run dev -w @folio/desktop` and open the URL printed by Vite. Native printing, hardware integration and some file operations require the desktop app.

### Package the desktop app

After building, run this command on Windows x64.

```sh
npm run package -w @folio/desktop
```

The installers and unpacked application appear under `apps/desktop/release/<version>/`. To run without installing, open `win-unpacked/Folio.exe` and keep its companion files together. Packaging generates third-party notices locally.

The [source icon](apps/desktop/public/folio.svg) is shared by the header and browser tab. Run `node tools/make-icon.mjs` after editing it to regenerate the PNG and multi-size Windows icon before rebuilding.

## Try the command line

After building, generate a five-page sample with a fillable budget, bookmarks, comments and an attachment. These commands extract three pages, fit them to A4 and add page numbers. Each step writes a new file.

```bash
node tools/run-ts.mjs tools/make-sample.ts demo/budget.pdf
node packages/cli/dist/folio.mjs pages extract demo/budget.pdf --pages 1-3 -o demo/short.pdf
node packages/cli/dist/folio.mjs pages resize demo/short.pdf --size A4 -o demo/a4.pdf
node packages/cli/dist/folio.mjs edit page-numbers demo/a4.pdf --start 1 -o demo/numbered.pdf
```

Use `node packages/cli/dist/folio.mjs help` to list commands or `node packages/cli/dist/folio.mjs help pages resize` to inspect the settings for one command. Use output names you can replace.

## Test and reproduce the screenshots

```sh
npm run typecheck
npm test -- --maxWorkers=2
```

The [verification guide](docs/verification.md) covers independent readers, platform requirements and optional datasets. Some tests skip when external tools or fixtures are unavailable.

After packaging on Windows, use the included sample generator and a temporary profile to run the packaged checks and capture the two README screenshots.

```sh
node tools/run-ts.mjs tools/make-sample.ts apps/desktop/public/test/sample.pdf
node tools/package-smoke.mjs docs/screenshots/editor.png docs/screenshots/home.png
```

## Project map

| Location | Purpose |
| --- | --- |
| [apps/desktop](apps/desktop) | Electron host, React interface, browser build and installer configuration |
| [packages/core](packages/core) and [packages/commands](packages/commands) | PDF objects, document operations and shared commands |
| [packages/render](packages/render) and [packages/ocr](packages/ocr) | Page rendering and text recognition |
| [packages/cli](packages/cli) | Command-line interface |
| [packages/server](packages/server) | Optional collaboration server |
| [tools](tools) | Sample generation, verification and packaging helpers |

## Project references

- [Architecture](docs/architecture.md) explains how the engine and interfaces fit together.
- [Security](docs/security.md) describes document handling, service boundaries and known limitations.
- [Plug-ins](docs/plugins.md) covers adding commands to the desktop app, CLI and server.
- [Feature inventory](docs/reverse-engineering/README.md) records how the comparison was compiled.
- [Third-party software](docs/third-party.md) lists dependencies and their declared licenses.

## Reporting issues

Include your Folio version, Windows version, steps to reproduce, expected result and actual result. Use a small synthetic PDF when a sample is needed. Keep confidential documents, passwords, access tokens and private keys out of public issues.

## License

Folio's source is available for inspection. The project does not currently grant an open-source license. Third-party components retain their respective licenses and notices.
