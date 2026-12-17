# Plug-ins

A plug-in adds commands to the command line, the server and the desktop app. Once loaded, a plug-in's command works like any built-in one: it has a form of flags, a server route, and it can be a step in a workflow.

**A plug-in runs with the same rights as Folio.** It can read any file Folio can, and reach the network. So plug-ins only ever load from a folder an administrator names, never from a document, an API call, or a person using the app. Review a plug-in as you would any other software you install.

In the desktop app the same plug-in runs with fewer rights: in the thread the engine runs in, sandboxed from the machine, with no way to its files or the network. So one that only works on documents runs everywhere, and one that reads a file or calls a service runs on the command line and the server only.

Acrobat's `.api` plug-ins do not load. They are native code written against Acrobat's own interfaces.

## Turning them on

Set `FOLIO_PLUGIN_DIR` to a folder. Each plug-in is a folder inside it.

```bash
FOLIO_PLUGIN_DIR=/opt/folio/plugins node packages/cli/dist/folio.mjs plugins
```

That lists what loaded. A plug-in that fails is reported, and the others still load. The server reports the same at startup, and loads them in each of its workers.

In the desktop app, an administrator sets `pluginFolder` in policy, the same way as other policy settings. Each plug-in appears under Plug-ins in the tool bar, with one that failed saying why. There, `plugin.json`'s name has to match its folder.

## Writing one

```
plugins/
  acme-stamp/
    plugin.json
    index.mjs
```

`plugin.json` names it. The name is lower-case letters, digits and dashes.

```json
{ "name": "acme-stamp", "version": "1.2.0", "description": "Stamps for Acme.", "main": "index.mjs" }
```

`index.mjs` exports a function, which gets `folio`. `folio.core` is the whole PDF engine, and `folio.command` adds a command.

```js
export default (folio) => {
  folio.command({
    id: 'approve',
    title: 'Approve',
    summary: 'Stamps APPROVED on the first page.',
    mutates: true,
    params: [{ name: 'who', type: 'string', label: 'Approved by', required: true }],
    run: ({ bytes, params }) => {
      const doc = folio.core.PdfDocument.load(bytes);
      folio.core.stampText(doc, 0, { text: `APPROVED BY ${params.who}`, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
      return { bytes: folio.core.saveDocument(doc) };
    },
  });
};
```

The command's id is the plug-in's name and its own, here `acme-stamp.approve`, so a plug-in can never stand in for a built-in command.

```bash
folio acme-stamp approve in.pdf --who Ada -o out.pdf
```

```bash
curl -X POST https://folio.example.com/v1/ops/acme-stamp.approve -H "Authorization: Bearer $TOKEN" -d '{"documentId":"...","params":{"who":"Ada"}}'
```

### What a command gives back

| Field | Meaning |
|---|---|
| `bytes` | The document after the operation. |
| `report` | Anything that can be written as JSON. |
| `files` | Other files, as `{ name, data, mime }`. |
| `message` | One line for a person. |
| `failed` | True when a check ran correctly and the document failed it. |

Settings marked `mutates` say the command changes the document it is given, and `creates` says it needs no input document. Parameter types are the ones the built-in commands use: `string`, `text`, `number`, `boolean`, `enum`, `json`, `rect`, `color`, `password`, `file` and `files`.

## On a server

Policy applies to plug-in commands as it does to any other. `disabledCommands` turns one off, and `roleCommands` limits who may run it, including as a step in a workflow. They run in worker threads with the same deadlines and memory limits as built-in commands.
