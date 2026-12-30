// What the runtime has written and its host has not taken yet, and how long the exit waits for it.
//
// `process.exit` throws away what is still queued for stdout, and a pipe takes only what its reader has made room
// for: a long result, or a host that reads slowly, would lose its last frames. So each write is counted until it is
// out (its callback; an empty write's fires at once and says nothing about the ones before it), and the exit waits
// for the last.
//
// THE BOUND is on SILENCE, never on the whole wait: the clock starts again with every piece the reader takes, so an
// answer that is still being read, however slowly, is never cut. A write is handed over in pieces of at most
// `PIECE_BYTES` for that reason -- a single write of megabytes reports back only once, at its end. Ten minutes
// without one piece taken means that nobody reads any more though the pipe is still open (a host that kept the
// process and forgot its stream); a consumer that is busy with one message for minutes is still well inside it. A
// host that died, or closed its end, does not wait for the bound: both end the wait at once.

/** The least a Linux pipe holds, so one piece is taken at a time. */
const PIECE_BYTES = 64 * 1024;
export const UNREAD_OUTPUT_WAIT_MS = 10 * 60_000;

/** The part of `process.stdout` this needs. */
export interface OutputStream {
  write(chunk: Uint8Array | string, done: () => void): unknown;
  once(event: "error", listener: () => void): unknown;
}

export class CountedOutput {
  private unwritten = 0;
  private onTaken: (() => void) | undefined;

  constructor(private readonly stream: OutputStream) {}

  write(chunk: string): void {
    if (chunk.length * 3 <= PIECE_BYTES) return this.writePiece(chunk); // UTF-8 needs three bytes a unit at most
    const bytes = Buffer.from(chunk, "utf8");
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) this.writePiece(bytes.subarray(at, at + PIECE_BYTES));
  }

  private writePiece(piece: Uint8Array | string): void {
    this.unwritten += 1;
    this.stream.write(piece, () => {
      this.unwritten -= 1;
      this.onTaken?.();
    });
  }

  /** Settles when all is out, the reader has closed its end, `stop` is aborted, or nothing was taken for `silenceMs`. */
  async taken(stop: AbortSignal, silenceMs = UNREAD_OUTPUT_WAIT_MS): Promise<void> {
    if (this.unwritten === 0 || stop.aborted) return;
    await new Promise<void>((resolve) => {
      let timer = setTimeout(resolve, silenceMs);
      const end = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.onTaken = () => {
        if (this.unwritten === 0) return end();
        clearTimeout(timer);
        timer = setTimeout(resolve, silenceMs);
      };
      stop.addEventListener("abort", end, { once: true });
      this.stream.once("error", end);
    });
  }
}
