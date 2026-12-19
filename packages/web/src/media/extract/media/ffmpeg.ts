// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/media/ffmpeg.ts: only `probe` is
// kept (its re-encoding, trimming and frame helpers served the dropped analysis half). yt-dlp does its own merging,
// with the ffmpeg in `programs().ffmpegDir`, and copies streams; nothing here re-encodes.
import { join } from 'node:path';
import { run } from '../util/run.ts';

/** The `ffprobe` inside the helper folder `programs()` names. */
export function ffprobePath(ffmpegDir: string): string {
  return join(ffmpegDir, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
}

export interface Probed { duration: number; width: number; height: number; fps: number }

export async function probe(ffprobe: string, file: string, signal?: AbortSignal): Promise<Probed> {
  const { stdout, code } = await run(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=duration:stream=width,height,r_frame_rate',
    '-of', 'json', file,
  ], { ...(signal === undefined ? {} : { signal }), timeoutMs: 60_000 });
  if (code !== 0) throw new Error(`ffprobe failed for ${file}`);
  const j = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ width?: number; height?: number; r_frame_rate?: string }>;
  };
  const s = j.streams?.[0] ?? {};
  const [num, den] = (s.r_frame_rate ?? '0/1').split('/').map(Number);
  return {
    duration: Number(j.format?.duration ?? 0),
    width: s.width ?? 0,
    height: s.height ?? 0,
    fps: den ? (num ?? 0) / den : 0,
  };
}
