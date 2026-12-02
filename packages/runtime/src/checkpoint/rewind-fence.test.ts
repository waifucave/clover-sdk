// The rewind's restore and delete honour the session's deny lists (as the file tools do) and its LIVE folder list.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileCheckpointSink } from "./sink.ts";

let home = "", work = "", extra = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "clover-rwf-")));
  work = join(home, "work"); extra = join(home, "extra");
  mkdirSync(work, { recursive: true }); mkdirSync(extra, { recursive: true });
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const sink = () => createFileCheckpointSink({ home, cwd: work, sessionUuid: "s1" });
const snap = async (s: ReturnType<typeof sink>, path: string) => s.beforeMutation({ path, tool: "Write", userMessageUuid: "u-1", sessionUuid: "s1" });

describe("rewind honours the write deny lists", () => {
  test("a file the settings now deny is not restored (counted as skipped); the other files still are", async () => {
    const a = join(work, "a.ts"), b = join(work, "b.ts");
    writeFileSync(a, "a0\n"); writeFileSync(b, "b0\n");
    const s = sink();
    await snap(s, a); await snap(s, b);
    writeFileSync(a, "a1\n"); writeFileSync(b, "b1\n");
    const r = await s.rewind("u-1", { roots: [work], sandboxSettings: { filesystem: { denyWrite: [a] } }, cwd: work });
    expect(r.canRewind).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a1\n");
    expect(readFileSync(b, "utf8")).toBe("b0\n");
    expect(r.skippedLinks).toBe(1);
    expect(r.skippedFiles).toEqual([a]); // a partial rewind names where
  });

  test("a file that is a hard link of a denied file is not restored either (by device and inode), and the denied file keeps its bytes", async () => {
    const denied = join(extra, "secret.txt"), link = join(work, "link.txt");
    writeFileSync(denied, "s0\n");
    const s = sink();
    // The checkpoint of `link.txt` is taken while it is still an ordinary file; it is made a hard link of the denied file afterwards.
    writeFileSync(link, "l0\n");
    await snap(s, link);
    rmSync(link); linkSync(denied, link);
    const r = await s.rewind("u-1", { roots: [work], sandboxSettings: { filesystem: { denyWrite: [denied] } }, cwd: work });
    expect(readFileSync(denied, "utf8")).toBe("s0\n");
    expect(r.canRewind).toBe(true);
  });
});

describe("rewind follows the live folder list", () => {
  test("a folder granted after the sink was built restores; one dropped by a replaced list is refused", async () => {
    const f = join(extra, "e.ts");
    writeFileSync(f, "e0\n");
    const s = sink(); // built with the cwd only
    await snap(s, f);
    writeFileSync(f, "e1\n");
    const refused = await s.rewind("u-1", { roots: [work], cwd: work });
    expect(refused.skippedLinks).toBe(1);
    expect(readFileSync(f, "utf8")).toBe("e1\n");
    const granted = await s.rewind("u-1", { roots: [work, extra], cwd: work });
    expect(granted.skippedLinks).toBe(0);
    expect(readFileSync(f, "utf8")).toBe("e0\n");
    writeFileSync(f, "e2\n");
    const withdrawn = await s.rewind("u-1", { roots: [work], cwd: work }); // the host replaced the list without it
    expect(withdrawn.skippedLinks).toBe(1);
    expect(readFileSync(f, "utf8")).toBe("e2\n");
  });
});
