import { describe, test, expect } from "bun:test";
import { buildHookEntriesFromConfig, buildHookEntriesFromSettings } from "./from-config.ts";

describe("buildHookEntriesFromConfig", () => {
  test("absent config -> no entries", () => {
    expect(buildHookEntriesFromConfig(undefined)).toEqual([]);
  });

  test("one event, one group, two hooks -- positional ids match query.ts's own formula, names threaded when present", () => {
    const entries = buildHookEntriesFromConfig({
      PreToolUse: [{ matcher: "Bash", hookCount: 2, timeoutSec: 45, source: "sdk", hookNames: ["myHook", null] }],
    });
    expect(entries).toEqual([
      { id: "PreToolUse:sdk:0:0", name: "myHook", event: "PreToolUse", matcher: "Bash", source: "sdk", timeoutMs: 45_000 },
      { id: "PreToolUse:sdk:0:1", event: "PreToolUse", matcher: "Bash", source: "sdk", timeoutMs: 45_000 },
    ]);
  });

  test("multiple groups across events produce distinct positional ids", () => {
    const entries = buildHookEntriesFromConfig({
      PreToolUse: [{ hookCount: 1, source: "sdk" }, { hookCount: 1, source: "sdk" }],
      SessionStart: [{ hookCount: 1, source: "sdk" }],
    });
    expect(entries.map((e) => e.id)).toEqual(["PreToolUse:sdk:0:0", "PreToolUse:sdk:1:0", "SessionStart:sdk:0:0"]);
  });

  test("an unrecognized event name is silently skipped -- accepted+preserved+INERT (WS-08 §1), never registered as a matchable participant", () => {
    const entries = buildHookEntriesFromConfig({
      PreToolUse: [{ hookCount: 1, source: "sdk" }],
      SomeFutureOrMisspelledEventName: [{ hookCount: 3, source: "user" }],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.event).toBe("PreToolUse");
  });

  test("timeoutSec absent -> timeoutMs absent (registry/runner fall back to the event-classification default)", () => {
    const entries = buildHookEntriesFromConfig({ PreToolUse: [{ hookCount: 1, source: "sdk" }] });
    expect("timeoutMs" in entries[0]!).toBe(false);
  });

  test("a filesystem-sourced (non-sdk) group is source-agnostic: converts identically, even though no real producer exists yet at P2", () => {
    const entries = buildHookEntriesFromConfig({ PreToolUse: [{ hookCount: 1, source: "managed" }] });
    expect(entries).toEqual([{ id: "PreToolUse:managed:0:0", event: "PreToolUse", source: "managed" }]);
  });

  test("a timeout a timer cannot hold is left out, so the hook keeps the default one", () => {
    const entries = buildHookEntriesFromConfig({ PreToolUse: [{ hookCount: 1, source: "sdk", timeoutSec: 3_000_000 }, { hookCount: 1, source: "sdk", timeoutSec: 0 }] });
    expect(entries.map((e) => e.timeoutMs)).toEqual([undefined, undefined]);
  });
});

describe("buildHookEntriesFromSettings: a handler's timeout", () => {
  const fromSettings = (timeout: unknown) => buildHookEntriesFromSettings([{ source: "user", path: "/home/example/settings.json", settings: { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true", timeout }] }] } } }]);

  test("a timeout in seconds becomes milliseconds", () => {
    const built = fromSettings(45);
    expect(built.entries[0]!.timeoutMs).toBe(45_000);
    expect(built.rejected).toEqual([]);
  });

  for (const [label, timeout] of [["zero", 0], ["a negative number", -5], ["text", "10"], ["longer than a timer can hold", 3_000_000]] as const) {
    test(`a timeout that is ${label} is reported and the hook runs with the default timeout`, () => {
      const built = fromSettings(timeout);
      expect(built.entries).toHaveLength(1);
      expect(built.entries[0]!.timeoutMs).toBeUndefined();
      expect(built.rejected).toHaveLength(1);
      expect(built.rejected[0]!.reason).toContain('the "timeout" of hook 0:0');
      expect(built.rejected[0]!.reason).toContain("the hook runs with the default timeout");
    });
  }
});

describe("buildHookEntriesFromSettings: a group's matcher", () => {
  const fromSettings = (matcher: unknown) => buildHookEntriesFromSettings([{ source: "user", path: "/home/example/settings.json", settings: { hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command: "true" }] }] } } }]);

  test("a text matcher is kept", () => {
    const built = fromSettings("Edit|Write");
    expect(built.entries[0]!.matcher).toBe("Edit|Write");
    expect(built.rejected).toEqual([]);
  });

  test("a matcher written as a list is reported, and its hooks run for every call", () => {
    const built = fromSettings(["Edit"]);
    expect(built.entries).toHaveLength(1);
    expect(built.entries[0]!.matcher).toBeUndefined();
    expect(built.rejected).toHaveLength(1);
    expect(built.rejected[0]!.reason).toContain("it must be text");
    expect(built.rejected[0]!.reason).toContain("got an array");
  });
});
