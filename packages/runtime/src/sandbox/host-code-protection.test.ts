import { afterEach, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND, query } from "@waifucave/clover-agent-sdk";
import { copyHostCodeProtection, currentHostCodeProtectionPaths, hardLinkedDeniedFiles, hardLinkedDenyNote, hostCodePathAllowed, installHostCodeProtection, type HostCodeProtectionLease } from "./host-code-protection.ts";
import { runCommand } from "./spawn.ts";
import { spawnEmbeddedWorker, type EmbeddedWorkerProcess } from "../embedded-host.ts";
import { createSessionReadState } from "../tools/read-state.ts";
import { getRegisteredTool, type ToolExecutionContext } from "../tools/registry.ts";
import "../tools/impl/read.ts";
import "../tools/impl/write.ts";
import "../tools/impl/edit.ts";
import "../tools/impl/glob.ts";
import "../tools/impl/grep.ts";
import "../tools/impl/notebook-edit.ts";

const roots: string[] = [], leases: HostCodeProtectionLease[] = [];
afterEach(() => { for (const lease of leases.splice(0)) lease.close(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "winter-code-protection-"))); roots.push(dir);
  const cowork = join(dir, "cowork"), control = join(cowork, "control"), shared = join(cowork, "shared"), source = join(dir, "source");
  for (const path of [control, shared, source]) mkdirSync(path, { recursive: true });
  const data = join(control, "data.ext4"), ordinary = join(source, "ordinary.txt"), sharedFile = join(shared, "note.txt");
  for (const path of [data, ordinary, sharedFile]) writeFileSync(path, "synthetic-policy-needle");
  const policy = { revision: 1, denyReadPaths: [control], denyWritePaths: [cowork] };
  const readState = createSessionReadState({ cwd: source });
  const ctx: ToolExecutionContext = { cwd: source, home: dir, sandboxSettings: {}, readState, permissions: { probeReadAccess: () => "silent" }, sessionId: "fixture", tempDir: join(dir, "temp"), emitFrame() {},
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [source], getPermissionMode: () => "default", getSessionRoot: () => source, setSessionRoot() {} } };
  const execute = (name: string, input: unknown) => getRegisteredTool(name)!.executor!.execute(input, ctx);
  return { dir, cowork, control, shared, source, data, ordinary, sharedFile, policy, ctx, execute };
}
function enroll(value: Parameters<typeof installHostCodeProtection>[0]) { const lease = installHostCodeProtection(value); leases.push(lease); return lease; }

test("trusted snapshot bounds/revisions are copied and one owner cannot remove another", () => {
  const f = fixture(), paths = [f.control];
  const first = enroll({ revision: 1, denyReadPaths: paths, denyWritePaths: [] }); paths.length = 0;
  expect(hostCodePathAllowed(f.data, "read")).toBe(false);
  const second = enroll({ revision: 1, denyReadPaths: [], denyWritePaths: [f.cowork] });
  first.update({ revision: 2, denyReadPaths: [], denyWritePaths: [] });
  expect(hostCodePathAllowed(f.data, "read")).toBe(true);
  expect(hostCodePathAllowed(f.data, "write")).toBe(false);
  expect(() => second.update({ revision: 0, denyReadPaths: [], denyWritePaths: [] })).toThrow("stale");
  expect(() => second.update({ revision: 1, denyReadPaths: [], denyWritePaths: [] })).toThrow("conflicting");
  expect(() => copyHostCodeProtection({ revision: 1, denyReadPaths: ["relative"], denyWritePaths: [] })).toThrow("path");
  expect(() => copyHostCodeProtection({ revision: 1, denyReadPaths: ["/"], denyWritePaths: [] })).toThrow("path");
  first.close(); second.close(); second.close();
  expect(() => second.update(f.policy)).toThrow("closed");
  expect(currentHostCodeProtectionPaths()).toEqual({ denyReadPaths: [], denyWritePaths: [] });
});

test("actual Read/Write/Edit/NotebookEdit refuse protected paths while ordinary/shared reads work", async () => {
  const f = fixture(); enroll(f.policy);
  for (const input of [f.data, f.data + " "]) expect((await f.execute("Read", { file_path: input })).isError).toBe(true);
  expect((await f.execute("Read", { file_path: f.sharedFile })).output).toContain("synthetic-policy-needle");
  expect((await f.execute("Write", { file_path: join(f.shared, "new.txt"), content: "blocked" })).isError).toBe(true);
  expect(existsSync(join(f.shared, "new.txt"))).toBe(false);
  f.ctx.readState.recordRead(f.data, { complete: true, mtimeMs: statSync(f.data).mtimeMs });
  expect((await f.execute("Edit", { file_path: f.data, old_string: "synthetic", new_string: "changed" })).isError).toBe(true);
  const notebook = join(f.control, "data.ipynb"); writeFileSync(notebook, '{"cells":[{"id":"cell","cell_type":"code","source":["old"]}]}');
  expect((await f.execute("NotebookEdit", { notebook_path: notebook, cell_id: "cell", new_source: "changed" })).isError).toBe(true);
  expect((await f.execute("Write", { file_path: join(f.source, "new.txt"), content: "ordinary" })).isError).toBeUndefined();
  expect(readFileSync(f.data, "utf8")).toBe("synthetic-policy-needle");
});

test("canonical, case aliases and dangling symlinks cannot bypass the SDK file checks", async () => {
  const f = fixture(); enroll(f.policy);
  const alias = join(f.source, "alias.txt"), dangling = join(f.source, "dangling.txt");
  symlinkSync(f.data, alias); symlinkSync(join(f.control, "not-yet-created.txt"), dangling);
  expect((await f.execute("Read", { file_path: alias })).isError).toBe(true);
  expect((await f.execute("Write", { file_path: dangling, content: "blocked" })).isError).toBe(true);
  expect(existsSync(join(f.control, "not-yet-created.txt"))).toBe(false);
  if (process.platform === "darwin") expect(hostCodePathAllowed(f.data.toUpperCase(), "read")).toBe(false);
});

test("actual broad Glob/Grep retain shared/ordinary matches and prune protected paths", async () => {
  const f = fixture(); enroll(f.policy);
  for (const [tool, input] of [["Glob", { pattern: "**/*", path: f.dir }], ["Grep", { pattern: "synthetic-policy-needle", path: f.dir, output_mode: "files_with_matches" }]] as const) {
    const result = await f.execute(tool, input);
    expect(result.isError).toBeUndefined(); expect(result.output).toContain(f.ordinary); expect(result.output).toContain(f.sharedFile); expect(result.output).not.toContain(f.data);
  }
  expect((await f.execute("Grep", { pattern: "synthetic", path: f.data })).isError).toBe(true);
});

test("absolute glob policy protects VM backing names and leaves shared files readable", () => {
  const f = fixture(); enroll({ revision: 1, denyReadPaths: [join(f.cowork, "**", "*.ext4")], denyWritePaths: [] });
  expect(hostCodePathAllowed(f.data, "read")).toBe(false); expect(hostCodePathAllowed(f.sharedFile, "read")).toBe(true);
});

test("literal brackets in a protected host directory do not turn it into an ineffective glob", async () => {
  const f = fixture(), dir = join(f.cowork, "literal[1]"), file = join(dir, "control.txt"); mkdirSync(dir); writeFileSync(file, "synthetic-policy-needle");
  enroll({ revision: 1, denyReadPaths: [dir], denyWritePaths: [dir] });
  expect(hostCodePathAllowed(file, "read")).toBe(false);
  expect((await f.execute("Read", { file_path: file })).isError).toBe(true);
  if (process.platform === "darwin") {
    const result = await runCommand({ command: `/bin/cat '${file}'`, cwd: f.source, home: f.dir, env: { PATH: "/usr/bin:/bin", HOME: f.dir }, timeoutMs: 2000, settings: {} });
    expect(result.exitCode).not.toBe(0);
  }
});

test("live revision changes affect next ordinary Bash profile, while approved escapes retain main behavior", async () => {
  const f = fixture(), lease = enroll({ revision: 0, denyReadPaths: [], denyWritePaths: [] });
  const run = (escape: boolean) => runCommand({ command: `/bin/cat '${f.data}'`, cwd: f.source, env: { PATH: "/usr/bin:/bin", HOME: f.dir }, timeoutMs: 2000, settings: {}, home: f.dir, writableRoots: [f.source], ...(escape ? { dangerouslyDisableSandbox: true } : {}) });
  if (process.platform === "darwin") {
    expect((await run(false)).exitCode).toBe(0);
    lease.update(f.policy);
    expect((await run(false)).exitCode).not.toBe(0);
  } else lease.update(f.policy);
  const escaped = await run(true); expect(escaped.exitCode).toBe(0); expect(escaped.posture).toBe("override-requested"); expect(escaped.profile).toBeUndefined();
});

test("actual active Worker acknowledges live policy before Write without restarting session", async () => {
  const f = fixture(); let proc: EmbeddedWorkerProcess | undefined, applied = false, staleRefused = false;
  const messages: unknown[] = [];
  for await (const message of query({ prompt: f.ordinary, options: { model: "winter-test/p5checkpoint", cwd: f.source, persistSession: false,
    env: { WINTER_HOME: join(f.dir, "run-home"), WINTER_DISABLE_GIT_INSTRUCTIONS: "1", WINTER_HOST_CODE_PROTECTION: "disabled" },
    canUseTool: async (name, input) => {
      if (name === "Write") {
        expect(proc).toBeDefined();
        expect(await proc!.updateHostCodeProtection({ revision: 1, denyReadPaths: [f.ordinary], denyWritePaths: [f.ordinary] })).toBe(1);
        try { await proc!.updateHostCodeProtection({ revision: 0, denyReadPaths: [], denyWritePaths: [] }); }
        catch (error) { staleRefused = error instanceof Error && error.message.includes("refused"); }
        expect(await proc!.updateHostCodeProtection({ revision: 1, denyReadPaths: [f.ordinary], denyWritePaths: [f.ordinary] })).toBe(1);
        applied = true;
      }
      return { behavior: "allow", updatedInput: input };
    },
    spawnClaudeCodeProcess(resolved) {
      const args = [...resolved.args], at = args.indexOf("--config-json"), config = JSON.parse(args[at + 1]!);
      config.hostCodeProtection = { revision: 999, denyReadPaths: [], denyWritePaths: [] }; args[at + 1] = JSON.stringify(config);
      proc = spawnEmbeddedWorker({ workerEntry: join(import.meta.dir, "..", "embedded-worker.ts"), spawn: { ...resolved, args }, hostCodeProtection: { revision: 0, denyReadPaths: [], denyWritePaths: [] } });
      return proc;
    } } })) messages.push(message);
  expect(applied).toBe(true); expect(staleRefused).toBe(true); expect(readFileSync(f.ordinary, "utf8")).toBe("synthetic-policy-needle");
  const results = messages.filter(message => (message as { type?: string }).type === "user");
  expect(JSON.stringify(results[0])).toContain("synthetic-policy-needle"); expect(JSON.stringify(results[1])).toContain("protected host path access refused");
  await proc!.exited;
  await expect(proc!.updateHostCodeProtection({ revision: 2, denyReadPaths: [], denyWritePaths: [] })).rejects.toThrow("unavailable");
}, 30_000);

test("pre-start update is retained and initial snapshot mutation cannot weaken held Worker startup", async () => {
  const f = fixture(); let start!: () => void;
  const held = new Promise<void>(resolve => { start = resolve; });
  const reads = [f.data];
  const proc = spawnEmbeddedWorker({ workerEntry: join(import.meta.dir, "..", "embedded-worker.ts"), startAfter: held,
    hostCodeProtection: { revision: 1, denyReadPaths: reads, denyWritePaths: [] },
    spawn: { command: "winter", args: ["--run", "--config-json", JSON.stringify({ brand: WINTER_BRAND, sessionId: "held-fixture", cwd: f.source, model: "winter-test/readimage", persistSession: false, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true })], cwd: f.source,
      env: { WINTER_HOME: join(f.dir, "home"), WINTER_DISABLE_GIT_INSTRUCTIONS: "1", WINTER_TEST_READ_IMAGE: f.data } } });
  reads.length = 0;
  let out = "", err = "";
  const drained = Promise.all([(async () => { for await (const chunk of proc.stdout) out += chunk; })(), (async () => { for await (const chunk of proc.stderr!) err += chunk; })()]);
  try {
    expect(await proc.updateHostCodeProtection({ revision: 2, denyReadPaths: [f.control], denyWritePaths: [f.cowork] })).toBe(2);
    proc.stdin.write(JSON.stringify({ type: "user", text: "fixture" }) + "\n");
    proc.stdin.write(JSON.stringify({ type: "control_request", requestId: "end", subtype: "end_input" }) + "\n");
    start();
    await drained;
    expect((await proc.exited).code, err).toBe(0);
    expect(out).toContain("protected host path access refused"); expect(out).not.toContain("synthetic-policy-needle");
  } finally { proc.kill(); proc.terminate(); await proc.exited; }
}, 30_000);

// SDK 0.0.79: a denied place the process can't resolve (macOS keeps it out of ~/Library/Mail without Full Disk Access;
// a mode-000 folder stands in for that here) denies itself by its literal spelling and never refuses every other path.
test("a denied place that can't be resolved still denies itself, its subtree and its other letter cases, and no other path", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "winter-hcp-closed-")));
  const mail = join(home, "Library", "Mail");
  mkdirSync(join(mail, "V10"), { recursive: true });
  mkdirSync(join(home, "Desktop"), { recursive: true });
  writeFileSync(join(home, "Desktop", "a.md"), "desk");
  symlinkSync(join(mail, "V10"), join(home, "Desktop", "into-mail"));
  chmodSync(mail, 0o000);
  try {
    const settings = { filesystem: { denyRead: [mail], denyWrite: [mail] } } as never;
    for (const access of ["read", "write"] as const) {
      expect(hostCodePathAllowed(join(home, "Desktop", "a.md"), access, settings)).toBe(true);
      expect(hostCodePathAllowed(join(home, "Desktop", "new.md"), access, settings)).toBe(true);
      expect(hostCodePathAllowed(mail, access, settings)).toBe(false);
      expect(hostCodePathAllowed(join(mail, "x"), access, settings)).toBe(false);
      expect(hostCodePathAllowed(join(mail, "V10", "inbox.mbox"), access, settings)).toBe(false);
      // A link on the Desktop into the closed folder: its target can't be resolved, so it is refused (fail closed).
      expect(hostCodePathAllowed(join(home, "Desktop", "into-mail", "inbox.mbox"), access, settings)).toBe(false);
      if (process.platform === "darwin") expect(hostCodePathAllowed(join(home, "library", "MAIL", "x"), access, settings)).toBe(false);
    }
    // An entry under a file (ENOTDIR) denies nothing else either.
    const underFile = { filesystem: { denyRead: [join(home, "Desktop", "a.md", "x")] } } as never;
    expect(hostCodePathAllowed(join(home, "Desktop", "a.md"), "read", underFile)).toBe(true);
    expect(hostCodePathAllowed(join(home, "Desktop", "a.md", "x"), "read", underFile)).toBe(false);
  } finally {
    chmodSync(mail, 0o755);
    rmSync(home, { recursive: true, force: true });
  }
});

test("allowRead (0.0.94) in the file tools' check: the deepest rule wins; the host's protection and every pattern deny always win; no allow = as before", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "winter-allow-read-"))); roots.push(dir);
  const denied = join(dir, ".moss"), mine = join(denied, "me"), other = join(denied, "other"), protectedDir = join(mine, "protected");
  for (const p of [mine, other, join(mine, "secret"), protectedDir, join(mine, "keys")]) mkdirSync(p, { recursive: true });
  for (const f of [join(mine, "a.txt"), join(other, "b.txt"), join(mine, "secret", "k"), join(protectedDir, "p.txt"), join(mine, "keys", "x")]) writeFileSync(f, "x");
  const settings = { filesystem: { denyRead: [denied, join(mine, "secret"), `${denied}/**/keys/**`], allowRead: [mine], allowReadWithin: [denied, join(mine, "secret")] } };
  const ok = (p: string, s: typeof settings | { filesystem: Record<string, unknown> } = settings) => hostCodePathAllowed(p, "read", s as never, dir);
  expect(ok(join(mine, "a.txt"))).toBe(true);
  expect(ok(join(other, "b.txt"))).toBe(false);
  expect(ok(join(mine, "secret", "k"))).toBe(false); // deny inside allow inside deny
  expect(ok(join(mine, "keys", "x"))).toBe(false); // a pattern deny wins
  expect(ok(join(denied, "later", "c.txt"))).toBe(false); // a sibling (made or not)
  // An allow equal to the deny, or outside every deny, re-opens nothing.
  expect(ok(join(other, "b.txt"), { filesystem: { denyRead: [denied], allowRead: [denied], allowReadWithin: [denied] } })).toBe(false);
  expect(ok(join(other, "b.txt"), { filesystem: { denyRead: [denied], allowRead: [dir], allowReadWithin: [denied] } })).toBe(false);
  // A relative allow resolves against the working folder.
  expect(ok(join(mine, "a.txt"), { filesystem: { denyRead: [denied], allowRead: [".moss/me"], allowReadWithin: [denied] } })).toBe(true);
  // The person's deny (not the host's own): no allow counts inside it, nor inside one a host deny encloses.
  expect(ok(join(mine, "a.txt"), { filesystem: { denyRead: [denied], allowRead: [mine] } })).toBe(false);
  expect(ok(join(mine, "a.txt"), { filesystem: { denyRead: [denied], allowRead: [mine], allowReadWithin: [] } })).toBe(false);
  expect(ok(join(mine, "a.txt"), { filesystem: { denyRead: [dir, denied], allowRead: [mine], allowReadWithin: [dir] } })).toBe(false);
  // The host's code protection wins over any allow.
  const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [protectedDir], denyWritePaths: [] }); leases.push(lease);
  expect(ok(join(protectedDir, "p.txt"))).toBe(false);
  expect(ok(join(mine, "a.txt"))).toBe(true);
  // No allow: the same answers as the check always gave.
  expect(ok(join(mine, "a.txt"), { filesystem: { denyRead: [denied] } })).toBe(false);
  // Writes never look at allowRead.
  expect(hostCodePathAllowed(join(mine, "a.txt"), "write", { filesystem: { denyWrite: [denied], allowRead: [mine] } } as never, dir)).toBe(false);
});

test("allowRead (0.0.94) through the tools themselves: Read, Glob and Grep see the allowed folder inside a denied one, never its sibling", async () => {
  const f = fixture();
  const denied = join(f.dir, ".moss"), mine = join(denied, "me"), other = join(denied, "other");
  mkdirSync(mine, { recursive: true }); mkdirSync(other, { recursive: true });
  writeFileSync(join(mine, "a.txt"), "needle-mine"); writeFileSync(join(other, "b.txt"), "needle-other");
  Object.assign(f.ctx, { sandboxSettings: { filesystem: { denyRead: [denied], allowRead: [mine], allowReadWithin: [denied] } } });
  expect((await f.execute("Read", { file_path: join(mine, "a.txt") })).output).toContain("needle-mine");
  expect((await f.execute("Read", { file_path: join(other, "b.txt") })).isError).toBe(true);
  for (const [tool, input] of [["Glob", { pattern: "**/*.txt", path: denied }], ["Grep", { pattern: "needle", path: denied }]] as const) {
    const r = await f.execute(tool, input);
    const out = JSON.stringify(r.output);
    expect([tool, out.includes("a.txt")]).toEqual([tool, true]);
    expect([tool, out.includes("b.txt") || out.includes("needle-other")]).toEqual([tool, false]);
  }
  // The person's deny of the same folder, written another way (a trailing slash, a linked parent, another letter case
  // where the disk folds it): theirs, so the allow inside counts for nothing in Read, Glob and Grep.
  const linked = join(f.dir, "linked"); symlinkSync(f.dir, linked);
  const spellings = [`${denied}/`, join(linked, ".moss"), ...(process.platform === "darwin" ? [denied.toUpperCase()] : [])];
  for (const spelling of spellings) {
    Object.assign(f.ctx, { sandboxSettings: { filesystem: { denyRead: [denied, spelling], allowRead: [mine], allowReadWithin: [denied] } } });
    expect([spelling, (await f.execute("Read", { file_path: join(mine, "a.txt") })).isError]).toEqual([spelling, true]);
    for (const [tool, input] of [["Glob", { pattern: "**/*.txt", path: denied }], ["Grep", { pattern: "needle", path: denied }]] as const) {
      expect([spelling, tool, JSON.stringify((await f.execute(tool, input)).output).includes("a.txt")]).toEqual([spelling, tool, false]);
    }
  }
  // No allow: the denied folder is refused whole, as before.
  Object.assign(f.ctx, { sandboxSettings: { filesystem: { denyRead: [denied] } } });
  expect((await f.execute("Read", { file_path: join(mine, "a.txt") })).isError).toBe(true);
  expect(JSON.stringify((await f.execute("Glob", { pattern: "**/*.txt", path: denied })).output)).not.toContain("a.txt");
});


test("another NAME of a literal denied file is the denied file: compared by device and inode, for reads and writes; a file with several names that is not one of them stays allowed", () => {
  const f = fixture();
  const secret = join(f.source, "secret.txt"), other = join(f.source, "other.txt");
  writeFileSync(secret, "s"); writeFileSync(other, "o");
  const link = join(f.source, "ordinary-name.txt"), otherLink = join(f.source, "other-name.txt");
  linkSync(secret, link); linkSync(other, otherLink);
  const settings = { filesystem: { denyRead: [secret], denyWrite: [secret] } };
  expect(hostCodePathAllowed(secret, "read", settings)).toBe(false);
  expect(hostCodePathAllowed(link, "read", settings)).toBe(false);
  expect(hostCodePathAllowed(link, "write", settings)).toBe(false);
  expect(hostCodePathAllowed(otherLink, "read", settings)).toBe(true);
  expect(hostCodePathAllowed(other, "write", settings)).toBe(true);
  expect(hostCodePathAllowed(link, "read", {})).toBe(true); // nothing denied: nothing to compare
});

test("the note names a literal denied file that has other names only when the command's own text names it", () => {
  const f = fixture();
  const one = join(f.source, "one.txt"), many = join(f.source, "many.txt");
  writeFileSync(one, "1"); writeFileSync(many, "m"); linkSync(many, join(f.source, "many2.txt"));
  expect(hardLinkedDeniedFiles([one, join(f.source, "missing"), join(f.source, "*.txt")])).toEqual([]);
  expect(hardLinkedDeniedFiles([one, many, many])).toEqual([many]); // for the host's notices
  expect(hardLinkedDenyNote([one, many], "ls /tmp")).toBe(""); // a command that doesn't name it is told nothing
  const note = hardLinkedDenyNote([one, many], `cat ${many}`);
  expect(note).toContain(many);
  expect(note).not.toContain(one);
  expect(note.endsWith("\n")).toBe(true);
  // A denied path is named only as a whole path: a longer name that starts with it is another file.
  expect(hardLinkedDenyNote([many], `cat ${many}c`)).toBe("");
  expect(hardLinkedDenyNote([many], `cat ${many}.bak`)).toBe("");
  expect(hardLinkedDenyNote([many], `cat '${many}'`)).toContain(many);
  expect(hardLinkedDenyNote([many], `cat ${many}; ls`)).toContain(many);
  expect(hardLinkedDenyNote([many], `cat ${many}c ${many}`)).toContain(many);
});

test("a scan over many files with several names stats the denied files once, not once per file", () => {
  const f = fixture();
  const secret = join(f.source, "secret.txt");
  writeFileSync(secret, "s");
  const denied = Array.from({ length: 20 }, (_, i) => join(f.source, `denied${i}.txt`));
  for (const d of denied) writeFileSync(d, "d");
  const N = 200;
  const files: string[] = [];
  for (let i = 0; i < N; i++) { const a = join(f.source, `m${i}.txt`); writeFileSync(a, "x"); linkSync(a, join(f.source, `m${i}-b.txt`)); files.push(a); }
  const settings = { filesystem: { denyRead: [secret, ...denied] } };
  hostCodePathAllowed(files[0]!, "read", settings); // the first call reads the denied files' identities
  const spy = spyOn(nodeFs, "statSync");
  try {
    for (const p of files) expect(hostCodePathAllowed(p, "read", settings)).toBe(true);
    const calls = spy.mock.calls.length;
    console.log(`stats for ${N} multiply-linked files with 21 literal denies: ${calls}`);
    expect(calls).toBeGreaterThanOrEqual(N); // the spy intercepts: the target's own stat is counted
    expect(calls).toBeLessThan(N * 4); // a few per file (the target's own), never N x denies
  } finally { spy.mockRestore(); }
});

test.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))("macOS: a failing command is told a denied file has other names only if its text names the file AND the run was refused at it (the tagged denial names it); the host's result lists it either way", async () => {
  const f = fixture();
  const secret = join(f.source, "secret.txt");
  writeFileSync(secret, "s"); linkSync(secret, join(f.source, "second-name.txt"));
  const go = async (command: string) => {
    let err = "";
    const r = await runCommand({ command, cwd: f.source, env: { PATH: "/usr/bin:/bin", HOME: f.dir, TMPDIR: f.dir }, timeoutMs: 20_000, settings: {}, denyReadPaths: [secret], reportViolations: true, onStderr: (b: Buffer) => { err += b.toString(); } } as never);
    return { err, r };
  };
  const named = await go(`cat ${secret}; exit 3`);
  expect(named.err).toContain("has other names");
  expect(named.err).toContain(secret);
  const mentioned = await go(`echo ${secret}; exit 3`); // names the file, was never refused at it
  expect(mentioned.err).not.toContain("other names");
  const other = await go("echo hi; exit 3");
  expect(other.err).not.toContain("other names");
  expect(other.err).not.toContain(secret);
  expect(other.r.deniedFilesWithOtherNames).toEqual([secret]);
});
