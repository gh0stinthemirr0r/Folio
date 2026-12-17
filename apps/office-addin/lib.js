// What the add-in does, apart from Office and the page, so that it can be tested without either.
// Office itself makes the PDF, which is the point of an add-in: the layout is Word's or PowerPoint's own.

function concat(parts) {
  const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
  let p = 0;
  for (const x of parts) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

/** The open document, in the form asked for, as one array of bytes. Office hands it over in slices. */
export function readDocument(office, fileType) {
  return new Promise((resolve, reject) => {
    office.context.document.getFileAsync(fileType, { sliceSize: 4 * 1024 * 1024 }, (r) => {
      if (r.status !== office.AsyncResultStatus.Succeeded) {
        reject(new Error(r.error?.message ?? 'Office could not provide the document.'));
        return;
      }
      const file = r.value;
      const parts = [];
      const finish = (act) => file.closeAsync(() => act());
      const next = (i) => {
        file.getSliceAsync(i, (s) => {
          if (s.status !== office.AsyncResultStatus.Succeeded) {
            finish(() => reject(new Error(s.error?.message ?? 'Office could not provide part of the document.')));
            return;
          }
          parts.push(Uint8Array.from(s.value.data));
          if (i + 1 < file.sliceCount) next(i + 1);
          else finish(() => resolve(concat(parts)));
        });
      };
      if (file.sliceCount > 0) next(0);
      else finish(() => resolve(new Uint8Array(0)));
    });
  });
}

/**
 * Asks Office for a PDF. Not every Office application can give one, so the fallback is the document
 * itself, which the server converts. The result says which it was.
 */
export async function documentForFolio(office) {
  try {
    return { kind: 'pdf', bytes: await readDocument(office, office.FileType.Pdf) };
  } catch {
    return { kind: 'office', bytes: await readDocument(office, office.FileType.Compressed) };
  }
}

export const extensionFor = (host, office) => (host === office.HostType.Excel ? 'xlsx' : host === office.HostType.PowerPoint ? 'pptx' : 'docx');

/** A name for the file, from what Office knows. */
export function nameFromUrl(url, fallback) {
  const last = (url ?? '').split(/[\\/]/).pop();
  const name = last ? decodeURIComponent(last).replace(/\.[^.]+$/, '') : '';
  return name || fallback;
}

export async function signIn(fetchFn, base, email, password) {
  const res = await fetchFn(`${base}/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `The server answered ${res.status}`);
  return { token: body.token, email: body.user?.email ?? email };
}

export async function whoAmI(fetchFn, base, token) {
  const res = await fetchFn(`${base}/v1/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  return res.ok ? res.json() : null;
}

/** Turns the document itself into a PDF on the server, for when Office could not. */
export async function convertOnServer(fetchFn, base, token, fileName, bytes) {
  const res = await fetchFn(`${base}/v1/ops/create.fromFile`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { file: { base64: toBase64(bytes) }, fileName } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `The server answered ${res.status}`);
  if (!body.pdfBase64) throw new Error('The server did not return a PDF.');
  return fromBase64(body.pdfBase64);
}

export async function saveDocument(fetchFn, base, token, name, bytes) {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  const res = await fetchFn(`${base}/v1/documents`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `The server answered ${res.status}`);
  return body;
}

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The whole trip, from the open document to a document on the server. */
export async function createPdfInFolio(office, fetchFn, base, token, name, host) {
  const got = await documentForFolio(office);
  const pdf = got.kind === 'pdf' ? got.bytes : await convertOnServer(fetchFn, base, token, `${name}.${extensionFor(host, office)}`, got.bytes);
  const doc = await saveDocument(fetchFn, base, token, `${name}.pdf`, pdf);
  return { id: doc.id, madeBy: got.kind === 'pdf' ? 'Office' : 'Folio', size: pdf.length };
}
