// The pages a signer sees. They work with no account and no script. A small script from this same
// server adds drawing a signature, and without it the signer's typed name is used.
import { escapeHtml } from './http';

export const FORM_CSS = 'body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f5f6f8;color:#1c2026}main{max-width:640px;margin:32px auto;background:#fff;padding:24px 28px;border-radius:10px;box-shadow:0 1px 3px #0002}label{display:block;margin:14px 0 4px;font-weight:600}input[type=text],input[type=password],textarea,select{width:100%;padding:8px;border:1px solid #c9ced6;border-radius:6px;font:inherit;box-sizing:border-box}button{margin-top:18px;padding:9px 16px;border:0;border-radius:6px;background:#0b6e78;color:#fff;font:inherit;font-weight:600;cursor:pointer}.err{color:#b3261e}.req{color:#b3261e}';

export interface SigningField {
  id: string;
  kind: string;
  page: number;
  rect: { x0: number; y0: number; x1: number; y1: number };
  label?: string;
  required?: boolean;
  name?: string;
  validate?: { kind: string; message?: string };
  when?: { field: string; value?: string; operator: string; action: string };
}

const INPUT_TYPES: Record<string, string> = { email: 'email', phone: 'tel', number: 'text', zip: 'text', ssn: 'text' };
const INPUT_MODES: Record<string, string> = { number: 'decimal', zip: 'numeric', ssn: 'numeric' };
const FIELD_HINTS: Record<string, string> = { zip: '94103', ssn: '123-45-6789', phone: '+1 415 555 0100', email: 'name@example.com', date: 'yyyy-mm-dd' };

export interface SigningPageInput {
  token: string;
  envelope: string;
  message?: string | null;
  signer: { name: string };
  consent: string;
  fields: SigningField[];
  branding?: { company?: string; color?: string; logo?: string };
  /** The size of each page as displayed, in points, with whether fields can be shown on it. */
  pages: Array<{ x0: number; y0: number; width: number; height: number; upright: boolean }>;
  error?: string;
}

// The stylesheet for [hidden] has to beat .mark and .field-row, which set how those show.
const shell = (title: string, css: string, body: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${FORM_CSS}${css}</style></head><body><main>${body}</main></body></html>`;

const FIELD_NAMES: Record<string, string> = { signature: 'Sign here', initials: 'Initials', date: 'Date', text: 'Text', checkbox: 'Check' };

const whenAttribute = (f: SigningField): string => (f.when ? ` data-when="${escapeHtml(JSON.stringify(f.when))}"` : '');

function describeCondition(when: NonNullable<SigningField['when']>): string {
  const field = `"${when.field}"`;
  const held = when.operator === 'filled' ? `${field} is filled in` : when.operator === 'empty' ? `${field} is empty` : when.operator === 'not' ? `${field} is not "${when.value}"` : when.operator === 'more' ? `${field} is more than ${when.value}` : when.operator === 'less' ? `${field} is less than ${when.value}` : `${field} is "${when.value}"`;
  return when.action === 'hide' ? `it is not the case that ${held}` : held;
}

export function signingPage(p: SigningPageInput): string {
  const accent = /^#[0-9a-fA-F]{3,8}$/.test(p.branding?.color ?? '') ? p.branding!.color! : '#0b6e78';
  const token = encodeURIComponent(p.token);
  const pages = p.pages.map((size, i) => {
    // Each place this person fills in is marked on the page, so that they can see what they are signing.
    const marks = !size.upright ? '' : p.fields.filter((f) => f.page === i + 1).map((f) => {
      const left = ((f.rect.x0 - size.x0) / size.width) * 100;
      const bottom = ((f.rect.y0 - size.y0) / size.height) * 100;
      const width = ((f.rect.x1 - f.rect.x0) / size.width) * 100;
      const height = ((f.rect.y1 - f.rect.y0) / size.height) * 100;
      return `<span class="mark"${whenAttribute(f)} style="left:${left.toFixed(2)}%;bottom:${bottom.toFixed(2)}%;width:${width.toFixed(2)}%;height:${height.toFixed(2)}%">${escapeHtml(f.label ?? FIELD_NAMES[f.kind] ?? f.kind)}</span>`;
    }).join('');
    return `<div class="page"><img src="/sign/${token}/page/${i + 1}.png" alt="Page ${i + 1} of the document" loading="lazy">${marks}</div>`;
  }).join('\n');
  const inputs = p.fields.filter((f) => f.kind === 'text' || f.kind === 'checkbox').map((f) => {
    const name = `field_${escapeHtml(f.id)}`;
    const label = escapeHtml(f.label ?? (f.kind === 'text' ? 'Text' : 'Check to agree'));
    const req = f.required ? ' <span class="req" aria-hidden="true">*</span>' : '';
    // A field that may be hidden cannot be marked required for the browser. The server still asks for it when it shows.
    const required = f.required && !f.when ? ' required' : '';
    const data = `${f.name ? ` data-name="${escapeHtml(f.name)}"` : ''}${f.when && f.required ? ' data-required="1"' : ''}`;
    const kind = f.validate?.kind ?? '';
    const shape = ` type="${INPUT_TYPES[kind] ?? 'text'}"${INPUT_MODES[kind] ? ` inputmode="${INPUT_MODES[kind]}"` : ''}${FIELD_HINTS[kind] ? ` placeholder="${FIELD_HINTS[kind]}"` : ''}`;
    const conditional = f.when ? `<p class="note">Only if ${escapeHtml(describeCondition(f.when))}.</p>` : '';
    return `<div class="field-row"${whenAttribute(f)}>${f.kind === 'text' ? `<label for="${name}">${label}${req}</label><input${shape} id="${name}" name="${name}"${data}${required}>` : `<label><input type="checkbox" name="${name}"${data}${required}> ${label}${req}</label>`}<noscript>${conditional}</noscript></div>`;
  }).join('\n');
  const css = `button{background:${accent}}.logo{display:block;max-height:64px;max-width:240px;margin-bottom:8px}.page{position:relative;margin:12px 0;box-shadow:0 1px 4px #0003}.page img{display:block;width:100%}[hidden]{display:none!important}.mark{position:absolute;box-sizing:border-box;border:2px solid ${accent};background:${accent}22;color:#123;font-size:11px;padding:0 3px;overflow:hidden}.danger{background:none;color:#b3261e;border:1px solid #b3261e}.decline{margin-top:14px}.decline summary{cursor:pointer;color:#5e6875}.note{color:#5e6875;font-size:14px}#pad-area{display:none}#pad{display:block;width:100%;height:120px;border:1px solid #c9ced6;border-radius:6px;background:#fff;touch-action:none}#clear{background:none;color:#0b6e78;margin-top:4px;padding:2px 0}`;
  return shell(p.envelope, css, `
${p.branding?.logo ? `<img class="logo" alt="${escapeHtml(p.branding.company ?? 'Logo')}" src="data:image/${p.branding.logo.startsWith('/9j/') ? 'jpeg' : 'png'};base64,${p.branding.logo.replace(/[^A-Za-z0-9+/=]/g, '')}">` : ''}
<p class="note">${escapeHtml(p.branding?.company ?? '')}</p>
<h1>${escapeHtml(p.envelope)}</h1>
<p>${escapeHtml(p.signer.name)}, please review and sign this document.</p>
${p.message ? `<p>${escapeHtml(p.message)}</p>` : ''}
${p.error ? `<p class="err" role="alert">${escapeHtml(p.error)}</p>` : ''}
<div class="pages">${pages}</div>
<form method="post">
${inputs}
<label for="typedName">Your full name</label><input type="text" id="typedName" name="typedName" value="${escapeHtml(p.signer.name)}" required autocomplete="name">
<div id="pad-area"><label for="pad">Or draw your signature</label><canvas id="pad" width="600" height="120" tabindex="0" aria-label="Signature drawing area. Your typed name is used if you leave it empty."></canvas><button type="button" id="clear">Clear</button><input type="hidden" name="signatureImage" id="signatureImage"></div>
<label><input type="checkbox" name="consent" required> ${escapeHtml(p.consent)}</label>
<button type="submit" name="action" value="sign">Sign</button>
<details class="decline"><summary>Decline to sign</summary><label for="reason">Your reason, for the sender (optional)</label><input type="text" id="reason" name="reason"><button type="submit" name="action" value="decline" class="danger" formnovalidate>Decline</button></details>
</form>
<script src="/sign-assets/pad.js"></script>`);
}

/** What a signer sees last, when the agreement also asks for a payment. Works with scripts off. */
export function paymentPage(envelope: string, amount: string, token: string): string {
  return shell(`Payment for ${envelope}`, '.pay{display:inline-block;margin-top:8px;padding:10px 16px;background:#0b6e78;color:#fff;border-radius:6px;text-decoration:none}', `
<h1>Signed. One more step</h1>
<p>This agreement asks for a payment of <strong>${escapeHtml(amount)}</strong>. You pay on the payment service's own page, and your card details do not come here.</p>
<p><a class="pay" href="/pay/${encodeURIComponent(token)}">Pay ${escapeHtml(amount)}</a></p>`);
}

export function accessCodePage(envelope: string, error?: string, hint?: string): string {
  return shell(envelope, '', `
<h1>${escapeHtml(envelope)}</h1>
<p>${escapeHtml(hint ?? 'The sender protected this document with an access code. They should have given it to you separately.')}</p>
${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post"><label for="accessCode">Access code</label><input type="password" id="accessCode" name="accessCode" required autocomplete="off"><button type="submit" name="action" value="unlock">Continue</button></form>`);
}

/** Before the document: a button to the service that checks who the signer is. It goes through this server, which starts the check. */
export function identityPage(envelope: string, token: string, why: string, provider?: string): string {
  return shell(envelope, '', `
<h1>${escapeHtml(envelope)}</h1>
<p>${escapeHtml(why)}.</p>
<p>${escapeHtml(provider ?? 'The service')} will ask you to show an identity document or to answer some questions. What you show it stays with it. Afterwards you come back here to read and sign.</p>
<p><a class="button" href="/sign/${encodeURIComponent(token)}/identity">Confirm who I am</a></p>`);
}

export const messagePage = (title: string, text: string): string => shell(title, '', `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);

export const PAD_SCRIPT = `(() => {
  const area = document.getElementById('pad-area');
  const pad = document.getElementById('pad');
  const out = document.getElementById('signatureImage');
  if (!area || !pad || !out) return;
  area.style.display = 'block';
  const g = pad.getContext('2d');
  g.lineWidth = 2.5;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = '#102040';
  let drawing = false;
  let marked = false;
  const at = (e) => {
    const r = pad.getBoundingClientRect();
    return [(e.clientX - r.left) * (pad.width / r.width), (e.clientY - r.top) * (pad.height / r.height)];
  };
  pad.addEventListener('pointerdown', (e) => {
    drawing = true;
    pad.setPointerCapture(e.pointerId);
    g.beginPath();
    g.moveTo(...at(e));
  });
  pad.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    g.lineTo(...at(e));
    g.stroke();
    marked = true;
  });
  const finish = () => {
    drawing = false;
    if (marked) out.value = pad.toDataURL('image/png').split(',')[1];
  };
  pad.addEventListener('pointerup', finish);
  pad.addEventListener('pointercancel', finish);
  document.getElementById('clear').addEventListener('click', () => {
    g.clearRect(0, 0, pad.width, pad.height);
    marked = false;
    out.value = '';
  });
})();

// Fields that show depending on what another field holds. The server works this out again at signing, so this is only a courtesy.
(() => {
  const conditional = [...document.querySelectorAll('[data-when]')];
  if (!conditional.length) return;
  const held = (name) => {
    const input = document.querySelector('[data-name="' + CSS.escape(name) + '"]');
    if (!input) return '';
    return input.type === 'checkbox' ? (input.checked ? 'on' : '') : input.value.trim();
  };
  const number = (s) => Number(String(s).replace(/[,\\s]/g, ''));
  const met = (w) => {
    const v = held(w.field);
    const e = w.value === undefined ? '' : String(w.value);
    let yes;
    if (w.operator === 'filled') yes = v !== '';
    else if (w.operator === 'empty') yes = v === '';
    else if (w.operator === 'not') yes = v.toLowerCase() !== e.toLowerCase();
    else if (w.operator === 'more') yes = v !== '' && number(v) > number(e);
    else if (w.operator === 'less') yes = v !== '' && number(v) < number(e);
    else yes = v.toLowerCase() === e.toLowerCase();
    return w.action === 'show' ? yes : !yes;
  };
  const refresh = () => {
    for (const el of conditional) {
      const on = met(JSON.parse(el.dataset.when));
      el.hidden = !on;
      for (const input of el.querySelectorAll('input')) {
        input.disabled = !on;
        if (input.dataset.required) input.required = on;
      }
    }
  };
  document.addEventListener('input', refresh);
  document.addEventListener('change', refresh);
  refresh();
})();
`;
