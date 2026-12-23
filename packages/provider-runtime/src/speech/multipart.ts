// A multipart body as bytes, with its content type. Encoded here and not by the platform's `FormData`: a request may go through a host's keyed fetch, which takes
// bytes and headers, and a `FormData` turned into bytes there has lost its boundary.

export type FormPart = readonly [name: string, value: string] | readonly [name: string, file: Uint8Array, filename: string, type: string];

export function multipart(parts: readonly FormPart[]): { body: Uint8Array; contentType: string } {
  // 144 random bits: it can't stand in the sound.
  const boundary = `clover-${[...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const text = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const p of parts) {
    const quoted = p[0].replace(/["\r\n]/g, "");
    if (typeof p[1] === "string") chunks.push(text.encode(`--${boundary}\r\ncontent-disposition: form-data; name="${quoted}"\r\n\r\n${p[1]}\r\n`));
    else chunks.push(text.encode(`--${boundary}\r\ncontent-disposition: form-data; name="${quoted}"; filename="${p[2]}"\r\ncontent-type: ${p[3]}\r\n\r\n`), p[1], text.encode("\r\n"));
  }
  chunks.push(text.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { body.set(c, at); at += c.length; }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
