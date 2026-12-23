// Linux: a command starts even while a file its sandbox covers is being saved (`runCommandLocally`). A file saved by replacing it takes bubblewrap's mount
// away between two of its steps, and bubblewrap stops before the command: the sandbox is set up again. A command that started is never run twice.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxSandboxReady, linuxStartLost, runCommand, type RunCommandOptions } from "./spawn.ts";

const ready = process.platform === "linux" && linuxSandboxReady();
if (process.platform === "linux" && !ready && process.env.WINTER_REQUIRE_LINUX_SANDBOX === "1") throw new Error("WINTER_REQUIRE_LINUX_SANDBOX=1, but bubblewrap can't sandbox a command on this runner");
const linuxTest = test.skipIf(!ready);
const temps: string[] = [];
afterAll(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A folder for the command and, beside it, a settings file it may not read. */
function place() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clover-again-"))), cwd = join(root, "work"), file = join(root, "settings.json");
  temps.push(root);
  mkdirSync(cwd);
  writeFileSync(file, "{}\n");
  const run = async (command: string, o: Partial<RunCommandOptions> = {}) => {
    let out = "", err = "";
    const r = await runCommand({
      command, cwd, env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: cwd }, timeoutMs: 60_000, settings: {}, denyReadPaths: [file],
      onStdout: (c) => { out += c.toString(); }, onStderr: (c) => { err += c.toString(); }, ...o,
    });
    return { ...r, out, err };
  };
  const ran = () => (existsSync(join(cwd, "ran")) ? readFileSync(join(cwd, "ran"), "utf8").split("\n").length - 1 : 0);
  return { cwd, file, run, ran };
}

/** `each` over and over, the file saved a few times by another process while it runs, until a sandbox was set up again `want` times (or the time is up). */
async function whileSaved(file: string, each: () => Promise<number>, want = 3, forMs = 100_000): Promise<{ commands: number; again: number }> {
  const saver = Bun.spawn([process.execPath, join(import.meta.dir, "start-again.fixture.ts"), file], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const said = saver.stdout.getReader();
  let commands = 0, again = 0;
  try {
    for (const until = Date.now() + forMs; again < want && Date.now() < until;) {
      saver.stdin.write("save\n");
      saver.stdin.flush();
      again += await each();
      await said.read(); // its saves for this command are done: none is left for the next
      commands++;
    }
  } finally { saver.stdin.end(); await saver.exited; }
  return { commands, again };
}

describe("a sandbox that stopped before the command ran", () => {
  const said = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/h/settings.json: Unable to remount destination \"/newroot/h/settings.json\" with correct flags: Invalid argument\n";
  const lost = { exitCode: 1, status: '{ "child-pid": 7 }\n', stdout: false, stderr: said };
  test("is told by bubblewrap's own report, never by words alone", () => {
    expect(linuxStartLost(lost)).toBe(true);
    expect(linuxStartLost({ ...lost, stderr: "bwrap: Can't bind mount /oldroot/dev/null on /newroot/h/settings.json: Unable to find \"/newroot/h/settings.json\" in mount table\n" })).toBe(true);
    expect(linuxStartLost({ ...lost, status: `${lost.status}{ "exit-code": 1 }\n` })).toBe(false); // the command ran and ended with 1
    expect(linuxStartLost({ ...lost, status: "" })).toBe(false); // no report: not known, so not again
    expect(linuxStartLost({ ...lost, exitCode: null })).toBe(false); // killed
    expect(linuxStartLost({ ...lost, stdout: true })).toBe(false);
    expect(linuxStartLost({ ...lost, stderr: "bwrap: execvp /bin/bash: No such file or directory\n" })).toBe(false);
  });

  linuxTest("a command that says the same words itself and fails has run once, and its words are the caller's", async () => {
    const p = place();
    writeFileSync(join(p.cwd, "words"), said);
    const r = await p.run("echo x >> ran; cat words >&2; exit 1");
    expect([r.exitCode, r.err.startsWith(said), p.ran(), r.startedAgain]).toEqual([1, true, 1, undefined]); // (the sandbox's own note on a failed command follows)
  });

  linuxTest("what a command says on either output comes as it is said, and it sees no descriptor of the report", async () => {
    const p = place();
    const seen: string[] = [];
    const r = await p.run("echo first >&2; while [ ! -e go ]; do sleep 0.02; done; ls /proc/self/fd | wc -l", { onStderr: (c) => { seen.push(c.toString()); writeFileSync(join(p.cwd, "go"), ""); } });
    expect([r.exitCode, seen.join("")]).toEqual([0, "first\n"]);
    expect(Number(r.out.trim())).toBeLessThanOrEqual(5); // its three, the folder `ls` reads, and the filter's
  });

  linuxTest("a file saved while it starts: every command runs, each exactly once, with nothing of a lost start on its output", async () => {
    const p = place();
    const came = new Set<string>();
    const n = await whileSaved(p.file, async () => {
      const r = await p.run("echo x >> ran; echo done");
      came.add(`exit ${r.exitCode}: ${r.out}${r.err}`);
      return r.startedAgain ?? 0;
    });
    console.log(`[start-again] ${n.commands} commands, the sandbox set up again ${n.again} times`);
    expect([...came]).toEqual(["exit 0: done\n"]);
    expect(p.ran()).toBe(n.commands);
    expect(n.again).toBeGreaterThan(0);
  }, 180_000);

  linuxTest("...a command that reads its input gets all of it, once, whichever start it was", async () => {
    const p = place();
    const n = await whileSaved(p.file, async () => {
      const pids: number[] = [];
      const r = await p.run("cat", { stdin: true, onSpawned: (i) => { pids.push(i.pid); if (pids.length > 1) return; void i.writeStdin!("one\n").catch(() => {}); void i.writeStdin!("two\n").catch(() => {}); i.closeStdin!(); } });
      expect([r.exitCode, r.out, pids.length]).toEqual([0, "one\ntwo\n", 1 + (r.startedAgain ?? 0)]);
      return r.startedAgain ?? 0;
    });
    expect(n.again).toBeGreaterThan(0);
  }, 180_000);

  linuxTest("...a host's per-command answer is asked for anew for each start; with none to be had, the caller is told what bubblewrap said", async () => {
    const p = place();
    let asked = 0;
    const n = await whileSaved(p.file, async () => {
      const before = asked;
      const r = await p.run("echo done", { sandboxApplied: "per-command", startAgain: async () => { asked++; return { settings: {} }; } });
      expect([r.exitCode, r.out, asked - before]).toEqual([0, "done\n", r.startedAgain ?? 0]);
      return r.startedAgain ?? 0;
    });
    expect(n.again).toBeGreaterThan(0);
    const none = await whileSaved(p.file, async () => {
      const r = await p.run("echo done", { sandboxApplied: "per-command", startAgain: async () => undefined });
      if (r.exitCode === 0) return 0;
      expect([r.out, r.err.startsWith("bwrap: Can't "), r.startedAgain]).toEqual(["", true, undefined]);
      return 1;
    }, 1);
    expect(none.again).toBe(1);
  }, 240_000);
});
