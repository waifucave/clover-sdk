// One assistant entry's provider-state records go down in one write and one fsync. These rows check the
// file is byte-identical to one append per record, that a torn tail is closed off the same way, that the
// writer path (resolveEngineSession's store) writes every record before the entry that names it, and that
// the hook-audit journal keeps every line in order while syncing once per turn.
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendProviderState, appendProviderStateBatch, readProviderState, type ProviderStateRecordInput } from "./provider-state.ts";
import { resolveEngineSession } from "./dialect.ts";
import { appendHookAuditJournal, appendPermissionJournal, flushHookAuditJournals, readHookAuditJournal } from "../permissions/ruleset.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ps-batch-")));
  homes.push(home);
  return home;
}

const inputs = (anchor: string): ProviderStateRecordInput[] => [
  { sessionId: "s", anchorUuid: anchor, provider: "p", model: "p/m", family: "anthropic", itemIndex: 0, kind: "origin", payload: {}, uuid: `${anchor}-0`, timestamp: "2026-12-10T00:00:00.000Z" },
  { sessionId: "s", anchorUuid: anchor, provider: "p", model: "p/m", family: "anthropic", itemIndex: 1, kind: "native-state", payload: { items: [{ type: "x", n: 1 }] }, uuid: `${anchor}-1`, timestamp: "2026-12-10T00:00:00.000Z" },
  { sessionId: "s", anchorUuid: anchor, provider: "p", model: "p/m", family: "anthropic", itemIndex: 2, kind: "effort", payload: { perTurnEffort: "high" }, uuid: `${anchor}-2`, timestamp: "2026-12-10T00:00:00.000Z" },
];

describe("provider-state records of one entry, in one write", () => {
  test("the file is byte-identical to one append per record, same content, same order", () => {
    const home = freshHome();
    const one = join(home, "a", "one.provider-state.jsonl");
    const batch = join(home, "b", "batch.provider-state.jsonl");
    for (const anchor of ["e1", "e2"]) for (const input of inputs(anchor)) appendProviderState(one, input);
    for (const anchor of ["e1", "e2"]) appendProviderStateBatch(batch, inputs(anchor));
    expect(readFileSync(batch, "utf8")).toBe(readFileSync(one, "utf8"));
    expect(readProviderState(batch).map((r) => `${r.anchorUuid}:${r.kind}`)).toEqual(["e1:origin", "e1:native-state", "e1:effort", "e2:origin", "e2:native-state", "e2:effort"]);
  });

  test("a torn last line left by a crash is closed off before the batch, as for a single record", () => {
    const home = freshHome();
    const one = join(home, "a", "one.provider-state.jsonl");
    const batch = join(home, "b", "batch.provider-state.jsonl");
    appendProviderState(one, inputs("e1")[0]!);
    appendProviderStateBatch(batch, [inputs("e1")[0]!]);
    appendFileSync(one, '{"type":"winter_provider_state","kind":"ori');
    appendFileSync(batch, '{"type":"winter_provider_state","kind":"ori');
    for (const input of inputs("e2")) appendProviderState(one, input);
    appendProviderStateBatch(batch, inputs("e2"));
    expect(readFileSync(batch, "utf8")).toBe(readFileSync(one, "utf8"));
    expect(readProviderState(batch).map((r) => `${r.anchorUuid}:${r.kind}`)).toEqual(["e1:origin", "e2:origin", "e2:native-state", "e2:effort"]);
  });

  test("an empty batch writes nothing", () => {
    const home = freshHome();
    const path = join(home, "a", "none.provider-state.jsonl");
    expect(appendProviderStateBatch(path, [])).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("through the writer: every record is on disk before its entry, anchored to it", async () => {
    const home = freshHome();
    const cwd = join(home, "work");
    const resolved = await resolveEngineSession({ config: { sessionId: "sess-batch", cwd, model: "p/m", winterHome: home }, resolveWinterHome: () => home, env: {} });
    const store = resolved.store!;
    expect(store.recordProviderStates).toBeDefined();
    const records = inputs("anchor-1").map(({ uuid: _u, timestamp: _t, ...rest }) => ({ ...rest, sessionId: "sess-batch" }));
    await store.recordProviderStates!(records);
    const sidecar = store.transcriptPath!.replace(/\.jsonl$/, ".provider-state.jsonl");
    expect(readProviderState(sidecar).map((r) => r.kind)).toEqual(["origin", "native-state", "effort"]);
    expect(existsSync(store.transcriptPath!)).toBe(false); // the entry has not been appended yet
    await store.recordAssistantEntry([{ type: "text", text: "hi" }], { uuid: "anchor-1" });
    const lines = readFileSync(store.transcriptPath!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { uuid?: string });
    expect(lines.map((l) => l.uuid)).toContain("anchor-1");
    await store.flush?.();
  });
});

describe("the hook-audit journal, synced once per turn", () => {
  const location = (home: string) => ({ winterHome: home, projectKey: "proj", sessionId: "s1" });
  const record = (i: number) => ({ hookId: `PreToolUse:sdk:0:${i}`, hookEvent: "PreToolUse", sessionId: "s1", uuid: `h-${i}`, outcome: i % 2 === 0 ? "success" : "error", durationMs: i });

  test("every line is written in order and read back unchanged, with permission updates between them", () => {
    const home = freshHome();
    for (let i = 0; i < 4; i++) appendHookAuditJournal(location(home), record(i));
    appendPermissionJournal(location(home), { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "localSettings" }, { authority: "session" });
    for (let i = 4; i < 6; i++) appendHookAuditJournal(location(home), record(i));
    const read = readHookAuditJournal(location(home));
    expect(read.map((e) => e.uuid)).toEqual(["h-0", "h-1", "h-2", "h-3", "h-4", "h-5"]);
    expect(read.filter((e) => e.outcome === "error").map((e) => e.uuid)).toEqual(readHookAuditJournal(location(home), { outcome: "error" }).map((e) => e.uuid));
    const raw = readFileSync(join(home, "projects", "proj", "s1.permission-journal.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(raw).toHaveLength(7);
    expect(JSON.parse(raw[4]!).authority).toBe("session");
    expect(() => flushHookAuditJournals()).not.toThrow();
  });

  test("a journal that is gone by the flush is skipped", () => {
    const home = freshHome();
    appendHookAuditJournal(location(home), record(0));
    rmSync(join(home, "projects"), { recursive: true, force: true });
    expect(() => flushHookAuditJournals()).not.toThrow();
  });
});
