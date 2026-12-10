// A bench, not a gate: which Seatbelt profile shapes `sandbox-exec` refuses to compile ("profile compilation failed", exit 65, fast)
// and which it compiles, so the profile can be kept under the limit. Each row runs `sandbox-exec -f <profile> /usr/bin/true` once
// with a 30 s cap and prints `SBX-LIMIT <shape> status=<exit> ms=<wall> stderr=<first line>`; a row that reaches the cap compiled past
// the point where the refusal comes (it is still compiling). Every path named in a profile is under a temp folder that is not written.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSeatbeltProfile } from "./profile.ts";
import { isSandboxAvailable } from "./spawn.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());

t("SBX-LIMIT: what sandbox-exec refuses to compile", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "sbx-limit-")));
  const row = (label: string, profile: string): void => {
    const file = join(base, `${label.replace(/[^a-z0-9]+/gi, "-")}.sb`);
    writeFileSync(file, profile);
    const started = performance.now();
    const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/usr/bin/true"], { timeout: 30_000, encoding: "utf8" });
    const ms = performance.now() - started;
    console.log(`SBX-LIMIT ${label} bytes=${Buffer.byteLength(profile)} status=${r.status ?? r.signal} ms=${ms.toFixed(0)} stderr=${String(r.stderr ?? "").split("\n")[0]}`);
  };
  const head = "(version 1)\n(allow default)\n";
  const p = (i: number) => `${base}/d-${i}/x`;
  for (const n of [4000, 8000, 12000, 16000, 24000]) row(`synthetic ${n} rules (deny file-write* (literal))`, head + Array.from({ length: n }, (_, i) => `(deny file-write* (literal "${p(i)}"))`).join("\n"));
  for (const n of [8000, 16000]) row(`synthetic ${n} rules (deny file-write* (subpath))`, head + Array.from({ length: n }, (_, i) => `(deny file-write* (subpath "${p(i)}"))`).join("\n"));
  for (const n of [8000, 16000, 24000]) row(`synthetic 1 rule of ${n} (literal) filters`, `${head}(deny file-write-unlink file-write-create\n${Array.from({ length: n }, (_, i) => `  (literal "${p(i)}")`).join("\n")})`);
  // A padded small profile: is the size alone the limit?
  row("synthetic 100 rules padded to 4 MB", head + Array.from({ length: 100 }, (_, i) => `(deny file-write* (literal "${p(i)}"))`).join("\n") + `\n;; ${"x".repeat(4_000_000)}\n`);
  // The built profile for 7 roots and 7,000 plain denies, as is and without its parts (attribution only).
  const roots = Array.from({ length: 7 }, (_, i) => join(base, `root-${i}`));
  for (const r of roots) mkdirSync(r);
  const denies = Array.from({ length: 7000 }, (_, i) => join(roots[i % 7]!, `proj-${Math.floor(i / 7)}`, "deny"));
  const built = buildSeatbeltProfile({ cwd: roots[0]!, writableRoots: roots.slice(1), denyWritePaths: denies, allowNetwork: false });
  const lines = built.split("\n");
  const isDenyFilter = (l: string) => /^  \((literal|subpath) "[^"]*proj-[^"]*"\)\)?$/.test(l);
  const isSingle = (l: string) => /^\(deny file-write\* file-write-unlink file-write-create \(subpath "[^"]*proj-/.test(l);
  console.log(`SBX-LIMIT built 7000: lines=${lines.length} single-rules=${lines.filter(isSingle).length} block-filters=${lines.filter(isDenyFilter).length}`);
  row("built 7000 as is", built);
  row("built 7000 without the single-path rules", lines.filter((l) => !isSingle(l)).join("\n"));
  row("built 7000 without the deny filters in multi-filter rules", lines.filter((l) => !isDenyFilter(l) || l.endsWith("))")).join("\n"));
  row("built 7000, first 3500 single-path rules only", (() => { let k = 0; return lines.filter((l) => !isSingle(l) || k++ < 3500).filter((l) => !isDenyFilter(l) || l.endsWith("))")).join("\n"); })());
  expect(built.length).toBeGreaterThan(0);
}, 900_000);
