// The ONE seam to the helper programs the video tools run (yt-dlp, its JavaScript runtime, ffmpeg with ffprobe). This
// package never carries, downloads or looks for them: the host passes their paths (`VideoOptions.programs`), and with
// none the answer is that the video tools aren't installed. Each is a separate program started by command line with an
// argument list (never a shell); none is linked into this package.

export interface Programs {
  /** The yt-dlp executable. */
  ytDlp: string;
  /** The JavaScript runtime yt-dlp needs for YouTube's player code (`--js-runtimes deno:<path>`). Only deno. */
  jsRuntime: { kind: 'deno'; path: string };
  /** The folder holding `ffmpeg` and `ffprobe` (`--ffmpeg-location`). */
  ffmpegDir: string;
}

/** The default `programs()`: none. */
export const noPrograms = (): Programs | undefined => undefined;
