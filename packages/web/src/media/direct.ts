// A direct media link (a video or audio file at an address) as a download job: fetched through the host's fetch
// (`download: true`) as back-to-back Range requests into the job's own `.part` file. Each request stays under the host's
// 2 GiB and nine minutes (`DOWNLOAD_MAX_BYTES`, `DOWNLOAD_REQUEST_MAX_MS` unless the host says otherwise), so the file as
// a whole has no such limit; the fetch rule itself is unchanged. A server that ignores Range (answers 200 to a range) sends the whole file in
// one request, which is taken as it comes when it is under 2 GiB and refused, naming its size, when it is over.
// The same job as a yt-dlp one: one per address, attached by a second call, continued after a restart of this host half
// (the next request starts at the partial file's size), removed by its recorded paths.
import { open, rename, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { anySignal, DOWNLOAD_MAX_BYTES, DOWNLOAD_REQUEST_MAX_MS, mediaWords, type MediaWords } from "./contract.ts";
import { DISK_CHECK_EVERY_BYTES, extFor, fmtBytes, MIN_FREE_BYTES, nameBase, type CoreFetch, type MediaKind } from "./media.ts";
import { quietFor } from "./extract/resolve/ytdlp.ts";
import type { Job } from "./jobs.ts";

export type DirectOutcome =
  | { kind: "saved"; file: string; bytes: number }
  /** `keep`: it ended with a partial file worth carrying on from. */
  | { kind: "stopped"; text: string; keep?: true };

export interface DirectDeps {
  fetch: CoreFetch;
  freeBytes: (dir: string) => Promise<number>;
  /** The person's own limit in bytes; `undefined` is none. */
  videoLimit: number | undefined;
  /** What the address answered with: its kind and type. */
  type: string;
  mediaKind: MediaKind;
  /** The size the first, plain request said (Content-Length), when it did. */
  knownSize: number | undefined;
  /** The bytes asked for in one Range request. */
  rangeBytes: number;
  /** One request is stopped by this package at this, under the host's own nine minutes (its bytes are kept); by default
   *  `DOWNLOAD_REQUEST_MAX_MS` less 30 seconds. */
  requestMs?: number;
  /** The most one request may read, when the server answers no range: by default `DOWNLOAD_MAX_BYTES` (2 GiB). */
  maxRequestBytes?: number;
  /** The host's name and where its video limit is set, in the answers. */
  words?: Partial<MediaWords>;
}

/** `bytes a-b/total` → total. */
function totalOf(contentRange: string | null): number | undefined {
  const m = /\/(\d+)\s*$/.exec(contentRange ?? "");
  return m === null ? undefined : Number(m[1]);
}

export async function directFetch(job: Job, url: string, d: DirectDeps): Promise<DirectOutcome> {
  const limitPlace = mediaWords(d.words).limitPlace;
  const maxRequestBytes = d.maxRequestBytes ?? DOWNLOAD_MAX_BYTES;
  // One request's time: a positive number, no longer than a timer holds; anything else is the default.
  const requestMs = typeof d.requestMs === "number" && d.requestMs > 0 ? Math.min(d.requestMs, 2 ** 31 - 1) : DOWNLOAD_REQUEST_MAX_MS - 30_000;
  const final = join(job.dir, `${nameBase(url)}.${extFor(d.type, url)}`);
  const part = `${final}.part`;
  job.record(final);
  let have = (await stat(part).catch(() => undefined))?.size ?? 0;
  let total = d.knownSize;
  job.total = total;
  // What was last checked against the disk: only that it has room, or the file's size too, once that is known.
  let checked: "nothing" | "room" | "size" = "nothing";
  const unfit = async (): Promise<DirectOutcome | undefined> => {
    if (checked === "size" || (checked === "room" && total === undefined)) return undefined;
    checked = total === undefined ? "room" : "size";
    if (total === undefined) return (await d.freeBytes(job.dir)) < MIN_FREE_BYTES ? { kind: "stopped", keep: true, text: `the disk has under ${fmtBytes(MIN_FREE_BYTES)} free, so it wasn't downloaded` } : undefined;
    if (d.videoLimit !== undefined && total > d.videoLimit) return { kind: "stopped", text: `it is ${fmtBytes(total)}, over the ${fmtBytes(d.videoLimit)} limit set in ${limitPlace}, so it wasn't saved` };
    const need = Math.max(0, total - have);
    const free = await d.freeBytes(job.dir);
    if (need > free) return { kind: "stopped", text: `it needs ${fmtBytes(need)}; ${fmtBytes(free)} free on the disk, so it wasn't downloaded` };
    if (need > 0 && free - need < MIN_FREE_BYTES) return { kind: "stopped", keep: true, text: `it needs ${fmtBytes(need)}, and ${fmtBytes(MIN_FREE_BYTES)} to stay free; ${fmtBytes(free)} free on the disk, so it wasn't downloaded` };
    return undefined;
  };
  const said = (): string => (total === undefined ? fmtBytes(have) : `${fmtBytes(Math.min(have, total))} of ${fmtBytes(total)}`);
  const stalled = (): DirectOutcome => ({ kind: "stopped", keep: true, text: `no new data came for ${quietFor(job.stalledMs ?? 0)}, so the download was ended at ${said()}` });

  // Before a byte is fetched: the disk is looked at, against the size when the first plain request gave one.
  const early = await unfit();
  if (early !== undefined) return early;

  let nextLook = have + DISK_CHECK_EVERY_BYTES;
  for (let n = 0; n < 1_000_000; n++) {
    if (total !== undefined && have >= total) break;
    const requested = have + d.rangeBytes - 1;
    let res: Response;
    const signal = anySignal([job.ac.signal, AbortSignal.timeout(requestMs)]);
    try {
      res = await d.fetch(url, { method: "GET", redirect: "follow", signal, headers: { accept: "*/*", range: `bytes=${have}-${requested}` } }, { download: true });
    } catch (err) {
      if (job.ac.signal.aborted) return job.stalledMs !== undefined ? stalled() : (() => { throw err; })();
      throw err;
    }
    if (res.status === 416) {
      void res.body?.cancel().catch(() => {});
      if (have > 0) break; // asked for a range past the end: it is whole
      return { kind: "stopped", text: "the server answered 416 to the first request" };
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { kind: "stopped", text: `the server answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}` };
    }
    let whole = false;
    if (res.status === 206) {
      // The bytes are appended at what we have, so the range the server answered must start there.
      const start = /bytes\s+(\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
      if (start === undefined || Number(start) !== have) {
        void res.body?.cancel().catch(() => {});
        return { kind: "stopped", keep: true, text: `the server answered a different part of the file than the one asked for (it began at ${start === undefined ? "an unstated place" : fmtBytes(Number(start))}, not at ${fmtBytes(have)}), so nothing more was added` };
      }
      total = totalOf(res.headers.get("content-range")) ?? total;
    } else {
      // A server that ignores Range sends the whole file from its first byte.
      whole = true;
      const length = Number(res.headers.get("content-length"));
      if (Number.isFinite(length) && length > 0) {
        if (length > maxRequestBytes) {
          void res.body?.cancel().catch(() => {});
          return { kind: "stopped", text: `the server sends the whole of its ${fmtBytes(length)} file in one go (it doesn't answer a range), and one request is read to ${fmtBytes(maxRequestBytes)} at most` };
        }
        total = length;
      }
      if (have > 0) {
        await truncate(part, 0).catch(() => {});
        have = 0;
        checked = "nothing";
      }
    }
    job.total = total;
    const refused = await unfit();
    if (refused !== undefined) {
      void res.body?.cancel().catch(() => {});
      return refused;
    }
    // Stream the body onto the partial file. A request cut by this package's own time (or the host's) keeps its bytes.
    const fh = await open(part, whole ? "w" : "a");
    let got = 0;
    let clean = false; // the body ended by itself, not by an error
    try {
      const reader = res.body?.getReader();
      if (reader !== undefined) {
        const ended = new Promise<never>((_, reject) => {
          const stop = () => reject(signal.reason ?? new Error("stopped"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
        ended.catch(() => {});
        try {
          for (;;) {
            const { done, value } = await Promise.race([reader.read(), ended]);
            if (done) { clean = true; break; }
            await fh.write(value);
            got += value.byteLength;
            have += value.byteLength;
            // No size given up front: the person's limit is held as the bytes come.
            if (d.videoLimit !== undefined && have > d.videoLimit) return { kind: "stopped", text: `it went past the ${fmtBytes(d.videoLimit)} limit set in ${limitPlace}, so it wasn't saved` };
            // The disk again, as the file grows (a look that fails says nothing).
            if (have >= nextLook) {
              nextLook = have + DISK_CHECK_EVERY_BYTES;
              const free = await d.freeBytes(job.dir).catch(() => Infinity);
              if (free < MIN_FREE_BYTES) return { kind: "stopped", ...(whole ? {} : { keep: true as const }), text: `the disk has under ${fmtBytes(MIN_FREE_BYTES)} free, so the download was stopped at ${said()}` };
            }
            // More than the server said the file holds: it is not that file, and it is not read on.
            if (total !== undefined && have > total) return { kind: "stopped", text: `it came to ${fmtBytes(have)}, not the ${fmtBytes(total)} the server said` };
          }
        } catch (err) {
          if (job.ac.signal.aborted) { if (job.stalledMs !== undefined) return stalled(); throw err; }
          if ((err as NodeJS.ErrnoException)?.code === "ENOSPC") return { kind: "stopped", keep: true, text: `the disk filled up at ${said()}, so the download stopped` };
          if (got === 0) throw err;
          // A request that ends early (its time ran out, the connection broke) keeps what came, and the next request
          // carries on from it, when the server answers ranges; a server that doesn't can't be carried on.
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
    } finally {
      await fh.close().catch(() => {});
    }
    if (whole) {
      if (!clean) return { kind: "stopped", text: `the connection ended at ${said()}, and this server doesn't answer a range, so the file can't be carried on` };
      break;
    }
    if (got === 0) {
      if (total === undefined) break;
      return { kind: "stopped", keep: true, text: `the server stopped sending at ${said()}` };
    }
    // No total known: a body that ended by itself with less than was asked for is the end; one that was cut asks again.
    if (total === undefined && clean && got < d.rangeBytes) break;
  }
  if (total !== undefined && have !== total) return { kind: "stopped", text: `it came to ${fmtBytes(have)}, not the ${fmtBytes(total)} the server said` };
  await rename(part, final);
  return { kind: "saved", file: final, bytes: have };
}
