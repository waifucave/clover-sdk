// The bubblewrap probes are kept per binary FILE, not per path: a bubblewrap replaced at the same path (an update, another file put there) is probed again.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapHasBindFd, bwrapProbeKey, resetBwrapProbesForTest } from "./linux-bwrap.ts";

const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); resetBwrapProbesForTest(); });

describe.skipIf(process.platform === "win32")("the bubblewrap probe cache", () => {
  test("a file replaced at the same path is probed again; the same file is not", () => {
    resetBwrapProbesForTest();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bwrap-probe-")));
    temps.push(dir);
    const bin = join(dir, "bwrap");
    const write = (help: string) => { writeFileSync(bin, `#!/bin/sh\necho '${help}'\n`); chmodSync(bin, 0o755); };
    write("usage: --bind-fd FD DEST --ro-bind-fd FD DEST");
    const first = bwrapProbeKey(bin);
    expect(bwrapHasBindFd(bin)).toBe(true);
    expect(bwrapProbeKey(bin)).toBe(first);
    // Another file at the same path (an older build, without the option).
    write("usage: --bind SRC DEST");
    expect(bwrapProbeKey(bin)).not.toBe(first);
    expect(bwrapHasBindFd(bin)).toBe(false);
    console.log(`bwrap probe cache [replaced at the same path]: first=${true} after=${bwrapHasBindFd(bin)}`);
    // A binary that can't be read is probed every time and never kept: no key.
    expect(bwrapProbeKey(join(dir, "gone"))).toBeUndefined();
  });
});
