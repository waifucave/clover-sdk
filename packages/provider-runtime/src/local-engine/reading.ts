// WHAT THE MODEL HAS READ, KEPT. The engine is let go when nobody has written for a while, and with it goes what it had read of each chat: a person who
// comes back would wait for all of it to be read again. So before it goes, what it holds of a chat is written to a file (llama-server's own saved
// slot), and the chat's next message brings it back.
//
// That file is made from what the person wrote. It is kept only for a host that names a folder for it (`LocalEngineOptions.reading`) and for a chat the host names;
// the folder is this account's alone (0700, files 0600); there are at most so many, of so many bytes, the longest unused going first; the host has
// one chat's removed (`forget`) or all of them (`forgetAll`). Files another engine, model or context wrote are removed unread.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { LocalEngineFiles } from "./files.ts";
import { LOCAL_ENGINE } from "./pins.ts";

export interface KeptReadingOptions {
  /** A folder of the host's, for these files alone. Everything in it is this module's to remove. */
  dir: string;
  /** The most files, and bytes of them all together. */
  maxFiles?: number;
  maxBytes?: number;
}

/** Where a running engine takes its orders: `http://127.0.0.1:<port>`, and the key it was started with. */
export interface EngineAddress { origin: string; apiKey: string }

/** A chat's name: the host's own, a file's name as it is. */
export const CHAT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,95}$/;

const FORMAT = 1;
const MAX_FILES = 12;
const MAX_BYTES = 1024 ** 3;
/** Room the disk keeps free: with less, nothing is written. */
const FREE_BYTES = 4 * 1024 ** 3;
const SAVE_MS = 30_000;

export class KeptReading {
  readonly #o: Required<KeptReadingOptions>;
  /** This engine's and model's own folder in it: its name says which wrote the files. */
  readonly folder: string;
  readonly #forgotten = new Set<string>();

  constructor(o: KeptReadingOptions, files: LocalEngineFiles) {
    this.#o = { maxFiles: MAX_FILES, maxBytes: MAX_BYTES, ...o };
    const m = files.model;
    const wrote = [FORMAT, LOCAL_ENGINE.tag, process.platform, process.arch, m.id, m.weights.sha256, m.weights.bytes, files.vision === undefined ? "" : m.vision?.sha256, m.contextTokens];
    this.folder = join(o.dir, createHash("sha256").update(JSON.stringify(wrote)).digest("hex").slice(0, 24));
  }

  /** The folder as an engine about to start needs it: there, this account's alone, with nothing in it that another engine or model wrote. */
  prepare(): void {
    mkdirSync(this.#o.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.#o.dir, 0o700);
    for (const name of readdirSync(this.#o.dir)) if (join(this.#o.dir, name) !== this.folder) rmSync(join(this.#o.dir, name), { recursive: true, force: true });
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(this.folder)) if (!name.endsWith(".kv")) rmSync(join(this.folder, name), { recursive: true, force: true });
  }

  #file(chat: string): string { return join(this.folder, `${chat}.kv`); }
  has(chat: string): boolean { return existsSync(this.#file(chat)); }

  /** Writes what the engine holds now to `chat`'s file, in place of an older one. False: it couldn't, and the older one is as it was. */
  async keep(at: EngineAddress, chat: string): Promise<boolean> {
    const name = `${chat}.new`;
    const written = join(this.folder, name);
    try {
      const disk = statfsSync(this.folder);
      if (disk.bavail * disk.bsize < FREE_BYTES) return false;
      if (!(await this.#ask(at, "save", name))) return false;
      if (this.#forgotten.has(chat)) return false;
      chmodSync(written, 0o600);
      renameSync(written, this.#file(chat));
      this.#prune(chat);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(written, { force: true });
    }
  }

  /** Brings `chat`'s file back into the engine: how many tokens it then holds. Undefined: there is none, or the engine wouldn't have it, and it is gone. */
  async bring(at: EngineAddress, chat: string): Promise<number | undefined> {
    const file = this.#file(chat);
    if (!existsSync(file)) return undefined;
    const back = await this.#ask(at, "restore", `${chat}.kv`).catch(() => undefined);
    if (!back) { rmSync(file, { force: true }); return undefined; }
    try { const now = new Date(); utimesSync(file, now, now); } catch { /* removed meanwhile */ }
    return back.n_restored ?? 0;
  }

  /** The chat is gone: so is its file, and one being written now never becomes one. */
  forget(chat: string): void {
    this.#forgotten.add(chat);
    rmSync(this.#file(chat), { force: true });
  }
  /** The chat is written in again. */
  remember(chat: string): void { this.#forgotten.delete(chat); }

  forgetAll(): void { rmSync(this.#o.dir, { recursive: true, force: true }); }

  async #ask(at: EngineAddress, action: "save" | "restore", filename: string): Promise<{ n_saved?: number; n_restored?: number } | undefined> {
    const r = await fetch(`${at.origin}/slots/0?action=${action}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${at.apiKey}` }, body: JSON.stringify({ filename }), signal: AbortSignal.timeout(SAVE_MS),
    });
    if (!r.ok) { await r.body?.cancel(); return undefined; }
    return (await r.json()) as { n_saved?: number; n_restored?: number };
  }

  /** The longest unused go until the rest fit; the one just written stays unless it alone is too much. */
  #prune(latest: string): void {
    const all = readdirSync(this.folder).filter((n) => n.endsWith(".kv")).map((name) => { const s = statSync(join(this.folder, name)); return { name, bytes: s.size, at: name === `${latest}.kv` ? Number.POSITIVE_INFINITY : s.mtimeMs }; });
    all.sort((a, b) => b.at - a.at);
    let bytes = 0;
    all.forEach((f, i) => { bytes += f.bytes; if (i >= this.#o.maxFiles || bytes > this.#o.maxBytes) rmSync(join(this.folder, f.name), { force: true }); });
  }
}
