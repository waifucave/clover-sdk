// A fetched page's bytes as text, in the encoding the page is written in.
//
// The order is the one browsers use: a byte-order mark, then the `charset` of the Content-Type header, then (HTML
// only) a `<meta>` in the first kilobyte, then UTF-8. A label no decoder knows is read as UTF-8. Decoding never throws:
// a byte that is not valid in the chosen encoding becomes U+FFFD, as before.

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

export function decodeFetchedText(body: Uint8Array, contentType: string, html: boolean): string {
  const label = bomEncoding(body) ?? headerCharset(contentType) ?? (html ? metaCharset(body) : undefined) ?? "utf-8";
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label, { fatal: false });
  } catch {
    decoder = new TextDecoder("utf-8", { fatal: false });
  }
  return decoder.decode(body);
}
