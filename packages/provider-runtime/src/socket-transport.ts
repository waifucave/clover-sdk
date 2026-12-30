// THE SOCKET DOOR: the WebSocket twin of `http.ts`'s transport hook. A call that runs inside
// `runWithProviderTransport` sends every HTTP request through the transport (a model plugin's keyed fetch), and a
// path that cannot go through it -- the Responses API's WebSocket mode -- used to be skipped. A call that ALSO runs
// inside `runWithProviderSocket` has a door for that path: the plugin's keyed socket (`adapter-interface/keyed-
// bridge.ts`), which adds the key on the handshake the way the keyed fetch adds it to a request.
//
// The door hands out a WebSocket-like object (`onopen`, `onerror`, `onclose`, `onmessage`, `send`, `close`), so the
// mode's socket code runs the same over the platform's `WebSocket` and over the door. Every failure of the door
// (a refused handshake, a host the plugin did not declare, a send over the limit) shows as an error before `open`
// or a failed `send`, which the mode reads as "run this turn over HTTP".
//
// `http.ts` is frozen; this is a store of its own.
import { AsyncLocalStorage } from "node:async_hooks";

/** The part of the platform's `WebSocket` the Responses WebSocket mode uses. */
export interface ProviderWebSocketLike {
  binaryType: string;
  onopen: ((event?: unknown) => void) | null;
  /** `status`: the HTTP status a refused handshake was answered with, when the door knows it. `code`: why the door didn't open (`KeyedFetchErrorCode`). */
  onerror: ((event?: { type?: string; status?: number; code?: string }) => void) | null;
  /** `time`: the host closed it because it was open as long as a socket may be; nothing is wrong, and another can be opened. */
  onclose: ((event?: { code: number; reason: string; time?: true }) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  /** A binary message, on a socket opened with `bytes`. */
  onbytes?: ((bytes: Uint8Array) => void) | null;
  /** Throws when the socket is closed or the text is over its limit (nothing is sent then). */
  send(text: string): void;
  /** As `send`, for a binary message. */
  sendBytes?(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
  unref?(): void;
}

export interface ProviderSocketDoor {
  /**
   * Opens a socket to `url` with the request's `headers` (the call's credential placeholder in them, as for HTTP). `bytes`: it must carry binary messages
   * too; where the host's can't, it fails before `open`.
   */
  open(url: string, headers: Record<string, string>, options?: { bytes?: boolean }): ProviderWebSocketLike;
  /**
   * What identifies a socket opened with `headers`, for reuse across calls: the headers without the one carrying
   * this call's credential placeholder (a fresh value per call), with the `auth` entry it stands for instead.
   */
  identity(headers: Record<string, string>): Record<string, string>;
}

const doors = new AsyncLocalStorage<ProviderSocketDoor>();

/** Runs `fn` with `door` as the socket door of every WebSocket it opens, however deep in its async calls. */
export function runWithProviderSocket<T>(door: ProviderSocketDoor, fn: () => T): T {
  return doors.run(door, fn);
}

/** The door in force, or `undefined` (outside any, a socket is the platform's `WebSocket`). */
export function providerSocketDoor(): ProviderSocketDoor | undefined {
  return doors.getStore();
}
