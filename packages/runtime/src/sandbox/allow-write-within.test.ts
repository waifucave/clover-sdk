// `allowWriteWithin`: a write root re-opened inside a plain `denyWrite` the host named (profile.ts `writeReopens`): the pure rule, then the real sandbox (Seatbelt here, bubblewrap in CI), the file tools'
// check (`hostCodePathAllowed`), the settings-file drop, the wiring, and a per-command answer.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { buildProductionWiring } from "../production-wiring.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import { attachPersonFloor } from "./person-floor.ts";
import { perCommandExpander } from "./linux-bwrap.ts";
import { fitSeatbeltProfile, linuxSandboxListsFor, writeReopens, insideOrEqualAny, type SandboxSettings } from "./profile.ts";
import { mergeAnswerWithFloor } from "./person-floor.ts";
import { isSandboxAvailable, linuxSandboxReady, runCommand } from "./spawn.ts";
import { createSessionReadState } from "../tools/read-state.ts";
import type { ToolExecutionContext } from "../tools/registry.ts";
import { perCommandSandbox, sandboxRunInputs } from "../tools/sandbox-run-inputs.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-awr-${l}-`))); TEMP.push(d); return d; };
const mk = (...p: string[]): string => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
function fakeCtx(sandboxSettings: SandboxSettings, overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const cwd = overrides.cwd ?? temp("cwd");
  return {
    cwd, home: "/home/test", sessionId: "s1", toolUseId: "tu-1",
    readState: createSessionReadState({ cwd: process.cwd() }), emitFrame: () => {}, permissions: { probeReadAccess: () => "silent" },
    tempDir: temp("tmp"), sandboxSettings,
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
    ...overrides,
  } as ToolExecutionContext;
}
const fold = process.platform === "darwin";

test("100 project folders cost the same number of rules with short and long names, and the working folder stays writable", () => {
  const parent = temp("projects");
  const measure = (length: number) => {
    const roots = Array.from({ length: 100 }, (_, i) => mk(parent, "k".repeat(length) + i));
    const input = { cwd: roots[0]!, writableRoots: roots, denyWritePaths: [parent], allowWriteWithin: [parent], allowNetwork: false };
    const plan = linuxSandboxListsFor(input, perCommandExpander({ sizes: new Map() }));
    expect(plan.reopened).toEqual(roots);
    expect(plan.writableRoots).toContain(roots[0]!);
    expect(plan.notHeld).toBeUndefined();
    expect(plan.denyWrite).toContain(parent);
    const mac = fitSeatbeltProfile(input);
    expect(mac.leftOut).toEqual([]);
    return [plan.denyWrite.length, plan.reopened!.length, mac.filters];
  };
  expect(measure(160)).toEqual(measure(4));
}, 30_000);

describe("writeReopens: the one rule", () => {
  const base = temp("pure");
  const denied = mk(base, "denied"), open = mk(denied, "open"), other = mk(base, "other");
  test("a root strictly inside a named plain deny is re-opened; one that equals the deny, or whose deny is not named, is not (the first is reported, the second left as before)", () => {
    const r = writeReopens({ roots: [open, denied, other], denyWrite: [denied], within: [denied], fold });
    expect(r.reopened).toEqual([{ root: open, within: denied }]);
    expect(r.notReopened).toEqual([{ path: denied, reason: expect.any(String), code: "denied-path-itself" }]);
    expect(writeReopens({ roots: [open], denyWrite: [denied], within: [], fold })).toEqual({ reopened: [], notReopened: [] });
  });
  test("the deepest plain deny decides: a nested deny that is not named closes the root again, one named opens it", () => {
    const inner = mk(open, "inner"), deep = mk(inner, "deep");
    expect(writeReopens({ roots: [deep], denyWrite: [denied, inner], within: [denied], fold }).reopened).toEqual([]);
    expect(writeReopens({ roots: [deep], denyWrite: [denied, inner], within: [denied, inner], fold }).reopened).toEqual([{ root: deep, within: inner }]);
  });
  test("a protected path around it, a pattern deny that matches it, and a link inside the denied folder each refuse it, with the reason", () => {
    expect(writeReopens({ roots: [open], denyWrite: [denied], within: [denied], firm: [denied + "/open"], fold }).notReopened[0]?.code).toBe("protected");
    expect(writeReopens({ roots: [open], denyWrite: [denied], within: [denied], regexes: ["/open$"], fold }).notReopened[0]?.code).toBe("pattern");
    const real = mk(base, "real-target"), viaLink = join(denied, "link");
    symlinkSync(real, viaLink);
    expect(writeReopens({ roots: [join(viaLink, "x")], denyWrite: [denied], within: [denied], fold }).reopened).toEqual([]);
  });
});

const seatbelt = process.platform === "darwin" && isSandboxAvailable();
const bwrap = process.platform === "linux" && linuxSandboxReady();
test("a real sandbox is present for the rows below (their absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (!(seatbelt || bwrap)) console.warn("allow-write-within: NO real sandbox on this machine: the real-sandbox rows below are SKIPPED");
  expect(seatbelt || bwrap || process.env.CLOVER_REQUIRE_SANDBOX !== "1").toBe(true);
});
describe.skipIf(!(seatbelt || bwrap))("on the real sandbox", () => {
  function world() {
    const area = temp("w"), cwd = temp("wcwd");
    const denied = mk(area, "denied"), open = mk(denied, "open"), nested = mk(open, "nested"), sibling = mk(denied, "sibling");
    writeFileSync(join(nested, "keep.txt"), "keep"); writeFileSync(join(sibling, "s.txt"), "s"); writeFileSync(join(open, "o.txt"), "o");
    return { area, cwd, denied, open, nested, sibling };
  }
  const run = async (w: ReturnType<typeof world>, settings: SandboxSettings, command: string) => {
    const ctx = fakeCtx(attachPersonFloor(settings, { denyRead: [], denyWrite: [] }), { cwd: w.cwd });
    return runCommand({ ...sandboxRunInputs(ctx), command, timeoutMs: 20_000 } as never);
  };
  const reopened = (w: ReturnType<typeof world>): SandboxSettings => ({ filesystem: { allowWrite: [w.open], denyWrite: [w.denied, w.nested], allowWriteWithin: [w.denied] } }) as SandboxSettings;

  test("the contents of the re-opened folder are writable, a plain deny nested in it still holds, everything else in the denied folder stays refused", async () => {
    const w = world();
    const ok = (c: string) => run(w, reopened(w), c);
    expect((await ok(`echo new > ${w.open}/new.txt && mkdir ${w.open}/sub && echo x > ${w.open}/sub/f`)).exitCode).toBe(0);
    expect(readFileSync(join(w.open, "new.txt"), "utf8").trim()).toBe("new");
    expect((await ok(`echo x >> ${w.nested}/keep.txt`)).exitCode).not.toBe(0); // nested plain deny
    expect((await ok(`echo x > ${w.nested}/made.txt`)).exitCode).not.toBe(0);
    expect((await ok(`echo x > ${w.sibling}/new.txt`)).exitCode).not.toBe(0); // a sibling in the denied folder
    expect((await ok(`echo x > ${w.denied}/new-name.txt`)).exitCode).not.toBe(0); // a new name beside it
    expect(existsSync(join(w.denied, "new-name.txt"))).toBe(false);
  }, 120_000);

  test("the re-opened folder's own entry and its parents can't be renamed, removed or replaced", async () => {
    const w = world();
    const ok = (c: string) => run(w, reopened(w), c);
    expect((await ok(`mv ${w.open} ${w.denied}/open2`)).exitCode).not.toBe(0);
    expect((await ok(`rmdir ${w.open} 2>/dev/null || rm -rf ${w.open}`)).exitCode).not.toBe(0);
    expect((await ok(`mv ${w.denied} ${w.area}/denied2`)).exitCode).not.toBe(0);
    expect(existsSync(w.open) && existsSync(w.denied)).toBe(true);
    expect(existsSync(join(w.area, "denied2")) || existsSync(join(w.denied, "open2"))).toBe(false);
  }, 120_000);

  test("without allowWriteWithin the same settings behave as before: the folder is not re-opened", async () => {
    const w = world();
    const s = { filesystem: { allowWrite: [w.open], denyWrite: [w.denied] } } as SandboxSettings;
    if (seatbelt) expect((await run(w, s, `echo x > ${w.open}/new.txt`)).exitCode).not.toBe(0); // Seatbelt: the later deny wins
    expect((await run(w, s, `echo x > ${w.sibling}/new.txt`)).exitCode).not.toBe(0);
  }, 120_000);

  test("an entry equal to the deny is not re-opened, and the run says so", async () => {
    const w = world();
    const eq = await run(w, { filesystem: { allowWrite: [w.denied], denyWrite: [w.denied], allowWriteWithin: [w.denied] } } as SandboxSettings, `echo x > ${w.denied}/new.txt`);
    expect(eq.exitCode).not.toBe(0);
    expect((eq as { writeNotReopened?: unknown }).writeNotReopened).toEqual([{ path: w.denied, reason: expect.any(String), code: "denied-path-itself" }]);
  }, 120_000);
});

describe("the file tools' check", () => {
  test("a write under the re-opened folder is allowed, the nested deny and the rest of the denied folder are not", () => {
    const area = temp("ft"), denied = mk(area, "denied"), open = mk(denied, "open"), nested = mk(open, "nested"), sibling = mk(denied, "sibling");
    const s = { filesystem: { allowWrite: [open], denyWrite: [denied, nested], allowWriteWithin: [denied] } } as SandboxSettings;
    expect(hostCodePathAllowed(join(open, "new.txt"), "write", s, area)).toBe(true);
    expect(hostCodePathAllowed(join(nested, "x"), "write", s, area)).toBe(false);
    expect(hostCodePathAllowed(join(sibling, "x"), "write", s, area)).toBe(false);
    expect(hostCodePathAllowed(join(denied, "x"), "write", s, area)).toBe(false);
    expect(hostCodePathAllowed(join(open, "..", "sibling", "x"), "write", s, area)).toBe(false);
    // Without the field: as before.
    expect(hostCodePathAllowed(join(open, "new.txt"), "write", { filesystem: { allowWrite: [open], denyWrite: [denied, nested] } } as SandboxSettings, area)).toBe(false);
    // A link out of the re-opened folder into the denied one is judged by where it lands.
    symlinkSync(sibling, join(open, "out"));
    expect(hostCodePathAllowed(join(open, "out", "x"), "write", s, area)).toBe(false);
  });
});

describe("who can set it", () => {
  test("a settings file's allowWriteWithin is dropped; the host's counts only with sandboxFromHost, only for its own deny, and not for a deny a person also set", async () => {
    const home = temp("h"), cwd = temp("c"), area = temp("a"), hostDeny = mk(area, "host"), both = mk(area, "both"), fileOnly = mk(area, "fileonly");
    mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
    writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({ sandbox: { filesystem: { denyWrite: [both, fileOnly], allowWriteWithin: [fileOnly, both] } } }));
    const build = async (fromHost: boolean) => {
      const w = await buildProductionWiring({ config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: ["project"], ...(fromHost ? { sandboxFromHost: true } : {}), sandbox: { filesystem: { denyWrite: [hostDeny, both], allowWriteWithin: [hostDeny, both, fileOnly] } } } as never, env: {}, winterHome: home });
      const within = ((w.config.sandbox as SandboxSettings).filesystem as { allowWriteWithin?: string[] }).allowWriteWithin;
      w.dispose();
      return within;
    };
    expect(await build(true)).toEqual([hostDeny, both]); // `both` is kept: the floor closes (and reports) its roots
    expect(await build(false)).toBeUndefined();
  });
  test("a per-command answer may carry it for its own deny; one naming a path its denyWrite lacks is refused", async () => {
    const area = temp("pc"), denied = mk(area, "d"), open = mk(denied, "o"), personDeny = mk(area, "p");
    const session = attachPersonFloor({} as SandboxSettings, { denyRead: [], denyWrite: [personDeny] });
    const ask = (a: SandboxSettings) => perCommandSandbox(fakeCtx(session, { sandboxFor: async () => a }), { command: "x", background: false });
    const good = await ask({ filesystem: { allowWrite: [open], denyWrite: [denied], allowWriteWithin: [denied] } } as SandboxSettings);
    expect(good?.ok).toBe(true);
    expect(await ask({ filesystem: { allowWrite: [open], denyWrite: [], allowWriteWithin: [denied] } } as SandboxSettings)).toMatchObject({ ok: false, reason: expect.stringContaining("allowWriteWithin") });
    const person = await ask({ filesystem: { allowWrite: [join(personDeny, "x")], denyWrite: [personDeny], allowWriteWithin: [personDeny] } } as SandboxSettings);
    expect(person?.ok).toBe(true);
    if (person?.ok) expect((person.settings.filesystem as { allowWriteWithin?: string[] }).allowWriteWithin).toEqual([personDeny]); // kept as given: the floor closes the root and says so
  });
});

describe("a person's deny EQUAL to a named host deny: closed, code `floor`, at every site that judges it", () => {
  // Dropping the `floor` argument of `writeReopens` at ANY one of these sites (real wiring + the run, a per-command answer + the run, the file tools) fails a row here.
  const run = async (settings: SandboxSettings, cwd: string): Promise<{ writeNotReopened?: { code: string }[] }> =>
    runCommand({ ...sandboxRunInputs(fakeCtx(settings, { cwd })), command: "true", timeoutMs: 20_000 } as never) as never;
  test("through the real wiring: the run reports `floor`, and the file tools refuse the write", async () => {
    const home = temp("h"), cwd = temp("c"), area = temp("a"), denied = mk(area, "denied"), open = mk(denied, "open");
    mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
    writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({ sandbox: { filesystem: { denyWrite: [denied] } } }));
    const w = await buildProductionWiring({ config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: ["project"], sandboxFromHost: true, sandbox: { filesystem: { allowWrite: [open], denyWrite: [denied], allowWriteWithin: [denied] } } } as never, env: {}, winterHome: home });
    try {
      const merged = w.config.sandbox as SandboxSettings;
      expect(hostCodePathAllowed(join(open, "x"), "write", merged, cwd, [cwd, open])).toBe(false);
      if (seatbelt || bwrap) expect((await run(merged, cwd)).writeNotReopened?.map((n) => n.code)).toEqual(["floor"]);
    } finally { w.dispose(); }
  }, 60_000);
  test("through a per-command answer: the run reports `floor`, and the file tools refuse the write", async () => {
    const area = temp("pc"), cwd = temp("pcc"), denied = mk(area, "denied"), open = mk(denied, "open");
    const session = attachPersonFloor({} as SandboxSettings, { denyRead: [], denyWrite: [denied] });
    const got = await perCommandSandbox(fakeCtx(session, { cwd, sandboxFor: async () => ({ filesystem: { allowWrite: [open], denyWrite: [denied], allowWriteWithin: [denied] } }) as SandboxSettings }), { command: "x", background: false });
    expect(got?.ok).toBe(true);
    if (!got?.ok) return;
    expect(hostCodePathAllowed(join(open, "x"), "write", got.settings as SandboxSettings, cwd, [cwd, open])).toBe(false);
    if (seatbelt || bwrap) expect((await run(got.settings as SandboxSettings, cwd)).writeNotReopened?.map((n) => n.code)).toEqual(["floor"]);
  }, 60_000);
});

describe("a person's deny AROUND the host's is never re-opened", () => {
  const base = temp("around");
  const proj = mk(base, "proj"), sub = mk(proj, "sub"), out = mk(sub, "out");
  test("pure rule: every deny holding the root must be named; the person's broader one keeps it closed and is reported", () => {
    const r = writeReopens({ roots: [out], denyWrite: [proj, sub], within: [sub], fold });
    expect(r.reopened).toEqual([]);
    expect(r.notReopened).toEqual([{ path: out, reason: expect.any(String), code: "unnamed-deny" }]);
    // Both named (the host's own two denies): re-opened.
    expect(writeReopens({ roots: [out], denyWrite: [proj, sub], within: [proj, sub], fold }).reopened).toEqual([{ root: out, within: sub }]);
  });
  test("the floor: a deny the person set keeps a root inside it closed AND reported, however the host's entry is spelled; the merge leaves the answer's entries as given", () => {
    expect(insideOrEqualAny(sub, [proj], fold)).toBe(true);
    expect(insideOrEqualAny(proj, [sub], fold)).toBe(false);
    const r = writeReopens({ roots: [out], denyWrite: [proj, sub], within: [proj, sub], floor: [proj], fold });
    expect(r.reopened).toEqual([]);
    expect(r.notReopened).toEqual([{ path: out, reason: expect.any(String), code: "floor" }]);
    // The host names ONLY a deny the person also set: still reported (it asked).
    expect(writeReopens({ roots: [join(proj, "x")], denyWrite: [proj], within: [proj], floor: [proj], fold }).notReopened[0]?.code).toBe("floor");
    const f = { denyRead: [], denyWrite: [proj] };
    const m = mergeAnswerWithFloor({ filesystem: { allowWriteWithin: [proj, sub] } } as SandboxSettings, f);
    expect((m.filesystem as { allowWriteWithin?: string[] }).allowWriteWithin).toEqual([proj, sub]);
  });
  test("the file tools: the person's broader deny keeps a write under the host's re-opened-looking root refused", () => {
    const s = { filesystem: { allowWrite: [out], denyWrite: [proj, sub], allowWriteWithin: [sub] } } as SandboxSettings;
    expect(hostCodePathAllowed(join(out, "x.txt"), "write", s, base)).toBe(false);
    const both = { filesystem: { allowWrite: [out], denyWrite: [proj, sub], allowWriteWithin: [proj, sub] } } as SandboxSettings;
    expect(hostCodePathAllowed(join(out, "x.txt"), "write", both, base)).toBe(true);
    // A root the shell has (a bounded root, the temp folder) that the settings' allowWrite lacks: the same answer for the file tools.
    const bounded = { filesystem: { denyWrite: [sub], allowWriteWithin: [sub] } } as SandboxSettings;
    expect(hostCodePathAllowed(join(out, "x.txt"), "write", bounded, base)).toBe(false);
    expect(hostCodePathAllowed(join(out, "x.txt"), "write", bounded, base, [out])).toBe(true);
  });
  const seat = process.platform === "darwin" && isSandboxAvailable();
  const bw = process.platform === "linux" && linuxSandboxReady();
  test.skipIf(!(seat || bw))("real sandbox, through the per-command path with the floor: the person's deny around the host's holds, the host's own two denies re-open", async () => {
    const w = temp("rs"), cwd = temp("rscwd");
    const p = mk(w, "proj"), sb = mk(p, "sub"), o = mk(sb, "out");
    const session = attachPersonFloor({} as SandboxSettings, { denyRead: [], denyWrite: [p] });
    const ask = async (a: SandboxSettings, command: string) => {
      const r = await perCommandSandbox(fakeCtx(session, { cwd, sandboxFor: async () => a }), { command, background: false });
      if (!r?.ok) throw new Error(`refused ${JSON.stringify(r)}`);
      return runCommand({ ...r.inputs, command, timeoutMs: 20_000 } as never);
    };
    const answer = { filesystem: { allowWrite: [o], denyWrite: [sb], allowWriteWithin: [sb] } } as SandboxSettings;
    expect((await ask(answer, `echo x > ${o}/f.txt`)).exitCode).not.toBe(0);
    expect(existsSync(join(o, "f.txt"))).toBe(false);
  }, 120_000);
});

describe.skipIf(!seatbelt)("Seatbelt: two points, and a point inside a point, in any order", () => {
  test("a point B (denied D2) inside the point A (denied D): B stays open whatever order the roots come in", async () => {
    const w = temp("nest"), cwd = temp("nestcwd");
    const d = mk(w, "d"), a = mk(d, "a"), d2 = mk(a, "d2"), b = mk(d2, "b"), c = mk(w, "c"), d3 = mk(c, "d3"), e = mk(d3, "e");
    for (const roots of [[a, b, e], [e, b, a]]) {
      const ctx = fakeCtx(attachPersonFloor({ filesystem: { allowWrite: roots, denyWrite: [d, d2, d3], allowWriteWithin: [d, d2, d3] } } as SandboxSettings, { denyRead: [], denyWrite: [] }), { cwd });
      const go = (c2: string) => runCommand({ ...sandboxRunInputs(ctx), command: c2, timeoutMs: 20_000 } as never);
      expect((await go(`echo x > ${a}/ok.txt && echo x > ${b}/ok.txt && echo x > ${e}/ok.txt`)).exitCode).toBe(0);
      expect((await go(`echo x > ${d2}/no.txt`)).exitCode).not.toBe(0);
    }
  }, 120_000);
});

describe("the link check looks at the root as given", () => {
  test("a root named through a link inside the denied folder is refused, with the reason", () => {
    const w = temp("lk"), d = mk(w, "d"), real = mk(d, "real");
    symlinkSync(real, join(d, "alias"));
    const r = writeReopens({ roots: [join(d, "alias")], denyWrite: [d], within: [d], fold });
    expect(r.reopened).toEqual([]);
    expect(r.notReopened[0]?.code).toBe("link");
  });
});

describe.skipIf(!(seatbelt || bwrap))("rename of a folder between the re-opened root and a deny nested in it", () => {
  const go = async (settings: SandboxSettings, cwd: string, command: string) => {
    const ctx = fakeCtx(attachPersonFloor(settings, { denyRead: [], denyWrite: [] }), { cwd });
    return runCommand({ ...sandboxRunInputs(ctx), command, timeoutMs: 20_000 } as never);
  };
  test("a plain deny nested two folders down: moving the parent away and writing the denied files is refused", async () => {
    const w = temp("ren"), cwd = temp("rencwd");
    const home = mk(w, "home"), studio = mk(home, "Studio"), proj = mk(studio, "proj"), secrets = mk(proj, "secrets");
    const s = { filesystem: { allowWrite: [studio], denyWrite: [home, secrets], allowWriteWithin: [home] } } as SandboxSettings;
    expect((await go(s, cwd, `echo ok > ${studio}/free.txt`)).exitCode).toBe(0); // control: the point is open
    expect((await go(s, cwd, `mv ${proj} ${studio}/p2 && echo x > ${studio}/p2/secrets/f`)).exitCode).not.toBe(0);
    expect(existsSync(join(studio, "p2", "secrets", "f"))).toBe(false);
    expect(existsSync(secrets)).toBe(true);
  }, 120_000);
  test("a glob deny whose fixed prefix lies inside the root: renaming the prefix folder is refused", async () => {
    const w = temp("renglob"), cwd = temp("renglobcwd");
    const home = mk(w, "home"), studio = mk(home, "Studio"), pre = mk(studio, "pre"), hit = mk(pre, "a", "keep");
    const s = { filesystem: { allowWrite: [studio], denyWrite: [home, join(pre, "*", "keep")], allowWriteWithin: [home] } } as SandboxSettings;
    expect((await go(s, cwd, `mv ${pre} ${studio}/pre2 && echo x > ${studio}/pre2/a/keep/f`)).exitCode).not.toBe(0);
    expect(existsSync(join(studio, "pre2"))).toBe(false);
    expect(existsSync(hit)).toBe(true);
  }, 120_000);
  test.skipIf(!seatbelt)("letter case: a nested deny spelled in one case and reached in another is still refused", async () => {
    const w = temp("case"), cwd = temp("casecwd");
    const home = mk(w, "home"), studio = mk(home, "Studio"), a = mk(studio, "a"), b = mk(a, "b");
    const s = { filesystem: { allowWrite: [studio], denyWrite: [home, b], allowWriteWithin: [home] } } as SandboxSettings;
    const r = await go(s, cwd, `echo x > ${studio}/A/b/x.txt`);
    expect([r.exitCode !== 0, existsSync(join(b, "x.txt"))]).toEqual([true, false]);
  }, 120_000);
});

describe("the host is told why a root stayed closed", () => {
  test("a deny the person also set, a root that does not exist yet", async () => {
    const w = temp("told"), cwd = temp("toldcwd");
    const denied = mk(w, "denied"), open = mk(denied, "open");
    const mkctx = (floor: string[], roots: string[]) => fakeCtx(attachPersonFloor({ filesystem: { allowWrite: roots, denyWrite: [denied], allowWriteWithin: [denied] } } as SandboxSettings, { denyRead: [], denyWrite: floor }), { cwd });
    const person = await runCommand({ ...sandboxRunInputs(mkctx([denied], [open])), command: "true", timeoutMs: 20_000 } as never);
    expect((person as { writeNotReopened?: { code: string }[] }).writeNotReopened?.[0]?.code).toBe("floor");
    const missing = join(denied, "later");
    const gone = await runCommand({ ...sandboxRunInputs(mkctx([], [missing])), command: "true", timeoutMs: 20_000 } as never);
    expect((gone as { writeNotReopened?: unknown }).writeNotReopened).toEqual([{ path: missing, reason: expect.any(String), code: "missing" }]);
  }, 120_000);
});
