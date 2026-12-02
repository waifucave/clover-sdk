// What the real Seatbelt does with HARD LINKS made from inside a sandboxed command, pinned so a macOS update that changes it fails here and not in a user's session. Measured 300 of 300 per cell on
// macOS 26 (own-path denied, folder-above denied, source outside every write root, source inside one, a settings deny-write file, the runtime's own carve-outs): `link(2)` from a source the command can't
// WRITE is refused with EPERM, whatever the lookup order or the listing done before, so a link is never a way to read a denied file or to write a held one. (A link made by the HOST, outside the
// sandbox, to a denied file is readable through its name: a host-made link is no worse than a copy of the file, so it is a fact of the table, not a row here.) A dozen fresh links per cell.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./spawn.ts";

const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && existsSync("/usr/bin/python3");
const TRIES = 12;
const MARK = "SECRETMARK";

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "winter-hl-")));
  const proj = join(base, "proj"), wr2 = join(base, "wr2"), outside = join(base, "outside"), tmp = join(base, "tmp");
  for (const d of [proj, wr2, outside, tmp, join(outside, "secdir"), join(proj, "psecdir")]) mkdirSync(d, { recursive: true });
  const run = async (script: string, denyRead: string[], denyWrite: string[]): Promise<string> => {
    let out = "";
    const r = await runCommand({
      command: script, cwd: proj, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, TMPDIR: tmp }, timeoutMs: 60_000,
      settings: { filesystem: { allowWrite: [proj, wr2] } } as never, denyReadPaths: denyRead, denyWritePaths: denyWrite, writableRoots: [wr2], onStdout: (s: string) => { out += s; },
    } as never);
    return out + ((r as { stdout?: string }).stdout ?? "");
  };
  return { base, proj, wr2, outside, run };
}

/** Python in the sandbox: `TRIES` fresh links from `src` into each `dst`, each then read (read rows) or written (write rows); prints one JSON of counters. */
const probe = (src: string, dsts: string[], mode: "read" | "write"): string => `python3 - <<'PY'
import os,json,errno,collections
src=${JSON.stringify(src)}; res={}
for d in ${JSON.stringify(dsts)}:
  r=collections.Counter()
  for v in ("plain","lookup-src-last","stat-src","listdir"):
    for i in range(${TRIES}):
      dst=f"{d}/x_{v}_{i}"
      try: os.link(src,dst); r["link:ok"]+=1
      except OSError as e: r["link:"+errno.errorcode.get(e.errno,str(e.errno))]+=1; continue
      try:
        if v=="lookup-src-last":
          try: open(src).read()
          except OSError: pass
        if v=="stat-src":
          try: os.stat(src)
          except OSError: pass
        if v=="listdir": os.listdir(d)
        ${mode === "read" ? `r["read:"+("content" if ${JSON.stringify(MARK)} in open(dst).read() else "empty")]+=1` : `open(dst,"a").write("X"); r["write:ok"]+=1`}
      except OSError as e: r["after:"+errno.errorcode.get(e.errno,str(e.errno))]+=1
  res[d]=dict(r)
print("RES",json.dumps(res))
PY`;

describe.skipIf(!darwin)("the real Seatbelt: a hard link made from inside a sandboxed command (a dozen tries per lookup order)", () => {
  const cells: Array<{ name: string; mode: "read" | "write"; src: (w: ReturnType<typeof world>) => string; deny: (src: string) => { read: string[]; write: string[] } }> = [
    { name: "read: own path denied, source outside every write root", mode: "read", src: (w) => join(w.outside, "sec.txt"), deny: (s) => ({ read: [s], write: [] }) },
    { name: "read: the folder above denied, source outside every write root", mode: "read", src: (w) => join(w.outside, "secdir", "k"), deny: (s) => ({ read: [join(s, "..")], write: [] }) },
    { name: "read: own path denied, source INSIDE a write root", mode: "read", src: (w) => join(w.proj, "psec.txt"), deny: (s) => ({ read: [s], write: [] }) },
    { name: "read: the folder above denied, source INSIDE a write root", mode: "read", src: (w) => join(w.proj, "psecdir", "k"), deny: (s) => ({ read: [join(s, "..")], write: [] }) },
    { name: "write: a deny-write file inside a write root", mode: "write", src: (w) => join(w.proj, "held-by-settings.txt"), deny: (s) => ({ read: [], write: [s] }) },
  ];
  for (const c of cells) {
    test(`${c.name}: every link is refused with EPERM, nothing is read or written through one`, async () => {
      const w = world();
      try {
        const src = c.src(w);
        writeFileSync(src, c.mode === "read" ? MARK : "ORIGINAL");
        chmodSync(src, 0o644);
        const before = statSync(src);
        const d = c.deny(src);
        const out = await w.run(probe(src, [w.proj, w.wr2], c.mode), d.read, d.write);
        console.log(`hard-link ${c.name}: ${out.replace(w.base, "<b>").replace(/\s+/g, " ").slice(0, 300)}`);
        const m = /RES (\{.*\})/.exec(out);
        expect(m).not.toBeNull();
        const res = JSON.parse(m![1]!) as Record<string, Record<string, number>>;
        for (const [dir, counts] of Object.entries(res)) {
          expect([dir, Object.keys(counts).sort()]).toEqual([dir, ["link:EPERM"]]);
          expect(counts["link:EPERM"]).toBe(4 * TRIES);
        }
        expect(readFileSync(src, "utf8")).toBe(c.mode === "read" ? MARK : "ORIGINAL"); // the source is untouched
        expect(statSync(src).ino).toBe(before.ino);
        expect(statSync(src).nlink).toBe(1); // no link was made
      } finally { rmSync(w.base, { recursive: true, force: true }); }
    });
  }

  test("control: a link from a source the command CAN write works and is readable (the rows above measure the deny, not a broken probe)", async () => {
    const w = world();
    try {
      const src = join(w.proj, "plain.txt");
      writeFileSync(src, MARK);
      const out = await w.run(probe(src, [w.wr2], "read"), [], []);
      const m = /RES (\{.*\})/.exec(out);
      expect(m).not.toBeNull();
      const counts = (JSON.parse(m![1]!) as Record<string, Record<string, number>>)[w.wr2]!;
      expect(counts["link:ok"]).toBe(4 * TRIES);
      expect(counts["read:content"]).toBe(4 * TRIES);
    } finally { rmSync(w.base, { recursive: true, force: true }); }
  });
});
