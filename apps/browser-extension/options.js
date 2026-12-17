import { normalizeServer, settingsOf, signIn, signOut } from './lib.js';

const $ = (id) => document.getElementById(id);

async function show() {
  const s = await settingsOf(chrome);
  const { email } = await chrome.storage.local.get('email');
  if (s.server) $('server').value = s.server;
  $('state').textContent = s.token ? `Signed in to ${s.server}${email ? ` as ${email}` : ''}.` : 'Not signed in.';
  $('out').hidden = !s.token;
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const server = normalizeServer($('server').value);
    // Reaching a server is something a person grants, one address at a time.
    const granted = await chrome.permissions.request({ origins: [`${server}/*`] });
    if (!granted) {
      $('state').textContent = 'Folio needs your permission to reach that address.';
      return;
    }
    await signIn(chrome, fetch, server, $('email').value, $('password').value);
    $('password').value = '';
  } catch (err) {
    $('state').textContent = err.message;
    return;
  }
  await show();
});

$('out').addEventListener('click', async () => {
  await signOut(chrome);
  await show();
});

void show();
