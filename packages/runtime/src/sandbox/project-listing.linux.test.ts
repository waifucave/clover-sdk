// Linux, on the real sandbox: a command leaves the person's project as it was. The folders made there so that a mount can hold them are gone at its end, and held as
// ever while it runs: beside another command in the same project, for a host's patterns, after a stop and after the runtime's own process died.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderId, putAwayFolders } from "./folder-claims.ts";
import { findBwrap } from "./linux-bwrap.ts";
import { linuxSandboxReady, runCommand } from "./spawn.ts";

const linux = process.platform === "linux", ready = linux && linuxSandboxReady();
if (linux && !ready && process.env.WINTER_REQUIRE_LINUX_SANDBOX === "1") throw new Error("WINTER_REQUIRE_LINUX_SANDBOX=1, but bubblewrap can't sandbox a command on this runner");
const temps: string[] = [];
afterAll(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-listing-"))); temps.push(d); return d; };
const listing = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

/** A project with a file in it (and a repository's own folders), and a home beside it. */
function project(git = false): { cwd: string; home: string; before: string[] } {
  const cwd = temp(), home = temp();
  writeFileSync(join(cwd, "README.md"), "a project\n");
  if (git) for (const d of ["objects", "refs", "hooks"]) mkdirSync(join(cwd, ".git", d), { recursive: true });
  return { cwd, home, before: listing(cwd) };
}
interface Running { up: Promise<void>; go(): void; said: Promise<{ exit: number | null; out: string; heldGone: string[]; quarantined: string[] }> }
/** A command that says it is up, waits for `go`, then does `then`. */
function start(cwd: string, home: string, then: string, o: { roots?: string[]; denyWriteRegexes?: string[]; signal?: AbortSignal } = {}): Running {
  const gate = join(temp(), "go");
  let out = "", upNow!: () => void;
  const up = new Promise<void>((r) => { upNow = r; });
  const said = runCommand({
    command: `echo UP; for i in $(seq 400); do [ -e '${gate}' ] && break; sleep 0.05; done; ${then}`, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 60_000, settings: {}, winterHome: home,
    ...(o.roots !== undefined ? { writableRoots: o.roots } : {}), ...(o.denyWriteRegexes !== undefined ? { denyWriteRegexes: o.denyWriteRegexes } : {}), ...(o.signal !== undefined ? { signal: o.signal } : {}),
    onStdout: (c: Buffer) => { out += c.toString(); if (out.includes("UP\n")) upNow(); }, onStderr: (c: Buffer) => { out += c.toString(); },
  }).then((r) => ({ exit: r.exitCode, out, heldGone: r.heldGone ?? [], quarantined: r.quarantined ?? [] }));
  return { up, go: () => writeFileSync(gate, ""), said };
}
const PROTECTED = [".claude/agents", ".claude/commands", ".idea", ".vscode", ".winter"];
/** Tries to write in each protected folder, to make it anew and to move it: says so if one worked. (`mv` copies what it can't move across a mount: its copy is cleared away.) */
const tries = (at = ".", to = "moved"): string => PROTECTED.map((p) => `(mkdir -p '${at}/${p}' && echo x > '${at}/${p}/new.json') 2>/dev/null && echo 'WROTE ${p}'; mv '${at}/${p}' '${at}/${to}' 2>/dev/null && echo 'MOVED ${p}'; rm -rf '${at}/${to}'`).join("; ") + "; echo tried";

describe.skipIf(!ready)("a command leaves the project as it was", () => {
  for (const git of [true, false]) test(`${git ? "in a git repository" : "in a plain folder"}: the listing is the same after it, and a write to the protected names is refused in it`, async () => {
    const p = project(git), c = start(p.cwd, p.home, tries());
    await c.up;
    const during = listing(p.cwd);
    c.go();
    expect(await c.said).toEqual({ exit: 0, out: "UP\ntried\n", heldGone: [], quarantined: [] });
    expect(during).toEqual(expect.arrayContaining(PROTECTED));
    expect([listing(p.cwd), listing(join(p.home, "sandbox-runs"))]).toEqual([p.before, []]);
  }, 90_000);

  test("what it makes itself stays, and so does a folder of the person's with something in it", async () => {
    const p = project();
    mkdirSync(join(p.cwd, ".vscode"));
    writeFileSync(join(p.cwd, ".vscode", "settings.json"), "{}");
    const c = start(p.cwd, p.home, "mkdir out; echo a > out/a.txt");
    c.go();
    await c.said;
    expect(listing(p.cwd)).toEqual([".vscode", ".vscode/settings.json", "README.md", "out", "out/a.txt"]);
  }, 90_000);

  for (const first of ["the one that started first", "the one that started second"] as const) test(`two commands at once, ${first} ends first: the other's protected names stay held to its end, and after both nothing is left`, async () => {
    const p = project(), one = start(p.cwd, p.home, first === "the one that started first" ? "true" : tries());
    await one.up;
    const two = start(p.cwd, p.home, first === "the one that started first" ? tries() : "true");
    await two.up;
    const [a, b] = first === "the one that started first" ? [one, two] : [two, one];
    a.go();
    await a.said;
    expect(listing(p.cwd)).toEqual(expect.arrayContaining(PROTECTED));
    b.go();
    expect(await b.said).toEqual({ exit: 0, out: "UP\ntried\n", heldGone: [], quarantined: [] });
    expect([listing(p.cwd), listing(join(p.home, "sandbox-runs"))]).toEqual([p.before, []]);
  }, 90_000);

  test("many commands one after another and beside each other in one project: every one is protected, and nothing is left", async () => {
    const p = project();
    // (Each line moves to a name of its own: the project is one, so a copy one of them clears away would be another's too.)
    const line = async (name: string): Promise<void> => { for (let i = 0; i < 6; i++) { const c = start(p.cwd, p.home, tries(".", `moved-${name}`)); c.go(); expect(await c.said).toEqual({ exit: 0, out: "UP\ntried\n", heldGone: [], quarantined: [] }); } };
    await Promise.all(["a", "b", "c", "d"].map(line));
    expect([listing(p.cwd), listing(join(p.home, "sandbox-runs"))]).toEqual([p.before, []]);
  }, 120_000);

  test("a command of another home in the folder above, whose host's pattern holds the folders: they stay held to its end; then this home's next command takes them away", async () => {
    const p = project(), sub = join(p.cwd, "sub"), other = temp();
    mkdirSync(sub);
    const inner = start(sub, p.home, "true");
    await inner.up;
    const outer = start(p.cwd, other, `(echo x > sub/.vscode/new.json) 2>/dev/null && echo WROTE; (rmdir sub/.vscode) 2>/dev/null && echo REMOVED; echo tried`, { denyWriteRegexes: [`^${p.cwd}/(.*/)?\\.vscode$`] });
    await outer.up;
    inner.go();
    await inner.said;
    expect(existsSync(join(sub, ".vscode"))).toBe(true);
    outer.go();
    expect(await outer.said).toEqual({ exit: 0, out: "UP\ntried\n", heldGone: [], quarantined: [] });
    const next = start(sub, p.home, "true");
    next.go();
    await next.said;
    expect(listing(p.cwd)).toEqual(["README.md", "sub"]);
  }, 90_000);

  test("a command that is stopped leaves nothing", async () => {
    const p = project(), stop = new AbortController(), c = start(p.cwd, p.home, "true", { signal: stop.signal });
    await c.up;
    stop.abort();
    await c.said;
    expect(listing(p.cwd)).toEqual(p.before);
  }, 90_000);

  test("the runtime's process dies under a command: the next command in this home, in whatever project, takes the folders away", async () => {
    const p = project(), elsewhere = project();
    const script = `const { runCommand } = await import(${JSON.stringify(join(import.meta.dir, "spawn.ts"))}); await runCommand({ command: "echo UP; sleep 60", cwd: ${JSON.stringify(p.cwd)}, env: process.env, timeoutMs: 60000, settings: {}, winterHome: ${JSON.stringify(p.home)}, onStdout: (c) => process.stdout.write(c), onStderr: () => {} });`;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toContain("UP");
    child.kill("SIGKILL");
    await child.exited;
    expect(listing(p.cwd)).toEqual(expect.arrayContaining(PROTECTED));
    // Its command ends with it, a moment later: a folder still mounted then is left to the start after that.
    for (let i = 0; i < 40 && listing(p.cwd).length > p.before.length; i++) {
      const c = start(elsewhere.cwd, p.home, "true");
      c.go();
      await c.said;
      await Bun.sleep(50);
    }
    expect([listing(p.cwd), listing(elsewhere.cwd), listing(join(p.home, "sandbox-runs"))]).toEqual([p.before, elsewhere.before, []]);
  }, 90_000);

  test("a folder mounted in a sandbox that claims nothing (an older runtime's) stays until that one ends", async () => {
    const cwd = temp(), path = join(cwd, ".vscode");
    mkdirSync(path);
    const made = [{ path, ...folderId(path)! }];
    const old = Bun.spawn([findBwrap()!, "--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", cwd, cwd, "--ro-bind", path, path, "--", "/bin/sh", "-c", "echo UP; sleep 60"], { stdout: "pipe", stderr: "inherit" });
    expect(new TextDecoder().decode((await old.stdout.getReader().read()).value)).toContain("UP");
    expect(putAwayFolders(made)).toEqual(made);
    old.kill("SIGKILL");
    await old.exited;
    for (let i = 0; i < 40 && putAwayFolders(made).length > 0; i++) await Bun.sleep(50);
    expect(existsSync(path)).toBe(false);
  }, 30_000);
});
