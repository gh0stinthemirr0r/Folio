// What is on the system clipboard, in the richest form it is there in, for making a PDF of it. In the desktop app the main process reads
// it, and only when the person asks, since the page itself is never allowed to. In a browser the page asks, and the browser asks the
// person. Both give the clipboard in the same shape, the web's own, which Electron's clipboard follows too.

/** The web's clipboard, and Electron's, which follows it. */
export interface ClipboardLike {
  read(): Promise<ReadonlyArray<{ readonly types: readonly string[]; getType(type: string): Promise<unknown> }>>;
}

export type ClipboardContent = { kind: 'html' | 'rtf' | 'text'; text: string } | { kind: 'image'; png: Uint8Array } | null;

const MOST = 64 * 1048576;

/** The words a piece of a web page shows, roughly, to tell one with text from one that only holds a picture. */
export const shownText = (html: string): string =>
  html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/&nbsp;|&#160;/gi, ' ').trim();

/**
 * Formatted text as a web page holds it comes first, which is how Word, Excel and browsers put a selection there. Then rich text, as
 * WordPad and older programs give it, then a picture, then plain text. A picture copied from a page comes with a web page that holds
 * only that picture, and the picture is the better of the two.
 */
export async function clipboardContent(cb: ClipboardLike): Promise<ClipboardContent> {
  const items = await cb.read();
  const bytes = async (type: string): Promise<Uint8Array | null> => {
    for (const item of items) {
      if (!item.types.includes(type)) continue;
      const blob = await item.getType(type);
      if (blob instanceof Blob && blob.size < MOST) return new Uint8Array(await blob.arrayBuffer());
      if (typeof blob === 'string' && blob.length < MOST) return new TextEncoder().encode(blob);
    }
    return null;
  };
  const text = async (type: string): Promise<string> => {
    const b = await bytes(type);
    return b ? new TextDecoder().decode(b) : '';
  };
  const html = await text('text/html');
  if (html && shownText(html)) return { kind: 'html', text: html };
  const rtf = await text('text/rtf');
  if (rtf) return { kind: 'rtf', text: rtf };
  const imageType = items.flatMap((i) => i.types).find((t) => t === 'image/png') ?? items.flatMap((i) => i.types).find((t) => t.startsWith('image/'));
  if (imageType) {
    const png = await bytes(imageType);
    if (png?.length) return { kind: 'image', png };
  }
  const plain = await text('text/plain');
  return plain ? { kind: 'text', text: plain } : null;
}
