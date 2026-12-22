// One local engine for every session on this computer, when no host owns one (a host that does hands its sessions the
// door's address instead, and none of this runs). The first session that needs the model opens a door and writes its
// address, readable by this person alone, into `stateDir`; the next ones, in this process or another, find it there and
// use it for as long as it answers. When its owner ends, so does the engine, and the next turn that needs it opens a new
// one.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openLocalEngineDoor, type LocalEngineDoor } from "./door.ts";
import { createLocalEngine, LocalEngineError, type LocalEngine, type LocalEngineOptions } from "./engine.ts";
import { readLocalEngineFiles } from "./files.ts";

export interface LocalEngineHost {
  /** The folder `stageLocalEngine` laid out. */
  dir: string;
  /** Where the shared address is kept; default a folder of this person's in the system's temporary folder. */
  stateDir?: string;
  idleMs?: number;
  /** Test seams. */
  engine?: Partial<Pick<LocalEngineOptions, "launch" | "memory" | "log">>;
}

const ADDRESS = "local-engine-door.json";
const LOCK = "local-engine-door.lock";
const LOCK_STALE_MS = 10_000;

let host: LocalEngineHost | undefined;
let own: { dir: string; engine: LocalEngine; door: LocalEngineDoor } | undefined;
let opening: Promise<string> | undefined;

/** Says where this process finds the local model's files. `undefined` takes it back. */
export function configureLocalEngine(next: LocalEngineHost | undefined): void {
  host = next;
}

export function localEngineHost(): LocalEngineHost | undefined {
  return host;
}

function stateDirOf(h: LocalEngineHost): string {
  return h.stateDir ?? join(tmpdir(), `clover-local-engine-${createHash("sha256").update(`${homedir()}\u0000${h.dir}`).digest("hex").slice(0, 16)}`);
}

async function answers(baseUrl: string, model: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return false;
    const list = (await response.json()) as { data?: Array<{ id?: unknown }> };
    return list.data?.[0]?.id === model;
  } catch {
    return false;
  }
}

function readAddress(dir: string): string | undefined {
  try {
    const read = JSON.parse(readFileSync(join(dir, ADDRESS), "utf8")) as { baseUrl?: unknown };
    return typeof read.baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+\//.test(read.baseUrl) ? read.baseUrl : undefined;
  } catch {
    return undefined;
  }
}

/** The address every session on this computer shares, opened by this one when there is none. */
export async function sharedLocalEngineUrl(): Promise<{ baseUrl: string; model: string }> {
  const h = host;
  const files = h === undefined ? undefined : readLocalEngineFiles(h.dir);
  if (h === undefined || files === undefined) throw new LocalEngineError("not-installed", "The local model isn't on this computer.");
  if (own !== undefined && own.dir === h.dir) return { baseUrl: own.door.baseUrl, model: files.model.id };
  opening ??= open(h).finally(() => { opening = undefined; });
  return { baseUrl: await opening, model: files.model.id };

  async function open(at: LocalEngineHost): Promise<string> {
    const dir = stateDirOf(at);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, LOCK);
    for (let tries = 0; ; tries++) {
      const there = readAddress(dir);
      if (there !== undefined && await answers(there, files!.model.id)) return there;
      let fd: number | undefined;
      try { fd = openSync(lock, "wx", 0o600); } catch {
        // Another session is opening it now. A lock nobody took back (its process died) is taken after a while.
        try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true }); } catch { /* it went by itself */ }
        if (tries > 150) throw new LocalEngineError("start-failed", "The local model couldn't start on this computer.");
        await new Promise((r) => { setTimeout(r, 100); });
        continue;
      }
      try {
        const engine = createLocalEngine({ files: files!, stateDir: dir, ...(at.idleMs === undefined ? {} : { idleMs: at.idleMs }), ...at.engine });
        const door = await openLocalEngineDoor(engine);
        own = { dir: at.dir, engine, door };
        writeFileSync(join(dir, ADDRESS), JSON.stringify({ baseUrl: door.baseUrl }), { mode: 0o600 });
        return door.baseUrl;
      } finally {
        closeSync(fd);
        rmSync(lock, { force: true });
      }
    }
  }
}

/** Stops the engine this process owns, if it owns one, and takes its address back. */
export async function closeSharedLocalEngine(): Promise<void> {
  await opening?.catch(() => {});
  const mine = own;
  own = undefined;
  if (mine === undefined) return;
  await mine.door.close();
  await mine.engine.stop();
}
