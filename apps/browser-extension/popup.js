import { canCapture, isPdfUrl, settingsOf } from './lib.js';

const $ = (id) => document.getElementById(id);
const say = (text) => {
  $('status').textContent = text;
};

async function start() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const settings = await settingsOf(chrome);
  const usable = !!tab && canCapture(tab.url);
  $('save').disabled = !usable;
  $('send').disabled = !usable || !settings.token;
  if (tab && isPdfUrl(tab.url)) {
    $('save').textContent = 'Save this PDF';
  }
  if (!usable) $('hint').textContent = 'Browsers keep this kind of page out of reach of extensions.';
  else if (!settings.token) $('hint').textContent = 'To send pages to Folio, choose a server in the options.';

  const act = async (action, working) => {
    say(working);
    $('save').disabled = true;
    $('send').disabled = true;
    // A PDF elsewhere needs permission to read it, which only a click can ask for.
    if (action === 'send' || isPdfUrl(tab.url)) {
      const origins = [];
      if (isPdfUrl(tab.url)) origins.push(`${new URL(tab.url).origin}/*`);
      if (action === 'send') origins.push(`${settings.server}/*`);
      const granted = await chrome.permissions.request({ origins }).catch(() => false);
      if (!granted) {
        say('Folio needs your permission to reach that address.');
        $('save').disabled = !usable;
        $('send').disabled = !usable || !settings.token;
        return;
      }
    }
    const r = await chrome.runtime.sendMessage({ action, tabId: tab.id });
    say(r.ok ? r.message : r.error);
    $('save').disabled = !usable;
    $('send').disabled = !usable || !settings.token;
    if (r.open) {
      $('open').hidden = false;
      $('open').onclick = (e) => {
        e.preventDefault();
        void chrome.tabs.create({ url: r.open });
      };
    }
  };
  $('save').onclick = () => void act('save', 'Saving...');
  $('send').onclick = () => void act('send', 'Sending...');
  $('options').onclick = (e) => {
    e.preventDefault();
    void chrome.runtime.openOptionsPage();
  };
}

void start();
