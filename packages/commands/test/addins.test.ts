// The parts of the Office add-in and the browser extension that do not need Office or a browser.
// The extension also runs in a real browser, through tools/extension-smoke.mjs.
import { describe, expect, it } from 'vitest';
// @ts-expect-error These two are plain JavaScript, as they ship.
import { createPdfInFolio, documentForFolio, nameFromUrl, readDocument } from '../../../apps/office-addin/lib.js';
// @ts-expect-error
import { fileNameFor, normalizeServer, canCapture, isPdfUrl, upload } from '../../../apps/browser-extension/lib.js';

const OK = 'succeeded';

/** As much of Office.js as the add-in touches, written from Microsoft's documentation. */
function office(opts: { pdf?: Uint8Array; docx?: Uint8Array; sliceSize?: number; failSlice?: number } = {}) {
  const closed: string[] = [];
  return {
    closed,
    AsyncResultStatus: { Succeeded: OK, Failed: 'failed' },
    FileType: { Pdf: 'pdf', Compressed: 'compressed', Text: 'text' },
    HostType: { Word: 'Word', Excel: 'Excel', PowerPoint: 'PowerPoint' },
    context: {
      document: {
        getFileAsync(type: string, o: { sliceSize: number }, cb: (r: unknown) => void) {
          const data = type === 'pdf' ? opts.pdf : opts.docx;
          if (!data) return cb({ status: 'failed', error: { message: `${type} is not supported here` } });
          const size = opts.sliceSize ?? o.sliceSize;
          const count = Math.ceil(data.length / size);
          cb({
            status: OK,
            value: {
              sliceCount: count,
              getSliceAsync(i: number, done: (r: unknown) => void) {
                if (opts.failSlice === i) return done({ status: 'failed', error: { message: 'Slice lost' } });
                done({ status: OK, value: { index: i, data: Array.from(data.subarray(i * size, (i + 1) * size)) } });
              },
              closeAsync(done: () => void) {
                closed.push(type);
                done();
              },
            },
          });
        },
      },
    },
  };
}

describe('Office add-in', () => {
  it('puts a document back together from its slices, and closes it', async () => {
    const data = Uint8Array.from({ length: 1000 }, (_, i) => i & 255);
    const o = office({ pdf: data, sliceSize: 64 });
    const got = (await readDocument(o, 'pdf')) as Uint8Array;
    expect(got.length).toBe(1000);
    expect([...got]).toEqual([...data]);
    expect(o.closed).toEqual(['pdf']);
  });

  it('closes the file when a slice fails, and says so', async () => {
    const o = office({ pdf: new Uint8Array(1000), sliceSize: 64, failSlice: 3 });
    await expect(readDocument(o, 'pdf')).rejects.toThrow('Slice lost');
    expect(o.closed).toEqual(['pdf']);
  });

  it('asks for a PDF first, and falls back on the document itself', async () => {
    expect((await documentForFolio(office({ pdf: Uint8Array.of(1), docx: Uint8Array.of(2) }))).kind).toBe('pdf');
    const fallback = await documentForFolio(office({ docx: Uint8Array.of(2) }));
    expect(fallback.kind).toBe('office');
    expect([...fallback.bytes]).toEqual([2]);
  });

  it('takes a name from the document', () => {
    expect(nameFromUrl('C:\\Users\\a\\Quarterly report.docx', 'Document')).toBe('Quarterly report');
    expect(nameFromUrl('https://x.sharepoint.com/sites/a/Plan%20B.pptx', 'Presentation')).toBe('Plan B');
    expect(nameFromUrl('', 'Workbook')).toBe('Workbook');
    expect(nameFromUrl(undefined, 'Workbook')).toBe('Workbook');
  });

  it('saves what Office made, and converts on the server only what it could not', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ url, init });
      if (url.endsWith('/v1/ops/create.fromFile')) return new Response(JSON.stringify({ pdfBase64: btoa('%PDF-converted') }));
      return new Response(JSON.stringify({ id: 'd1' }), { status: 201 });
    };
    const fromOffice = await createPdfInFolio(office({ pdf: new TextEncoder().encode('%PDF-word') }), fetchFn, 'https://f', 'tok', 'Report', 'Word');
    expect(fromOffice).toMatchObject({ id: 'd1', madeBy: 'Office' });
    expect(calls.map((c) => c.url)).toEqual(['https://f/v1/documents']);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const form = calls[0].init.body as FormData;
    expect(form.get('name')).toBe('Report.pdf');
    expect(await (form.get('file') as File).text()).toBe('%PDF-word');

    calls.length = 0;
    const fromServer = await createPdfInFolio(office({ docx: Uint8Array.of(80, 75) }), fetchFn, 'https://f', 'tok', 'Sheet', 'Excel');
    expect(fromServer.madeBy).toBe('Folio');
    expect(calls.map((c) => c.url)).toEqual(['https://f/v1/ops/create.fromFile', 'https://f/v1/documents']);
    expect(JSON.parse(calls[0].init.body as string).params.fileName).toBe('Sheet.xlsx');
  });
});

describe('Browser extension', () => {
  it('makes file names from page titles', () => {
    expect(fileNameFor('A: report / final?', 'https://x')).toBe('A report final.pdf');
    expect(fileNameFor('', 'https://example.com/a')).toBe('example.com.pdf');
    expect(fileNameFor('   ', 'not a url')).toBe('page.pdf');
    expect(fileNameFor('x'.repeat(400), 'https://x').length).toBeLessThanOrEqual(124);
    expect(fileNameFor('trailing dots...', 'https://x')).toBe('trailing dots.pdf');
  });

  it('holds servers to https, apart from this computer', () => {
    expect(normalizeServer('folio.example.com')).toBe('https://folio.example.com');
    expect(normalizeServer('https://folio.example.com/some/path')).toBe('https://folio.example.com');
    expect(normalizeServer('http://localhost:8099')).toBe('http://localhost:8099');
    expect(() => normalizeServer('http://folio.example.com')).toThrow(/https/);
    expect(() => normalizeServer('://')).toThrow(/address/);
  });

  it('knows what it can reach', () => {
    expect(canCapture('https://a.test/')).toBe(true);
    expect(canCapture('chrome://settings')).toBe(false);
    expect(canCapture(undefined)).toBe(false);
    expect(isPdfUrl('https://a.test/x.PDF?y=1')).toBe(true);
    expect(isPdfUrl('https://a.test/x.pdf.html')).toBe(false);
  });

  it('says what to do when a sign-in has run out', async () => {
    const f = async (): Promise<Response> => new Response('{}', { status: 401 });
    await expect(upload(f, { server: 'https://a', token: 't' }, 'x.pdf', new Uint8Array(1))).rejects.toThrow(/Sign in again/);
    await expect(upload(f, { server: '', token: '' }, 'x.pdf', new Uint8Array(1))).rejects.toThrow(/Choose a server/);
  });
});
