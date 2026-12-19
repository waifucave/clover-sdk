// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/util/download.ts; the fetch is the
// caller's (the plugin API's, which keeps the core's floors), never a global one.
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { anySignal } from '../../contract.ts';

/** Overall media-transfer deadline. */
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export interface FetchToFileResult { ok: boolean; status: number }

/** The plugin API's fetch, as the engine uses it: `download: true` is the form the core lets read a large body. */
export type DownloadFetch = (url: string, init?: RequestInit, opts?: { download?: boolean }) => Promise<Response>;

/**
 * Streams an HTTP(S) body to a local file under a bounded overall deadline (connect, headers and body).
 *
 * Non-2xx responses return { ok:false, status } without touching the file, so callers can classify 401/403/404
 * themselves. Network errors and timeouts throw (every caller removes the partial file in its catch).
 */
export async function fetchToFile(
  fetchFn: DownloadFetch, url: string, out: string,
  opts: { timeoutMs?: number; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<FetchToFileResult> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS);
  const signal = opts.signal ? anySignal([opts.signal, timeout]) : timeout;
  const res = await fetchFn(url, { ...(opts.headers === undefined ? {} : { headers: opts.headers }), signal }, { download: true });
  if (!res.ok || !res.body) {
    void res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status };
  }
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(out), { signal });
  return { ok: true, status: res.status };
}
