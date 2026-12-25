// A program's answer in a blocking call comes back (`program-answer.ts`): with what it printed, though something it left behind holds its output, though other
// programs start beside it, and with none at its limit. The programs are Bun's own, so the rows are the same on every system.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectInstructionRoot } from "./context/winter-md.ts";
import { setGitProgram } from "./git-program.ts";
import { computeGitStatus } from "./context/git-status.ts";
import { programAnswer, programAnswerLater } from "./program-answer.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "winter-program-answer-")));
afterAll(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); });
const bun = process.execPath;
const script = (name: string, body: string): string => { const f = join(root, name); writeFileSync(f, body); return f; };
const folders = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith("agent-answer-"));

describe("a program's answer", () => {
  test("is what it printed, with its exit code and in the folder named, and nothing is left in the temp folder", () => {
    const says = script("says.ts", 'console.log("one\\ntwo ü " + process.argv[2] + " " + process.cwd()); process.exit(Number(process.argv[3]));');
    const before = folders();
    const r = programAnswer(bun, [says, "x y", "3"], { cwd: root, limitMs: 20_000 });
    expect([r.code, r.stdout.trim()]).toEqual([3, `one\ntwo ü x y ${root}`]);
    expect(folders().filter((f) => !before.includes(f))).toEqual([]);
    expect(programAnswer(join(root, "no-such-program"), [], { limitMs: 5_000 })).toEqual({ code: null, stdout: "" });
  });

  test("comes when the program ends, though one it started lives on with its output open", () => {
    const lives = script("lives.ts", "await Bun.sleep(12_000);");
    const leaves = script("leaves.ts", `Bun.spawn([process.execPath, ${JSON.stringify(lives)}], { stdio: ["ignore", "inherit", "ignore"] }).unref(); console.log("answer"); process.exit(0);`);
    const at = Date.now();
    expect(programAnswer(bun, [leaves], { limitMs: 11_000 }).stdout.trim()).toBe("answer");
    expect(Date.now() - at).toBeLessThan(8_000);
  }, 30_000);

  test("isn't waited for past its limit", () => {
    const at = Date.now();
    const r = programAnswer(bun, [script("never.ts", 'console.log("part"); await Bun.sleep(30_000);')], { limitMs: 1_000 });
    expect(r.code).toBeNull();
    expect(Date.now() - at).toBeLessThan(10_000);
  }, 40_000);

  test("comes to a thread each time while the host starts long-lived programs beside it", async () => {
    const asks = script("asks.ts", `import { programAnswer } from ${JSON.stringify(join(import.meta.dir, "program-answer.ts"))};
      let calls = 0, slowest = 0, wrong = 0; const until = Date.now() + 8_000;
      while (Date.now() < until) { const at = Date.now(); const r = programAnswer(${JSON.stringify(process.platform === "win32" ? "hostname" : "/bin/hostname")}, [], { limitMs: 30_000 }); if (r.code !== 0 || r.stdout.trim() === "") wrong++; calls++; slowest = Math.max(slowest, Date.now() - at); }
      postMessage({ calls, slowest, wrong });`);
    const beside = process.platform === "win32" ? ["ping", "-n", "26", "127.0.0.1"] : ["/bin/sleep", "25"];
    const w = new Worker(asks), alive: { kill(): void }[] = [];
    let said: { calls: number; slowest: number; wrong: number } | undefined;
    w.onmessage = (e: MessageEvent) => { said = e.data as typeof said; };
    for (let i = 0; i < 1_500 && said === undefined; i++) {
      if (alive.length < 150) alive.push(Bun.spawn(beside, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }));
      await Bun.sleep(30);
    }
    for (const c of alive) c.kill();
    w.terminate();
    console.log(`[program-answer] ${alive.length} programs started beside: ${JSON.stringify(said)}`);
    expect(said?.wrong).toBe(0);
    expect(said!.calls).toBeGreaterThan(5);
    // (They live 25 s: a call that waited for one would take that long.)
    expect(said!.slowest).toBeLessThan(15_000);
  }, 90_000);
});

test.skipIf(process.platform === "win32")("a git that never says where the project's root is: the session goes on as in a folder that is no repository, and asks once", () => {
  const starts = join(root, "starts"), git = join(root, "slow-git"), dir = mkdtempSync(join(root, "repo-"));
  writeFileSync(git, `#!/bin/sh\necho x >> '${starts}'\nexec sleep 30\n`, { mode: 0o755 });
  const release = setGitProgram(git), at = Date.now();
  try { expect([projectInstructionRoot(dir, 500), projectInstructionRoot(dir, 500)]).toEqual([null, null]); } finally { release(); }
  expect(Date.now() - at).toBeLessThan(5_000);
  expect(readdirSync(root).includes("starts") && Bun.spawnSync(["wc", "-l", starts]).stdout.toString().trim().startsWith("1 ")).toBe(true);
}, 20_000);

describe("a program's answer, the thread free meanwhile", () => {
  test("is what it printed, with its exit code, in the folder and with the variables named, and nothing is left in the temp folder", async () => {
    const says = script("says-later.ts", 'console.log("one\\ntwo ü " + process.argv[2] + " " + process.cwd() + " " + process.env.ASKED_WITH); process.exit(Number(process.argv[3]));');
    const before = folders();
    const r = await programAnswerLater(bun, [says, "x y", "3"], { cwd: root, env: { ...process.env, ASKED_WITH: "this" }, limitMs: 20_000 });
    expect([r.code, r.stdout.trim()]).toEqual([3, `one\ntwo ü x y ${root} this`]);
    expect(folders().filter((f) => !before.includes(f))).toEqual([]);
    expect(await programAnswerLater(join(root, "no-such-program"), [], { limitMs: 5_000 })).toEqual({ code: null, stdout: "" });
  });

  test("comes when the program ends, though one it started lives on with its output open; and at its limit without one", async () => {
    const lives = script("lives-later.ts", "await Bun.sleep(12_000);");
    const leaves = script("leaves-later.ts", `Bun.spawn([process.execPath, ${JSON.stringify(lives)}], { stdio: ["ignore", "inherit", "ignore"] }).unref(); console.log("answer"); process.exit(0);`);
    const at = Date.now();
    expect((await programAnswerLater(bun, [leaves], { limitMs: 11_000 })).stdout.trim()).toBe("answer");
    expect(Date.now() - at).toBeLessThan(8_000);
    const from = Date.now();
    expect((await programAnswerLater(bun, [script("never-later.ts", "await Bun.sleep(30_000);")], { limitMs: 1_000 })).code).toBeNull();
    expect(Date.now() - from).toBeLessThan(10_000);
  }, 50_000);

  test.skipIf(process.platform === "win32")("a session's first message doesn't wait for whatever holds the output of its git questions", async () => {
    const git = join(root, "holding-git"), dir = mkdtempSync(join(root, "work-"));
    writeFileSync(git, `#!/bin/sh\nsleep 25 &\ncase "$*" in *is-inside*) echo true;; *abbrev-ref*) echo topic;; esac\n`, { mode: 0o755 });
    const release = setGitProgram(git), at = Date.now();
    try { expect(await computeGitStatus(dir)).toContain("Current branch: topic"); } finally { release(); }
    expect(Date.now() - at).toBeLessThan(8_000);
  }, 40_000);
});
