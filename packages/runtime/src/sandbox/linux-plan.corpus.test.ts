// A recorded input -> output table for the Linux sandbox's plan: `linuxSandboxListsFor` (the lists) and `buildBwrapPlan` (bubblewrap's
// arguments) over generated homes: few roots and thousands of roots, plain, glob and regex denies on both sides, nested and missing
// denies, a home under a tmp-like folder, read denies with their glob entries. Every path lives under `/cr` (which does not exist), the
// walk is a fake over a generated tree, and the plan's file system is that tree: nothing here depends on the machine.
//
// Each row is kept as the SHA-256 of its exact output (the lists and the plan, as JSON), so the table proves the same output byte for
// byte; a changed row prints its input. Recorded with `RECORD_LINUX_PLAN_CORPUS=1 bun test <this file>` on the code it guards.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { buildBwrapPlan, type BwrapFs } from "./linux-bwrap.ts";
import { linuxSandboxListsFor, type SeatbeltProfileInput } from "./profile.ts";

const CORPUS = join(import.meta.dir, "__corpus__", "linux-plan.json");
const recording = process.env.RECORD_LINUX_PLAN_CORPUS === "1";

/** mulberry32: a small seeded generator, so every run draws the same rows. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Row {
  label: string;
  tree: Map<string, "dir" | "file">;
  input: SeatbeltProfileInput;
}

const HELD = [".git", ".husky", ".envrc", ".vscode", "package.json", ".moss", ".gitmodules", ".npmrc"];

function addPath(tree: Map<string, "dir" | "file">, path: string, kind: "dir" | "file"): void {
  const parts = path.split("/").filter((p) => p !== "");
  let at = "";
  for (let i = 0; i < parts.length - 1; i++) {
    at += `/${parts[i]}`;
    if (!tree.has(at)) tree.set(at, "dir");
  }
  tree.set(path, kind);
}

function generate(seed: number, o: { roots: number; plain: number; globs: number; reads: number; base: string; label: string }): Row {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const tree = new Map<string, "dir" | "file">();
  const roots = Array.from({ length: o.roots }, (_, i) => `${o.base}/r${i}`);
  for (const root of roots) addPath(tree, root, "dir");
  // A few projects per root (fewer when there are many roots), each with some of the held names in it, some nested.
  const projects = o.roots > 200 ? 1 : 3;
  for (const root of roots) {
    for (let k = 0; k < projects; k++) {
      const proj = `${root}/p${k}`;
      addPath(tree, `${proj}/src/main.ts`, "file");
      for (const n of HELD) if (r() < 0.4) addPath(tree, `${proj}/${n}`, n === "package.json" || n === ".envrc" || n === ".npmrc" ? "file" : "dir");
      if (r() < 0.3) addPath(tree, `${proj}/.git/hooks/pre-commit`, "file");
      if (r() < 0.2) addPath(tree, `${proj}/deep/a/b/.moss/x`, "file");
    }
  }
  const plain: string[] = [];
  for (let i = 0; i < o.plain; i++) {
    const root = pick(roots);
    const shape = r();
    // Existing and missing paths, under a root, nested in another deny, or outside every root.
    if (shape < 0.35) plain.push(`${root}/p${Math.floor(r() * projects)}/.git/hooks`);
    else if (shape < 0.6) plain.push(`${root}/p${Math.floor(r() * projects)}/${pick(HELD)}`);
    else if (shape < 0.8) plain.push(`${root}/missing-${i}/x`);
    else if (shape < 0.9) plain.push(`${root}`);
    else plain.push(`/cr/outside/o${i}`);
  }
  const globs: string[] = [];
  for (let i = 0; i < o.globs; i++) {
    const shape = r();
    if (shape < 0.4) globs.push(`/**/${pick(HELD)}`);
    else if (shape < 0.8) globs.push(`${pick(roots)}/**/.moss`);
    else globs.push(`${o.base}/**/.held-${i % 7}`);
  }
  const reads: string[] = [];
  for (let i = 0; i < o.reads; i++) reads.push(r() < 0.6 ? `${pick(roots)}/p0/.envrc` : `${o.base}/**/.secret-${i % 3}`);
  const w = splitDenyPathsByGlobShape([...plain, ...globs]);
  const rd = splitDenyPathsByGlobShape(reads);
  const input: SeatbeltProfileInput = {
    cwd: roots[0]!,
    writableRoots: roots.slice(1),
    denyWritePaths: w.paths,
    denyWriteRegexes: w.regexes,
    denyWriteGlobFixedPrefixes: w.globFixedPrefixes,
    denyReadPaths: rd.paths,
    denyReadRegexes: rd.regexes,
    denyReadGlobFixedPrefixes: rd.globFixedPrefixes,
    allowNetwork: r() < 0.5,
    ...(r() < 0.5 ? { home: o.base, winterHome: `${o.base}/.winter` } : {}),
  };
  return { label: o.label, tree, input };
}

function rows(): Row[] {
  const out: Row[] = [];
  let seed = 1;
  // Few roots, many shapes.
  for (let i = 0; i < 160; i++) out.push(generate(seed++, { roots: 1 + (i % 10), plain: (i * 7) % 60, globs: (i * 3) % 12, reads: i % 4, base: i % 2 === 0 ? "/cr/home/u" : "/cr/tmp/runner/home", label: `few-${i}` }));
  // A hundred roots.
  for (let i = 0; i < 12; i++) out.push(generate(seed++, { roots: 100, plain: 300 + i * 40, globs: 20 + i, reads: 3, base: i % 2 === 0 ? "/cr/home/u" : "/cr/tmp/runner/home", label: `hundred-${i}` }));
  // Thousands of roots under a tmp-like home (the CI shape), and a home of its own.
  out.push(generate(seed++, { roots: 2189, plain: 4867, globs: 2244, reads: 5, base: "/cr/tmp/runner/home", label: "thousands-tmp" }));
  out.push(generate(seed++, { roots: 1200, plain: 3000, globs: 600, reads: 5, base: "/cr/home/u", label: "thousands-home" }));
  return out;
}

const fakeFs = (tree: Map<string, "dir" | "file">): BwrapFs => {
  const children = new Map<string, string[]>();
  for (const p of tree.keys()) {
    const i = p.lastIndexOf("/");
    const parent = i <= 0 ? "/" : p.slice(0, i);
    const list = children.get(parent) ?? [];
    list.push(p.slice(i + 1));
    children.set(parent, list);
  }
  return { kind: (p) => tree.get(p) ?? null, list: (d, max) => { const l = [...(children.get(d) ?? [])].sort(); return max === undefined ? l : l.slice(0, max + 1); } };
};

/** The walk, over the tree: each regex's matches under the prefix, in a fixed order. */
const fakeExpand = (tree: Map<string, "dir" | "file">) => {
  const paths = [...tree.keys()].sort();
  return (prefix: string, regexes: readonly RegExp[]): string[][] => {
    const under = paths.filter((p) => p === prefix || p.startsWith(prefix === "/" ? "/" : `${prefix}/`));
    return regexes.map((re) => under.filter((p) => re.test(p)));
  };
};

function outputOf(row: Row): string {
  let lists: ReturnType<typeof linuxSandboxListsFor>;
  try {
    lists = linuxSandboxListsFor(row.input, fakeExpand(row.tree));
  } catch (err) {
    return `lists threw ${(err as Error).name}: ${(err as Error).message}`;
  }
  let plan: unknown;
  try {
    const p = buildBwrapPlan({ ...lists, cwd: row.input.cwd, allowNetwork: row.input.allowNetwork, disableUserns: true, seccomp: true, fs: fakeFs(row.tree) });
    plan = { args: p.args, held: p.held, unheld: p.unheld, readOnlyRoots: p.readOnlyRoots, leftOut: p.leftOut, allowBinds: p.allowBinds };
  } catch (err) {
    plan = `plan threw ${(err as Error).name}: ${(err as Error).message}`;
  }
  return JSON.stringify({ lists, plan });
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

test(
  "the recorded Linux plan table: the same lists and bubblewrap arguments for every row",
  () => {
    expect(existsSync("/cr")).toBe(false);
    const table = rows().map((row) => {
      const out = outputOf(row);
      return { label: row.label, bytes: out.length, sha256: sha(out) };
    });
    if (recording) {
      writeFileSync(CORPUS, `${JSON.stringify({ rows: table }, null, 1)}\n`);
      return;
    }
    const recorded = (JSON.parse(readFileSync(CORPUS, "utf8")) as { rows: { label: string; bytes: number; sha256: string }[] }).rows;
    expect(table.length).toBe(recorded.length);
    const changed = table.flatMap((t, i) => (t.sha256 === recorded[i]!.sha256 && t.label === recorded[i]!.label ? [] : [`${t.label}: ${t.bytes} bytes (recorded ${recorded[i]!.bytes})`]));
    expect(changed).toEqual([]);
    // The table is not trivial: most rows hold denies, and the large rows hold thousands of arguments.
    expect(table.filter((t) => t.bytes > 2000).length).toBeGreaterThan(100);
  },
  600_000,
);
