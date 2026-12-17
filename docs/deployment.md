# Deployment

## Build

Folio needs Node 22 or later. It uses Node's built-in SQLite, which needs a recent 22 or 24.

```bash
npm install
```

```bash
npm run build
```

The pieces build separately too:

```bash
node packages/cli/build.mjs
```

```bash
node packages/server/build.mjs
```

```bash
npm run build -w @folio/desktop
```

## The server

The server serves its API and, given `FOLIO_UI_DIR`, the web app too. Reviews, signing links and single sign-on all come back to the address in `FOLIO_BASE_URL`, so it has to be the one people use.

For the first start, generate the master key **once** with `openssl rand -hex 32`. Keep a backup separate from the data. Set `FOLIO_MASTER_KEY` and a strong `FOLIO_ADMIN_PASSWORD` in the service environment before running the following example. Remove both administrator variables from the command and environment after creating the first account.

```bash
FOLIO_DATA=/var/lib/folio \
FOLIO_BASE_URL=https://folio.example.com \
FOLIO_MASTER_KEY="${FOLIO_MASTER_KEY:?Load the stored master key}" \
FOLIO_ADMIN_EMAIL=admin@example.com \
FOLIO_ADMIN_PASSWORD="${FOLIO_ADMIN_PASSWORD:?Load the bootstrap password}" \
FOLIO_UI_DIR=apps/desktop/dist/renderer \
PORT=8080 HOST=127.0.0.1 \
node packages/server/dist/main.mjs config.json
```

**Reuse the original master key on every restart and restore.** Generating a new key at startup makes previously encrypted documents unreadable.

### Environment

| Variable | Meaning |
|---|---|
| `FOLIO_CONFIG` | Path to a JSON configuration file. It can also be the first argument. |
| `FOLIO_DATA` | Where the database and stored documents go. |
| `FOLIO_BASE_URL` | The address people reach the server at. |
| `FOLIO_MASTER_KEY` | 64 hex digits, encrypting stored documents. Without it they are stored unencrypted, with a warning. |
| `FOLIO_ADMIN_EMAIL`, `FOLIO_ADMIN_PASSWORD` | Create the first administrator, if no accounts exist. |
| `FOLIO_UI_DIR` | The built web app, to serve it. |
| `FOLIO_TRUST_PROXY` | `true` when behind a reverse proxy, to take client addresses from `X-Forwarded-For`. Leave it off otherwise, since clients could forge it. |
| `FOLIO_SMTP_PASSWORD` | The mail password, kept out of the configuration file. |
| `FOLIO_SMS_TOKEN` | The key for a text message service, kept out of the configuration file. |
| `FOLIO_IDENTITY_SECRET` | The secret shared with an identity service, kept out of the configuration file. |
| `FOLIO_PAYMENT_KEY` | The key for a payment provider, kept out of the configuration file. |
| `FOLIO_GS` | Where Ghostscript is, if it is not on the path. Used for PostScript. |
| `FOLIO_TRUST_LISTS` | Where trusted lists are kept. Callers of the server can use them, and only the command line on the server itself can add them. |
| `FOLIO_DICTIONARIES` | Folders of Hunspell dictionaries to read, separated as paths are on this system. |
| `FOLIO_OCR_DATA` | Where recognition languages are kept, and looked for. |
| `FOLIO_CRYPTO` | `openssl` sends the cryptography through Node's OpenSSL even when it is not in FIPS mode. It does so by itself when it is. |
| `FOLIO_PLUGIN_DIR` | A folder of [plug-ins](plugins.md). They run with the server's rights, so only name a folder you control. |
| `PORT`, `HOST` | Where to listen. The default is `127.0.0.1:8080`. |

The environment wins over the file.

### Configuration file

```json
{
  "mail": {
    "from": "Folio <folio@example.com>",
    "smtp": { "host": "smtp.example.com", "port": 587, "user": "folio" }
  },
  "oidc": {
    "issuer": "https://login.example.com",
    "clientId": "folio",
    "clientSecret": "from your identity provider",
    "defaultRole": "viewer",
    "groupRoles": { "pdf-editors": "editor", "pdf-admins": "admin" }
  },
  "allowLocalPasswords": false,
  "audit": { "syslog": { "host": "siem.example.com", "port": 514 }, "webhook": "https://siem.example.com/folio" },
  "policy": {
    "maxUploadMb": 200,
    "commandTimeoutMs": 120000,
    "disabledCommands": ["sanitize.remove"],
    "shareDomains": ["example.com"],
    "auditRetentionDays": 2555,
    "networkAllowlist": []
  }
}
```

`auditRetentionDays` removes older audit records once a day, and 0 keeps them forever. The chain stays checkable after a purge, and each purge is recorded. Administrators can also change policy while the server runs, from the Share panel or `PUT /v1/admin/policy`.

### Shared document search

The server can search page text across a collection of PDFs. Use the following authenticated requests in order. Replace `:id` with the space ID returned by the first request and supply an existing server document ID.

| Request | JSON body | Result |
|---|---|---|
| `POST /v1/spaces` | `{"name":"Workshop materials"}` | Creates a space and returns its ID. |
| `POST /v1/spaces/:id/documents` | `{"documentId":"…"}` | Indexes a document you can edit. |
| `POST /v1/spaces/:id/search` | `{"query":"project budget","limit":10}` | Returns document names, IDs, page numbers and matching snippets. |

The owner or an administrator can add members with `POST /v1/spaces/:id/members` and an `email` field. Members can search the text of all included documents. Search refreshes the index for updated documents. Run OCR on image-only pages before adding them.

### Mail

Without mail settings, signing links and invitations wait in the outbox, and administrators can read them in the app. With them, a queue sends each message and retries with growing delays, up to ten times.

- **SMTP:** port 587 with STARTTLS by default, or set `"secure": true` for 465. Sending in the clear is refused unless you set `"allowPlaintext": true`, which is for a relay on a trusted network. For a private mail server, give its certificate authority in `"ca"`.
- **A web service:** `"webhook": { "url": "...", "secret": "..." }` posts each message as JSON, signed in the `X-Folio-Signature` header.

People can also send a copy of a document as an attachment, up to `mailMaxAttachmentMb` in the policy, 20 by default. Larger ones are refused, with a suggestion to share instead, and `shareDomains` limits where copies can go, as it does for sharing. Set it to 0 to turn this off. The file stays in the outbox until it is sent, and is then deleted from there. Each one is in the audit log, with its hash.

### Fonts

Word, Excel and PowerPoint files name their fonts, and Folio looks for those on the machine. A server rarely has them, and what stands in changes where lines break. Install fonts drawn to the same widths:

```bash
apt-get install fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation
```

Those stand in for Calibri, Cambria, Arial, Times New Roman and Courier New. Only fonts whose makers allow embedding are used.

### Security policies

Named protection settings that people can apply again and again. Set them with `PUT /v1/admin/security-policies`, and people who are signed in see them in the Protect tools. Each holds settings and never passwords, which are given each time:

```json
[{ "name": "Internal", "cipher": "aes-256", "print": "low", "copy": false }, { "name": "Design team", "kind": "certificates", "recipients": ["<base64 certificate>"] }]
```

### Documents whose key the server holds

A document protected through the server is encrypted with AES-256 under a password nobody chose and nobody sees: 32 random bytes, kept under the master key, so set `FOLIO_MASTER_KEY` before using this. Folio asks the server for it each time the file is opened, and the server gives it only to the people its owner named, by address or by a whole domain such as `@example.com`, until the owner withdraws the file or its date passes. Each open, and each refusal with its reason, goes into the audit log under `rights:<id>`, where the owner sees them. The owner can change who may open it, and until when, after it has gone out.

| Call | What it does |
|---|---|
| `POST /v1/rights` | A PDF and a policy (`users`, `print`, `copy`, `modify`, `expiresAt`) as a form. Returns the protected PDF, with its number in `Folio-Rights-Id`. |
| `GET /v1/rights`, `GET /v1/rights/:id` | The owner's protected documents, and one with its record of opens and refusals. |
| `PATCH /v1/rights/:id` | Changes who may open it, its limits, or its date. |
| `POST /v1/rights/:id/revoke` | Withdraws it for everyone, with a note shown to those who try. |
| `POST /v1/rights/:id/open` | For anyone signed in: the key and the limits, or the reason it is refused. |

The server's address goes in the file, unencrypted beside the encryption, so that Folio knows where to ask. Other programs ask for a password, which nobody has. Folio holds to the printing, copying and change limits, and they are in the file's own permissions too. A program that has had the key once could keep it: withdrawing a file stops each open from then on, not a copy already taken out.

### Identity checks for signers

To have a service check who a signer is, by a government ID or by questions only they could answer, before they see the document, name it in the configuration file, with its secret in `FOLIO_IDENTITY_SECRET`:

```json
{ "identity": { "url": "https://id-adapter.example.com/start", "name": "Example ID" } }
```

When a signer starts, the server posts to `url`, as JSON, `{"reference", "person": {"name", "email"}, "callback", "return"}`, signed in a `Folio-Signature` header of the form `t=<unix time>,v1=<hex HMAC-SHA256 of "<t>." and the body>`. The service answers `{"url": "<its own page>"}`, and the person is sent there. Nothing about them goes in an address. When it has checked them, the service posts to the callback, `/v1/identity/result`, `{"reference", "status": "verified" or "failed", "method", "name", "reason"}`, signed the same way. Answers more than five minutes old, with a wrong signature, or for a reference that is unknown, used or more than 30 minutes old are refused. A check in another person's name fails: the names must share a word, setting accents and case aside. Three failures lock the signer out, and the sender is the one to ask. What was checked, how, by whom and under what name goes into the signing record and its audit report. Real services each have their own API, so this protocol needs a short adapter in front of one. It has been tested against a stand-in only.

### Payments

To collect a payment with a signature, set up a provider under `payments` in the configuration file. People pay on the provider's own page, so card details never reach the server, and a payment counts only when the provider says so in a signed message. It has been tested against a stand-in only.

### PostScript

Folio distills PostScript and EPS with an interpreter of its own, which needs nothing installed and reads no files from disk. A Distiller `.joboptions` file, Acrobat's own included, is honored by it. Ghostscript can be chosen instead, with the `engine` parameter: it runs with `-dSAFER`, on only the files named, and the settings file is passed along to it.

### Text messages

To check signers by a code sent to their phone, name a service that sends text messages:

```json
{ "sms": { "webhook": "https://sms.example.com/send", "token": "from your provider" } }
```

Folio posts `{"to": "+15551234567", "text": "..."}` as JSON, with the token as a bearer token. Most providers need a small adapter to take this form. Without this setting, a sender who gives a phone number is told it is not available. A code lasts 30 minutes, and five wrong tries lock the link, as they do for an access code.

### Algorithms

Set `"approvedAlgorithmsOnly": true` in `policy` to refuse to produce anything with RC4 or SHA-1, directly or as a workflow step. Files that already use them can still be read. This limits Folio's choices. **It is not FIPS 140 validation**, since the cryptography comes from JavaScript libraries that have not been validated.

### Behind a proxy

Put TLS in front of the server, set `FOLIO_TRUST_PROXY=true`, and allow request bodies at least as large as `maxUploadMb`.

### Health and monitoring

| Route | Purpose |
|---|---|
| `GET /healthz` | Is the process up? |
| `GET /readyz` | Can it reach its database? It also reports how many commands are waiting. |
| `GET /metrics` | Prometheus text format, for administrators. |

### Backups

Back up `FOLIO_DATA` as a whole, with the server stopped or from a filesystem snapshot. The database uses WAL mode, so copying the files of a running server can give an inconsistent copy.

### Limits

**One instance only.** SQLite and a local file store mean a single server process. Rate limits and lockouts are in its memory. Scale it up, not out, and plan for it to be a single point of failure.

## Desktop app

`apps/desktop/electron-builder.yml` is set up for MSI, NSIS, DMG, AppImage and DEB. After a build, on Windows:

```bash
npm run package -w @folio/desktop
```

Installers are written to `apps/desktop/release/<version>`. The Windows package smoke test runs the unpacked application without installing it. Test installation and upgrades separately before distribution. Build DMG, AppImage and DEB on their target systems.

**The installers are unsigned.** Windows will warn people until they are signed with a code signing certificate, which electron-builder picks up from `CSC_LINK` and `CSC_KEY_PASSWORD`. The icon comes from `node tools/make-icon.mjs`, and is a placeholder until there is a real brand.

### Group Policy

Copy `deploy/windows/Folio.admx` and `deploy/windows/en-US/Folio.adml` into your central store. Settings are under `HKLM\SOFTWARE\Policies\Folio`.

| Setting | Effect |
|---|---|
| `disableScripting` | Scripts in forms do not run. |
| `disableExternalLinks` | Links in documents do not open anything. |
| `disableRecent` | No list of recent files. |
| `disableWebCapture` | No capture of web pages. |
| `disableServer` | No connecting to a server. |
| `serverUrl` | The only server this app may connect to, with no confirmation asked. |
| `disabledCommands` | Commands to remove, separated by semicolons. |
| `networkAllowlist` | Hosts allowed for revocation checks and time stamps. Empty means none. |
| `trustedCertificates` | Base64 certificates to trust for every user of this machine. |
| `approvedAlgorithmsOnly` | Refuses to produce anything with RC4 or SHA-1. |
| `updateUrl`, `updatePublicKey` | Where to look for updates, and the key they must be signed with. |
| `disableUpdates` | Does not look for or install updates. |
| `disableLanguageDownloads` | Recognition languages and dictionaries can only be added from files. |
| `ocrLanguageUrl` | An in-house copy of recognition language data, with `{lang}` for the code. |
| `dictionaryUrl` | An in-house folder of Chromium `.bdic` dictionaries, for spelling as you type. |
| `disableMediaStreams` | Clips a document says to fetch from a web address do not play. |
| `pluginFolder` | A folder of [plug-ins](plugins.md) for everyone on this machine. Unset, none load. |
| `disableConnectors` | Turns off cloud storage. |
| `lockConnectors` | People can use only the places listed under `connectors` in `policy.json`, and cannot add others. |

In the JSON file only, `securityPolicies` lists [security policies](#security-policies) for everyone on the machine.

Without Group Policy, put the same keys in a JSON file. The registry wins over the file. A file that cannot be read applies the strictest network setting.

| System | File |
|---|---|
| Windows | `%ProgramData%\Folio\policy.json` |
| macOS | `/Library/Application Support/Folio/policy.json` |
| Linux | `/etc/folio/policy.json` |

### Updates

The app looks for updates only when a policy names where, and believes one only if it is signed with the key named alongside. The address must use https. Make a key once, and keep the private half offline:

```bash
node tools/sign-update.mjs keygen ./release-keys
```

Put the base64 in `update-key.pub` in the `updatePublicKey` policy. For each release, sign the installer, and publish both files:

```bash
node tools/sign-update.mjs sign Folio-1.2.0-x64.exe --version 1.2.0 --url https://updates.example.com/Folio-1.2.0-x64.exe --key ./release-keys/update-key.pem --notes "What changed" -o latest.json
```

Point `updateUrl` at `latest.json`. The app checks a little after starting, and offers the update in Preferences. It never offers an older version, and checks the downloaded file against its signed hash and size before opening it. This is separate from code signing, which Windows looks for when the installer runs.

### Cloud storage

People can add a WebDAV, Nextcloud or ownCloud share with its address and a password. OneDrive, SharePoint, Dropbox and Google Drive each need an application registered with that service, as a public client with PKCE and `http://localhost/folio-oauth` as its redirect address. Then its ID goes in the app, or in `policy.json` for everyone:

```json
{
  "lockConnectors": true,
  "connectors": [
    { "id": "drive", "kind": "onedrive", "name": "Company OneDrive", "clientId": "your application ID", "tenant": "contoso.onmicrosoft.com" },
    { "id": "files", "kind": "webdav", "name": "Team files", "url": "https://files.example.com/remote.php/dav/files/" }
  ]
}
```

Sign-ins stay in the desktop process, encrypted with the system's secure storage. These services were tested against stand-ins, not real accounts, so try yours before relying on it.

### Reading aloud to a file

Folio reads pages or a script you provide using the system speech engine. It uses `powershell.exe` on Windows, `say` on macOS and `espeak-ng` on Linux. Install `espeak-ng` separately. Only the Windows path has been run. Text goes through a temporary file, and nothing from a document becomes part of a command.

### A printer that makes PDFs

On Windows, `deploy/windows/folio-printer.ps1`, run as an administrator, adds a printer called "Folio PDF" through Windows' own PDF driver, which writes to a folder. The desktop app opens what arrives. On a server, `folio watch` can take the same folder. `-WhatIf` shows what it would do, and `-Uninstall` takes it away.

### Thumbnails and previews in Explorer

`deploy/windows/shell` holds a thumbnail handler and a preview handler. Build them with `build.cmd`, and register them with `register-shell.ps1` as an administrator. Each draws a page by running Folio with no window. On Linux, `deploy/linux/folio.thumbnailer` does the same for desktops that read thumbnailer entries.

### The browser extension

`apps/browser-extension` is for Chromium browsers, and prints the current tab or a linked page to a PDF, to save or to send to a Folio server. It is not in any store. Load it with your browser's policy for extensions, or by hand as an unpacked extension.

### The Office add-in

`apps/office-addin` adds a task pane to Word, Excel and PowerPoint that saves the open file as a PDF on a Folio server. Serve the folder over https, and hand out `manifest.xml` through Microsoft 365 or a shared catalog. `FOLIO_ADDIN_DIR` has the server host it, so that it comes from the same address.

### Droplets

`folio droplet` writes a small script that runs a saved workflow on whatever is dropped on it. For a folder that files arrive in, use `folio watch` instead.

## Command line

```bash
node packages/cli/dist/folio.mjs commands
```

```bash
node packages/cli/dist/folio.mjs help pages merge
```

Exit codes: 0 for success, 1 for failure, 2 for a usage error, and 3 when a check ran and found problems, so preflight and validation fit into scripts.

### Languages and trusted lists

Languages come with their own commands, and go to folders in your home directory unless `FOLIO_DICTIONARY_HOME` and `FOLIO_OCR_DATA` say otherwise. Fetching uses the network, so it takes `--allow-network`.

```bash
folio ocr install-language --allow-network --language deu
```

```bash
folio spell add-dictionary --language de --aff de.aff --dic de.dic
```

A trusted list is kept only if its signature holds and its signer is one you expect. For the European list, give the certificates the Commission publishes. Without one, `trust read-list` reports the signer's fingerprint to check some other way.

```bash
folio trust import-list --allow-network --url https://ec.europa.eu/tools/lotl/eu-lotl.xml --expected commission.cer --follow true --territories '["DE","FR"]'
```

### Many files

Run a workflow, or one command, over files and folders. Word, Excel and other files are converted first. One failure does not stop the rest, and the exit code says if any failed.

```bash
folio batch ./incoming --workflow "Archive Documents" --output ./archived --recursive --report report.json
```

```bash
folio batch a.pdf b.pdf --command edit.watermark --params '{"text":"DRAFT"}' --output ./stamped
```

A search index over folders, kept up to date, which is what a scheduled rebuild of a catalog does. Each run adds new files, reads changed ones again, and takes out those gone. With `--every` it stays running and does so at that interval. A scheduled task or timer that runs it without `--every` does the same.

```bash
folio catalog ./index.json //fileserver/policies --every 6h
```

Or stay running, and handle each file that arrives in a folder. A file is taken once it has stopped changing, so one being copied in is left until it is whole. Originals move to `done`, or to `failed` with a note saying why. It looks on a timer, which also works on network drives.

```bash
folio watch ./hot-folder --workflow steps.json --output ./processed
```
