// A fake yt-dlp for the rows: the test's own runtime (Bun or Node) runs a small ESM script, which logs its argv and
// answers `-J` with the canned JSON of a config file and a download with a small file. No network, no real yt-dlp.
// Moved from MOSS's web plugin with the code; the script is `.mjs` so Node runs it as a module too.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeConfig {
  /** `-J` prints this. */
  info?: unknown;
  /** `-J` exits with this and says `infoStderr`. */
  infoExit?: number;
  infoStderr?: string;
  /** `-J` prints nothing, exits 0 and says this (a video the filter left out). */
  infoSilentStderr?: string;
  /** The download exits with this and says `dlStderr`. */
  dlExit?: number;
  dlStderr?: string;
  fileBytes?: number;
  ext?: string;
  /** Every run waits this long first (a hang to cancel). */
  hangMs?: number;
  /** The download writes bytes onto the partial file this many at a time, waiting `stepMs` after each. */
  stepBytes?: number;
  stepMs?: number;
  /** The download stops writing at this many bytes and waits for as long as `hold` is true (read from the config again
   *  each moment, so a test lets it go with `set`). */
  partBytes?: number;
  hold?: boolean;
  /** The site refuses for want of the person's sign-in unless the run carries a `--cookies` jar holding this value:
   *  at the `-J` run (`info`), at the download (`download`), or when it writes a captions file (`captions`). `stderr`:
   *  what it says instead of asking for a sign-in (a 429). */
  needsCookie?: { at: "info" | "download" | "captions"; value: string; stderr?: string };
  /** What a run that writes one captions file finds, by the language's name; a name not here has none. */
  captions?: Record<string, string>;
  /** A `-J` run that asks for comments (`--write-comments`) exits 1 and says this. */
  commentsStderr?: string;
}

const SCRIPT = `
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cfgPath = process.env.FAKE_YTDLP_CFG, logPath = process.env.FAKE_YTDLP_LOG;
const args = process.argv.slice(2);
const live = () => JSON.parse(readFileSync(cfgPath, "utf8"));
const cfg = live();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jarAt = args.indexOf("--cookies") >= 0 ? args[args.indexOf("--cookies") + 1] : null;
// Whether the jar held the wanted value: only a yes or no is logged, never what the jar says.
const signedIn = cfg.needsCookie !== undefined && jarAt !== null && existsSync(jarAt) && readFileSync(jarAt, "utf8").includes(cfg.needsCookie.value);
appendFileSync(logPath, JSON.stringify({ args, deno: process.env.DENO_DIR ?? null, xdg: process.env.XDG_CACHE_HOME ?? null, signedIn }) + "\\n");
const refuse = () => { process.stderr.write(cfg.needsCookie.stderr ?? "ERROR: [youtube] abc123: Sign in to confirm you're not a bot\\n"); process.exit(1); };
if (cfg.hangMs) await sleep(cfg.hangMs);
if (args.includes("-J")) {
  if (cfg.needsCookie?.at === "info" && !signedIn) refuse();
  if (cfg.commentsStderr && args.includes("--write-comments")) { process.stderr.write(cfg.commentsStderr); process.exit(1); }
  if (cfg.infoExit) { process.stderr.write(cfg.infoStderr ?? "ERROR: failed\\n"); process.exit(cfg.infoExit); }
  if (cfg.infoSilentStderr) { process.stderr.write(cfg.infoSilentStderr); process.exit(0); }
  process.stdout.write(JSON.stringify(cfg.info) + "\\n");
  process.exit(0);
}
if (args.includes("--sub-langs")) {
  if (cfg.needsCookie?.at === "captions" && !signedIn) refuse();
  const lang = args[args.indexOf("--sub-langs") + 1], body = cfg.captions?.[lang];
  if (body !== undefined) writeFileSync(join(args[args.indexOf("-P") + 1], args[args.indexOf("-o") + 1].replace("%(ext)s", lang + ".vtt")), body);
  process.exit(0);
}
if (cfg.needsCookie?.at === "download" && !signedIn) refuse();
if (cfg.dlExit) { process.stderr.write(cfg.dlStderr ?? "ERROR: failed\\n"); process.exit(cfg.dlExit); }
const dir = args[args.indexOf("-P") + 1];
const tpl = args[args.indexOf("-o") + 1];
const name = tpl.replace("%(title).60B", "Some_title").replace("%(id).24B", "abc123").replace("%(ext)s", cfg.ext ?? "mp4");
const final = join(dir, name), part = final + ".part";
const total = cfg.fileBytes ?? 2000;
// What a real run does: with --continue a partial file is carried on; without it, it starts again.
let have = args.includes("--continue") && existsSync(part) ? statSync(part).size : 0;
if (have === 0) writeFileSync(part, "");
appendFileSync(logPath, JSON.stringify({ resumedFrom: have }) + "\\n");
if (args.includes("--progress-template")) process.stdout.write("MOSSPROG\\t" + final + "\\t" + part + "\\n");
while (have < total) {
  const now = live();
  if (now.partBytes !== undefined && have >= now.partBytes && now.hold === true) { await sleep(20); continue; }
  let target = Math.min(total, have + (now.stepBytes ?? total));
  if (now.partBytes !== undefined && have < now.partBytes) target = Math.min(target, now.partBytes);
  appendFileSync(part, Buffer.alloc(target - have, 7));
  have = target;
  if (now.stepMs) await sleep(now.stepMs);
}
renameSync(part, final);
process.stdout.write(final + "\\n");
`;

type Run = { args: string[]; deno: string | null; xdg: string | null; signedIn: boolean };

export interface Fake {
  /** The script `programs().ytDlp` names; it is run through the test's interpreter (never a shebang or a .cmd). */
  exe: string;
  /** The environment the script reads its config and log from. */
  env: Record<string, string>;
  set(cfg: FakeConfig): void;
  /** Every run's argv, in order, and what the helper cache variables were. */
  runs(): Run[];
  /** The runs that wrote a captions file. */
  captionRuns(): Run[];
  /** The runs that downloaded (not the `-J` ones, nor a captions file's), and how many bytes of a partial file each carried on from. */
  downloads(): Run[];
  resumes(): number[];
}

export function makeFake(dir: string, cfg: FakeConfig): Fake {
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, "fake-ytdlp.mjs");
  const cfgPath = join(dir, "fake-ytdlp.json");
  const logPath = join(dir, "fake-ytdlp.log");
  writeFileSync(exe, SCRIPT);
  writeFileSync(cfgPath, JSON.stringify(cfg));
  writeFileSync(logPath, "");
  const entries = (): (Partial<Run> & { resumedFrom?: number })[] =>
    readFileSync(logPath, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  return {
    exe,
    env: { FAKE_YTDLP_CFG: cfgPath, FAKE_YTDLP_LOG: logPath },
    set: (c) => writeFileSync(cfgPath, JSON.stringify(c)),
    runs: () => entries().filter((e): e is Run => e.args !== undefined),
    captionRuns: () => entries().filter((e): e is Run => e.args !== undefined && e.args.includes("--sub-langs")),
    downloads: () => entries().filter((e): e is Run => e.args !== undefined && !e.args.includes("-J") && !e.args.includes("--sub-langs")),
    resumes: () => entries().filter((e) => e.resumedFrom !== undefined).map((e) => e.resumedFrom as number),
  };
}
