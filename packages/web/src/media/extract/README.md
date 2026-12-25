# Video resolve and download (the media entry's video half)

The resolve-and-download engine of [`yanlingLabs/video-extract-mcp`](https://github.com/yanlingLabs/video-extract-mcp)
(MIT, copyright yanlingLabs 2026; the licence is `LICENSE` in this folder and in the package's `NOTICE`, and each ported
file carries a header line), brought in behind `WebFetch`. A host that WebFetches a video page gets the video saved, at
the best quality the site has unless it asks for less. It came here from MOSS's web plugin, which was its first host.

## What is here

| Path | What |
|---|---|
| `resolve/ytdlp.ts` | the yt-dlp run: arguments (`--continue`, a progress line per file written), the size check between its two runs, the error classifier (ported) |
| `resolve/borrow.ts` | the one retry with the person's cookies after a refusal, for a video, its page and its captions (adapted) |
| `resolve/tool.ts` | yt-dlp for the runs that save no video |
| `resolve/wechat.ts` | WeChat Channels resolution (ported, clean-room, see below) |
| `resolve/index.ts` | the known video hosts, the WeChat hosts, what on a page counts as a video hint |
| `util/{partials,range,run,download}.ts` | ported helpers (`run` kills only the child it started; `download` takes the host's fetch) |
| `media/ffmpeg.ts` | `probe` only |
| `programs.ts` | the ONE seam to the helper programs: the `Programs` type; the host answers `programs()` |
| `seam.ts` | the sign-in seam: what WebFetch asks the host after a site refused without the person's sign-in; with no seam, "not available yet" |

Dropped: analysis, transcript, vision, the MCP server, status, the CLI, and speech recognition. The captions are
read by `../captions.ts`, which took over that project's order of languages, its second try and its check that an answer is
a captions file; `--write-subs` in the download itself was not (a captions file that fails would end the download).

## Download jobs (`../jobs.ts`, `../direct.ts`)

A video can take longer than a tool call may, so a download is a **job**, one per address and normalized options (the
picture options are left out of the key for audio only). The first WebFetch starts yt-dlp in the background (a direct
video or audio link is fetched in back-to-back Range requests, each under the host's 2 GiB and nine minutes, so the whole
file has no size limit) and waits up to about eight minutes. Done in time, the file is handed back as usual. Not done, the
answer opens with "Download started: 1.2 GB of 3.4 GB (35%), 4.2 MB/s, about 9 minutes left" (a second call that attaches
says "Still downloading: ..."), and says to call WebFetch again with the same URL and options to keep waiting: it never
restarts or lowers the quality. The program is not tied to the call: a cancelled call leaves it running.

* **Where files live.** In a folder of the job's own under the host's temp folder (`job-<hash of the key>`), never a path
  taken from a call. A restart of the host process finds the folder and continues the partial file (yt-dlp's
  `--continue`; the next Range request starts at the `.part`'s size). A host that clears its temp folder at start loses
  the partial, and the next call's answer says "Download started".
* **Clean-up.** After the hand-back, and after an hour with no call for the key, exactly the paths the job recorded are
  unlinked (every path yt-dlp reports writing, the final path, each with its `.part`, `.ytdl` and merge-temp siblings built
  from the recorded path; the recorded list is also kept in a small file inside the job's own folder, `.moss-job.json`, so
  a restarted host knows it), each after an `lstat` and never through a link; then the folder is removed. If something
  unrecorded is left, the removal fails, the folder stays, and a log line says so. Never a glob, a pattern, a recursive
  removal.
* **Stall.** No new byte in the job's folder for ten minutes ends the job, with yt-dlp's own last words in the answer. A job
  that ends without a file but holds a partial (a stall, a full disk, a refusal that comes back later) keeps it until the
  idle hour, and the next call for the key continues it; one that ends with nothing worth continuing is cleaned at once.
* **Keyed on the address the caller passed**, not on where a page redirects to, so "call again with the same URL" attaches
  even when a redirect lands on a different signed address each time.
* **Free space** is checked before a byte is fetched (yt-dlp's reported size of the chosen streams, a merge counted twice;
  a direct link's Content-Length or Content-Range total), against the job folder's disk, and refuses only what can't fit,
  naming both sizes. With no size reported the download starts, and a disk that fills says how far it got. Never a quiet
  lower quality.

## Clean room (a legal rule, not a style)

**WeChat Channels resolution was clean-room derived** from Tencent's own served frontend and authenticated probes. The
well-known reference implementation is MIT with a **Commons Clause**, which restricts commercial use. **Never consult it**
when extending this code, and do not open it. Say so in your PR if you touch `resolve/wechat.ts`.

## The helpers

This package carries no program and never downloads or looks for one. The host passes `programs: () => Programs |
undefined`, answering `{ ytDlp, jsRuntime: { kind: "deno", path }, ffmpegDir }` (the folder holding `ffmpeg` and
`ffprobe`) when it has them; left out, or answering `undefined`, the video half answers `{ kind: "unavailable" }` and a
host says plainly that the video tools aren't installed. Each helper is a separate program started by command line;
none is linked into this package. `THIRD-PARTY.md` at the package's root says what each is licensed under. (MOSS stages
yt-dlp, deno and ffmpeg in its installers and answers `programs()` with their paths; a source checkout of MOSS answers
none.)

yt-dlp runs only where the pure-TypeScript paths (a direct video, image, audio or HLS address; a page's own media tags)
can't help: a known video host, or a page that shows a video the page path did not find. Never on a plain article.

## The person's sign-in (the host's seam)

Reading the person's browser runs as the person, so it is never this package's: the host answers `VideoOptions.signIn`
(a `SignInSeam`). It is asked only after the site refused: it wants a sign-in, or it answered 403 or 429
(`resolve/borrow.ts`), for the video, its page or its captions:

1. Never before a refusal; once per call, whatever of the video was refused. `cookies(url)` answers that one site's cookies as a Netscape jar (or the
   words to say). This side writes them to `<temp>/signin-<random>/cookies.txt` (0700 folder, 0600 file) for the one
   retry and removes the folder when the run ends, whatever way it ends. The jar is never logged and never handed to the
   model.
2. A site still refusing with the cookies: `signIn(url, browser)` has the host open the site's sign-in page, and its
   words are the answer ("sign in there, then call WebFetch again"). A site that only holds back (403, 429) with them too
   gets no third try and no page: the answer says it was tried.
3. With no seam, the answer says the site needs the person's sign-in and that it can't be used (`notAvailableYet(app)`).
4. WeChat Channels' session stays "not available yet" unless the seam's `wechat` source answers one.

## Not supported yet

DASH (`.mpd`) manifests: a host says "DASH isn't supported yet" when yt-dlp can't take one. Cut ranges
(`--download-sections`) are ported as `util/range.ts` but no field exposes them, because cutting at keyframes re-encodes.
