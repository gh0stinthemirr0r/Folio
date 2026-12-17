# Security

Folio treats every document as hostile. A PDF can carry scripts, links, attachments and deliberately malformed structures, and people open PDFs from strangers.

This describes how Folio is designed. **It has not had an independent security review or penetration test**, and one should happen before it holds anything sensitive in production.

## The desktop app

| What | How |
|---|---|
| Page isolation | The interface runs with `contextIsolation`, `sandbox` and no Node integration, over its own `folio://` protocol. |
| Content policy | Scripts only from the app itself, no inline scripts, no frames, no plugins, no form posts. `connect-src 'self'` means the page cannot reach a network. |
| Bridge to the system | A short list of named calls, each checking its input. Writing is allowed only to files the person chose in a dialog, and reading only from recent files. |
| Secrets | The desktop app keeps the server session token in the main process and uses system secure storage. The page never sees the token. |
| Network | Revocation and time stamp requests go only to hosts on an administrator's list. Server requests go only to the signed-in server's API, and not its sign-in routes. |
| Choosing a server | Encryption is required, except on this machine. The address is either set by policy or confirmed in a system dialog that the page can neither draw nor answer. |
| Sign-in windows | An identity provider's pages open in their own window, with their own session and no bridge. |
| Web capture | Each page opens in a throwaway session with no bridge to the app. |
| Links in documents | Only web and mail links leave the app, and policy can turn those off. |
| Attachments | Saved, never launched. |
| Updates | Only from an address policy names, over https, and only if signed with the key policy names. The installer is checked against its signed hash and size before it opens, and an older version is never offered. |
| Cloud storage | Sign-ins stay in the desktop process, encrypted. Each service's sign-in opens in its own window, with a proof key and no bridge. A WebDAV server's answers are checked to stay inside the folder that was set up, so that one cannot send the next request, with the password, somewhere else. |
| Editing an image elsewhere | The image goes out to a new temporary folder with a picture's extension only, whatever it was called, so this cannot start a program. The folder is removed when finished. |
| System fonts | The page can ask for a font only by the kind of text or a family name, from each system's font folders, and never by a path. Fonts whose makers forbid embedding are passed over. |
| Microphone | Only sound may be asked for, and only for recording a comment. Cameras, the screen and everything else are refused. |
| Speech | Text goes to the system's speech engine through a temporary file, and its settings through the environment, so nothing in a document can become a command. |

## Document scripts

Scripts in forms run in QuickJS, compiled to WebAssembly, with limits on memory and time and no access to the host. The Acrobat object model inside the sandbox is a simulation, so a script can reach only the form it belongs to. Administrators can turn scripting off by policy.

## The server

| What | How |
|---|---|
| Passwords | scrypt, with per-password salts. |
| Tokens | Random, and stored only as hashes. Signing links work the same way. |
| Single sign-on | OpenID Connect with PKCE, state and nonce. Only asymmetric token signatures are accepted. A person's browser comes back with a one-time code, never a session token in its address. |
| Authorization | Four roles, checked on each route, and per-document access. Role lists can be narrowed by policy, command by command. |
| Document commands | Worker threads with deadlines and memory limits. Text tags and the text of documents added to a space are read there too. |
| Workflows | Each step answers to the same policy as running that command directly, so a role cannot reach a command by naming it as a step. |
| Spaces | Space owners, members and administrators can search the included documents and read matching snippets. Adding a document requires edit access. Extracted page text uses the same storage and encryption settings as the PDF. |
| Plug-ins | Load only from a folder named when the server starts, never through a request. They run with the server's rights, so they are as trusted as the server. Their commands sit under their own names, so one cannot replace a built-in command, and policy applies to them. |
| Stored documents | AES-256-GCM. Altered files are detected and refused. This requires `FOLIO_MASTER_KEY`, and without one the server warns and stores documents unencrypted. |
| Web pages | A strict content policy, frame blocking, and HTML escaping of everything a user or document supplies. |
| Spreadsheet exports | Values that a spreadsheet would run as formulas are neutralized. |
| Paths | Requests for files are refused if they resolve outside the interface folder. |
| Rate limits | On sign-in, public forms, signing links and the time stamp service. Wrong access codes and texted codes lock a signer's link after five tries, by whatever route they arrive. |
| Comments in reviews | Checked before anyone else receives them. The server records who wrote each one, whatever a copy claims. Only its author or the review's owner can change a comment. |
| Mail | Encryption is required unless an administrator allows otherwise for a trusted relay. Anything received before encryption starts is discarded. Header values cannot break out into new headers. Sent messages lose their text, since it can hold a signing link. |
| Audit | Hash-chained records of sign-ins, document access, sharing, policy changes and signatures. They can be forwarded by syslog or webhook. |
| Documents whose key the server holds | The key is 32 random bytes that nobody chose or saw, sealed under the master key with AES-256-GCM and bound to the document's number, so it cannot be moved to stand for another. The owner password is thrown away, so nobody opens the file as its owner. Only the people named, or a whole domain, are given the key, each time, until the file is withdrawn or out of date, and each open and refusal is logged. A program given the key once could keep it, which no scheme of this kind can prevent. |
| Identity checks for signers | The server and the service sign every message both ways with a shared secret, and an answer is believed only with a good signature, within five minutes, for a reference that is waiting, once. References are random and kept only as hashes. Nothing about the signer goes in an address. A check in someone else's name fails, and three failures lock the signer out. |

## What comes from outside

- **SVG drawings.** Only drawing elements are read, by a list of what is allowed. Scripts, links, embedded documents and anything from another address have no meaning here, and are passed over. A test shows them leaving no trace in the file.
- **ICC profiles.** Tables are checked against the size of the file before anything reads them, and a profile that cannot be used falls back to what the file gives as its alternate.
- **Job tickets and settings files** are read for what they say. A `.joboptions` file is PostScript, and only goes to Ghostscript, which runs with `-dSAFER`. Folio's own reading of it is a search for known settings.
- **Mail.** A file name in a message stays inside its quotes, and a line break in one cannot start a new header.

## What leaves the machine, and when

Nothing goes out until someone asks, and each of these has a policy that stops it.

- **Spelling as you type.** Windows knows some languages already. Choosing another makes the browser engine fetch its dictionary from Google's servers, and that is all it sends. `disableLanguageDownloads` stops this, and `dictionaryUrl` points it at a mirror. Measured: with the defaults, starting the app makes no outside requests at all.
- **Recognition languages.** Fetched only when someone asks for one, from a public address or an in-house copy, and refused unless what arrives is really language data. It runs in the recognizer's sandbox even so.
- **Clips on the network.** Opening a page fetches nothing. Playing one asks first, and names the site, which will see that the file was opened. A document cannot start one by itself, even where people have allowed clips in the file to. `disableMediaStreams` stops these.
- **Trusted lists.** Fetched only when asked, and only from hosts on the `networkAllowlist`. A list of lists can only lead to lists signed by the certificates it names for them.

## Plug-ins

On the command line and server, a plug-in runs with Folio's rights, from a folder an administrator names. In the desktop app it runs in the engine's thread, with no way to the file system or the network, which a test confirms by having one try. Its files come only from the folder in `pluginFolder`, by addresses that cannot climb out of it.

## What Folio does not do

- **No FIPS validation of its own.** Folio ships no validated module. Run under an OpenSSL FIPS provider, the command line and server send all their cryptography through it, and refuse what FIPS mode rules out. The desktop app stays on JavaScript and its browser engine, which are not in FIPS mode. A policy can refuse weak algorithms anywhere, but that is a different thing. `folio protect crypto-status` says which applies.
- **Signing keys in JavaScript memory.** PKCS#12 keys are decrypted into ordinary memory while in use. Hardware tokens go through the Windows store, a path that was not exercised.
- **Trust is local.** People and administrators add trusted certificates themselves, or trusted lists in the European form. A list is kept only if its XML signature holds, and only if its signer is a certificate it was expected to come from, or someone has checked its fingerprint and said so. Status history within a list is not used: what a list vouches for now counts for every signature. This computer's own trusted roots count only when someone chooses to trust them, and then only self-issued roots with sound keys. Identities imported from Acrobat are shown before they are kept, and those marked as from Adobe's or the EU's lists are left out. Adobe's AATL is not fetched, carried or imported.
- **The server's own seal uses an internal certificate authority.** Outside the organization it shows as untrusted until someone trusts that authority, or an organization installs certificates of its own.
- **A browser sign-in lives in `localStorage`.** The content policy limits what could reach it, but an HttpOnly cookie would be stronger. The desktop app does not have this problem.
- **Access codes are kept in a cookie** on the signer's browser, limited to one link, for one hour, marked HttpOnly and SameSite=Strict.
- **Rate limits and lockouts are held in memory.** They reset when the server restarts.
- **Deleted documents are hidden, not erased.** Their stored files and old versions stay until someone removes them, so erasure requests need a manual step. Audit records do follow `auditRetentionDays`.
- **No identity checks of signers.** A signing link is only as private as the mailbox it goes to. Access codes and texted codes add a second factor. Text messages are not a strong one, since numbers can be taken over.
- **Old Office files are read by new code.** The reader for pre-2007 Word, Excel and PowerPoint files bounds what it believes, and was run over several hundred malformed files with no crash, but it has had less exposure than the rest. On the server it runs in a worker. It does not run macros.
- **Plug-ins are not sandboxed.** See above.
- **Security policies do not follow a file.** Unlike server-based rights management, a policy applies settings once. It cannot revoke a file or make it expire after it leaves.
- **Files protected by Microsoft or Adobe rights management are not opened.** Sensitivity labels are read and shown, and they are not enforced.
- **An owner's limits on a password-protected PDF are held to in part.** Exports check copying permissions. Printing and PostScript output check printing permissions. Page organization and editing commands may still allow changes or assembly that the owner restricted. The app checks separate rights managed by the server.

## Reporting a problem

Write to the project's owner. Please do not open a public issue for a security problem.
