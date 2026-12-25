// The empty folders a command's sandbox holds: a claim keeps one there, and an end takes away only what its own start made, while it is empty and held by nobody.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claimFolders, folderId, putAwayFolders, type MadeFolder } from "./folder-claims.ts";
import { beginLinuxRun, recoverCrashedLinuxRuns, sweepLinuxRuns, type LinuxRunRoots } from "./linux-runs.ts";

const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const temp = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-claims-"))); temps.push(d); return d; };
/** Makes the folders (and the levels above them) and says what was made, top first. */
function make(root: string, ...rels: string[]): MadeFolder[] {
  const out: MadeFolder[] = [];
  const one = (p: string): void => {
    if (existsSync(p)) return;
    one(dirname(p));
    mkdirSync(p);
    out.push({ path: p, ...folderId(p)! });
  };
  for (const rel of rels) one(join(root, rel));
  return out;
}
const NAMES = [".claude/agents", ".claude/commands", ".idea", ".vscode"];
const check = (r: LinuxRunRoots) => { const folders = new Set(NAMES.map((n) => join(r.cwd, n))); return { protectedPaths: folders, folders, roots: [r.cwd, ...r.writableRoots] }; };

describe.skipIf(process.platform === "win32")("a folder made for a command", () => {
  test("goes at its end with the levels made for it, and nothing else does", () => {
    const p = temp();
    mkdirSync(join(p, "mine"));
    expect(putAwayFolders(make(p, ...NAMES))).toEqual([]);
    expect(readdirSync(p)).toEqual(["mine"]);
  });

  test("stays when something was put in it, when another folder stands there now, and behind a link", () => {
    const p = temp(), made = make(p, ...NAMES);
    writeFileSync(join(p, ".vscode", "settings.json"), "{}");
    writeFileSync(join(p, ".claude", "notes.md"), "");
    rmdirSync(join(p, ".idea"));
    mkdirSync(join(p, "elsewhere"));
    symlinkSync("elsewhere", join(p, ".idea"));
    expect(putAwayFolders(made)).toEqual([]);
    expect(readdirSync(p).sort()).toEqual([".claude", ".idea", ".vscode", "elsewhere"]);
    expect(readdirSync(join(p, ".claude"))).toEqual(["notes.md"]);
    const other = make(p, "other");
    expect(putAwayFolders([{ ...other[0]!, ino: other[0]!.ino + 1 }])).toEqual([]);
    expect(existsSync(join(p, "other"))).toBe(true);
  });

  test("stays while any command claims it, with the levels above it, and goes once the last one lets go", () => {
    const p = temp(), made = make(p, ...NAMES);
    const paths = NAMES.map((n) => join(p, n));
    const one = claimFolders(paths, new Set(paths)), two = claimFolders(paths, new Set(paths));
    expect([one.steady, two.steady]).toEqual([true, true]);
    one.release();
    expect(putAwayFolders(made).map((f) => f.path).sort()).toEqual([join(p, ".claude"), ...paths].sort());
    expect(readdirSync(p).sort()).toEqual([".claude", ".idea", ".vscode"]);
    two.release();
    expect(putAwayFolders(made)).toEqual([]);
    expect(readdirSync(p)).toEqual([]);
  });

  test("claimed too late: a start whose folder was put away in between is told to draw its sandbox again", () => {
    const p = temp(), made = make(p, ".vscode"), path = join(p, ".vscode");
    putAwayFolders(made);
    expect(claimFolders([path], new Set([path])).steady).toBe(false);
    // One that never was there, a file and a folder with something in it need no claim.
    writeFileSync(join(p, ".envrc"), "");
    mkdirSync(join(p, "full", "x"), { recursive: true });
    expect(claimFolders([path, join(p, ".envrc"), join(p, "full")], new Set([join(p, ".envrc"), join(p, "full")])).steady).toBe(true);
  });

  test("another process's claim counts, and is gone with the process", async () => {
    const p = temp(), made = make(p, ".vscode"), path = join(p, ".vscode");
    const script = `const { claimFolders } = await import(${JSON.stringify(join(import.meta.dir, "folder-claims.ts"))}); claimFolders([${JSON.stringify(path)}], new Set()); console.log("held"); setInterval(() => {}, 1000);`;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    expect(putAwayFolders(made)).toHaveLength(1);
    child.kill("SIGKILL");
    await child.exited;
    expect(putAwayFolders(made)).toEqual([]);
    expect(readdirSync(p)).toEqual([]);
  }, 20_000);
});

describe.skipIf(process.platform === "win32")("the runs of one home", () => {
  const run = (cwd: string, home: string, folders: MadeFolder[]) => beginLinuxRun({ unheld: [], quarantineRoot: join(home, "quarantine"), made: folders.map((f) => f.path), folders, claims: claimFolders(NAMES.map((n) => join(cwd, n)), new Set()), check, roots: { cwd, writableRoots: [] } });

  test("two commands in one project: whoever ends last leaves nothing, and until then both hold every folder", () => {
    for (const order of ["the maker first", "the maker last"] as const) {
      const p = temp(), home = temp();
      const maker = run(p, home, make(p, ...NAMES)), other = run(p, home, []);
      const [first, last] = order === "the maker first" ? [maker, other] : [other, maker];
      first();
      expect(readdirSync(p).sort()).toEqual([".claude", ".idea", ".vscode"]);
      last();
      expect([order, readdirSync(p), readdirSync(join(home, "sandbox-runs"))]).toEqual([order, [], []]);
    }
  });

  test("a command whose process died: the next start takes its folders away, whoever else is live", () => {
    const p = temp(), home = temp(), dead = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]).pid;
    mkdirSync(join(home, "sandbox-runs"), { mode: 0o700 });
    const record = join(home, "sandbox-runs", `${dead}-0-dead.json`);
    writeFileSync(record, JSON.stringify({ unheld: [], made: [], folders: make(p, ...NAMES), roots: { cwd: p, writableRoots: [] } }), { mode: 0o600 });
    const live = run(temp(), home, []);
    recoverCrashedLinuxRuns(join(home, "quarantine"), check);
    expect([readdirSync(p), existsSync(record)]).toEqual([[], true]);
    live();
    recoverCrashedLinuxRuns(join(home, "quarantine"), check);
    expect(readdirSync(join(home, "sandbox-runs"))).toEqual([]);
  });

  test("a session stopped by a signal leaves nothing either", () => {
    const p = temp(), home = temp();
    run(p, home, make(p, ...NAMES));
    sweepLinuxRuns();
    expect(readdirSync(p)).toEqual([]);
  });

  test("a note that names a folder its roots don't protect does nothing", () => {
    const p = temp(), home = temp(), folders = make(p, "mine");
    mkdirSync(join(home, "sandbox-runs"), { mode: 0o700 });
    writeFileSync(join(home, "sandbox-runs", "folders-1-x.json"), JSON.stringify({ folders, roots: { cwd: p, writableRoots: [] } }), { mode: 0o600 });
    recoverCrashedLinuxRuns(join(home, "quarantine"), check);
    expect(readdirSync(p)).toEqual(["mine"]);
  });
});
