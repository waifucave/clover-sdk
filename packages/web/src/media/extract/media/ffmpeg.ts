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

/** The `ffmpeg` inside the helper folder `programs()` names. */
export function ffmpegPath(ffmpegDir: string): string {
  return join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}

/** The file an audio codec is copied into, as yt-dlp's `-x --audio-format best` names it: AAC and ALAC in .m4a, Opus in
 *  .opus, Vorbis in .ogg, MP3 and FLAC as themselves; anything else in Matroska audio. */
export function audioExtFor(codec: string): string {
  const c = codec.trim().toLowerCase();
  return c === 'aac' || c === 'alac' ? 'm4a' : c === 'mp3' ? 'mp3' : c === 'opus' ? 'opus' : c === 'vorbis' ? 'ogg' : c === 'flac' ? 'flac' : 'mka';
}

export interface ToolRun {
  /** Runs a helper program as a script through this one (a test's fake). */
  interpreter?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/**
 * The first sound track of `file` copied out, as it is (stream copy, never a re-encode), into `outDir`. Answers the new
 * file and its codec, or why it could not: the file has no sound track, ffmpeg failed, or a program could not be started.
 */
export async function copyAudioOut(ffmpegDir: string, file: string, outDir: string, base: string, t: ToolRun = {}): Promise<{ ok: true; file: string; codec: string } | { ok: false; why: string }> {
  // A program that can't be started (it is not in the folder) answers nothing; a stop is still a stop.
  const exec = async (prog: string, args: string[]) => {
    const opts = { ...(t.env === undefined ? {} : { env: t.env }), ...(t.signal === undefined ? {} : { signal: t.signal }), timeoutMs: 5 * 60_000 };
    try {
      return await (t.interpreter === undefined ? run(prog, args, opts) : run(t.interpreter, [prog, ...args], opts));
    } catch (err) {
      if (t.signal?.aborted === true) throw err;
      return undefined;
    }
  };
  const probed = await exec(ffprobePath(ffmpegDir), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]);
  if (probed === undefined) return { ok: false, why: 'ffprobe could not be started' };
  if (probed.code !== 0) return { ok: false, why: 'ffprobe could not read the file' };
  const codec = probed.stdout.trim().split('\n')[0]?.trim() ?? '';
  if (codec === '') return { ok: false, why: 'the file has no sound track' };
  const out = join(outDir, `${base}.${audioExtFor(codec)}`);
  const r = await exec(ffmpegPath(ffmpegDir), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', file, '-map', '0:a:0', '-vn', '-c:a', 'copy', out]);
  if (r === undefined) return { ok: false, why: 'ffmpeg could not be started' };
  if (r.code !== 0) return { ok: false, why: `ffmpeg could not copy the sound track out${r.stderr.trim() === '' ? '' : `: ${r.stderr.trim().split('\n').pop()!.slice(0, 200)}`}` };
  return { ok: true, file: out, codec };
}
