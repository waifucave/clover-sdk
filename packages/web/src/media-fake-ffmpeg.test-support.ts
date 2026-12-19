// A fake ffprobe and ffmpeg for the rows that copy a sound track out of a one-file download: test scripts run by this
// test's own runtime (the host's `interpreter` seam), in a temp folder. No real program, nothing re-encoded.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const FFPROBE = `const c = process.env.FAKE_AUDIO_CODEC; process.stdout.write((c === undefined ? "aac" : c) + "\\n");`;
const FFMPEG = `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
if (process.env.FAKE_FFMPEG_FAIL) { process.stderr.write("fake ffmpeg failed\\n"); process.exit(1); }
fs.writeFileSync(args[args.length - 1], "AUDIO-ONLY-BYTES");`;

export interface FakeFfmpeg {
  /** The folder a host's `programs().ffmpegDir` names. */
  dir: string;
  env: NodeJS.ProcessEnv;
  /** The argument lists ffmpeg was run with. */
  runs(): string[][];
}

export function makeFakeFfmpeg(dir: string, o: { codec?: string; fail?: boolean } = {}): FakeFfmpeg {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe"), FFPROBE);
  writeFileSync(join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"), FFMPEG);
  const log = join(dir, "ffmpeg.log");
  return {
    dir,
    env: { ...process.env, FAKE_FFMPEG_LOG: log, ...(o.codec === undefined ? {} : { FAKE_AUDIO_CODEC: o.codec }), ...(o.fail === true ? { FAKE_FFMPEG_FAIL: "1" } : {}) },
    runs: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
  };
}
