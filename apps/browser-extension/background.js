// Answers the popup and the context menu. All the work is in lib.js.
import { bytesOfTab, canCapture, fileNameFor, linkToPdf, saveToDownloads, settingsOf, upload } from './lib.js';

const MENU = { page: 'folio-save-page', link: 'folio-save-link', send: 'folio-send-page' };

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: MENU.page, title: 'Save this page as PDF', contexts: ['page'] });
  chrome.contextMenus.create({ id: MENU.link, title: 'Save the linked page as PDF', contexts: ['link'] });
  chrome.contextMenus.create({ id: MENU.send, title: 'Send this page to Folio', contexts: ['page'] });
});

async function save(tab) {
  if (!canCapture(tab.url)) throw new Error('Browsers keep this kind of page out of reach of extensions.');
  const bytes = await bytesOfTab(chrome, fetch, tab);
  const name = fileNameFor(tab.title, tab.url);
  await saveToDownloads(chrome, bytes, name);
  return { message: `Saved ${name}` };
}

async function send(tab) {
  if (!canCapture(tab.url)) throw new Error('Browsers keep this kind of page out of reach of extensions.');
  const settings = await settingsOf(chrome);
  const bytes = await bytesOfTab(chrome, fetch, tab);
  const name = fileNameFor(tab.title, tab.url);
  const doc = await upload(fetch, settings, name, bytes);
  return { message: `Sent ${name}`, open: `${settings.server}/#/documents/${encodeURIComponent(doc.id)}` };
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const work = info.menuItemId === MENU.page ? save(tab)
    : info.menuItemId === MENU.send ? send(tab)
    : info.menuItemId === MENU.link ? linkToPdf(chrome, info.linkUrl).then((r) => saveToDownloads(chrome, r.bytes, r.name))
    : Promise.resolve();
  work.catch((e) => console.warn('Folio:', e.message));
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages talk to this. It has no scripts in other pages to speak of.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  const act = message.action === 'save' ? save : message.action === 'send' ? send : null;
  if (!act) return false;
  chrome.tabs.get(message.tabId).then(act).then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: e.message }));
  return true;
});
