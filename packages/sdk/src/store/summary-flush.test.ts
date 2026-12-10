// The summary sidecar is written once per flush (a turn's end, a release, a merge, a read through the
// store), not on every append; the jsonl keeps its fsync on every append. These rows check that a normal
// session ends with the same summary as before (plus `coveredBytes`), that a crash between an append and
// the next flush leaves a session every reader still reads right, and that the writer lease still keeps
// two writers apart and is still taken over from a writer that has died.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, appendFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinterCompatibilitySessionStore, WinterStoreLeaseError, DIALECT_RECORD_ENTRY_TYPE, type SessionStoreEntry, type SessionSummaryEntry } from "./session-store.ts";
import type { LeaseIdentityOptions } from "./leases.ts";
import type { LeaseProcessIdentity } from "./process-identity.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "summary-flush-")));
  homes.push(home);
  return home;
}

const KEY = { projectKey: "proj", sessionId: "s1" };
const dialect = (over: Record<string, unknown> = {}): SessionStoreEntry => ({ type: DIALECT_RECORD_ENTRY_TYPE, producerRuntime: "winter-agent", producerEngineVersion: "9.9.9", dialectFamily: "claude-code-jsonl", projectDirName: "proj", providerId: "p", modelKey: "p/m", ...over });
const entry = (i: number, type = i % 2 === 0 ? "user" : "assistant"): SessionStoreEntry => ({ type, uuid: `u-${i}`, timestamp: `2026-12-10T00:00:${String(i).padStart(2, "0")}.000Z`, message: { n: i } });
const paths = (home: string) => ({
  jsonl: join(home, "projects", "proj", "s1.jsonl"),
  summary: join(home, "projects", "proj", "s1.summary.json"),
  lock: join(home, "projects", "proj", "s1.lock"),
});
const onDisk = (home: string): SessionSummaryEntry => JSON.parse(readFileSync(paths(home).summary, "utf8")) as SessionSummaryEntry;

async function writeSession(store: WinterCompatibilitySessionStore, from: number, to: number): Promise<void> {
  for (let i = from; i < to; i++) await store.append(KEY, [entry(i), dialect()]); // the writer's own shape: one entry + the dialect record
}

describe("a normal session", () => {
  test("the jsonl holds every entry in order; after the flush the summary has the same fields as a per-append fold, plus coveredBytes", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 7);
    await store.flushSessionSummary(KEY);
    const lines = readFileSync(paths(home).jsonl, "utf8").split("\n").filter(Boolean);
    expect(lines).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => JSON.stringify(entry(i))));
    const summary = onDisk(home);
    const { mtime, ...rest } = summary;
    expect(typeof mtime).toBe("number");
    expect(rest).toEqual({
      producerRuntime: "winter-agent", producerEngineVersion: "9.9.9", dialectFamily: "claude-code-jsonl", projectDirName: "proj", providerId: "p", modelKey: "p/m",
      sessionId: "s1", entryCount: 7, lastEntryType: "user", lastTimestamp: "2026-12-10T00:00:06.000Z", coveredBytes: statSync(paths(home).jsonl).size, coveredEntries: 7,
    });
    // Key order is the fold's own: previous fields, dialect fields, sessionId, mechanical, then coveredBytes and mtime.
    expect(Object.keys(summary)).toEqual(["producerRuntime", "producerEngineVersion", "dialectFamily", "projectDirName", "providerId", "modelKey", "sessionId", "entryCount", "lastEntryType", "lastTimestamp", "coveredBytes", "coveredEntries", "mtime"]);
  });

  test("the summary exists from the first append, with the dialect fields; a changed dialect field is written at once", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await store.append(KEY, [entry(0), dialect()]);
    expect(onDisk(home)).toMatchObject({ providerId: "p", entryCount: 1 });
    await store.append(KEY, [entry(1), dialect()]);
    expect(onDisk(home).entryCount).toBe(1); // unchanged dialect: the count waits for the flush
    await store.append(KEY, [entry(2), dialect({ modelKey: "p/other" })]);
    expect(onDisk(home)).toMatchObject({ modelKey: "p/other", entryCount: 3 });
  });

  test("a read through the store gives the current counts while they are still pending", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 4);
    expect((await store.readSessionSummary(KEY))?.entryCount).toBe(4);
    expect((await store.listSessionSummaries("proj")).map((s) => s.entryCount)).toEqual([4]);
  });

  test("name and tags merged between appends survive the next flush, and the merge carries what was pending", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 3);
    await store.mergeSessionMetadata(KEY, { name: "Named" });
    expect(onDisk(home)).toMatchObject({ name: "Named", entryCount: 3 });
    await writeSession(store, 3, 5);
    await store.mergeSessionMetadata(KEY, { tags: ["a"] });
    await writeSession(store, 5, 6);
    await store.flushSessionSummary(KEY);
    expect(onDisk(home)).toMatchObject({ name: "Named", tags: ["a"], entryCount: 6, coveredBytes: statSync(paths(home).jsonl).size });
  });

  test("releasing the lease writes what is pending first", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 5);
    expect(await store.releaseSessionLease(KEY)).toBe(true);
    expect(onDisk(home).entryCount).toBe(5);
    expect(existsSync(paths(home).lock)).toBe(false);
  });

  test("deleting the session leaves nothing pending to write the summary back", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 3);
    await store.delete(KEY);
    await store.flushSessionSummary(KEY);
    await store.flushSessionSummary();
    expect(existsSync(paths(home).summary)).toBe(false);
  });
});

describe("a crash between an append and the next flush", () => {
  test("every reader recomputes the counts past coveredBytes; the next writer's flush makes the sidecar right again", async () => {
    const home = freshHome();
    const crashed = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(crashed, 0, 5); // the summary on disk covers entry 0 only; the process dies here
    const stale = onDisk(home);
    expect(stale.entryCount).toBe(1);
    expect(stale.coveredBytes).toBeLessThan(statSync(paths(home).jsonl).size);

    const reader = new WinterCompatibilitySessionStore({ winterHome: home });
    expect(await reader.readSessionSummary(KEY)).toMatchObject({ entryCount: 5, lastEntryType: "user", lastTimestamp: "2026-12-10T00:00:04.000Z", providerId: "p" });
    expect((await reader.listSessionSummaries("proj"))[0]).toMatchObject({ entryCount: 5, lastEntryType: "user" });
    expect(await reader.load(KEY)).toHaveLength(5);
    expect(onDisk(home).entryCount).toBe(1); // reading never writes

    const resumed = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(resumed, 5, 7);
    await resumed.flushSessionSummary(KEY);
    expect(onDisk(home)).toMatchObject({ entryCount: 7, lastEntryType: "user", lastTimestamp: "2026-12-10T00:00:06.000Z", coveredBytes: statSync(paths(home).jsonl).size });
  });

  test("a torn last line is not counted by a reader, and load() repairs it as before", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 3);
    await store.flushSessionSummary(KEY);
    appendFileSync(paths(home).jsonl, '{"type":"assistant","uuid":"u-torn"'); // a write the crash cut short
    const reader = new WinterCompatibilitySessionStore({ winterHome: home });
    expect((await reader.readSessionSummary(KEY))?.entryCount).toBe(3);
    await store.releaseSessionLease(KEY); // the writer is gone
    expect(await reader.load(KEY)).toHaveLength(3);
    expect(existsSync(`${paths(home).jsonl}.tail-quarantine`)).toBe(true);
  });

  test("a jsonl shorter than coveredBytes is counted from its start", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 4);
    await store.flushSessionSummary(KEY);
    const firstTwo = readFileSync(paths(home).jsonl, "utf8").split("\n").slice(0, 2).join("\n") + "\n";
    truncateSync(paths(home).jsonl, Buffer.byteLength(firstTwo));
    const reader = new WinterCompatibilitySessionStore({ winterHome: home });
    expect(await reader.readSessionSummary(KEY)).toMatchObject({ entryCount: 2, lastEntryType: "assistant" });
  });

  test("a summary written before coveredBytes existed is trusted as before, and the next flush adds onto it", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 2);
    await store.flushSessionSummary(KEY);
    const { coveredBytes: _gone, ...legacy } = onDisk(home);
    writeFileSync(paths(home).summary, JSON.stringify({ ...legacy, entryCount: 2 }));
    const reader = new WinterCompatibilitySessionStore({ winterHome: home });
    expect((await reader.readSessionSummary(KEY))?.entryCount).toBe(2);
    const next = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(next, 2, 3);
    await next.flushSessionSummary(KEY);
    expect(onDisk(home)).toMatchObject({ entryCount: 3, coveredBytes: statSync(paths(home).jsonl).size });
  });

  test("an older runtime that folded more entries onto the summary (count moved, coverage carried along) makes readers recount from the start", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 3);
    await store.flushSessionSummary(KEY);
    await store.releaseSessionLease(KEY);
    // What an older runtime does on two appends: the jsonl grows and entryCount moves, coveredBytes/coveredEntries untouched.
    appendFileSync(paths(home).jsonl, `${JSON.stringify(entry(3))}\n${JSON.stringify(entry(4))}\n`);
    writeFileSync(paths(home).summary, JSON.stringify({ ...onDisk(home), entryCount: 5, lastEntryType: "user" }));
    const reader = new WinterCompatibilitySessionStore({ winterHome: home });
    expect((await reader.readSessionSummary(KEY))?.entryCount).toBe(5);
    const next = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(next, 5, 6);
    await next.flushSessionSummary(KEY);
    expect(onDisk(home)).toMatchObject({ entryCount: 6, coveredEntries: 6, coveredBytes: statSync(paths(home).jsonl).size });
  });

  test("a deleted summary is rebuilt from the jsonl at the next append", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 3);
    await store.flushSessionSummary(KEY);
    rmSync(paths(home).summary);
    await writeSession(store, 3, 4);
    expect(onDisk(home)).toMatchObject({ entryCount: 4, providerId: "p", coveredBytes: statSync(paths(home).jsonl).size });
  });
});

describe("two store instances of one process (the lease lets both in)", () => {
  for (const order of ["a first", "b first"] as const) {
    test(`appends A, B, A, then both flush (${order}): the summary counts every line, and a fresh reader agrees`, async () => {
      const home = freshHome();
      const a = new WinterCompatibilitySessionStore({ winterHome: home });
      const b = new WinterCompatibilitySessionStore({ winterHome: home });
      await a.append(KEY, [entry(0), dialect()]);
      await a.append(KEY, [entry(1), dialect()]);
      await b.append(KEY, [entry(2), dialect()]);
      await b.append(KEY, [entry(3), dialect()]);
      await a.append(KEY, [entry(4), dialect()]);
      const [first, second] = order === "a first" ? [a, b] : [b, a];
      await first.flushSessionSummary(KEY);
      await second.flushSessionSummary(KEY);
      expect(onDisk(home)).toMatchObject({ entryCount: 5, coveredBytes: statSync(paths(home).jsonl).size });
      expect((await new WinterCompatibilitySessionStore({ winterHome: home }).readSessionSummary(KEY))?.entryCount).toBe(5);
    });
  }
});

describe("the writer lease", () => {
  // An injected identity probe, so the rows read the same on Linux (boot id + start ticks) and macOS (pid only).
  function identityOptions(known: Map<number, LeaseProcessIdentity>): LeaseIdentityOptions {
    return { identityProbe: (pid) => known.get(pid) ?? null };
  }
  const BOOT = "0123abcd-0000-4000-8000-000000000000";

  test("a second writer is refused while the first one's process is alive, on every append", async () => {
    const home = freshHome();
    const other = Bun.spawn(["sleep", "30"]);
    try {
      const known = new Map<number, LeaseProcessIdentity>([[process.pid, { bootId: BOOT, startTicks: "1" }], [other.pid, { bootId: BOOT, startTicks: "2" }]]);
      const mine = new WinterCompatibilitySessionStore({ winterHome: home, leaseIdentity: identityOptions(known) });
      await writeSession(mine, 0, 1);
      // The other process takes the session over (the lease file names it, as its own acquire would).
      writeFileSync(paths(home).lock, JSON.stringify({ pid: other.pid, startTimeMs: Date.now(), processIdentity: known.get(other.pid) }));
      await expect(mine.append(KEY, [entry(1), dialect()])).rejects.toBeInstanceOf(WinterStoreLeaseError);
      await expect(mine.append(KEY, [entry(2), dialect()])).rejects.toBeInstanceOf(WinterStoreLeaseError);
      await expect(mine.flushSessionSummary(KEY)).resolves.toBeUndefined(); // nothing pending: the first append was written at once
      expect(readFileSync(paths(home).jsonl, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    } finally {
      other.kill();
      await other.exited;
    }
  });

  test("a flush is refused while another live process holds the session, and what was pending is dropped", async () => {
    const home = freshHome();
    const other = Bun.spawn(["sleep", "30"]);
    try {
      const known = new Map<number, LeaseProcessIdentity>([[process.pid, { bootId: BOOT, startTicks: "1" }], [other.pid, { bootId: BOOT, startTicks: "2" }]]);
      const mine = new WinterCompatibilitySessionStore({ winterHome: home, leaseIdentity: identityOptions(known) });
      await writeSession(mine, 0, 3);
      writeFileSync(paths(home).lock, JSON.stringify({ pid: other.pid, startTimeMs: Date.now(), processIdentity: known.get(other.pid) }));
      await expect(mine.flushSessionSummary(KEY)).rejects.toBeInstanceOf(WinterStoreLeaseError);
      expect(onDisk(home).entryCount).toBe(1);
      await expect(mine.flushSessionSummary(KEY)).resolves.toBeUndefined();
    } finally {
      other.kill();
      await other.exited;
    }
  });

  test("a writer that died leaves a lease the next writer takes over, as before", async () => {
    const home = freshHome();
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    const known = new Map<number, LeaseProcessIdentity>([[process.pid, { bootId: BOOT, startTicks: "1" }]]);
    writeFileSync(join(freshDirs(home), "s1.lock"), JSON.stringify({ pid: gone.pid, startTimeMs: Date.now() - 1000, processIdentity: { bootId: BOOT, startTicks: "7" } }));
    const mine = new WinterCompatibilitySessionStore({ winterHome: home, leaseIdentity: identityOptions(known) });
    await writeSession(mine, 0, 2);
    expect(JSON.parse(readFileSync(paths(home).lock, "utf8")).pid).toBe(process.pid);
    expect(readFileSync(paths(home).jsonl, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
  });

  test("after a release the next append takes the lease again", async () => {
    const home = freshHome();
    const store = new WinterCompatibilitySessionStore({ winterHome: home });
    await writeSession(store, 0, 1);
    expect(await store.releaseSessionLease(KEY)).toBe(true);
    await writeSession(store, 1, 2);
    expect(JSON.parse(readFileSync(paths(home).lock, "utf8")).pid).toBe(process.pid);
    await store.flushSessionSummary(KEY);
    expect(onDisk(home).entryCount).toBe(2);
  });
});

function freshDirs(home: string): string {
  const dir = join(home, "projects", "proj");
  Bun.spawnSync(["mkdir", "-p", "-m", "700", join(home, "projects"), dir]);
  return dir;
}
