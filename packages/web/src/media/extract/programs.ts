// The ONE seam to the helper programs the video tools run (yt-dlp, its JavaScript runtime, ffmpeg). The release stages
// them ONCE for MOSS's whole tree (yt-dlp too: a build carries all four, a source checkout none), at the tree's top (`plugins/moss/bin/<helper>/`, each helper in a folder of its own),
// where this plugin runs them inside its fence and MOSS's sign-in child runs yt-dlp outside its sandbox (`staged:` in
// its manifest; the engine checks every file of the helper's folder against the staged digests at each start). The host
// builds the paths itself, there is no run-time path field; `programs()` answers them only when every one exists,
// otherwise `undefined`, and WebFetch says plainly that the video tools aren't installed in this build yet. A test can
// hand it paths instead.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface Programs {
  /** The yt-dlp executable. */
  ytDlp: string;
  /** The JavaScript runtime yt-dlp needs for YouTube's player code (`--js-runtimes deno:<path>`). Only deno. */
  jsRuntime: { kind: 'deno'; path: string };
  /** The folder holding `ffmpeg` and `ffprobe` (`--ffmpeg-location`). */
  ffmpegDir: string;
}

/** Where the staging puts each helper under the tree's top folder (`root`), each in a folder of its own, for one platform:
 *  - yt-dlp on macOS: `bin/yt-dlp/yt-dlp_macos` (the single-file build, as the release saves it);
 *  - yt-dlp elsewhere: `bin/yt-dlp/yt-dlp` (`.exe` on Windows), the one file each platform's release is saved as;
 *  - deno: `bin/deno/deno` (`.exe` on Windows);
 *  - ffmpeg: the folder `bin/ffmpeg`, holding `ffmpeg` and `ffprobe` (`.exe` on Windows). */
export function helperPaths(root: string, platform: NodeJS.Platform): Programs & { files: string[] } {
  const exe = platform === 'win32' ? '.exe' : '';
  const ytDlp = join(root, ...ytDlpStaged(platform).split('/'));
  const deno = join(root, 'bin', 'deno', `deno${exe}`);
  const ffmpegDir = join(root, 'bin', 'ffmpeg');
  return {
    ytDlp, jsRuntime: { kind: 'deno', path: deno }, ffmpegDir,
    files: [ytDlp, deno, join(ffmpegDir, `ffmpeg${exe}`), join(ffmpegDir, `ffprobe${exe}`)],
  };
}

/** yt-dlp's path from the tree's top folder, as the sign-in child's manifest names it (`staged:<this>`). */
export function ytDlpStaged(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'bin/yt-dlp/yt-dlp_macos' : `bin/yt-dlp/yt-dlp${platform === 'win32' ? '.exe' : ''}`;
}

/** The staged helpers under `root`, or `undefined` unless every one of them exists. */
export function stagedPrograms(root: string, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): Programs | undefined {
  const { files, ...p } = helperPaths(root, platform);
  return files.every((f) => exists(f)) ? p : undefined;
}

/** The top folder of the web plugin's tree (`plugins/moss`: `src/extract` is two levels down in the plugin, which is
 *  two levels down in the tree, `plugins/web`). */
const TREE_ROOT = resolve(import.meta.dir, '..', '..', '..', '..');

let testPrograms: Programs | undefined;

/** The helpers, or `undefined` when this build doesn't carry them. */
export function programs(): Programs | undefined {
  return testPrograms ?? stagedPrograms(TREE_ROOT);
}

/** Test seam: the paths `programs()` answers with (`undefined` goes back to the staged ones). */
export function setProgramsForTest(p: Programs | undefined): void {
  testPrograms = p;
}
