// What a command sees of its own working folder when a read pattern's walk there runs out of the command's allowance (bubblewrap only; prints, asserts nothing).
import { afterAll, describe, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { setPatternWalkBudgetForTest } from "./linux-bwrap.ts";
import type { SandboxSettings } from "./profile.ts";
import { linuxSandboxReady, runCommand } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-wm-${l}-`))); TEMP.push(d); return d; };
const bwrap = process.platform === "linux" && linuxSandboxReady();
const pad = (i: number) => String(i).padStart(4, "0");

/** A home-like folder: a note at the top, a project with a secret, a large folder (about 3,000 entries), one folder before it and one after it. */
function homeTree() {
  const h = temp("home");
  writeFileSync(join(h, "notes.txt"), "NOTES");
  mkdirSync(join(h, "proj", "src"), { recursive: true });
  writeFileSync(join(h, "proj", "src", "app.txt"), "APP");
  writeFileSync(join(h, "proj", ".env"), "SECRET-proj");
  mkdirSync(join(h, "aa"));
  writeFileSync(join(h, "aa", "ok.txt"), "OK-aa");
  for (let i = 0; i < 1500; i++) { mkdirSync(join(h, "big", `d${pad(i)}`), { recursive: true }); writeFileSync(join(h, "big", `d${pad(i)}`, "f.txt"), "F"); }
  mkdirSync(join(h, "zz"));
  writeFileSync(join(h, "zz", ".env"), "SECRET-zz");
  return h;
}
/** A project with a node_modules of about 3,000 entries. */
function projectTree() {
  const p = temp("proj");
  writeFileSync(join(p, "README.md"), "README");
  mkdirSync(join(p, "src"));
  writeFileSync(join(p, "src", "app.txt"), "APP");
  writeFileSync(join(p, ".env"), "SECRET-proj");
  mkdirSync(join(p, "zz"));
  writeFileSync(join(p, "zz", ".env"), "SECRET-zz");
  for (let i = 0; i < 1500; i++) { mkdirSync(join(p, "node_modules", `pkg${pad(i)}`), { recursive: true }); writeFileSync(join(p, "node_modules", `pkg${pad(i)}`, "index.js"), "PKG"); }
  return p;
}

async function look(label: string, root: string, files: Record<string, string>, denyRead: string[], budget: { maxVisited: number; maxMs: number }) {
  const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead } } } as never);
  const cats = Object.entries(files).map(([k, f]) => `cat '${join(root, f)}' >/dev/null 2>&1 && echo "R:${k}"`).join("; ");
  const command = `echo "LS:$(ls -A '${root}' 2>/dev/null | wc -l)"; ${cats}; echo X > '${join(root, "w.txt")}' 2>/dev/null && echo WROTE; echo end`;
  let out = "";
  setPatternWalkBudgetForTest(budget);
  try {
    const res = await runCommand({ command, cwd: root, env: { ...process.env, TMPDIR: root }, timeoutMs: 30_000, settings: {} as SandboxSettings, writableRoots: [root], ...d,
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { notWritable?: string[]; unfinishedReadWalks?: unknown[] };
    const read = Object.keys(files).filter((k) => out.includes(`R:${k}`));
    const ls = /LS:\s*(\d+)/.exec(out)?.[1] ?? "?";
    const report = JSON.stringify(res.unfinishedReadWalks ?? []).split(root).join("<root>");
    console.log(`walk-measure [${label}]: ls cwd=${ls} read=${JSON.stringify(read)} wrote=${out.includes("WROTE")} on disk=${existsSync(join(root, "w.txt"))} notWritable=${JSON.stringify((res.notWritable ?? []).map((p) => p.split(root).join("<root>")))} unfinishedReadWalks=${report.length > 600 ? `${report.slice(0, 600)}...(${report.length} chars)` : report} end=${out.includes("end")}`);
  } finally { setPatternWalkBudgetForTest(undefined); }
}

describe.skipIf(!bwrap)("measure: a read walk that runs out in the command's own folder (bubblewrap)", () => {
  const homeFiles = { notes: "notes.txt", app: "proj/src/app.txt", aa: "aa/ok.txt", far: "big/d1499/f.txt", "SECRET-proj": "proj/.env", "SECRET-zz": "zz/.env" };
  const small = { maxVisited: 300, maxMs: 60_000 };
  test("home as cwd and write root, `/**/.env`", async () => { const h = homeTree(); await look("home /**/.env", h, homeFiles, ["/**/.env"], small); }, 60_000);
  test("home as cwd and write root, `<home>/**/.env`", async () => { const h = homeTree(); await look("home <home>/**/.env", h, homeFiles, [`${h}/**/.env`], small); }, 60_000);
  test("home as cwd and write root, bounded `<home>/*/.env`", async () => { const h = homeTree(); await look("home <home>/*/.env", h, homeFiles, [`${h}/*/.env`], small); }, 60_000);
  test("home, the full allowance (control)", async () => { const h = homeTree(); await look("home /**/.env full allowance", h, homeFiles, ["/**/.env"], { maxVisited: 400_000, maxMs: 60_000 }); }, 60_000);
  const projFiles = { readme: "README.md", app: "src/app.txt", pkg: "node_modules/pkg1499/index.js", "SECRET-proj": ".env", "SECRET-zz": "zz/.env" };
  test("project with node_modules, `/**/.env`", async () => { const p = projectTree(); await look("project /**/.env", p, projFiles, ["/**/.env"], small); }, 60_000);
});
