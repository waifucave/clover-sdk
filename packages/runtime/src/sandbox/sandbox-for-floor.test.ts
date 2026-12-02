// A per-command sandbox answer (`sandboxFor`) can narrow what the person and the policy set, never drop it (`sandbox/person-floor.ts`). Unit rows for the merge (every field), then real-sandbox rows
// (Seatbelt here, bubblewrap in CI) for a deny from a settings file, a rule-derived deny and a managed one, in process and through the embedded Worker.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, WINTER_BRAND, type SdkMessage } from "@waifucave/clover-agent-sdk";
import { spawnEmbeddedWorker } from "../embedded-host.ts";
import { attachPersonFloor, mergeAnswerWithFloor, personFloorOf, SANDBOX_FIELD_POLICY, SANDBOX_FILESYSTEM_FIELD_POLICY, type PersonFloor } from "./person-floor.ts";
import { tightenOnlySandbox } from "../../../sdk/src/settings/resolve.ts";
import type { SandboxSettings } from "./profile.ts";
import type { SandboxFor } from "./launcher.ts";
import { isSandboxAvailable, linuxSandboxReady, runCommand } from "./spawn.ts";
import { createSessionReadState } from "../tools/read-state.ts";
import type { ToolExecutionContext } from "../tools/registry.ts";
import { perCommandSandbox } from "../tools/sandbox-run-inputs.ts";
import "../tools/impl/bash.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (label: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-floor-${label}-`))); TEMP.push(d); return d; };
const floor = (o: Partial<PersonFloor> = {}): PersonFloor => ({ denyRead: [], denyWrite: [], ...o });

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

describe("mergeAnswerWithFloor: field by field", () => {
  test("denies are a union; allows inside a floor deny can't be named in the answer's `within`; tightenings stay; a copy keeps the floor", () => {
    const f = floor({ denyRead: ["/p/secret"], denyWrite: ["/p/fixed"], enabled: true, autoAllowBashIfSandboxed: false, denyLaunchServices: true, allowGitConfig: false, enforceWriteRootsInFileTools: true });
    const answer = { filesystem: { denyRead: ["/h/own"], denyWrite: ["/h/own-w"], allowRead: ["/p/secret/x", "/h/own/y"], allowReadWithin: ["/p/secret", "/h/own"], allowGitConfig: true }, autoAllowBashIfSandboxed: true } as SandboxSettings;
    const m = mergeAnswerWithFloor(answer, f);
    expect(m.filesystem?.denyRead).toEqual(["/h/own", "/p/secret"]);
    expect(m.filesystem?.denyWrite).toEqual(["/h/own-w", "/p/fixed"]);
    expect(m.filesystem?.allowReadWithin).toEqual(["/h/own"]); // the person's deny takes no allow
    expect(m.filesystem?.allowRead).toEqual(["/p/secret/x", "/h/own/y"]); // the allow stays named; it counts nowhere inside the person's deny (the sandbox decides by allowReadWithin)
    expect(m.filesystem?.allowGitConfig).toBe(false);
    expect(m.filesystem?.enforceWriteRootsInFileTools).toBe(true);
    expect(m.autoAllowBashIfSandboxed).toBe(false);
    expect(m.denyLaunchServices).toBe(true);
    expect(m.enabled).toBe(true);
    expect(personFloorOf({ ...m })).toBe(f);
    expect(answer.filesystem?.denyRead).toEqual(["/h/own"]); // the answer is not changed
  });
  test("network: denied domains union; a floor allow list cuts the answer's, and is the answer's when it has none", () => {
    const f = floor({ network: { deniedDomains: ["bad.example"], allowedDomains: ["a.example", "b.example"] } });
    expect(mergeAnswerWithFloor({ network: { deniedDomains: ["x.example"], allowedDomains: ["b.example", "c.example"] } } as SandboxSettings, f).network).toEqual({ deniedDomains: ["x.example", "bad.example"], allowedDomains: ["b.example"] });
    expect(mergeAnswerWithFloor({} as SandboxSettings, f).network).toEqual({ deniedDomains: ["bad.example"], allowedDomains: ["a.example", "b.example"] });
  });
  test("an empty floor is attached and read back; settings without one have none", () => {
    const a = { filesystem: { denyRead: ["/x"] } } as SandboxSettings;
    expect(personFloorOf(attachPersonFloor({ enabled: true } as SandboxSettings, floor()))).toEqual(floor()); // an empty floor is still recorded
    expect(personFloorOf(a)).toBeUndefined();
  });
});

describe("perCommandSandbox keeps the session's floor", () => {
  test("the person's and the policy's denies reach the inputs of a command whose answer names none of them; without a callback the session's inputs stand; the answer's own deny holds too", async () => {
    const session = attachPersonFloor({ filesystem: { denyRead: ["/h/hostdeny", "/p/secret"], denyWrite: ["/p/fixed"] } } as SandboxSettings, floor({ denyRead: ["/p/secret"], denyWrite: ["/p/fixed"] }));
    const none = fakeCtx(session);
    expect(await perCommandSandbox(none, { command: "x", background: false })).toBeUndefined();
    // A session whose floor was lost REFUSES (the answer is never taken whole), its owned descriptors closed.
    const lost = fakeCtx({ filesystem: { denyRead: ["/p/secret"] } } as SandboxSettings, { sandboxFor: async () => ({}) as SandboxSettings });
    expect(await perCommandSandbox(lost, { command: "x", background: false })).toMatchObject({ ok: false, reason: expect.stringMatching(/no record of the person/) });
    const ctx = fakeCtx(session, { sandboxFor: async () => ({ filesystem: { denyRead: ["/h/answer"], allowWrite: ["/h/w"] } }) as SandboxSettings });
    const r = await perCommandSandbox(ctx, { command: "x", background: false });
    expect(r?.ok).toBe(true);
    if (r?.ok) {
      expect(r.inputs.denyReadPaths).toEqual(["/h/answer", "/p/secret"]);
      expect(r.inputs.denyWritePaths).toEqual(["/p/fixed"]);
      expect(r.inputs.writableRoots).toContain("/h/w");
    }
  });
});

const seatbelt = process.platform === "darwin" && isSandboxAvailable();
const bwrap = process.platform === "linux" && linuxSandboxReady();
describe.skipIf(!(seatbelt || bwrap))("a person's denies hold for a command with a sandboxFor answer, on the real sandbox", () => {
  const world = () => {
    const cwd = temp("cwd"), other = temp("other");
    const personRead = join(other, "person-read"), personWrite = join(other, "person-write"), ruleRead = join(other, "rule-read"), hostRead = join(other, "host-read");
    for (const d of [personRead, personWrite, ruleRead, hostRead]) { mkdirSync(d); writeFileSync(join(d, "f.txt"), `S-${d.split("/").pop()}`); }
    return { cwd, other, personRead, personWrite, ruleRead, hostRead };
  };
  const run = async (w: ReturnType<typeof world>, command: string, answer: SandboxSettings | undefined, f: PersonFloor) => {
    const session = attachPersonFloor({ filesystem: { allowWrite: [w.other] } } as SandboxSettings, f);
    const ctx = fakeCtx(session, { cwd: w.cwd, ...(answer !== undefined ? { sandboxFor: async () => answer } : {}) });
    const r = await perCommandSandbox(ctx, { command, background: false });
    expect(r?.ok, JSON.stringify(r)).toBe(true);
    if (!r?.ok) throw new Error("refused");
    return runCommand({ ...r.inputs, command, timeoutMs: 20_000 } as never);
  };
  test("a settings file's denyRead and denyWrite and a rule-derived deny still hold; the answer's own deny holds; an answer's allow inside a person's deny opens nothing", async () => {
    const w = world();
    const f = floor({ denyRead: [w.personRead, w.ruleRead], denyWrite: [w.personWrite] });
    const answer = { filesystem: { allowWrite: [w.other], denyRead: [w.hostRead], allowRead: [join(w.personRead, "f.txt")], allowReadWithin: [w.personRead] } } as SandboxSettings;
    const out: string[] = [];
    const go = async (c: string) => { let err = ""; const r = await runCommand({ ...(await (async () => { const session = attachPersonFloor({ filesystem: { allowWrite: [w.other] } } as SandboxSettings, f); const ctx = fakeCtx(session, { cwd: w.cwd, sandboxFor: async () => ({ ...answer, filesystem: { ...answer.filesystem } }) as SandboxSettings }); const p = await perCommandSandbox(ctx, { command: c, background: false }); if (!p?.ok) throw new Error("refused"); return p.inputs; })()), command: c, timeoutMs: 20_000, onStderr: (b: Buffer) => { err += b.toString(); } } as never); out.push(err); return r; };
    expect((await go(`cat ${w.personRead}/f.txt`)).exitCode).not.toBe(0);
    expect((await go(`cat ${w.ruleRead}/f.txt`)).exitCode).not.toBe(0);
    expect((await go(`cat ${w.hostRead}/f.txt`)).exitCode).not.toBe(0); // the answer's own
    expect((await go(`echo x > ${w.personWrite}/new.txt`)).exitCode).not.toBe(0);
    expect(existsSync(join(w.personWrite, "new.txt"))).toBe(false);
    // Control: a place nobody denied is still readable and writable under the same answer.
    const free = join(w.other, "free.txt");
    expect((await go(`echo ok > ${free}`)).exitCode).toBe(0);
    expect(readFileSync(free, "utf8").trim()).toBe("ok");
  }, 120_000);

  test("without sandboxFor the same command behaves as before: the session's own settings hold", async () => {
    const w = world();
    const f = floor({ denyRead: [w.personRead] });
    const session = attachPersonFloor({ filesystem: { allowWrite: [w.other], denyRead: [w.personRead] } } as SandboxSettings, f);
    const ctx = fakeCtx(session, { cwd: w.cwd });
    expect(await perCommandSandbox(ctx, { command: "x", background: false })).toBeUndefined();
  });
});

// Through the embedded Worker: the session's own settings come from a settings file (the person's), the host's answer names none of them.
const SESSION_ENV = (home: string): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", WINTER_HOME: home, WINTER_DISABLE_GIT_INSTRUCTIONS: "1" });
async function bashInWorker(o: { cwd: string; command: string; sandboxFor?: SandboxFor }): Promise<string> {
  const messages: SdkMessage[] = [];
  for await (const m of query({
    prompt: `CALL Bash ${JSON.stringify({ command: o.command })}`,
    options: {
      model: "winter-test/calls", cwd: o.cwd, env: SESSION_ENV(temp("home")), allowedTools: ["Bash"],
      spawnClaudeCodeProcess: (spawn) => spawnEmbeddedWorker({ workerEntry: join(import.meta.dir, "../embedded-worker.ts"), spawn, ...(o.sandboxFor ? { sandboxFor: o.sandboxFor } : {}) }),
    } as Parameters<typeof query>[0]["options"],
  })) messages.push(m);
  const result = messages.find((m) => (m as { type?: string }).type === "result") as { result?: string } | undefined;
  const parsed = JSON.parse(result?.result ?? "[]") as Array<{ content: string }>;
  return parsed[0]?.content ?? "";
}
describe.skipIf(!seatbelt)("through the embedded Worker (real Seatbelt)", () => {
  test("a deny in the project's settings file holds for a command whose per-command answer names none of it; the answer's own deny holds too", async () => {
    const cwd = temp("wcwd"), hostSecret = temp("hsec"), personSecret = temp("psec");
    writeFileSync(join(personSecret, "f.txt"), "TOKEN-PERSON"); writeFileSync(join(hostSecret, "f.txt"), "TOKEN-HOST");
    mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
    writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({ sandbox: { filesystem: { denyRead: [personSecret] } } }));
    const command = `cat ${personSecret}/f.txt; echo "p=$?"; cat ${hostSecret}/f.txt; echo "h=$?"`;
    const plain = await bashInWorker({ cwd, command });
    expect(plain).not.toContain("TOKEN-PERSON"); // the session's settings hold it already
    const withAnswer = await bashInWorker({ cwd, command, sandboxFor: async () => ({ filesystem: { denyRead: [hostSecret] } }) as SandboxSettings });
    expect(withAnswer, withAnswer).not.toContain("TOKEN-PERSON"); // the answer didn't drop the person's deny
    expect(withAnswer).not.toContain("TOKEN-HOST"); // and its own holds
    expect(withAnswer).toMatch(/p=[1-9]/);
    expect(withAnswer).toMatch(/h=[1-9]/);
  }, 90_000);
});

// ---- Through the real production wiring: every tier a person or a policy can set, then the answers. ----
import { buildProductionWiring } from "../production-wiring.ts";
import { withPerCommandSandbox } from "../tools/sandbox-run-inputs.ts";

async function wired() {
  const home = temp("whome"), cwd = temp("wcwd2"), area = temp("area");
  const d = (n: string) => { const p = join(area, n); mkdirSync(p); writeFileSync(join(p, "f.txt"), `S-${n}`); return p; };
  const w = { home, cwd, area, userDeny: d("user-deny"), projDeny: d("proj-deny"), projWriteDeny: d("proj-write-deny"), ruleDeny: d("rule-deny"), managedDeny: d("managed-deny"), hostDeny: d("host-deny") };
  writeFileSync(join(home, "settings.json"), JSON.stringify({ sandbox: { filesystem: { denyRead: [w.userDeny] } } }));
  mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
  writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({
    sandbox: { filesystem: { denyRead: [w.projDeny], denyWrite: [w.projWriteDeny] } },
    permissions: { deny: [`Read(/${w.ruleDeny})`] },
  }));
  const wiring = await buildProductionWiring({
    config: {
      sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: ["user", "project"],
      sandbox: { filesystem: { allowWrite: [area], denyRead: [w.hostDeny] } }, sandboxFromHost: true,
      managedSettings: { sandbox: { filesystem: { denyRead: [w.managedDeny] } } },
      serverManagedSettings: { sandbox: { network: { deniedDomains: ["srv.bad"], allowedDomains: ["a.ok", "b.ok"] } } },
    } as never,
    env: {}, winterHome: home,
  });
  return { w, wiring, session: wiring.config.sandbox as SandboxSettings };
}

describe("the floor built by the real wiring: user, project, rule, managed (file and server) tiers", () => {
  test("every tier's deny survives an answer that names none, on every path that takes an answer (foreground, background, retries, Monitor's call)", async () => {
    const { w, wiring, session } = await wired();
    try {
      const floorOf = personFloorOf(session)!;
      expect(floorOf.denyRead).toEqual(expect.arrayContaining([w.userDeny, w.projDeny, w.managedDeny, w.ruleDeny]));
      expect(floorOf.denyWrite).toEqual(expect.arrayContaining([w.projWriteDeny]));
      expect(floorOf.network).toEqual({ deniedDomains: ["srv.bad"], allowedDomains: ["a.ok", "b.ok"] });
      const ctx = fakeCtx(session, { cwd: w.cwd, sandboxFor: async () => ({ filesystem: { allowWrite: [w.area], denyRead: [] }, network: { allowedDomains: ["b.ok", "c.evil"] } }) as SandboxSettings });
      for (const background of [false, true, true, false]) { // four calls: attempt counts up on the one context; foreground and background
        const r = await perCommandSandbox(ctx, { command: "x", background });
        expect(r?.ok).toBe(true);
        if (!r?.ok) continue;
        expect(r.inputs.denyReadPaths).toEqual(expect.arrayContaining([w.userDeny, w.projDeny, w.managedDeny, w.ruleDeny]));
        expect(r.inputs.denyWritePaths).toEqual(expect.arrayContaining([w.projWriteDeny]));
        expect(r.settings.network).toEqual({ allowedDomains: ["b.ok"], deniedDomains: ["srv.bad"] });
      }
      // Monitor and Bash both go through this one function (the only caller of the merge).
      const wp = await withPerCommandSandbox(ctx, {}, { command: "x", background: true });
      expect(wp.ok).toBe(true);
      // The host's own deny stays in the session's view and is NOT in the floor: an answer may replace it.
      expect(floorOf.denyRead).not.toContain(w.hostDeny);
    } finally { wiring.dispose(); }
  });

  test("an answer that drops enabled, sets allowUnsandboxedCommands, or omits the session's denies: the floors refuse the first two, the union holds for the third; allowRead/allowReadWithin never reach a non-host deny", async () => {
    const { w, wiring, session } = await wired();
    try {
      const ask = (a: SandboxSettings) => perCommandSandbox(fakeCtx(session, { cwd: w.cwd, sandboxFor: async () => a }), { command: "x", background: false });
      expect(await ask({ enabled: false } as SandboxSettings)).toMatchObject({ ok: false });
      expect(await ask({ allowUnsandboxedCommands: true } as SandboxSettings)).toMatchObject({ ok: false });
      const r = await ask({ filesystem: { allowRead: [join(w.userDeny, "f.txt"), join(w.managedDeny, "f.txt")], allowReadWithin: [w.userDeny, w.managedDeny, w.ruleDeny, w.projDeny] } } as SandboxSettings);
      expect(r?.ok).toBe(true);
      if (r?.ok) {
        expect(r.settings.filesystem?.allowReadWithin).toEqual([]); // each of them is a person's or a policy's deny
        expect(r.inputs.denyReadPaths).toEqual(expect.arrayContaining([w.userDeny, w.managedDeny, w.ruleDeny, w.projDeny]));
      }
    } finally { wiring.dispose(); }
  });
});

describe.skipIf(!(seatbelt || bwrap))("the case that broke before: a person's deny INSIDE an answer's write root, on the real sandbox", () => {
  test("the denied file stays unwritable, unremovable and unrenamable, and so does its parent folder, foreground and background", async () => {
    const area = temp("wr"), cwd = temp("wr-cwd");
    const sub = join(area, "sub"); mkdirSync(sub);
    const denied = join(sub, "denied.txt"); writeFileSync(denied, "orig");
    const session = attachPersonFloor({ filesystem: { allowWrite: [cwd], denyWrite: [denied] } } as SandboxSettings, floor({ denyWrite: [denied] }));
    // The host's answer opens the whole area for writing and names no deny.
    const ctx = fakeCtx(session, { cwd, sandboxFor: async () => ({ filesystem: { allowWrite: [area, cwd] } }) as SandboxSettings });
    for (const background of [false, true]) {
      const r = await perCommandSandbox(ctx, { command: "x", background });
      expect(r?.ok, JSON.stringify(r)).toBe(true);
      if (!r?.ok) continue;
      const go = (command: string) => runCommand({ ...r.inputs, command, timeoutMs: 20_000 } as never);
      expect((await go(`echo changed > ${denied}`)).exitCode).not.toBe(0);
      expect((await go(`rm -f ${denied}`)).exitCode).not.toBe(0);
      expect((await go(`mv ${denied} ${sub}/moved.txt`)).exitCode).not.toBe(0);
      expect((await go(`mv ${sub} ${area}/sub2`)).exitCode).not.toBe(0); // the ancestor-rename fence
      expect(readFileSync(denied, "utf8")).toBe("orig");
      expect(existsSync(sub) && !existsSync(join(area, "sub2"))).toBe(true);
      // Control: a sibling inside the same root is writable.
      expect((await go(`echo ok > ${sub}/sibling-${background}.txt`)).exitCode).toBe(0);
    }
  }, 120_000);
});

describe("the floor's fields and a settings file's keep list come from one table", () => {
  test("what tightenOnlySandbox keeps from a file is exactly the table's floor fields (network is the policy's only: a file's is dropped)", () => {
    const tight = { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, denyLaunchServices: true, excludedCommands: ["x"], hostFenced: true, network: { deniedDomains: ["x"] }, launcher: {}, unixSocketRoots: ["/x"], unixSocketRootsAllowMovesIn: true,
      filesystem: { allowWrite: ["/a"], denyWrite: ["/b"], allowRead: ["/c"], allowReadWithin: ["/d"], allowWriteWithin: ["/f"], denyRead: ["/e"], allowGitConfig: false, enforceWriteRootsInFileTools: true, allowHardLinkWrites: true } };
    for (const k of Object.keys(SANDBOX_FIELD_POLICY)) expect(k in tight, `the probe lacks ${k}`).toBe(true);
    for (const k of Object.keys(SANDBOX_FILESYSTEM_FIELD_POLICY)) expect(k in tight.filesystem, `the probe lacks filesystem.${k}`).toBe(true);
    const kept = (tightenOnlySandbox({ sandbox: tight } as never).values as { sandbox?: Record<string, unknown> & { filesystem?: Record<string, unknown> } }).sandbox ?? {};
    const keptTop = Object.keys(kept).filter((k) => k !== "filesystem" && k !== "allowUnsandboxedCommands").sort();
    const floorTop = Object.entries(SANDBOX_FIELD_POLICY).filter(([k, v]) => v === "floor" && k !== "filesystem" && k !== "network").map(([k]) => k).sort();
    expect(keptTop).toEqual(floorTop);
    const keptFs = Object.keys(kept.filesystem ?? {}).sort();
    const floorFs = Object.entries(SANDBOX_FILESYSTEM_FIELD_POLICY).filter(([, v]) => v === "floor").map(([k]) => k).sort();
    expect(keptFs).toEqual(floorFs);
  });
});

describe("the inline sandbox is the host's only when sandboxFor says so: sandboxFromHost", () => {
  const build = async (fromHost: boolean) => {
    const home = temp("fhome"), cwd = temp("fcwd"), secret = temp("fsecret");
    const wiring = await buildProductionWiring({
      config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: [], sandbox: { filesystem: { denyRead: [secret] } }, ...(fromHost ? { sandboxFromHost: true } : {}) } as never,
      env: {}, winterHome: home,
    });
    return { wiring, secret, session: wiring.config.sandbox as SandboxSettings, cwd };
  };
  for (const fromHost of [false, true]) test(fromHost ? "with the mark the inline deny is the host's: its answer decides" : "without the mark the inline deny is a person's: it survives an answer that names none", async () => {
    const { wiring, secret, session, cwd } = await build(fromHost);
    try {
      const r = await perCommandSandbox(fakeCtx(session, { cwd, sandboxFor: async () => ({}) as SandboxSettings }), { command: "x", background: false });
      expect(r?.ok).toBe(true);
      if (r?.ok) { if (fromHost) expect(r.inputs.denyReadPaths ?? []).not.toContain(secret); else expect(r.inputs.denyReadPaths).toContain(secret); }
    } finally { wiring.dispose(); }
  });
});

describe("EMPTY (recorded, nothing in it) is not ABSENT (never recorded)", () => {
  test("a host-marked inline sandbox, no settings files, no rules: the floor is recorded and empty, an answer is accepted and its own denies hold", async () => {
    const home = temp("ehome"), cwd = temp("ecwd"), own = temp("eown");
    const wiring = await buildProductionWiring({
      config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: [], sandboxFromHost: true, sandbox: { filesystem: { denyRead: [own] } } } as never,
      env: {}, winterHome: home,
    });
    try {
      const session = wiring.config.sandbox as SandboxSettings;
      expect(personFloorOf(session)).toEqual({ denyRead: [], denyWrite: [] }); // recorded, and empty
      const mine = temp("emine");
      const r = await perCommandSandbox(fakeCtx(session, { cwd, sandboxFor: async () => ({ filesystem: { denyRead: [mine] } }) as SandboxSettings }), { command: "x", background: false });
      expect(r?.ok).toBe(true);
      if (r?.ok) { expect(r.inputs.denyReadPaths).toEqual([mine]); expect(r.settings.enabled ?? true).toBe(true); }
    } finally { wiring.dispose(); }
    // And a session that never recorded one is refused (the absent case).
    const lost = await perCommandSandbox(fakeCtx({ filesystem: {} } as SandboxSettings, { sandboxFor: async () => ({}) as SandboxSettings }), { command: "x", background: false });
    expect(lost).toMatchObject({ ok: false });
  });
});

// Every field the table marks "floor": its tightening is set in a tier through the REAL wiring, an answer LOOSENS exactly that field, and the effective settings keep the tightening. The probes are keyed by the table's
// own keys, so a field added to the table with no probe here fails loudly (never skipped).
describe("each floor field of the table survives an answer that loosens exactly it (through the real wiring)", () => {
  type Probe = { project?: Record<string, unknown>; server?: Record<string, unknown>; answer: Record<string, unknown>; kept: (eff: SandboxSettings, d: string) => boolean; refused?: boolean };
  const PROBES: Record<string, (d: string) => Probe> = {
    "enabled": () => ({ project: { enabled: true }, answer: {}, kept: (e) => e.enabled === true }),
    "autoAllowBashIfSandboxed": () => ({ project: { autoAllowBashIfSandboxed: false }, answer: { autoAllowBashIfSandboxed: true }, kept: (e) => e.autoAllowBashIfSandboxed === false }),
    "denyLaunchServices": () => ({ project: { denyLaunchServices: true }, answer: { denyLaunchServices: false }, kept: (e) => e.denyLaunchServices === true }),
    "filesystem.denyWrite": (d) => ({ project: { filesystem: { denyWrite: [d] } }, answer: { filesystem: { denyWrite: [] } }, kept: (e) => (e.filesystem?.denyWrite ?? []).includes(d) }),
    "filesystem.denyRead": (d) => ({ project: { filesystem: { denyRead: [d] } }, answer: { filesystem: { denyRead: [] } }, kept: (e) => (e.filesystem?.denyRead ?? []).includes(d) }),
    "filesystem.allowGitConfig": () => ({ project: { filesystem: { allowGitConfig: false } }, answer: { filesystem: { allowGitConfig: true } }, kept: (e) => e.filesystem?.allowGitConfig === false }),
    "filesystem.enforceWriteRootsInFileTools": () => ({ project: { filesystem: { enforceWriteRootsInFileTools: true } }, answer: { filesystem: { enforceWriteRootsInFileTools: false } }, kept: (e) => e.filesystem?.enforceWriteRootsInFileTools === true }),
    "network.deniedDomains": () => ({ server: { network: { deniedDomains: ["bad.example"] } }, answer: { network: { deniedDomains: [] } }, kept: (e) => (e.network?.deniedDomains ?? []).includes("bad.example") }),
    "network.allowedDomains": () => ({ server: { network: { allowedDomains: ["ok.example"] } }, answer: { network: { allowedDomains: ["ok.example", "evil.example"] } }, kept: (e) => JSON.stringify(e.network?.allowedDomains) === JSON.stringify(["ok.example"]) }),
  };
  // The table's floor keys, with `filesystem` and `network` as their sub-fields (network has no table of its own: its two keys are named here).
  const floorKeys = [
    ...Object.entries(SANDBOX_FIELD_POLICY).filter(([k, v]) => v === "floor" && k !== "filesystem" && k !== "network").map(([k]) => k),
    ...Object.entries(SANDBOX_FILESYSTEM_FIELD_POLICY).filter(([, v]) => v === "floor").map(([k]) => `filesystem.${k}`),
    "network.deniedDomains", "network.allowedDomains",
  ];
  test("every floor key has a probe, and no probe is for a key the table lacks", () => {
    for (const k of floorKeys) expect(PROBES[k], `the table marks ${k} as a floor field and no probe exercises it`).toBeDefined();
    for (const k of Object.keys(PROBES)) expect(floorKeys, `a probe for ${k}, which the table does not mark as floor`).toContain(k);
  });
  for (const key of floorKeys) test(`${key}: the tier's tightening survives an answer that loosens it`, async () => {
    const make = PROBES[key];
    if (make === undefined) throw new Error(`no probe for floor field ${key}`);
    const home = temp("phome"), cwd = temp("pcwd"), d = temp("pdeny");
    const probe = make(d);
    mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
    if (probe.project !== undefined) writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({ sandbox: probe.project }));
    const wiring = await buildProductionWiring({
      config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: ["project"], sandboxFromHost: true, sandbox: { filesystem: { allowWrite: [cwd] } }, ...(probe.server !== undefined ? { serverManagedSettings: { sandbox: probe.server } } : {}) } as never,
      env: {}, winterHome: home,
    });
    try {
      const session = wiring.config.sandbox as SandboxSettings;
      const r = await perCommandSandbox(fakeCtx(session, { cwd, sandboxFor: async () => probe.answer as SandboxSettings }), { command: "x", background: false });
      expect(r?.ok, `${key}: ${JSON.stringify(r)}`).toBe(true);
      if (r?.ok) expect(probe.kept(r.settings, d), `${key} was loosened: ${JSON.stringify(r.settings)}`).toBe(true);
    } finally { wiring.dispose(); }
  });
  test("enabled: an answer that turns the sandbox off is refused outright", async () => {
    const r = await perCommandSandbox(fakeCtx(attachPersonFloor({}, floor({ enabled: true })), { sandboxFor: async () => ({ enabled: false }) as SandboxSettings }), { command: "x", background: false });
    expect(r).toMatchObject({ ok: false });
  });
});
