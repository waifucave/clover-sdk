// The part of MessagePack that Fish Audio's live messages use: maps with text keys, texts, whole and floating numbers, true, false, nothing, lists and bytes.

export type Packed = string | number | boolean | null | Uint8Array | readonly Packed[] | { readonly [key: string]: Packed };

export function pack(value: Packed): Uint8Array {
  const out: number[] = [];
  const bytes: { at: number; data: Uint8Array }[] = [];
  let long = 0;
  const size = (n: number, kinds: readonly [number, number][]): void => {
    // kinds: [the first byte, how many bytes say the length]
    for (const [kind, width] of kinds) if (n < 2 ** (8 * width)) { out.push(kind); for (let i = width - 1; i >= 0; i--) out.push(Math.floor(n / 2 ** (8 * i)) & 0xff); return; }
    throw new RangeError("too long for a message");
  };
  const put = (v: Packed): void => {
    if (v === null) out.push(0xc0);
    else if (typeof v === "boolean") out.push(v ? 0xc3 : 0xc2);
    else if (typeof v === "number") {
      if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) { const f = new DataView(new ArrayBuffer(8)); f.setFloat64(0, v); out.push(0xcb, ...new Uint8Array(f.buffer)); }
      else if (v < 128) out.push(v);
      else size(v, [[0xcc, 1], [0xcd, 2], [0xce, 4]]);
    } else if (typeof v === "string") {
      const t = new TextEncoder().encode(v);
      if (t.length < 32) out.push(0xa0 | t.length); else size(t.length, [[0xd9, 1], [0xda, 2], [0xdb, 4]]);
      for (const b of t) out.push(b);
    } else if (v instanceof Uint8Array) {
      size(v.length, [[0xc4, 1], [0xc5, 2], [0xc6, 4]]);
      bytes.push({ at: out.length, data: v });
      long += v.length;
    } else if (Array.isArray(v)) {
      if (v.length < 16) out.push(0x90 | v.length); else size(v.length, [[0xdc, 2], [0xdd, 4]]);
      for (const x of v as readonly Packed[]) put(x);
    } else {
      const e = Object.entries(v as Record<string, Packed>);
      if (e.length < 16) out.push(0x80 | e.length); else size(e.length, [[0xde, 2], [0xdf, 4]]);
      for (const [k, x] of e) { put(k); put(x); }
    }
  };
  put(value);
  const all = new Uint8Array(out.length + long);
  let from = 0, to = 0;
  for (const b of bytes) { const head = out.slice(from, b.at); all.set(head, to); to += head.length; all.set(b.data, to); to += b.data.length; from = b.at; }
  all.set(out.slice(from), to);
  return all;
}

export function unpack(data: Uint8Array): Packed {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  const number = (width: number): number => { let n = 0; for (let i = 0; i < width; i++) n = n * 256 + v.getUint8(at++); return n; };
  const part = (n: number): Uint8Array => { if (at + n > data.length) throw new RangeError("a message cut short"); const p = data.subarray(at, at + n); at += n; return p; };
  const read = (depth: number): Packed => {
    if (depth > 16) throw new RangeError("a message nested too deep");
    const text = (n: number): string => new TextDecoder().decode(part(n));
    const list = (n: number): Packed[] => { const l: Packed[] = []; for (let i = 0; i < n; i++) l.push(read(depth + 1)); return l; };
    const map = (n: number): Packed => { const m: Record<string, Packed> = Object.create(null) as Record<string, Packed>; for (let i = 0; i < n; i++) { const k = String(read(depth + 1)); m[k] = read(depth + 1); } return m; };
    const b = v.getUint8(at++);
    if (b < 0x80) return b;
    if (b < 0x90) return map(b & 15);
    if (b < 0xa0) return list(b & 15);
    if (b < 0xc0) return text(b & 31);
    if (b >= 0xe0) return b - 256;
    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: case 0xc5: case 0xc6: return part(number(2 ** (b - 0xc4)));
      case 0xca: { const n = v.getFloat32(at); at += 4; return n; }
      case 0xcb: { const n = v.getFloat64(at); at += 8; return n; }
      case 0xcc: case 0xcd: case 0xce: case 0xcf: return number(2 ** (b - 0xcc));
      case 0xd0: { const n = v.getInt8(at); at += 1; return n; }
      case 0xd1: { const n = v.getInt16(at); at += 2; return n; }
      case 0xd2: { const n = v.getInt32(at); at += 4; return n; }
      case 0xd3: { const n = Number(v.getBigInt64(at)); at += 8; return n; }
      case 0xd9: case 0xda: case 0xdb: return text(number(2 ** (b - 0xd9)));
      case 0xdc: return list(number(2));
      case 0xdd: return list(number(4));
      case 0xde: return map(number(2));
      case 0xdf: return map(number(4));
      default: throw new RangeError("a message in a form this doesn't read");
    }
  };
  return read(0);
}
