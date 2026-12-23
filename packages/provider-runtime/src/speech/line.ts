// The connection a live provider is spoken to over, for `openTranscription` and `openConversation` alike: the host's socket door when the call runs inside
// `runWithProviderSocket` (`keyedSocketDoor`: `apiKey` is then the placeholder it puts the key in place of, in a header), else the platform's WebSocket with the
// key in its headers, which only Bun's can.
import { requireBunRuntime } from "../bun-required.ts";
import { providerSocketDoor } from "../socket-transport.ts";

export type Frame = string | Uint8Array;

export interface LineEnd {
  /** What the handshake was refused with, where that is known: the platform's socket doesn't say. */
  status?: number;
  /** The close code of a connection that was open. */
  code?: number;
  /** The host closed it because it was open as long as its sockets may be. */
  time?: true;
}

export interface Line {
  send(f: Frame): void;
  close(): void;
  on: { open(): void; frame(f: Frame): void; end(why: LineEnd): void };
}

export function openLine(call: string, url: string, headers: Record<string, string>, bytes: boolean): Line {
  const on = { open: () => {}, frame: (_: Frame) => {}, end: (_: LineEnd) => {} };
  const door = providerSocketDoor();
  if (door !== undefined) {
    const s = door.open(url, headers, bytes ? { bytes: true } : undefined);
    s.onopen = () => on.open();
    s.onmessage = (e) => on.frame(e.data);
    s.onbytes = (b) => on.frame(b);
    s.onerror = (e) => on.end(e?.status !== undefined ? { status: e.status } : {});
    s.onclose = (e) => on.end(e?.code !== undefined ? { code: e.code, ...(e.time === true ? { time: true as const } : {}) } : {});
    return { on, send: (f) => { if (typeof f === "string") s.send(f); else s.sendBytes!(f); }, close: () => s.close(1000) };
  }
  requireBunRuntime(call, "WebSocket with headers", "the key goes in the handshake, which another runtime's WebSocket can't set; run it inside runWithProviderSocket with a door of your own");
  const s = new (WebSocket as unknown as new (url: string, o: { headers: Record<string, string> }) => WebSocket)(url, { headers });
  s.binaryType = "arraybuffer";
  s.onopen = () => on.open();
  s.onmessage = (e) => on.frame(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
  // Its close comes too, and says more.
  s.onerror = () => {};
  s.onclose = (e) => on.end({ code: e.code });
  return { on, send: (f) => s.send(f as string), close: () => s.close(1000) };
}

/** 16-bit samples at another rate, continued across pieces. */
export function resampler(from: number, to: number): (b: Uint8Array) => Uint8Array {
  if (from === to) return (b) => b;
  const step = from / to;
  let last = 0, at = 1; // `at`: where the next sample lies, counted from `last` (0) on
  return (b) => {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), n = b.byteLength >> 1;
    const sample = (i: number): number => (i <= 0 ? last : v.getInt16((i - 1) * 2, true));
    const out: number[] = [];
    for (; at <= n; at += step) { const i = Math.floor(at), x = sample(i); out.push(i >= n ? x : x + (sample(i + 1) - x) * (at - i)); }
    at -= n;
    if (n > 0) last = sample(n);
    const o = new Uint8Array(out.length * 2), w = new DataView(o.buffer);
    out.forEach((s, i) => w.setInt16(i * 2, Math.round(s), true));
    return o;
  };
}
