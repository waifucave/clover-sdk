// The room a save leaves on the temp folder's disk (`MIN_FREE_BYTES`), looked at while a program or a stream this package
// does not count the bytes of is writing: yt-dlp's download, ffmpeg's copy of a sound track, a WeChat video. What counts
// its own bytes (`Sink`, `directFetch`) looks every `DISK_CHECK_EVERY_BYTES` instead.
import { anySignal } from "./contract.ts";
import { MIN_FREE_BYTES } from "./media.ts";

/** How often the disk is looked at. What is written between two looks can go past the limit. */
const DISK_LOOK_MS = 1_000;

export interface DiskWatch {
  /** The caller's signal, also raised when the disk is low. */
  readonly signal: AbortSignal;
  /** True once a look found the disk low. */
  low(): boolean;
  /** Ends the looking; always called. */
  end(): void;
}

/** Looks at `room` (the bytes free, less any the save is known to need still) until `end`. A look that fails says nothing. */
export function watchDisk(room: () => Promise<number>, signal: AbortSignal): DiskWatch {
  const ac = new AbortController();
  let looking = false;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void room().then((free) => { if (free < MIN_FREE_BYTES) ac.abort(); }).catch(() => {}).finally(() => { looking = false; });
  }, DISK_LOOK_MS);
  timer.unref?.();
  return { signal: anySignal([signal, ac.signal]), low: () => ac.signal.aborted, end: () => clearInterval(timer) };
}
