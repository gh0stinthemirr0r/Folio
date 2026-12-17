import { createPdfInFolio, nameFromUrl, signIn, whoAmI } from './lib.js';

const $ = (id) => document.getElementById(id);
const base = location.origin;
const say = (text) => {
  $('status').textContent = text;
};

// Kept for this add-in on this computer. The server can end it, and it never holds the password.
const stored = {
  get token() {
    try {
      return localStorage.getItem('folio.token') ?? '';
    } catch {
      return '';
    }
  },
  set token(v) {
    try {
      if (v) localStorage.setItem('folio.token', v);
      else localStorage.removeItem('folio.token');
    } catch {
      /* The page still works for as long as it is open. */
    }
  },
};

let token = stored.token;

function show(signedIn, email) {
  $('signin').hidden = signedIn;
  $('main').hidden = !signedIn;
  if (signedIn) $('who').textContent = email ? `Signed in as ${email}` : '';
}

Office.onReady(async (info) => {
  const fallback = info.host === Office.HostType.Excel ? 'Workbook' : info.host === Office.HostType.PowerPoint ? 'Presentation' : 'Document';
  $('name').value = nameFromUrl(Office.context.document?.url, fallback);
  const me = token ? await whoAmI(fetch, base, token).catch(() => null) : null;
  if (token && !me) token = stored.token = '';
  show(!!me, me?.email);

  $('signin').addEventListener('submit', async (e) => {
    e.preventDefault();
    say('Signing in...');
    try {
      const r = await signIn(fetch, base, $('email').value, $('password').value);
      token = stored.token = r.token;
      $('password').value = '';
      show(true, r.email);
      say('');
    } catch (err) {
      say(err.message);
    }
  });

  $('signout').addEventListener('click', () => {
    token = stored.token = '';
    show(false);
    $('open').hidden = true;
    say('');
  });

  $('create').addEventListener('click', async () => {
    $('create').disabled = true;
    $('open').hidden = true;
    say('Creating the PDF...');
    try {
      const r = await createPdfInFolio(Office, fetch, base, token, $('name').value.trim() || fallback, info.host);
      say(`Saved. ${r.madeBy === 'Office' ? 'Office' : 'The Folio server'} made the PDF.`);
      $('open').hidden = false;
      $('open').onclick = (ev) => {
        ev.preventDefault();
        Office.context.ui.openBrowserWindow(`${base}/#/documents/${encodeURIComponent(r.id)}`);
      };
    } catch (err) {
      say(err.message);
    } finally {
      $('create').disabled = false;
    }
  });
});
