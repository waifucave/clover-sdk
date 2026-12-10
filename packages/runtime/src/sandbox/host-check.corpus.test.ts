// A recorded table of the host-code check's verdicts (`hostCodePathAllowed`): a fixed layout of folders, files and links made in a temp
// folder (existing and missing denied paths, denies under a linked folder, a link chain, a dangling link, a relative link, glob denies),
// and every probe path under it asked for read and write, with the denies given by the settings and by the host's list. The verdicts are
// recorded by position (the temp folder's name changes each run), so the table proves the same verdict for every probe.
// Recorded with `RECORD_HOST_CHECK_CORPUS=1 bun test <this file>` on the code it guards.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCodePathAllowed, installHostCodeProtection } from "./host-code-protection.ts";

const CORPUS = join(import.meta.dir, "__corpus__", "host-check.json");
const recording = process.env.RECORD_HOST_CHECK_CORPUS === "1";

function layout(base: string): void {
  for (const d of ["real/a/b/c", "real/p0/.git/hooks", "real/p1/.moss", "real/p2/src", "other/x", "denied/inside"]) mkdirSync(join(base, d), { recursive: true });
  for (const f of ["real/a/b/c/file", "real/p0/.git/config", "real/p1/.moss/settings.json", "real/p2/src/main.ts", "denied/inside/secret", "other/x/f"]) writeFileSync(join(base, f), "x");
  symlinkSync(join(base, "real"), join(base, "link"));
  symlinkSync(join(base, "link"), join(base, "link2"));
  symlinkSync(join(base, "nowhere"), join(base, "dangling"));
  symlinkSync("p2/src", join(base, "real", "rel"));
  symlinkSync(join(base, "denied"), join(base, "real", "to-denied"));
}

const DENIES = (b: string): string[] => [
  join(b, "denied"),
  join(b, "real", "p0", ".git", "hooks"),
  join(b, "real", "p0", ".git", "config"),
  join(b, "real", "missing", "x"),
  join(b, "link", "p2", "src", "gone", "deep"),
  join(b, "link2", "a", "b", "c", "file"),
  join(b, "dangling", "y"),
  join(b, "not-there"),
  `${b}/**/.moss`,
  `${b}/real/*/secret`,
];

const PREFIXES = ["real", "link", "link2", "dangling", "missing-root", "other", "denied", "real/to-denied", "real/rel"];
const TAILS = ["", "a", "a/b/c/file", "a/new", "p0/.git/hooks/pre-commit", "p0/.git/config", "p0/.git/other", "p1/.moss/settings.json", "p1/.moss", "p2/src/main.ts", "p2/src/gone/deep/z", "missing/x", "missing/x/y", "missing/z", "inside/secret", "x/f", "y", "secret", "q/secret"];

function verdicts(base: string): string {
  const probes = PREFIXES.flatMap((p) => TAILS.map((t) => (t === "" ? join(base, p) : join(base, p, t))));
  const out: string[] = [];
  const settings = { filesystem: { denyWrite: DENIES(base), denyRead: DENIES(base) } };
  for (const access of ["write", "read"] as const) out.push(probes.map((p) => (hostCodePathAllowed(p, access, settings, base) ? "1" : "0")).join(""));
  const lease = installHostCodeProtection({ revision: 0, denyReadPaths: DENIES(base), denyWritePaths: DENIES(base) });
  try {
    for (const access of ["write", "read"] as const) out.push(probes.map((p) => (hostCodePathAllowed(p, access, undefined, base) ? "1" : "0")).join(""));
  } finally {
    lease.close();
  }
  return out.join("|");
}

test("the recorded host-code check table: the same verdict for every probe path", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "host-check-corpus-")));
  try {
    layout(base);
    const v = verdicts(base);
    if (recording) {
      writeFileSync(CORPUS, `${JSON.stringify({ verdicts: v }, null, 1)}\n`);
      return;
    }
    const recorded = (JSON.parse(readFileSync(CORPUS, "utf8")) as { verdicts: string }).verdicts;
    expect(v).toBe(recorded);
    // Not trivial: both verdicts occur in every quarter.
    for (const q of v.split("|")) {
      expect(q).toContain("0");
      expect(q).toContain("1");
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 120_000);
