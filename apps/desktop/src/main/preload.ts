// The bridge between the sandboxed page and the desktop process. Only these calls exist.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('folioDesktop', {
  openFiles: () => ipcRenderer.invoke('file:open'),
  readRecent: (path: string) => ipcRenderer.invoke('file:readRecent', path),
  saveFile: (path: string, bytes: Uint8Array) => ipcRenderer.invoke('file:save', path, bytes),
  saveAs: (name: string, bytes: Uint8Array) => ipcRenderer.invoke('file:saveAs', name, bytes),
  htmlToPdf: (html: string) => ipcRenderer.invoke('html:toPdf', html),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  webPageToPdf: (url: string, levels: number, options?: { maxPages?: number; otherSites?: boolean }) => ipcRenderer.invoke('web:toPdf', url, levels, options),
  captureSources: () => ipcRenderer.invoke('screen:sources'),
  captureScreen: (id?: string, options?: { hideApp?: boolean }) => ipcRenderer.invoke('screen:capture', id, options),
  scanPage: () => ipcRenderer.invoke('scan:acquire'),
  trustLists: () => ipcRenderer.invoke('trust:list'),
  keepTrustList: (list: unknown, anchors: Uint8Array[]) => ipcRenderer.invoke('trust:keep', list, anchors),
  removeTrustList: (id: string) => ipcRenderer.invoke('trust:remove', id),
  trustListAnchors: () => ipcRenderer.invoke('trust:anchors'),
  ocrLanguages: () => ipcRenderer.invoke('ocr:languages'),
  installOcrLanguage: (language: string, data?: Uint8Array) => ipcRenderer.invoke('ocr:install', language, data),
  dictionaries: () => ipcRenderer.invoke('dict:list'),
  addDictionary: (language: string, aff: Uint8Array, dic: Uint8Array) => ipcRenderer.invoke('dict:add', language, aff, dic),
  spellState: () => ipcRenderer.invoke('spell:state'),
  setSpelling: (change: { enabled?: boolean; languages?: string[] }) => ipcRenderer.invoke('spell:set', change),
  fetch: (url: string, body?: Uint8Array, contentType?: string) => ipcRenderer.invoke('net:fetch', url, body, contentType),
  printFormat: () => ipcRenderer.invoke('print:format'),
  systemTrust: () => ipcRenderer.invoke('trust:system'),
  acrobatTrustFiles: () => ipcRenderer.invoke('trust:acrobatFiles'),
  printers: () => ipcRenderer.invoke('print:printers'),
  printerCapabilities: (printer: string) => ipcRenderer.invoke('print:capabilities', printer),
  printJob: (data: Uint8Array, job: Record<string, unknown>) => ipcRenderer.invoke('print:job', data, job),
  choosePrintFile: (name: string) => ipcRenderer.invoke('print:choosePrintFile', name),
  printerPreferences: (printer: string) => ipcRenderer.invoke('print:preferences', printer),
  serverStatus: () => ipcRenderer.invoke('server:status'),
  serverConfig: (address: string) => ipcRenderer.invoke('server:config', address),
  serverSignIn: (address: string, email: string, password: string) => ipcRenderer.invoke('server:signIn', address, email, password),
  serverSignInSso: (address: string) => ipcRenderer.invoke('server:signInSso', address),
  serverSignOut: () => ipcRenderer.invoke('server:signOut'),
  serverRequest: (method: string, path: string, body?: Uint8Array, contentType?: string) => ipcRenderer.invoke('server:request', method, path, body, contentType),
  recent: () => ipcRenderer.invoke('file:recent'),
  policy: () => ipcRenderer.invoke('policy'),
  plugins: () => ipcRenderer.invoke('plugins:list'),
  certificates: () => ipcRenderer.invoke('certs:list'),
  editImage: (id: string, name: string, bytes: Uint8Array) => ipcRenderer.invoke('image:edit', id, name, bytes),
  stopImageEdit: (id: string) => ipcRenderer.invoke('image:stop', id),
  onImageChanged: (listener: (id: string, bytes: Uint8Array) => void) => ipcRenderer.on('image:changed', (_e, id, bytes) => listener(id, bytes)),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateAvailable: (listener: (update: { version: string; notes?: string }) => void) => ipcRenderer.on('update:available', (_e, update) => listener(update)),
  cloudList: () => ipcRenderer.invoke('cloud:list'),
  cloudAddWebDav: (name: string, url: string, username: string, password: string) => ipcRenderer.invoke('cloud:addWebDav', name, url, username, password),
  cloudAddOAuth: (kind: string, name: string, clientId: string, tenant?: string) => ipcRenderer.invoke('cloud:addOAuth', kind, name, clientId, tenant),
  cloudConnect: (id: string) => ipcRenderer.invoke('cloud:connect', id),
  cloudRemove: (id: string) => ipcRenderer.invoke('cloud:remove', id),
  cloudBrowse: (id: string, folder?: string) => ipcRenderer.invoke('cloud:browse', id, folder),
  cloudOpen: (id: string, file: string) => ipcRenderer.invoke('cloud:open', id, file),
  cloudSave: (id: string, folder: string | undefined, name: string, bytes: Uint8Array) => ipcRenderer.invoke('cloud:save', id, folder, name, bytes),
  openWindow: (name: string, bytes: Uint8Array) => ipcRenderer.invoke('window:new', name, bytes),
  speak: (text: string, options: { voice?: string; rate?: number }) => ipcRenderer.invoke('speech:speak', text, options),
  voices: () => ipcRenderer.invoke('speech:voices'),
  renderInput: () => ipcRenderer.invoke('render:input'),
  renderDone: (png: Uint8Array | null, why?: string) => ipcRenderer.send('render:done', png, why),
  onOpenPath: (listener: (file: unknown) => void) => {
    const handle = (_e: Electron.IpcRendererEvent, file: unknown) => listener(file);
    ipcRenderer.on('open-path', handle);
    void ipcRenderer.invoke('window:ready');
    return () => { ipcRenderer.off('open-path', handle); };
  },
  onMenu: (listener: (command: string) => void) => {
    const handle = (_e: Electron.IpcRendererEvent, command: string) => listener(command);
    ipcRenderer.on('menu', handle);
    return () => { ipcRenderer.off('menu', handle); };
  },
});
