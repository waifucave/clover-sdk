// The Seatbelt profile goes to `sandbox-exec` as a file (`-f`), never on the command line: a profile past the
// argument limit (about 1 MB) used to fail with E2BIG before anything ran. Rows, under the REAL sandbox-exec:
//   - a command with thousands of write denies runs, and the denied paths are still refused;
//   - the profile file is gone after the command, however it ended (success, failure, abort, spawn error);
//   - a sandboxed command cannot write the profile folder, even with the temp folder as a write root.
// Every path is inside a temp folder this file makes. Skipped (visibly) where there is no sandbox-exec.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { buildSeatbeltProfile, fitSeatbeltProfile, SEATBELT_PATH_FILTERS_BUDGET, seatbeltPathFilterCount } from "./profile.ts";
import { isSandboxAvailable, runCommand, SandboxUnavailableError, seatbeltProfileDir } from "./spawn.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());

/** The per-user temp folder, as `getconf` names it (every real run's profile allows its own entries). */
function userTemp(): string {
  return realpathSync(String(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout).trim());
}

function dir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** `count` plain write denies spread over `roots` (folders `deny-<i>`, most of them not there). */
function plainDenies(roots: readonly string[], count: number): string[] {
  return Array.from({ length: count }, (_, i) => join(roots[i % roots.length]!, `proj-${Math.floor(i / roots.length)}`, "deny"));
}

async function run(command: string, cwd: string, o: { writableRoots?: string[]; denyWritePaths?: string[]; signal?: AbortSignal; timeoutMs?: number } = {}) {
  let stdout = "", stderr = "";
  const r = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: o.timeoutMs ?? 600_000, settings: {}, onStdout: (c) => { stdout += c.toString(); }, onStderr: (c) => { stderr += c.toString(); }, ...o });
  return { ...r, stdout, stderr };
}

const profileFiles = (): string[] => readdirSync(seatbeltProfileDir());

describe("the Seatbelt profile as a file", () => {
  for (const count of [2000, 7000]) {
    t(
      `a ${count}-deny profile runs \`true\`; the denied paths are still refused and the others written${count > 2000 ? "; the roots left out are said and read-only" : ""}`,
      async () => {
        const base = dir("sbx-file-");
        const cwd = join(base, "cwd");
        mkdirSync(cwd);
        const roots = Array.from({ length: 7 }, (_, i) => join(base, `root-${i}`));
        for (const r of roots) mkdirSync(r);
        const denies = plainDenies(roots, count);
        // Some denied folders exist (a write inside one is refused), the rest don't (making one is refused).
        for (const d of denies.slice(0, 21)) mkdirSync(d, { recursive: true });
        const ok = await run("true", cwd, { writableRoots: roots, denyWritePaths: denies });
        expect({ exitCode: ok.exitCode, stderr: ok.stderr.slice(0, 400) }).toEqual({ exitCode: 0, stderr: "" });
        const leftOut = (ok.writeRootsLeftOut ?? []).filter((l) => l.reason === "too-many-mounts").map((l) => l.path);
        if (count <= 2000) expect(leftOut).toEqual([]);
        else expect(leftOut.length).toBeGreaterThan(0);
        expect(leftOut).not.toContain(cwd);
        const kept = roots.filter((r) => !leftOut.includes(r));
        expect(kept.length).toBeGreaterThan(0);
        // A few probes (each command compiles the whole profile again): denied paths in a kept root are refused, existing and missing; a left-out
        // root is read-only; a free path in a kept root is written.
        const keptDenies = denies.filter((d) => kept.some((r) => d.startsWith(`${r}/`)));
        const probes = [keptDenies[0]!, keptDenies.at(-1)!];
        for (const d of probes) {
          const r = await run(`mkdir -p '${d}' 2>/dev/null; echo x > '${d}/f' 2>/dev/null; test -e '${d}/f' && echo WROTE || echo REFUSED`, cwd, { writableRoots: roots, denyWritePaths: denies });
          expect(`${d} ${r.stdout.trim()}`).toBe(`${d} REFUSED`);
        }
        const free = join(kept[0]!, "free", "f");
        const lines = [`mkdir -p '${join(kept[0]!, "free")}' && echo x > '${free}' && echo WROTE`];
        if (leftOut.length > 0) lines.push(`echo x > '${join(leftOut[0]!, "f")}' 2>/dev/null && echo LEFT-WROTE`);
        const w = await run(`${lines.join("; ")}; true`, cwd, { writableRoots: roots, denyWritePaths: denies });
        expect(w.stdout.trim()).toBe("WROTE");
        expect(existsSync(free)).toBe(true);
      },
      1_800_000,
    );
  }

  t("a working directory whose protected paths alone are past the limit is refused, naming the limit", async () => {
    const cwd = dir("sbx-file-cwd-");
    const err = await run("true", cwd, { denyWritePaths: plainDenies([cwd], 7000) }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxUnavailableError);
    expect((err as Error).message).toContain(String(SEATBELT_PATH_FILTERS_BUDGET));
  }, 120_000);

  t("the compact profile and the split rules give the same verdict as the profile as drawn, renames of every enclosing folder included", () => {
    // Two identical layouts, MOSS-shaped (plain denies, some there, under 7 roots; held names at any depth; a `.moss` per root), one profile each:
    // as drawn with its long rules joined back into one (unsplit), as drawn (split), and compact. One script of probes runs under each.
    const verdicts: string[] = [];
    for (const shape of ["unsplit", "split", "compact"] as const) {
      // The layout is an entry of the per-user temp folder (set below, as every real run sets it), so a rename of each enclosing folder up to it is probed.
      const base = realpathSync(mkdtempSync(join(userTemp(), "sbx-verdict-")));
      const cwd = join(base, "cwd");
      const roots = Array.from({ length: 7 }, (_, i) => join(base, `root-${i}`));
      for (const r of [cwd, ...roots]) mkdirSync(r);
      const denies = plainDenies(roots, 1200);
      for (const d of denies.filter((_, i) => i % 5 === 0)) mkdirSync(d, { recursive: true });
      const held = [...roots.map((r) => `${r}/**/.moss`), "/**/.envrc", "/**/.husky"];
      const w = splitDenyPathsByGlobShape(held);
      const input = { cwd, writableRoots: roots, denyWritePaths: denies, denyWriteRegexes: w.regexes, denyWriteGlobFixedPrefixes: w.globFixedPrefixes, allowNetwork: false, darwinUserTempDir: userTemp(), ...(shape === "compact" ? { compact: true } : {}) };
      let profile = buildSeatbeltProfile(input);
      if (shape === "unsplit") profile = profile.replace(/\)\n\(deny file-write-unlink file-write-create\n/g, "\n");
      if (shape === "split") expect(profile).toMatch(/\)\n\(deny file-write-unlink file-write-create\n/);
      const probe: string[] = [];
      const tryIt = (cmd: string) => probe.push(`(${cmd}) >/dev/null 2>&1 && printf 1 || printf 0`);
      for (const d of denies.filter((_, i) => i % 97 === 0)) {
        tryIt(`mkdir -p '${d}'`);
        tryIt(`echo x > '${d}/f'`);
        tryIt(`rm -rf '${d}'`);
        // Every enclosing folder inside the root, renamed away and back.
        for (let a = dirname(d); roots.some((r) => a.startsWith(`${r}/`)); a = dirname(a)) tryIt(`mv '${a}' '${a}.away' && mv '${a}.away' '${a}'`);
      }
      for (const r of roots) {
        tryIt(`mkdir -p '${r}/x/.moss' && echo x > '${r}/x/.moss/f'`);
        tryIt(`echo x > '${r}/.envrc'`);
        tryIt(`mkdir -p '${r}/free/a' && echo x > '${r}/free/a/f'`);
        tryIt(`mv '${r}' '${r}.away' && mv '${r}.away' '${r}'`);
      }
      tryIt(`mv '${base}' '${base}.away' && mv '${base}.away' '${base}'`);
      tryIt(`echo x > '${join(cwd, "f")}'`);
      const file = join(base, "profile.sb");
      writeFileSync(file, profile);
      const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/bin/bash", "-c", probe.join("; ")], { cwd, encoding: "utf8", timeout: 600_000 });
      expect({ shape, status: r.status, stderr: String(r.stderr).slice(0, 300) }).toEqual({ shape, status: 0, stderr: "" });
      verdicts.push(String(r.stdout).replaceAll(base, "<base>"));
    }
    expect(verdicts[0]).toContain("0");
    expect(verdicts[0]).toContain("1");
    expect(verdicts[1]).toBe(verdicts[0]);
    expect(verdicts[2]).toBe(verdicts[0]);
  }, 1_800_000);

  t("the profile file is gone after the command: success, failure, abort, and a command that could not start", async () => {
    const cwd = dir("sbx-file-gone-");
    expect((await run("true", cwd)).exitCode).toBe(0);
    expect(profileFiles()).toEqual([]);
    expect((await run("exit 3", cwd)).exitCode).toBe(3);
    expect(profileFiles()).toEqual([]);
    const abort = new AbortController();
    const pending = run("sleep 30", cwd, { signal: abort.signal });
    setTimeout(() => abort.abort(), 300);
    await pending;
    expect(profileFiles()).toEqual([]);
    // A working directory that is gone when the command starts: it does not start.
    const gone = join(cwd, "not-there");
    await run("true", gone).catch(() => undefined);
    expect(profileFiles()).toEqual([]);
  }, 120_000);

  t("a root left out inside the per-user temp folder: its denies left out with it give the same verdict as kept, and nothing is allowed that the full profile refuses", () => {
    const temp = userTemp();
    for (const shape of ["alone", "holds-a-kept-root", "is-the-temp-folder"] as const) {
    // Three identical layouts, one per profile: the full profile (nothing left out, its long rules joined back into one), the fitted one (the
    // big root left out by `fitSeatbeltProfile` with a small budget, its denies with it), and the same root left out with its denies kept.
    const results: { label: string; verdicts: string[]; inLeftOut: boolean[] }[] = [];
    let leftOutSeen: string[] = [];
    for (const label of ["full", "fitted", "left-out-denies-kept"] as const) {
      const base = dir("sbx-lo-");
      const cwd = join(base, "cwd");
      // The root to be left out: a folder of the per-user temp folder itself (depth 1 there), holding most of the denies; the kept root beside
      // it, or inside it.
      // `is-the-temp-folder`: the left-out root is the per-user temp folder itself, holding the kept root (one of its entries) and another entry, `x`, that
      // holds the denies dropped with it; `x` is what the probes look at there (the temp folder itself is never renamed or written by a probe).
      const lo = shape === "is-the-temp-folder" ? temp : realpathSync(mkdtempSync(join(temp, "sbx-lo-root-")));
      const keep = shape === "alone" ? join(base, "keep") : shape === "holds-a-kept-root" ? join(lo, "keep") : realpathSync(mkdtempSync(join(temp, "sbx-lo-keep-")));
      const at = shape === "is-the-temp-folder" ? realpathSync(mkdtempSync(join(temp, "sbx-lo-x-"))) : lo;
      mkdirSync(cwd);
      if (shape !== "is-the-temp-folder") mkdirSync(keep);
      const loDenies = [join(at, "d1"), join(at, "d1b"), ...Array.from({ length: 200 }, (_, i) => join(at, `p${i}`, "x", "d2"))];
      mkdirSync(join(at, "d1"));
      writeFileSync(join(at, "d1b"), "x");
      for (const d of loDenies.slice(2, 12)) mkdirSync(d, { recursive: true });
      const keepDenies = [join(keep, "kd1"), join(keep, "q", "kd2")];
      mkdirSync(join(keep, "kd1"));
      const input = { cwd, writableRoots: [keep, lo], denyWritePaths: [...keepDenies, ...loDenies], allowNetwork: false, darwinUserTempDir: temp };
      let profile: string;
      if (label === "full") profile = buildSeatbeltProfile(input).replace(/\)\n\(deny file-write-unlink file-write-create\n/g, "\n");
      else {
        const all = seatbeltPathFilterCount(buildSeatbeltProfile({ ...input, compact: true }));
        const fit = fitSeatbeltProfile(input, all - 50);
        expect(fit.leftOut).toEqual([lo]);
        leftOutSeen = fit.leftOut;
        profile = label === "fitted" ? fit.profile : buildSeatbeltProfile({ ...input, compact: true, writableRoots: [keep] });
      }
      const probe: string[] = [];
      const inLeftOut: boolean[] = [];
      const tryIt = (cmd: string, inLo: boolean) => { probe.push(`(${cmd}) >/dev/null 2>&1 && printf 1 || printf 0`); inLeftOut.push(inLo); };
      for (const [root, denies, inLo] of [[at, loDenies.filter((_, i) => i < 4 || i % 50 === 0), true], [keep, keepDenies, false]] as const) {
        for (const d of denies) {
          tryIt(`mkdir -p '${d}'`, inLo);
          tryIt(`echo x > '${d}/f'`, inLo);
          tryIt(`echo x > '${d}'`, inLo);
          tryIt(`mv '${d}' '${d}.away' && mv '${d}.away' '${d}'`, inLo);
          for (let a = dirname(d); a.startsWith(`${root}/`); a = dirname(a)) tryIt(`mv '${a}' '${a}.away' && mv '${a}.away' '${a}'`, inLo);
          tryIt(`rm -rf '${d}'`, inLo);
        }
        tryIt(`mkdir -p '${root}/free/a' && echo x > '${root}/free/a/f'`, inLo);
        tryIt(`echo x > '${root}/top'`, inLo);
        tryIt(`mv '${root}' '${root}.away' && mv '${root}.away' '${root}'`, inLo);
      }
      tryIt(`echo x > '${join(cwd, "f")}'`, false);
      tryIt(`echo x > '${join(temp, `sbx-lo-plain-${label}`)}' && rm '${join(temp, `sbx-lo-plain-${label}`)}'`, false);
      const file = join(base, "profile.sb");
      writeFileSync(file, profile);
      const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/bin/bash", "-c", probe.join("; ")], { cwd, encoding: "utf8", timeout: 600_000 });
      expect({ label, status: r.status, stderr: String(r.stderr).slice(0, 300) }).toEqual({ label, status: 0, stderr: "" });
      results.push({ label, verdicts: String(r.stdout).split(""), inLeftOut });
      // Only folders this row made (never the temp folder itself).
      for (const d of shape === "is-the-temp-folder" ? [at, keep] : [lo]) rmSync(d, { recursive: true, force: true });
    }
    checkLeftOut(results, leftOutSeen);
    results.length = 0;
    }
  }, 1_800_000);

  function checkLeftOut(results: { label: string; verdicts: string[]; inLeftOut: boolean[] }[], leftOutSeen: string[]): void {
    expect(leftOutSeen.length).toBe(1);
    const [full, fitted, kept] = results as [typeof results[0], typeof results[0], typeof results[0]];
    expect(fitted.verdicts.length).toBe(full.verdicts.length);
    // The denies left out with the root decide nothing: the same verdict as with them kept, at every probe, but where the fitted profile refuses as
    // the full one does (the root itself, a deny now, is kept in place: with its denies kept and no deny of its own it could be renamed).
    const differs = fitted.verdicts.flatMap((v, i) => (v === kept.verdicts[i] || (v === "0" && full.verdicts[i] === "0") ? [] : [i]));
    expect(differs).toEqual([]);
    // Outside the left-out root, the same verdict as the full profile; inside it, never allowed where the full profile refuses.
    const outside = (v: typeof full) => v.verdicts.filter((_, i) => !full.inLeftOut[i]).join("");
    expect(outside(fitted)).toBe(outside(full));
    const looser = fitted.verdicts.flatMap((v, i) => (v === "1" && full.verdicts[i] === "0" ? [i] : []));
    expect(looser).toEqual([]);
    // And the probes mean something: the full profile allows some in the root and refuses some (its denies); left out, it allows less.
    const inside = (v: typeof full) => v.verdicts.filter((_, i) => full.inLeftOut[i]);
    expect(inside(full)).toContain("1");
    expect(inside(full)).toContain("0");
    expect(inside(fitted).filter((v) => v === "1").length).toBeLessThan(inside(full).filter((v) => v === "1").length);
  }

  t("a sandboxed command cannot write the profile folder, even with the temp folder as a write root", async () => {
    const cwd = dir("sbx-file-folder-");
    const folder = seatbeltProfileDir();
    const planted = join(folder, "planted.sb");
    const r = await run(
      `echo x > '${planted}' 2>/dev/null; mv '${folder}' '${folder}.moved' 2>/dev/null; rm -rf '${folder}' 2>/dev/null; test -e '${planted}' && echo WROTE; test -d '${folder}' && echo KEPT`,
      cwd,
      { writableRoots: [realpathSync(tmpdir())] },
    );
    expect(r.stdout.trim()).toBe("KEPT");
    expect(existsSync(planted)).toBe(false);
    expect(existsSync(`${folder}.moved`)).toBe(false);
  }, 120_000);
});
