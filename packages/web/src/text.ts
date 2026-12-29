// A fetched page's bytes as text, in the encoding the page is written in.
//
// The order is the one browsers use: a byte-order mark, then the `charset` of the Content-Type header, then (HTML
// only) a `<meta>` in the first kilobyte, then UTF-8. A label no decoder knows is passed over for the next one. A
// single-byte label (ISO-8859-1 and the like, often only a server's default) gives way to UTF-8 when the bytes are valid
// UTF-8 with accented letters or other scripts in them: text in a single-byte encoding practically never is. Decoding
// never throws: a byte that is not valid in the chosen encoding becomes U+FFFD, as before.

const META_SCAN_BYTES = 1024;

function bomEncoding(body: Uint8Array): string | undefined {
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return "utf-8";
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) return "utf-16le";
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) return "utf-16be";
  return undefined;
}

function headerCharset(contentType: string): string | undefined {
  return /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1];
}

/** `<meta charset="x">` or `<meta http-equiv="Content-Type" content="...; charset=x">` near the top of the page. */
function metaCharset(body: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(body.subarray(0, META_SCAN_BYTES));
  return /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9_:.-]+)/i.exec(head)?.[1];
}

/** A decoder for `label`, or undefined for a label no decoder knows. */
function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (label === undefined) return undefined;
  try {
    return new TextDecoder(label, { fatal: false });
  } catch {
    return undefined;
  }
}

/** The `<meta>` label's decoder. The label was found by reading the bytes as ASCII, so the page is not UTF-16, whatever it says: UTF-8. */
function metaDecoder(body: Uint8Array): TextDecoder | undefined {
  const decoder = decoderFor(metaCharset(body));
  return decoder?.encoding.startsWith("utf-16") ? decoderFor("utf-8") : decoder;
}

const SINGLE_BYTE = /^(?:ibm866|iso-8859-|koi8-|macintosh|windows-|x-mac-)/;

/** Valid UTF-8 with a character of more than one byte in it. A character cut at the very end (a body cut at its size limit) is let pass. */
function isMultiByteUtf8(body: Uint8Array): boolean {
  if (!body.some((byte) => byte >= 0x80)) return false;
  try {
    return /[^\x00-\x7f]/.test(new TextDecoder("utf-8", { fatal: true }).decode(body, { stream: true }));
  } catch {
    return false;
  }
}

/**
 * Whether a body sent as text is not text: a NUL character near its start, which no text holds and nearly every image,
 * archive or program does. `text` is the decoded body, so a UTF-16 page (whose bytes are half zeros) is text.
 */
export function isBinaryText(text: string): boolean {
  return text.slice(0, 8_000).includes("\0");
}

export function decodeFetchedText(body: Uint8Array, contentType: string, html: boolean): string {
  const marked = decoderFor(bomEncoding(body));
  if (marked !== undefined) return marked.decode(body);
  const named = decoderFor(headerCharset(contentType)) ?? (html ? metaDecoder(body) : undefined);
  if (named === undefined || (SINGLE_BYTE.test(named.encoding) && isMultiByteUtf8(body))) return new TextDecoder("utf-8", { fatal: false }).decode(body);
  return named.decode(body);
}
