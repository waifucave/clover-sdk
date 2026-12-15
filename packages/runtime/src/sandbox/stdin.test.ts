// RunCommandOptions.stdin: a command started with a pipe for its input reads what is written and sees end-of-file when
// the input is closed; without the option its input is closed from the start (a read gets end-of-file at once).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommandLocally } from "./spawn.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "run-stdin-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Handles = { writeStdin?: (data: string) => Promise<void>; closeStdin?: () => void };

function start(command: string, stdin: boolean) {
  let out = "";
  let handles: Handles | undefined;
  const done = runCommandLocally({
    command,
    cwd: dir,
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 20_000,
    settings: { enabled: false },
    ...(stdin ? { stdin: true } : {}),
    onStdout: (c) => { out += c.toString(); },
    onSpawned: (info) => { handles = { ...(info.writeStdin ? { writeStdin: info.writeStdin } : {}), ...(info.closeStdin ? { closeStdin: info.closeStdin } : {}) }; },
  });
  const spawned = async (): Promise<Handles> => {
    for (let i = 0; i < 200 && handles === undefined; i++) await Bun.sleep(10);
    return handles ?? {};
  };
  return { done, spawned, output: () => out };
}

describe("RunCommandOptions.stdin", () => {
  test("a piped command reads what is written and sees end-of-file when the input is closed", async () => {
    const run = start(`while read l; do echo "line:$l"; done; echo eof`, true);
    const h = await run.spawned();
    await h.writeStdin!("x\n");
    await h.writeStdin!("y\n");
    h.closeStdin!();
    const result = await run.done;
    expect(result.exitCode).toBe(0);
    expect(run.output()).toBe("line:x\nline:y\neof\n");
  });

  test("writing after the input is closed is refused, and closing twice does nothing", async () => {
    const run = start("cat", true);
    const h = await run.spawned();
    h.closeStdin!();
    h.closeStdin!();
    await expect(h.writeStdin!("late\n")).rejects.toThrow("closed");
    await run.done;
  });

  test("by default the input is closed at once and no handle is offered", async () => {
    const run = start(`read l || echo eof-at-once`, false);
    expect(await run.spawned()).toEqual({});
    await run.done;
    expect(run.output()).toBe("eof-at-once\n");
  });
});
