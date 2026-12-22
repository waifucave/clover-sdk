// Staging the local model engine's files: the pinned engine and the host's model, downloaded for a BUILD (never by a session), each
// checked against its SHA-256 before anything reads it, laid out as `LocalEngineFiles` below expects:
//
//   <dir>/engine/llama-server[.exe]  and the backend libraries beside it
//   <dir>/engine/LICENSE…            the engine's licence texts, as its archive carries them
//   <dir>/model/<weights>.gguf       and the vision file, for a model that reads pictures
//   <dir>/model/LICENSE              the model's licence text
//   <dir>/local-model.json           which engine and model these are (the pin's ids), read back at run time
//
// The archive holds the maker's other programs as well (a chat program, converters, benchmarks): only the server and
// what it loads are kept.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LOCAL_ENGINE, type LocalEngineTarget, type LocalModelPin, type PinnedFile } from "./pins.ts";

/** Where a staged engine and model are, for `createLocalEngine`. */
export interface LocalEngineFiles {
  /** The `llama-server` executable. */
  server: string;
  model: LocalModelPin;
  weights: string;
  vision?: string;
}

const MANIFEST = "local-model.json";

/** This computer's target, or undefined on a system the engine isn't pinned for. */
export function localEngineTarget(platform: string = process.platform, arch: string = process.arch): LocalEngineTarget | undefined {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) return `linux-${arch}`;
  return undefined;
}

/** A staged folder's files, or undefined when it holds none (not staged, or a part is missing). Reads no weights. */
export function readLocalEngineFiles(dir: string): LocalEngineFiles | undefined {
  let model: LocalModelPin;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as { format?: unknown; model?: LocalModelPin };
    if (manifest.format !== 1 || manifest.model === undefined) return undefined;
    model = manifest.model;
  } catch {
    return undefined;
  }
  const exe = process.platform === "win32" ? `${LOCAL_ENGINE.executable}.exe` : LOCAL_ENGINE.executable;
  const server = join(dir, "engine", exe);
  const weights = join(dir, "model", model.weights.name);
  const vision = model.vision === undefined ? undefined : join(dir, "model", model.vision.name);
  for (const file of [server, weights, ...(vision === undefined ? [] : [vision])]) if (!existsSync(file)) return undefined;
  return { server, model, weights, ...(vision === undefined ? {} : { vision }) };
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Downloads one pinned file to `to` (kept when it is already there and right). A wrong hash or size leaves nothing. */
export async function fetchPinnedFile(file: PinnedFile, to: string, log: (line: string) => void = () => {}): Promise<void> {
  if (existsSync(to) && statSync(to).size === file.bytes && (await sha256Of(to)) === file.sha256) return;
  mkdirSync(dirname(to), { recursive: true });
  const part = `${to}.part`;
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      log(`fetching ${file.name} (${Math.round(file.bytes / 1_048_576)} MB)`);
      const response = await fetch(file.url, { redirect: "follow" });
      if (!response.ok || response.body === null) throw new Error(`${file.url} answered ${response.status}`);
      const hash = createHash("sha256");
      let bytes = 0;
      const tee = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          bytes += chunk.length;
          done(bytes > file.bytes ? new Error(`${file.name} is larger than its pin says`) : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body as never), tee, createWriteStream(part));
      const got = hash.digest("hex");
      if (bytes !== file.bytes || got !== file.sha256) throw new Error(`${file.name} is not the pinned file (${bytes} bytes, sha256 ${got})`);
      renameSync(part, to);
      return;
    } catch (err) {
      last = err;
      rmSync(part, { force: true });
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** What of the engine's archive is kept: the server, the libraries it loads, and the licence texts. */
export function keptEngineFile(name: string): boolean {
  if (name === LOCAL_ENGINE.executable || name === `${LOCAL_ENGINE.executable}.exe`) return true;
  if (/^LICENSE/i.test(name)) return true;
  // Each of the maker's other programs has its own library (`llama-bench-impl` and so on); the server loads its own alone.
  if (/^(lib)?llama-.*-impl\./.test(name) && !/^(lib)?llama-server-impl\./.test(name)) return false;
  return /\.(dll|dylib)$/i.test(name) || /\.so(\.\d+)*$/.test(name);
}

/** The archive's files (links included) by name, wherever its folder puts them. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/** Unpacks the engine's archive into `to`, keeping `keptEngineFile`'s files alone. The system's own `tar` reads both forms
 *  (Windows' is bsdtar, which reads a zip). */
export function unpackEngine(archive: string, to: string): string[] {
  const work = `${to}.unpack`;
  rmSync(work, { recursive: true, force: true });
  rmSync(to, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(to, { recursive: true });
  try {
    const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const run = archive.endsWith(".zip") && process.platform !== "win32"
      ? spawnSync("unzip", ["-q", archive, "-d", work], { encoding: "utf8" })
      : spawnSync(tar, ["-xf", archive, "-C", work], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`the engine's archive was not unpacked: ${(run.stderr ?? "").trim().slice(-300) || (run.error?.message ?? `exit ${run.status}`)}`);
    const kept: string[] = [];
    for (const path of filesUnder(work)) {
      const name = basename(path);
      if (!keptEngineFile(name)) continue;
      const out = join(to, name);
      if (existsSync(out)) throw new Error(`the engine's archive holds ${name} twice`);
      if (lstatSync(path).isSymbolicLink()) {
        const target = readlinkSync(path);
        if (target !== basename(target)) throw new Error(`the engine's archive links ${name} out of its folder`);
        symlinkSync(target, out);
      } else {
        copyFileSync(path, out);
        chmodSync(out, name.startsWith(LOCAL_ENGINE.executable) ? 0o755 : 0o644);
      }
      kept.push(name);
    }
    if (!kept.some((n) => n.startsWith(LOCAL_ENGINE.executable))) throw new Error(`the engine's archive holds no ${LOCAL_ENGINE.executable}`);
    return kept.sort();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Writes the manifest `readLocalEngineFiles` reads: the last step of a staging, so a half-staged folder reads as none. */
export function writeLocalEngineManifest(dir: string, model: LocalModelPin): void {
  writeFileSync(join(dir, MANIFEST), `${JSON.stringify({ format: 1, engine: { name: LOCAL_ENGINE.name, version: LOCAL_ENGINE.version, tag: LOCAL_ENGINE.tag }, model }, null, 2)}\n`);
}

export interface StageLocalEngineOptions {
  /** The folder to stage into. */
  dir: string;
  target: LocalEngineTarget;
  /** The model to stage beside the engine. */
  model: LocalModelPin;
  /** Where downloads are kept between builds; default beside `dir`. */
  cache?: string;
  /** `false`: the engine alone, with no model (a build that puts the weights in later). */
  weights?: boolean;
  log?(line: string): void;
}

/** Downloads, checks and lays out the pinned engine and the host's model. For a build script: it uses the network and a gigabyte or more. */
export async function stageLocalEngine(o: StageLocalEngineOptions): Promise<{ engineFiles: string[] }> {
  const { model } = o;
  const cache = o.cache ?? `${o.dir}.cache`;
  const archive = LOCAL_ENGINE.archives[o.target];
  await fetchPinnedFile(archive, join(cache, archive.name), o.log);
  rmSync(join(o.dir, MANIFEST), { force: true });
  mkdirSync(o.dir, { recursive: true });
  const engineFiles = unpackEngine(join(cache, archive.name), join(o.dir, "engine"));
  if (o.weights !== false) {
    mkdirSync(join(o.dir, "model"), { recursive: true });
    for (const file of [model.weights, ...(model.vision === undefined ? [] : [model.vision]), model.license.file]) {
      await fetchPinnedFile(file, join(cache, file.sha256.slice(0, 16), file.name), o.log);
      copyFileSync(join(cache, file.sha256.slice(0, 16), file.name), join(o.dir, "model", file.name));
    }
    writeLocalEngineManifest(o.dir, model);
  }
  return { engineFiles };
}
