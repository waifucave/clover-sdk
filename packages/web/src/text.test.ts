// The encoding a fetched page is read in.
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import assert from "node:assert/strict";
import { decodeFetchedText, isBinaryText } from "./text.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

describe("isBinaryText", () => {
  test("a NUL near the start is binary; a UTF-16 page and a NUL far into a long text are not", () => {
    assert.equal(isBinaryText(decodeFetchedText(Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0]), "text/plain", false)), true);
    assert.equal(isBinaryText(decodeFetchedText(Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]), "text/plain", false)), false);
    assert.equal(isBinaryText(`${"x".repeat(10_000)}\0`), false);
  });
});

describe("decodeFetchedText", () => {
  test("a page whose <meta> says utf-16 is read as UTF-8", () => {
    for (const label of ["utf-16", "UTF-16LE", "utf-16be"]) {
      const page = `<html><head><meta charset="${label}"></head><body>caf\u00e9 \u3053</body></html>`;
      assert.equal(decodeFetchedText(utf8(page), "text/html", true), page);
    }
  });

  test("a UTF-8 body under a single-byte label is read as UTF-8", () => {
    const text = "d\u00e9j\u00e0 vu, \u4f60\u597d";
    assert.equal(decodeFetchedText(utf8(text), "text/plain; charset=ISO-8859-1", false), text);
    assert.equal(decodeFetchedText(utf8(text), "text/plain; charset=windows-1251", false), text);
    const page = `<meta charset="iso-8859-1"><p>${text}</p>`;
    assert.equal(decodeFetchedText(utf8(page), "text/html", true), page);
  });

  test("a UTF-8 body cut inside its last character is still read as UTF-8 under a single-byte label", () => {
    assert.equal(decodeFetchedText(utf8("d\u00e9j\u00e0").subarray(0, 5), "text/plain; charset=ISO-8859-1", false), "d\u00e9j\ufffd");
  });

  test("an ISO-8859-1 page with accented letters is read as ISO-8859-1", () => {
    const page = "<p>Le caf\u00e9 d\u00e9j\u00e0 ferm\u00e9, \u00e0 No\u00ebl</p>";
    assert.equal(decodeFetchedText(latin1(page), "text/html; charset=ISO-8859-1", true), page);
    assert.equal(decodeFetchedText(latin1("caf\u00e9"), "text/plain; charset=ISO-8859-1", false), "caf\u00e9");
  });

  test("an unknown label in the header leaves the page's own <meta> to say; with none, UTF-8", () => {
    const head = '<meta charset="Shift_JIS"><p>';
    const page = Uint8Array.from([...utf8(head), 0x82, 0xb1, 0x82, 0xf1]);
    assert.equal(decodeFetchedText(page, "text/html; charset=no-such-label", true), `${head}\u3053\u3093`);
    assert.equal(decodeFetchedText(utf8("caf\u00e9"), "text/html; charset=no-such-label", true), "caf\u00e9");
  });
});
