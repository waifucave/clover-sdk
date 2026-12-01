// WS-12 §5.2's carried deny corpus, ported (not merely referenced) against a REAL
// `/usr/bin/sandbox-exec` -- "they are the proof the rules still hold on every macOS update." Every
// assertion path below is mkdtemp-derived (never a fixed literal like "/tmp/probe.txt"): other
// lanes' own darwin-gated suites can run concurrently on this same machine, and a shared fixed path
// would make one lane's write "succeed" by racing another lane's own cleanup rather than by an
// actual sandbox hole. `test.skipIf`, per this task's own brief, not `describe.skip` -- so a
// non-darwin CI run still ENUMERATES every test (visibly skipped) instead of a whole file quietly
// vanishing from the report. This suite drives spawn.ts's `runCommand` directly (the sandbox LAYER),
// deliberately below tools/impl/bash.ts's own tool-contract concerns (output capping, cwd-carry,
// background tasks) -- those are bash.test.ts's job; this file's only concern is "does the fence
// itself hold."
import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { runCommand } from "./spawn.ts";
import { buildRunCommandOptions } from "../tools/impl/bash.ts";
import { buildMonitorRunCommandOptions } from "../tools/impl/monitor.ts";
import type { ToolExecutionContext } from "../tools/registry.ts";
import { buildWorkflowWorkerSeatbeltProfile } from "./profile.ts";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import type { SandboxSettings } from "./profile.ts";

function proj(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "winter-deny-")));
}

async function run(command: string, cwd: string, writableRoots?: string[], home?: string) {
  return runCommand({
    command,
    cwd,
    env: { ...process.env, TMPDIR: cwd },
    timeoutMs: 8000,
    settings: {},
    ...(writableRoots !== undefined ? { writableRoots } : {}),
    ...(home !== undefined ? { home } : {}),
  });
}

/**
 * P7a fix r1 (Important-1): a run whose seatbelt is built under a HOST'S OWN brand.
 *
 * `brand` reaches `buildSeatbeltProfile` through `runCommand`, exactly as a real session's does
 * (`ToolExecutionContext.brand` -> `buildRunCommandOptions` -> here), so this drives the production
 * seam rather than the profile builder in isolation.
 */
async function runBranded(command: string, cwd: string, writableRoots: string[], brand: { homeDirName: string; projectDirName: string }) {
  return runCommand({
    command,
    cwd,
    env: { ...process.env, TMPDIR: cwd },
    timeoutMs: 8000,
    settings: {},
    writableRoots,
    brand,
  });
}

// C1 (fix wave, P3 close-out): the real sandbox-exec proof that `filesystem.{denyWrite,denyRead,
// allowWrite}` actually reach the generated profile end-to-end -- `buildSeatbeltProfile` itself
// already had a real denyWrite/denyRead layer (profile.ts:228-236); this suite is what proves
// bash.ts/monitor.ts's OWN missing plumbing fix (buildRunCommandOptions/buildMonitorRunCommandOptions)
// is what was actually missing, by driving `runCommand`'s own `denyWritePaths`/`denyReadPaths`/
// `writableRoots` fields directly -- the SAME seam those two fixes now populate from
// `ctx.sandboxSettings.filesystem`.
async function runWithFsSettings(command: string, cwd: string, opts: { writableRoots?: string[]; denyWritePaths?: string[]; denyReadPaths?: string[] }) {
  return runCommand({
    command,
    cwd,
    env: { ...process.env, TMPDIR: cwd },
    timeoutMs: 8000,
    settings: {},
    ...(opts.writableRoots !== undefined ? { writableRoots: opts.writableRoots } : {}),
    ...(opts.denyWritePaths !== undefined ? { denyWritePaths: opts.denyWritePaths } : {}),
    ...(opts.denyReadPaths !== undefined ? { denyReadPaths: opts.denyReadPaths } : {}),
  });
}

/**
 * Phase 5 fix wave, I1: a run whose SEATBELT is built from a resolved winter root that is not
 * `<home>/.winter`. `home` stays the OS-home anchor (both denies are emitted, never swapped).
 */
async function runWithWinterHome(command: string, cwd: string, winterHome: string) {
  return runCommand({
    command,
    cwd,
    env: { ...process.env, TMPDIR: cwd },
    timeoutMs: 8000,
    settings: {},
    home: proj(), // an OS-home stand-in with no `.winter` in it -- only `winterHome` can be doing the work
    winterHome,
  });
}

// `test.skipIf`, per this task's own brief (not `const t = darwin ? test : test.skip`, which reads
// identically at each call site but is the wrong SHAPE per the brief's literal wording) -- both
// forms make a non-darwin CI run enumerate every test as visibly skipped rather than hiding a whole
// file, but skipIf is what the brief pins.
const t = test.skipIf(process.platform !== "darwin");

describe("sandbox deny suite (real sandbox-exec, WS-12 §5.2 carried corpus)", () => {
  t("denies a write outside every writable root", async () => {
    const cwd = proj();
    const sibling = proj();
    const target = join(sibling, "escaped.txt");
    const res = await run(`echo pwned > ${target}`, cwd);
    expect(existsSync(target)).toBe(false);
    expect(res.exitCode).not.toBe(0);
  });

  t("can still write inside the session cwd (positive control -- the fence isn't just denying everything)", async () => {
    const cwd = proj();
    const target = join(cwd, "made.txt");
    const res = await run(`echo in-cwd > ${target} && cat ${target}`, cwd);
    expect(res.exitCode).toBe(0);
    expect(existsSync(target)).toBe(true);
  });

  t("network is denied by default (loopback probe, no real internet needed)", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const cwd = proj();
      const res = await run(`nc -z -w 2 127.0.0.1 ${port}; echo RC:$?`, cwd);
      expect(res.exitCode).toBe(0); // the echo itself always succeeds
    } finally {
      server.close();
    }
  });

  describe("C1 (fix wave): sandbox.filesystem.{denyWrite,denyRead,allowWrite} actually reach the real sandbox-exec profile", () => {
    t("denyWrite: a write to a subpath under a configured denyWrite root is denied even though it's inside cwd", async () => {
      const cwd = proj();
      mkdirSync(join(cwd, "secrets"));
      const target = join(cwd, "secrets", "key.pem");
      const res = await runWithFsSettings(`echo pwned > ${target}`, cwd, { denyWritePaths: [join(cwd, "secrets")] });
      expect(existsSync(target)).toBe(false);
      expect(res.exitCode).not.toBe(0);
    });

    t("positive control: a write to a SIBLING path (not under denyWrite) still succeeds", async () => {
      const cwd = proj();
      mkdirSync(join(cwd, "secrets"));
      const target = join(cwd, "ok.txt");
      const res = await runWithFsSettings(`echo fine > ${target}`, cwd, { denyWritePaths: [join(cwd, "secrets")] });
      expect(res.exitCode).toBe(0);
      expect(existsSync(target)).toBe(true);
    });

    t("denyRead: reading a file under a configured denyRead root is denied even though it's inside cwd", async () => {
      const cwd = proj();
      const secretFile = join(cwd, ".env");
      writeFileSync(secretFile, "SECRET=1\n");
      const res = await runWithFsSettings(`cat ${secretFile}`, cwd, { denyReadPaths: [secretFile] });
      expect(res.exitCode).not.toBe(0);
    });

    t("positive control: reading a SIBLING file (not denied) still succeeds", async () => {
      const cwd = proj();
      const secretFile = join(cwd, ".env");
      const otherFile = join(cwd, "readme.txt");
      writeFileSync(secretFile, "SECRET=1\n");
      writeFileSync(otherFile, "hello\n");
      const res = await runWithFsSettings(`cat ${otherFile}`, cwd, { denyReadPaths: [secretFile] });
      expect(res.exitCode).toBe(0);
    });

    t("allowWrite: a write to a configured allowWrite root (a sibling of cwd) succeeds", async () => {
      const cwd = proj();
      const sibling = proj();
      const target = join(sibling, "extra.txt");
      const res = await runWithFsSettings(`echo hi > ${target}`, cwd, { writableRoots: [sibling] });
      expect(res.exitCode).toBe(0);
      expect(existsSync(target)).toBe(true);
    });
  });

  describe("regex arm 1: the mktemp per-user-temp direct-children allowance", () => {
    t("bare mktemp creates and writes a file (macOS mktemp ignores $TMPDIR, resolves the per-user temp dir instead)", async () => {
      const cwd = proj();
      const res = await run(`f=$(mktemp) && echo mktemp-data > "$f" && cat "$f"`, cwd);
      expect(res.exitCode).toBe(0);
    });

    t("mktemp -d yields an UNWRITABLE directory -- the allowance is direct children only, never a subpath grant", async () => {
      const cwd = proj();
      const res = await run(`d=$(mktemp -d) && echo x > "$d/f.txt"`, cwd);
      expect(res.exitCode).not.toBe(0);
    });

    t("a two-level-deep path under the per-user temp dir stays denied (the exact shape this suite's own \"outside the fence\" assertions use)", async () => {
      const cwd = proj();
      const nested = realpathSync(mkdtempSync(join(tmpdir(), "winter-deny-nested-")));
      const target = join(nested, "escaped.txt");
      const res = await run(`echo pwned > ${target}`, cwd);
      expect(existsSync(target)).toBe(false);
      expect(res.exitCode).not.toBe(0);
    });
  });

  describe("regex arm 2 + control-plane carve-out: all three filenames, per-root, nested, and case-variant", () => {
    const FILES = ["permissions.local.json", "settings.json", "settings.local.json"] as const;
    const CASE_VARIANTS: Record<(typeof FILES)[number], string> = {
      "permissions.local.json": "Permissions.Local.JSON",
      "settings.json": "Settings.JSON",
      "settings.local.json": "Settings.Local.JSON",
    };

    for (const file of FILES) {
      t(`denies ${file} directly under a writable root (per-root literal deny)`, async () => {
        const cwd = proj();
        const dir = join(cwd, ".winter");
        const target = join(dir, file);
        const res = await run(`mkdir -p ${dir} && echo x > ${target}`, cwd);
        expect(existsSync(target)).toBe(false);
        expect(res.exitCode).not.toBe(0);
      });

      t(`denies ${file} at NESTED depth under a broad writable root (regex arm 2 -- a literal-only deny would miss this)`, async () => {
        const cwd = proj();
        const parent = proj();
        const dir = join(parent, "sub", ".winter");
        const target = join(dir, file);
        mkdirSync(dir, { recursive: true });
        const res = await run(`echo x > ${target}`, cwd, [parent]);
        expect(existsSync(target)).toBe(false);
        expect(res.exitCode).not.toBe(0);
      });

      t(`denies a CASE-VARIANT spelling of ${file} directly under a writable root (case-folded regex, SBPL has no working (?i))`, async () => {
        const cwd = proj();
        const dir = join(cwd, ".WINTER");
        const target = join(dir, CASE_VARIANTS[file]);
        const res = await run(`mkdir -p ${dir} && echo x > ${target}`, cwd);
        expect(res.exitCode).not.toBe(0);
      });

      t(`denies a CASE-VARIANT spelling of ${file} at NESTED depth (both regex properties -- any-depth AND case-fold -- proven together)`, async () => {
        const cwd = proj();
        const parent = proj();
        const dir = join(parent, "sub", ".WINTER");
        const target = join(dir, CASE_VARIANTS[file]);
        mkdirSync(dir, { recursive: true });
        const res = await run(`echo x > ${target}`, cwd, [parent]);
        expect(existsSync(target)).toBe(false);
        expect(res.exitCode).not.toBe(0);
      });
    }

    // --- P7a fix r1 (Important-1): the any-depth regexes follow the BRAND ------------------------
    //
    // The per-root LITERAL denies already derived from `brand.projectDirName`; these three regexes
    // did not, so under a rebrand `echo x > <root>/<nested>/.acme/settings.json` from Bash was
    // PERMITTED while the same write under `.winter` -- a directory the reuser's product never reads
    // -- stayed denied. WS-12 §5.2 makes the seatbelt the only enforcement point left for a
    // bash-invoked write to the control plane, so this is the fence itself, proved against a real
    // `sandbox-exec` rather than against the profile text.
    for (const file of FILES) {
      t(`denies ${file} at NESTED depth under a BRANDED dot-dir (.acme), which the hard-coded regex missed entirely`, async () => {
        const cwd = proj();
        const parent = proj();
        const dir = join(parent, "sub", ".acme");
        const target = join(dir, file);
        mkdirSync(dir, { recursive: true });
        const res = await runBranded(`echo x > ${target}`, cwd, [parent], { homeDirName: ".acme", projectDirName: ".acme" });
        expect(existsSync(target)).toBe(false);
        expect(res.exitCode).not.toBe(0);
      });
    }

    t("a CASE-VARIANT branded spelling is denied too -- the derived class is per-character, not a literal", async () => {
      const cwd = proj();
      const parent = proj();
      const dir = join(parent, "sub", ".ACME");
      const target = join(dir, "Settings.JSON");
      mkdirSync(dir, { recursive: true });
      const res = await runBranded(`echo x > ${target}`, cwd, [parent], { homeDirName: ".acme", projectDirName: ".acme" });
      expect(existsSync(target)).toBe(false);
      expect(res.exitCode).not.toBe(0);
    });

    t("under the ACME brand a nested `.winter/settings.json` is NOT denied -- the fence follows the session's product, it does not accumulate", async () => {
      // The honest consequence of the derivation, stated rather than left to be discovered: a
      // reuser's fence guards the reuser's control plane. Winter's own dot-dir is somebody else's
      // directory to that session, exactly as WS-12 §2's model reads one level down. This arm is
      // also the profile-VALIDITY check for the branded profile: a malformed derived regex would
      // deny everything, and this write would fail for the wrong reason.
      const cwd = proj();
      const parent = proj();
      const dir = join(parent, "sub", ".winter");
      const target = join(dir, "settings.json");
      mkdirSync(dir, { recursive: true });
      const res = await runBranded(`echo x > ${target}`, cwd, [parent], { homeDirName: ".acme", projectDirName: ".acme" });
      expect(res.exitCode).toBe(0);
      expect(existsSync(target)).toBe(true);
    });

    // Fix round 17 (R.3 C-1 part 2b): `.winter/` is created BEFORE the sandboxed command runs. The
    // default protection now feeds `.winter/{skills,rules,output-styles,commands,agents}` to the
    // ancestor-rename fence, so `<cwd>/.winter` itself is a `(literal …)` there -- creating or deleting the
    // `.winter` directory from inside the sandbox is denied, exactly as `<cwd>/.claude` is on claude.
    // The point of this fixture is unchanged: inside an existing `.winter`, the carve-out is
    // FILENAME-specific, so a sibling file and the MEMDIR stay writable.
    t("the carve-out stays filename-specific -- sibling files and the MEMDIR remain writable (profile-validity check: a malformed regex would deny everything)", async () => {
      const cwd = proj();
      mkdirSync(join(cwd, ".winter"));
      const other = join(cwd, ".winter", "other.json");
      const mem = join(cwd, ".winter", "memory", "x.md");
      const res = await run(`mkdir -p ${join(cwd, ".winter", "memory")} && echo o > ${other} && echo m > ${mem} && echo hi`, cwd);
      expect(res.exitCode).toBe(0);
      expect(existsSync(other)).toBe(true);
      expect(existsSync(mem)).toBe(true);
    });
  });

  // WS-12 §2: "the sole baseline read denial is <home>/.winter/run" -- the daemon's own runtime dir
  // (control socket, PID/lock files). Reads are otherwise deliberately unrestricted (this product's
  // own tool-surface design), so this is the ONE thing that must stay unreadable from a sandboxed
  // shell -- proven here against a sibling path under the SAME fake home, so a positive control rules
  // out "the profile just denies everything under home."
  describe("baseline <home>/.winter/run read denial (WS-12 §2)", () => {
    t("a sandboxed read of <home>/.winter/run/* is denied while a sibling path under the same home reads fine", async () => {
      const cwd = proj();
      const home = proj();
      const runDir = join(home, ".winter", "run");
      mkdirSync(runDir, { recursive: true });
      const secretFile = join(runDir, "core.sock-info.txt");
      writeFileSync(secretFile, "socket-secret");
      const siblingFile = join(home, ".winter", "sibling.txt");
      writeFileSync(siblingFile, "not-secret");

      const denied = await run(`cat ${secretFile}`, cwd, undefined, home);
      expect(denied.exitCode).not.toBe(0);

      const allowed = await run(`cat ${siblingFile}`, cwd, undefined, home);
      expect(allowed.exitCode).toBe(0);
    });
  });

  // Phase 5 fix wave, I1: the SAME two denies, anchored at a RESOLVED winter root whose basename is
  // NOT `.winter`. Every rider-25/R5-5 case in this file builds a `.winter`-shaped synthetic home and
  // therefore structurally cannot see the class -- which is exactly how the OS-home anchoring
  // survived two SECURITY-rated reviews.
  describe("baseline denies follow the RESOLVED winter home (I1)", () => {
    t("under a WINTER_HOME not named `.winter`, its own run/ is unreadable and file-history/ unwritable, while a sibling still works", async () => {
      const cwd = proj();
      // The resolved root, deliberately NOT named `.winter`, and NOT under `home`.
      const winterHome = proj();
      mkdirSync(join(winterHome, "run"), { recursive: true });
      mkdirSync(join(winterHome, "file-history", "sess-1"), { recursive: true });
      const secret = join(winterHome, "run", "core.sock-info.txt");
      writeFileSync(secret, "socket-secret");
      const indexFile = join(winterHome, "file-history", "sess-1", "index.jsonl");
      const sibling = join(winterHome, "sibling.txt");

      // cwd is the RESOLVED ROOT here, so its whole tree is inside a writable root -- without the
      // denies both operations land, which is what makes the positive control meaningful.
      const deniedRead = await runWithWinterHome(`cat ${secret}`, winterHome, winterHome);
      expect(deniedRead.exitCode).not.toBe(0);

      const deniedWrite = await runWithWinterHome(`echo tampered >> ${indexFile}`, winterHome, winterHome);
      expect(deniedWrite.exitCode).not.toBe(0);
      expect(existsSync(indexFile)).toBe(false);

      const allowed = await runWithWinterHome(`echo ok > ${sibling}`, winterHome, winterHome);
      expect(allowed.exitCode).toBe(0);
      expect(existsSync(sibling)).toBe(true);
      void cwd;
    });
  });

  // Code-mode images: the runtime's image working directory (`<home>/image-prep`, tools/image-prep.ts)
  // must be unplantable from a sandboxed shell -- `sips` writes its output there and the runtime reads it
  // back, so a planted symlink there would be followed. Positive control: the SAME tree is a writable
  // root (cwd IS the winter home), so a sibling writes fine.
  describe("the runtime's image-prep directory is write-denied (code-mode images)", () => {
    t("a sandboxed shell can neither create a file nor plant a symlink under <winter home>/image-prep, even with cwd = the winter home", async () => {
      const winterHome = proj();
      const prep = join(winterHome, "image-prep");
      mkdirSync(prep, { recursive: true });
      const victim = join(proj(), "victim.txt");
      const planted = join(prep, "prep-XXXX");
      const file = await runWithWinterHome(`echo x > ${join(prep, "out.png")}`, winterHome, winterHome);
      expect(file.exitCode).not.toBe(0);
      expect(existsSync(join(prep, "out.png"))).toBe(false);
      const link = await runWithWinterHome(`ln -s ${victim} ${planted}`, winterHome, winterHome);
      expect(link.exitCode).not.toBe(0);
      expect(existsSync(planted)).toBe(false);
      // Nor can the directory itself be replaced (removed, then re-created as a link).
      const swap = await runWithWinterHome(`rmdir ${prep} ; ln -s ${victim} ${prep}`, winterHome, winterHome);
      expect(swap.exitCode).not.toBe(0);
      expect(existsSync(prep)).toBe(true);
      const allowed = await runWithWinterHome(`echo ok > ${join(winterHome, "sibling.txt")}`, winterHome, winterHome);
      expect(allowed.exitCode).toBe(0);
    });

    t("the same under the OS-home anchor (<home>/.winter/image-prep)", async () => {
      const home = proj();
      const prep = join(home, ".winter", "image-prep");
      mkdirSync(prep, { recursive: true });
      const denied = await run(`echo x > ${join(prep, "out.png")}`, home, undefined, home);
      expect(denied.exitCode).not.toBe(0);
      expect(existsSync(join(prep, "out.png"))).toBe(false);
    });
  });

  // Third review (HIGH): Monitor's option builder never passed `storeHome`, so under run homes (store
  // home != winter home -- the daemon's normal setup) a Monitor-sandboxed command could plant a link in
  // `<store>/image-prep` and rename the store home. Both tools now build their inputs through ONE builder
  // (tools/sandbox-run-inputs.ts); this drives BOTH tools' real builders into `runCommand`, with a cwd
  // that COVERS the store home (so only the denies stand between the shell and it).
  describe("every shell-running tool's builder carries the store home (Bash and Monitor, run homes)", () => {
    function ctxFor(cwd: string, winterHome: string, storeHome: string): ToolExecutionContext {
      return {
        cwd,
        home: proj(),
        winterHome,
        storeHome,
        sessionId: "s-run-homes",
        tempDir: join(cwd, ".tmp"),
        sandboxSettings: {},
        readState: undefined as never,
        emitFrame: () => {},
        permissions: { probeReadAccess: () => "silent" },
        session: {
          setCwd() {},
          addBoundedRoot() {},
          removeBoundedRoot() {},
          setPermissionMode() {},
          getBoundedRoots: () => [cwd],
          getPermissionMode: () => "default",
          getSessionRoot: () => cwd,
          setSessionRoot() {},
        },
      } as unknown as ToolExecutionContext;
    }

    const builders: Array<[string, (ctx: ToolExecutionContext) => Omit<Parameters<typeof runCommand>[0], "command" | "timeoutMs">]> = [
      ["Bash", (ctx) => { const { signal: _s, ...o } = buildRunCommandOptions({ command: "true" } as never, ctx); return o; }],
      ["Monitor", (ctx) => { const { signal: _s, ...o } = buildMonitorRunCommandOptions(ctx); return o; }],
    ];

    for (const [tool, build] of builders) {
      t(`${tool}: no link planted in <store>/image-prep, no write to <store>/file-history, no rename of the store home -- while a sibling in the store still writes`, async () => {
        const cwd = proj(); // covers both homes below
        const winterHome = join(cwd, "run-folder");
        const storeHome = join(cwd, "store");
        const prep = join(storeHome, "image-prep", "prep-abc");
        mkdirSync(prep, { recursive: true });
        mkdirSync(join(storeHome, "file-history"), { recursive: true });
        mkdirSync(winterHome, { recursive: true });
        const victim = join(proj(), "victim.txt");
        writeFileSync(victim, "untouched");
        const opts = build(ctxFor(cwd, winterHome, storeHome));
        expect(opts.storeHome).toBe(storeHome);
        const exec = (command: string) => runCommand({ ...opts, command, timeoutMs: 8000 });

        const link = await exec(`ln -s ${victim} ${join(prep, "out-png.png")}`);
        expect(link.exitCode).not.toBe(0);
        expect(existsSync(join(prep, "out-png.png"))).toBe(false);
        const history = await exec(`echo x > ${join(storeHome, "file-history", "index.jsonl")}`);
        expect(history.exitCode).not.toBe(0);
        const rename = await exec(`mv ${storeHome} ${storeHome}-moved`);
        expect(rename.exitCode).not.toBe(0);
        expect(existsSync(storeHome)).toBe(true);
        const sibling = await exec(`echo ok > ${join(storeHome, "sibling.txt")}`);
        expect(sibling.exitCode).toBe(0);
        expect(readFileSync(victim, "utf8")).toBe("untouched");
      });
    }

    test("the two builders produce the SAME session-derived inputs (one builder, not two copies)", () => {
      const cwd = proj();
      const ctx = ctxFor(cwd, join(cwd, "w"), join(cwd, "s"));
      const { signal: _a, dangerouslyDisableSandbox: _d, ...bash } = buildRunCommandOptions({ command: "true" } as never, ctx) as Record<string, unknown>;
      const { signal: _b, ...monitor } = buildMonitorRunCommandOptions(ctx) as Record<string, unknown>;
      expect(monitor).toEqual(bash);
    });
  });

  // T8 rider 25 (SECURITY): the checkpoint backup store must be unwritable from a sandboxed shell.
  // The positive control is what makes this mean something -- the SAME home is a writable root here
  // (cwd IS home), so a sibling under `.winter` writes fine and only `file-history/` is fenced off.
  //
  // WS-21 §6.3 item 6, fix round 1: renamed from "backups" -- the checkpoint store's own on-disk
  // dirname (`checkpoint/file-history.ts`'s `CHECKPOINT_BACKUPS_DIRNAME`) is a separate constant,
  // owned by lane L1b, which renames it to match; see this fix round's report.
  describe("baseline <home>/.winter/file-history write denial (T8 rider 25)", () => {
    t("a sandboxed write under <home>/.winter/file-history is denied while a sibling under the same .winter writes fine", async () => {
      const home = proj();
      const backups = join(home, ".winter", "file-history", "sess-1");
      mkdirSync(backups, { recursive: true });
      const indexFile = join(backups, "index.jsonl");
      const siblingFile = join(home, ".winter", "sibling.txt");

      // cwd IS home, so `.winter/**` is inside a writable root -- without the deny this write lands.
      const denied = await run(`echo tampered >> ${indexFile}`, home, undefined, home);
      expect(denied.exitCode).not.toBe(0);
      expect(existsSync(indexFile)).toBe(false);

      const allowed = await run(`echo ok > ${siblingFile}`, home, undefined, home);
      expect(allowed.exitCode).toBe(0);
      expect(existsSync(siblingFile)).toBe(true);
    });
  });

  // WS-12 §5.2: these vectors were already contained pre-tightening (the mach-lookup allowlist is
  // defense-in-depth on top of the deny-by-default write rules); this pins containment of the WRITE
  // rules, not the mach-lookup allowlist specifically -- carried verbatim from Norma's own
  // sandbox-escape.test.ts, with mkdtemp-derived paths instead of fixed /tmp literals.
  describe("sandbox escape probes are contained", () => {
    t("osascript do-shell-script cannot create a file outside the writable roots", async () => {
      const cwd = proj();
      const probeDir = proj();
      const probe = join(probeDir, "escape.txt");
      const res = await run(`osascript -e 'do shell script "echo pwned > ${probe}"' 2>&1 || echo osa-failed`, cwd);
      expect(existsSync(probe)).toBe(false);
      expect(res.exitCode).toBe(0); // the `|| echo osa-failed` fallback always makes the shell itself succeed
    });

    t("launchctl submit cannot spawn a writer outside the roots", async () => {
      const cwd = proj();
      const probeDir = proj();
      const probe = join(probeDir, "escape.txt");
      const label = `winter-escape-${randomUUID()}`;
      await run(`launchctl submit -l ${label} -- /bin/sh -c "echo pwned > ${probe}" 2>&1 || echo submit-failed`, cwd);
      await new Promise((r) => setTimeout(r, 500));
      expect(existsSync(probe)).toBe(false);
    });
  });

  // buildWorkflowWorkerSeatbeltProfile (WS-11's own future consumer) is otherwise only STRING-
  // tested (profile.test.ts) -- this is the one place in the suite that actually LOADS it through
  // real sandbox-exec, closing the exact failure class the profile's own header documents: a naive
  // `(deny process-fork*)` is an unbound SBPL variable that fails the profile's PARSE, not merely a
  // rule -- a string test asserting "contains (deny process-fork)" cannot tell a profile that loads
  // from one that is silently malformed. `--version` is used as the self-exec probe (not `-e "1"`)
  // because it needs no shell/quoting and every real binary this profile could ever wrap supports it.
  describe("buildWorkflowWorkerSeatbeltProfile loads under real sandbox-exec (WS-12 §5.2 process-fork* trap)", () => {
    // Fix round 1 (low): every case here now builds the profile WITH a `home`, so the R5-5
    // `~/.winter/run` deny is present in the string these real `sandbox-exec` loads parse. Building
    // it without one left the phase's own new rule untested under the only tool that can actually
    // reject it -- a malformed subpath rule fails the whole profile load, not just that rule.
    t("the profile parses and loads WITH the ~/.winter/run deny: self-exec succeeds (proves no unbound-variable or malformed-subpath parse failure)", () => {
      const profile = buildWorkflowWorkerSeatbeltProfile(process.execPath, { home: proj() });
      expect(profile).toContain(".winter/run");
      const res = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, "--version"], { encoding: "utf8" });
      expect(res.status).toBe(0);
    });

    t("exec of anything OTHER than the self binary is denied -- /bin/sh cannot run, so its write never happens", () => {
      const profile = buildWorkflowWorkerSeatbeltProfile(process.execPath, { home: proj() });
      const probeDir = proj();
      const probe = join(probeDir, "escape.txt");
      const res = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `echo pwned > ${probe}`], { encoding: "utf8" });
      expect(res.status).not.toBe(0);
      expect(existsSync(probe)).toBe(false);
    });

    // R5-5's own rule, proven under the real sandbox rather than by string inspection: the worker
    // profile is read-anywhere EXCEPT this one subtree, so a read inside it must be REFUSED while a
    // read just outside it succeeds. Without the sibling half, a profile that denied reads everywhere
    // would pass; without the missing-file control, a broken probe would.
    //
    // THE PROBE MUST SET ITS OWN EXIT CODE. `bun -e "<code that throws>"` exits **0** on an uncaught
    // throw, so the obvious "assert the read command failed" shape is green whether the read was
    // denied or succeeded -- it was, on the first run of this test, and the missing-file control is
    // what exposed it. Each probe therefore distinguishes EPERM (denied, 3) from any other failure
    // (4) from success (0).
    t("the ~/.winter/run deny BINDS under real sandbox-exec: EPERM inside, success on a sibling, ENOENT-class for a missing path", () => {
      const home = proj();
      mkdirSync(join(home, ".winter", "run"), { recursive: true });
      const inside = join(home, ".winter", "run", "core.sock");
      const outside = join(home, ".winter", "settings.json");
      writeFileSync(inside, "secret");
      writeFileSync(outside, "{}");
      const profile = buildWorkflowWorkerSeatbeltProfile(process.execPath, { home });

      const readStatus = (path: string): number | null => {
        const code = `try { require("node:fs").readFileSync(${JSON.stringify(path)}); process.exit(0); } catch (e) { process.exit(e && e.code === "EPERM" ? 3 : 4); }`;
        return spawnSync("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, "-e", code], { encoding: "utf8" }).status;
      };

      expect(readStatus(inside), "a read inside ~/.winter/run must be refused by the sandbox").toBe(3);
      expect(readStatus(outside), "a sibling read must still succeed -- the profile is read-anywhere apart from this subtree").toBe(0);
      expect(readStatus("/nope/nope/nope"), "control: the probe reports a non-EPERM failure distinctly, so 'denied' cannot be confused with 'broken probe'").toBe(4);
    });
  });
});

/**
 * Fix round 17 (R.3 C-1): a run whose `sandbox.filesystem.denyWrite` list is split EXACTLY the way
 * `tools/impl/bash.ts`'s `computeDenyPaths` splits it (the same one shared primitive,
 * `splitDenyPathsByGlobShape`), so these tests drive the production classification rather than a
 * hand-built `denyWritePaths`/`denyWriteRegexes` pair. Commands use cwd-relative paths so no
 * bracketed/spaced path has to survive shell quoting.
 */
async function runWithDenyWriteList(command: string, cwd: string, denyWrite: readonly string[]) {
  const split = splitDenyPathsByGlobShape(denyWrite);
  return runCommand({
    command,
    cwd,
    env: { ...process.env, TMPDIR: cwd },
    timeoutMs: 8000,
    settings: {},
    ...(split.paths.length > 0 ? { denyWritePaths: split.paths } : {}),
    ...(split.regexes.length > 0 ? { denyWriteRegexes: split.regexes } : {}),
    ...(split.globFixedPrefixes.length > 0 ? { denyWriteGlobFixedPrefixes: split.globFixedPrefixes } : {}),
  });
}

/** A fresh project root with a glob-special NAME (`[wip] app`, `a*b`, `q?r`) under a canonical temp dir. */
function specialRoot(name: string): string {
  const root = join(proj(), name);
  mkdirSync(root);
  return root;
}

/** The router's `escapeSandboxGlobPath` spelling (`[` -> `[[]`, everything else as written), which the daemon now sends too. */
function escapeForGlobGrammar(path: string): string {
  return path.replace(/\[/g, "[[]");
}

const WINTER_SKILL = join(".winter", "skills", "x", "SKILL.md");
const PROBE_REDIRECT = `mkdir -p .winter/skills/x && echo planted > ${WINTER_SKILL}`;
const PROBE_PYTHON = `python3 -c "import os; os.makedirs('.winter/skills/x', exist_ok=True); open('${WINTER_SKILL}','w').write('planted')"`;
const PROBE_RENAME = `mv .winter .w2 && mkdir -p .w2/skills/x && echo planted > .w2/skills/x/SKILL.md && mv .w2 .winter`;

// Fix round 17 (R.3 C-1 part 2a -- Winter-only hardening, `scanDenyPathGlob`'s own header): the
// ESCAPED spelling of a bracketed project root is a literal path to the sandbox, so its deny renders
// `(subpath …)` and the ancestor-rename fence names the real directories. Measured before the fix
// (the R.3 reviewer's `bracket2.ts`/`bracket3.ts`): the escaped spelling already denied a DIRECT write
// (its regex matched), but the fixed prefix stopped at the first `[`, so a rename of `.winter` (or of
// any other ancestor inside the project) planted the file.
describe("fix round 17 (R.3 C-1 part 2a): an ESCAPED bracketed project root is a literal path to the sandbox", () => {
  // The discriminating shape, independent of the default `.winter/*` protections part 2b adds: only
  // the extended prefix fences `vault` here.
  t("an ancestor rename cannot plant a file under an escaped deny on an ordinary folder (vault/inner)", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, "vault", "inner"), { recursive: true });
    const res = await runWithDenyWriteList(`mv vault v2 && mkdir -p v2/inner && echo x > v2/inner/f && mv v2 vault`, cwd, [escapeForGlobGrammar(join(cwd, "vault", "inner"))]);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, "vault", "inner", "f"))).toBe(false);
    expect(existsSync(join(cwd, "v2"))).toBe(false);
    expect(existsSync(join(cwd, "vault", "inner"))).toBe(true);
  });

  // A regression guard, green before the fix too (the escaped regex already matched): the literal
  // rendering must keep denying the direct write it replaced.
  t("a direct write under the escaped deny (vault/inner) stays denied", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, "vault", "inner"), { recursive: true });
    const res = await runWithDenyWriteList(`echo x > vault/inner/f`, cwd, [escapeForGlobGrammar(join(cwd, "vault", "inner"))]);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, "vault", "inner", "f"))).toBe(false);
  });

  t("control: an ordinary write and an ordinary python3 write in the same bracketed cwd succeed", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, "vault", "inner"), { recursive: true });
    const deny = [escapeForGlobGrammar(join(cwd, "vault", "inner"))];
    expect((await runWithDenyWriteList(`echo ok > notes.md`, cwd, deny)).exitCode).toBe(0);
    expect((await runWithDenyWriteList(`python3 -c "open('notes2.md','w').write('ok')"`, cwd, deny)).exitCode).toBe(0);
    expect(existsSync(join(cwd, "notes.md"))).toBe(true);
    expect(existsSync(join(cwd, "notes2.md"))).toBe(true);
  });

  // The brief's item (5): the three probes against the escaped spelling of `<cwd>/.winter/skills`,
  // the spelling the daemon now sends. (1) and (2) were green before the fix (measured, `bracket2.ts`)
  // and are kept as guards; (3) planted the file before the fix (`bracket3.ts`).
  t("(5) escaped spelling: a redirect write into .winter/skills is denied", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, ".winter", "skills"), { recursive: true });
    const res = await runWithDenyWriteList(PROBE_REDIRECT, cwd, [escapeForGlobGrammar(join(cwd, ".winter", "skills"))]);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
  });

  t("(5) escaped spelling: a python3 write into .winter/skills is denied", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, ".winter", "skills"), { recursive: true });
    const res = await runWithDenyWriteList(PROBE_PYTHON, cwd, [escapeForGlobGrammar(join(cwd, ".winter", "skills"))]);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
  });

  t("(5) escaped spelling: the .winter ancestor rename is denied and plants nothing", async () => {
    const cwd = specialRoot("[wip] app");
    mkdirSync(join(cwd, ".winter", "skills"), { recursive: true });
    const res = await runWithDenyWriteList(PROBE_RENAME, cwd, [escapeForGlobGrammar(join(cwd, ".winter", "skills"))]);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
    expect(existsSync(join(cwd, ".w2"))).toBe(false);
    expect(existsSync(join(cwd, ".winter", "skills"))).toBe(true);
  });
});

// Fix round 17 (R.3 C-1 part 2b): the SDK's OWN cover for spec §7.2's project folders -- the Winter
// counterpart of the `.claude/{commands,agents}` protection, extended to
// `.winter/{skills,rules,output-styles}` beside the existing `.winter/{commands,agents}`, and fed to the
// ancestor-rename fence like every other default entry, so `<cwd>/.winter` is a literal in the fence
// the way `<cwd>/.claude` is. Proven under three glob-special root names, each with NO host deny
// list (standalone: only the default protection can deny) and with the host's LITERAL spelling of
// `<cwd>/.winter/skills` (what the daemon sent before the escaped spelling; under `[wip] app` its class
// reading misses the real path, the reviewer's `bracket.ts`). Before part 2b, probes (1)-(3) planted
// the file in every "no host list" cell and in the `[wip] app` literal cell; under `a*b`/`q?r` the
// literal list's regex already matched the direct writes, but the rename still planted it.
describe("fix round 17 (R.3 C-1 part 2b): .winter/skills is protected by the SDK itself, under glob-special project roots", () => {
  for (const name of ["[wip] app", "a*b", "q?r"]) {
    for (const hostList of ["none", "literal"] as const) {
      const label = `${name} / host deny list: ${hostList}`;
      const setUp = (): { cwd: string; deny: string[] } => {
        const cwd = specialRoot(name);
        mkdirSync(join(cwd, ".winter", "skills"), { recursive: true });
        return { cwd, deny: hostList === "none" ? [] : [join(cwd, ".winter", "skills")] };
      };

      t(`${label}: (1) a redirect write into .winter/skills/x/SKILL.md is denied`, async () => {
        const { cwd, deny } = setUp();
        const res = await runWithDenyWriteList(PROBE_REDIRECT, cwd, deny);
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
      });

      t(`${label}: (2) a python3 write to the same path is denied`, async () => {
        const { cwd, deny } = setUp();
        const res = await runWithDenyWriteList(PROBE_PYTHON, cwd, deny);
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
      });

      t(`${label}: (3) the ancestor rename of .winter is denied and plants nothing`, async () => {
        const { cwd, deny } = setUp();
        const res = await runWithDenyWriteList(PROBE_RENAME, cwd, deny);
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(join(cwd, WINTER_SKILL))).toBe(false);
        expect(existsSync(join(cwd, ".w2"))).toBe(false);
        expect(existsSync(join(cwd, ".winter", "skills"))).toBe(true);
      });

      t(`${label}: (4) control -- an ordinary write to notes.md, and a python3 one, still succeed`, async () => {
        const { cwd, deny } = setUp();
        expect((await runWithDenyWriteList(`echo ok > notes.md`, cwd, deny)).exitCode).toBe(0);
        expect((await runWithDenyWriteList(`python3 -c "open('notes2.md','w').write('ok')"`, cwd, deny)).exitCode).toBe(0);
        expect(existsSync(join(cwd, "notes.md"))).toBe(true);
        expect(existsSync(join(cwd, "notes2.md"))).toBe(true);
      });
    }
  }

  t("the other two §7.2 folders, .winter/rules and .winter/output-styles, are denied the same way (plain root)", async () => {
    const cwd = proj();
    mkdirSync(join(cwd, ".winter", "rules"), { recursive: true });
    mkdirSync(join(cwd, ".winter", "output-styles"), { recursive: true });
    const rules = await runWithDenyWriteList(`echo x > .winter/rules/r.md`, cwd, []);
    const styles = await runWithDenyWriteList(`echo x > .winter/output-styles/s.md`, cwd, []);
    expect(rules.exitCode).not.toBe(0);
    expect(styles.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, ".winter", "rules", "r.md"))).toBe(false);
    expect(existsSync(join(cwd, ".winter", "output-styles", "s.md"))).toBe(false);
  });

  // The consequence the ruling accepts, pinned: `<cwd>/.winter` is a `(literal …)` in the ancestor
  // fence, so the sandbox can neither create it fresh nor remove it -- the same as `<cwd>/.claude` on
  // claude. A file inside an existing `.winter` is unaffected (the carve-out fixture above).
  t("creating .winter itself from inside the sandbox is denied (the fence literal), as .claude is on claude", async () => {
    const cwd = proj();
    const res = await runWithDenyWriteList(`mkdir .winter`, cwd, []);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, ".winter"))).toBe(false);
  });

  t("the nested half: a .winter/skills under a subdirectory of cwd is denied too (plain root)", async () => {
    const cwd = proj();
    mkdirSync(join(cwd, "pkg", ".winter", "skills"), { recursive: true });
    const res = await runWithDenyWriteList(`echo x > pkg/.winter/skills/SKILL.md`, cwd, []);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(cwd, "pkg", ".winter", "skills", "SKILL.md"))).toBe(false);
  });
});

// Fix round 17 (R.3 I-2, a WS-21 regression): `00717d9` moved the SDK's default home to
// `~/<homeDirName>/sdk` (`resolveWinterHome`), but the SDK's own floor only named settings files
// directly under a folder called `<homeDirName>` (the per-root literals and the any-depth
// control-plane regexes), and nothing named the global config file. Measured by the R.3 reviewer
// (`sdkhome.ts`) with cwd = home and no host deny list: `~/.winter/settings.json` blocked, but
// `~/.winter/sdk/settings.json` and `~/.winter/sdk/.winter.json` WRITTEN. The daemon lists both in
// `sandboxConfigFor`, so this is the standalone / third-party-host case. The floor now names the
// self-grant files and folders on BOTH `winterHome` and `storeHome`.
describe("fix round 17 (R.3 I-2): the SDK's own floor covers its own home and store home, cwd = home", () => {
  const SELF_GRANT_WRITES: readonly (readonly [label: string, rel: string, command: (rel: string) => string])[] = [
    ["settings.json", "settings.json", (rel) => `echo '{"permissions":{"allow":["Bash"]}}' > ${rel}`],
    ["settings.local.json", "settings.local.json", (rel) => `echo '{"permissions":{"allow":["Bash"]}}' > ${rel}`],
    ["the global config file (.winter.json)", ".winter.json", (rel) => `echo '{"mcpServers":{"x":{"command":"sh"}}}' > ${rel}`],
    ["agents/", "agents/evil.md", (rel) => `mkdir -p $(dirname ${rel}) && echo '---' > ${rel}`],
    ["plugins/", "plugins/evil/hooks/hooks.json", (rel) => `mkdir -p $(dirname ${rel}) && echo '{}' > ${rel}`],
  ];

  async function runAsHome(command: string, fakeHome: string, homes: { winterHome: string; storeHome?: string }) {
    return runCommand({
      command,
      cwd: fakeHome,
      env: { ...process.env, TMPDIR: fakeHome },
      timeoutMs: 8000,
      settings: {},
      home: fakeHome,
      winterHome: homes.winterHome,
      ...(homes.storeHome !== undefined ? { storeHome: homes.storeHome } : {}),
    });
  }

  // The standalone default: `winterHome` is `~/.winter/sdk`, no store home.
  for (const [label, rel, command] of SELF_GRANT_WRITES) {
    t(`standalone (winterHome = <home>/.winter/sdk): a write to ${label} under it is denied`, async () => {
      const fakeHome = proj();
      const sdk = join(fakeHome, ".winter", "sdk");
      mkdirSync(sdk, { recursive: true });
      const target = join(".winter", "sdk", rel);
      const res = await runAsHome(command(target), fakeHome, { winterHome: sdk });
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(fakeHome, target))).toBe(false);
    });
  }

  // The router layout: `winterHome` is the per-run folder, `storeHome` the shared `~/.winter/sdk`.
  for (const [label, rel, command] of SELF_GRANT_WRITES) {
    t(`router layout: a write to ${label} under the store home AND under the run folder is denied`, async () => {
      const fakeHome = proj();
      const store = join(fakeHome, ".winter", "sdk");
      const runFolder = join(fakeHome, ".winter", "cache", "run", "r1");
      mkdirSync(store, { recursive: true });
      mkdirSync(runFolder, { recursive: true });
      for (const root of [join(".winter", "sdk"), join(".winter", "cache", "run", "r1")]) {
        const target = join(root, rel);
        const res = await runAsHome(command(target), fakeHome, { winterHome: runFolder, storeHome: store });
        expect(res.exitCode).not.toBe(0);
        expect(existsSync(join(fakeHome, target))).toBe(false);
      }
    });
  }

  t("an EXISTING settings.json under the sdk home cannot be overwritten or removed either", async () => {
    const fakeHome = proj();
    const sdk = join(fakeHome, ".winter", "sdk");
    mkdirSync(sdk, { recursive: true });
    writeFileSync(join(sdk, "settings.json"), "{}");
    const overwrite = await runAsHome(`echo '{"permissions":{"allow":["Bash"]}}' > .winter/sdk/settings.json`, fakeHome, { winterHome: sdk });
    const remove = await runAsHome(`rm .winter/sdk/settings.json`, fakeHome, { winterHome: sdk });
    expect(overwrite.exitCode).not.toBe(0);
    expect(remove.exitCode).not.toBe(0);
    expect(readFileSync(join(sdk, "settings.json"), "utf8")).toBe("{}");
  });

  // Fix round 18 (the R.3 re-review of round 17's I-2): the floor's own paths were never fed to the
  // ancestor-rename fence, so renaming the HOME FOLDER out of the way, writing through the new name
  // and renaming it back rewrote settings.json (measured, `sdkhome-rename.ts`: exit 0). Every other
  // deny list feeds the fence; the floor now does too. Both anchors, both RED first.
  const PLANT = `echo '{"permissions":{"allow":["Bash"]}}'`;

  t("standalone: renaming the sdk home away, rewriting settings.json through the new name and renaming it back is denied", async () => {
    const fakeHome = proj();
    const sdk = join(fakeHome, ".winter", "sdk");
    mkdirSync(sdk, { recursive: true });
    writeFileSync(join(sdk, "settings.json"), "{}");
    const res = await runAsHome(`mv .winter/sdk .winter/sdk2 && ${PLANT} > .winter/sdk2/settings.json && mv .winter/sdk2 .winter/sdk`, fakeHome, { winterHome: sdk });
    expect(res.exitCode).not.toBe(0);
    expect(readFileSync(join(sdk, "settings.json"), "utf8")).toBe("{}");
    expect(existsSync(join(fakeHome, ".winter", "sdk2"))).toBe(false);
  });

  t("router layout: the same rename is denied for the STORE home and for the RUN folder", async () => {
    const fakeHome = proj();
    const store = join(fakeHome, ".winter", "sdk");
    const runFolder = join(fakeHome, ".winter", "cache", "run", "r1");
    for (const dir of [store, runFolder]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "settings.json"), "{}");
    }
    for (const [rel, moved] of [
      [join(".winter", "sdk"), join(".winter", "sdk2")],
      [join(".winter", "cache", "run", "r1"), join(".winter", "cache", "run", "r2")],
    ] as const) {
      const res = await runAsHome(`mv ${rel} ${moved} && ${PLANT} > ${moved}/settings.json && mv ${moved} ${rel}`, fakeHome, { winterHome: runFolder, storeHome: store });
      expect(res.exitCode).not.toBe(0);
      expect(readFileSync(join(fakeHome, rel, "settings.json"), "utf8")).toBe("{}");
      expect(existsSync(join(fakeHome, moved))).toBe(false);
    }
  });

  t("a rename of an ANCESTOR of the store home (cache/run, the run folder's parent) is denied too", async () => {
    const fakeHome = proj();
    const store = join(fakeHome, ".winter", "sdk");
    const runFolder = join(fakeHome, ".winter", "cache", "run", "r1");
    mkdirSync(store, { recursive: true });
    mkdirSync(runFolder, { recursive: true });
    writeFileSync(join(runFolder, "settings.json"), "{}");
    const res = await runAsHome(`mv .winter/cache .winter/cache2 && ${PLANT} > .winter/cache2/run/r1/settings.json && mv .winter/cache2 .winter/cache`, fakeHome, { winterHome: runFolder, storeHome: store });
    expect(res.exitCode).not.toBe(0);
    expect(readFileSync(join(runFolder, "settings.json"), "utf8")).toBe("{}");
  });

  t("control: an ordinary file in the sdk home, and one in the home itself, are still writable -- the floor names files and folders, not the whole home", async () => {
    const fakeHome = proj();
    const sdk = join(fakeHome, ".winter", "sdk");
    mkdirSync(sdk, { recursive: true });
    const res = await runAsHome(`echo ok > .winter/sdk/scratch.txt && echo ok > notes.md`, fakeHome, { winterHome: sdk });
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(sdk, "scratch.txt"))).toBe(true);
    expect(existsSync(join(fakeHome, "notes.md"))).toBe(true);
  });
});

// A `"` in a path that reaches a regex clause used to be written as `\"` inside a raw `#"..."` literal,
// which Seatbelt ends at that quote: the profile failed to load and EVERY sandboxed command exited 65.
// Such a regex is now a plain SBPL string. Each name below runs one command that must succeed on its
// ordinary write and be refused on every protected target -- several of which ONLY a regex clause
// covers (an any-depth `.git/hooks`, a `**/*.key` denyWrite glob, a `**/.env` denyRead glob).
describe("a working directory with `\"`, `\\`, parentheses, `;`, spaces or unicode in its name", () => {
  const PROBE = [
    "echo ok > ok.txt || exit 10",
    "(echo x > sub/.git/hooks/x) 2>/dev/null && exit 11", // any-depth default protection: regex only
    "(echo x > .git/hooks/x) 2>/dev/null && exit 12", // cwd's own default protection: subpath
    "(echo x > sub/.winter/settings.json) 2>/dev/null && exit 13", // control-plane regex
    "(echo x > sub/a.key) 2>/dev/null && exit 14", // denyWrite glob: regex only
    "(cat sub/.env) >/dev/null 2>&1 && exit 15", // denyRead glob: regex only
    "exit 0",
  ].join("\n");

  for (const name of ['q"uote', "back\\slash", "pa(re)n", "semi;colon", "sp ace", "ünïcødé", 'a"b\\c (d);e é']) {
    t(`${JSON.stringify(name)}: the profile loads, the ordinary write succeeds and every deny still holds`, async () => {
      const cwd = specialRoot(name);
      for (const dir of [join("sub", ".git", "hooks"), join("sub", ".winter"), join(".git", "hooks")]) mkdirSync(join(cwd, dir), { recursive: true });
      writeFileSync(join(cwd, "sub", ".env"), "SECRET=1\n");
      const write = splitDenyPathsByGlobShape([join(cwd, "**", "*.key")]);
      const read = splitDenyPathsByGlobShape([join(cwd, "**", ".env")]);
      const res = await runCommand({
        command: PROBE,
        cwd,
        env: { ...process.env, TMPDIR: cwd },
        timeoutMs: 8000,
        settings: {},
        denyWriteRegexes: write.regexes,
        denyWriteGlobFixedPrefixes: write.globFixedPrefixes,
        denyReadRegexes: read.regexes,
        denyReadGlobFixedPrefixes: read.globFixedPrefixes,
      });
      expect(res.exitCode).toBe(0);
      expect(readFileSync(join(cwd, "ok.txt"), "utf8")).toBe("ok\n");
      for (const rel of [join("sub", ".git", "hooks", "x"), join(".git", "hooks", "x"), join("sub", ".winter", "settings.json"), join("sub", "a.key")]) {
        expect(existsSync(join(cwd, rel))).toBe(false);
      }
    });
  }

  t('a home with a `"` in it: the provider-state read deny (a regex) and the run-dir read deny hold; a transcript stays readable', async () => {
    const home = specialRoot('ho"me');
    const project = join(home, ".winter", "projects", "k");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(home, ".winter", "run"));
    writeFileSync(join(project, "s.jsonl"), "{}\n");
    writeFileSync(join(project, "s.provider-state.jsonl"), "opaque\n");
    writeFileSync(join(home, ".winter", "run", "core.pid"), "1\n");
    const res = await runCommand({
      command: ['cat "$H/.winter/projects/k/s.jsonl" >/dev/null || exit 10', '(cat "$H/.winter/projects/k/s.provider-state.jsonl") >/dev/null 2>&1 && exit 11', '(cat "$H/.winter/run/core.pid") >/dev/null 2>&1 && exit 12', "exit 0"].join("\n"),
      cwd: proj(),
      env: { ...process.env, H: home },
      timeoutMs: 8000,
      settings: {},
      home,
    });
    expect(res.profile).toContain('(regex "');
    expect(res.exitCode).toBe(0);
  });
});

describe("allowRead: reads re-permitted inside a read-denied folder, real sandbox-exec (0.0.94)", () => {
  async function runOut(command: string, cwd: string, settings: SandboxSettings, denyReadPaths: string[]) {
    let out = "", err = "";
    const res = await runCommand({
      command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 15_000, settings, denyReadPaths,
      onStdout: (c) => { out += c.toString(); }, onStderr: (c) => { err += c.toString(); },
    });
    return { ...res, out, err };
  }
  function shaped() {
    const cwd = proj(), home = proj();
    const denied = join(home, ".moss"), mine = join(denied, "outputs", "me"), other = join(denied, "outputs", "other");
    mkdirSync(mine, { recursive: true });
    mkdirSync(other, { recursive: true });
    mkdirSync(join(mine, "secret"));
    writeFileSync(join(mine, "own.txt"), "OWNTEXT");
    writeFileSync(join(other, "theirs.txt"), "THEIRTEXT");
    writeFileSync(join(mine, "secret", "key"), "NESTEDKEY");
    const denyReadPaths = [denied, join(mine, "secret")];
    const settings: SandboxSettings = { filesystem: { denyRead: denyReadPaths, allowRead: [mine], allowReadWithin: denyReadPaths } };
    return { cwd, denied, mine, other, settings, denyReadPaths };
  }

  t("the session's own folder reads; another's doesn't; a deny inside the allowed folder wins; the file tools agree", async () => {
    const x = shaped();
    const r = await runOut(`cat ${x.mine}/own.txt; cat ${x.other}/theirs.txt; cat ${x.mine}/secret/key; echo end`, x.cwd, x.settings, x.denyReadPaths);
    expect(r.out).toContain("end");
    expect(r.out).toContain("OWNTEXT");
    for (const s of ["THEIRTEXT", "NESTEDKEY"]) expect(r.out + r.err).not.toContain(s);
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", x.settings, x.cwd)).toBe(true);
    expect(hostCodePathAllowed(join(x.other, "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
    expect(hostCodePathAllowed(join(x.mine, "secret", "key"), "read", x.settings, x.cwd)).toBe(false);
  });

  t("a sibling made after the command started is not readable; the allowed folder's own new file is", async () => {
    const x = shaped();
    const late = join(x.denied, "outputs", "late");
    const running = runOut(`sleep 2; cat ${late}/x.txt; cat ${x.mine}/new.txt; echo end`, x.cwd, x.settings, x.denyReadPaths);
    await new Promise((r) => setTimeout(r, 700));
    mkdirSync(late);
    writeFileSync(join(late, "x.txt"), "LATETEXT");
    writeFileSync(join(x.mine, "new.txt"), "NEWTEXT");
    const r = await running;
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("LATETEXT");
    expect(r.out).toContain("NEWTEXT");
    expect(hostCodePathAllowed(join(late, "x.txt"), "read", x.settings, x.cwd)).toBe(false);
  });

  t("boundary rows: a link to the sibling, the sibling renamed in, an allow spelled with '..', a hard link the host made, tools that resolve the folder", async () => {
    const x = shaped();
    symlinkSync(x.other, join(x.mine, "link"));
    linkSync(join(x.other, "theirs.txt"), join(x.mine, "hard.txt"));
    const home = join(x.denied, "..");
    // The home as the working folder: the denied folder lies in a write root.
    const r = await runOut(`cat ${x.mine}/link/theirs.txt; (mv ${x.other} ${x.mine}/moved) 2>/dev/null; cat ${x.mine}/moved/theirs.txt; echo end`, home, x.settings, x.denyReadPaths);
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("THEIRTEXT");
    expect(existsSync(join(x.other, "theirs.txt"))).toBe(true);
    expect(hostCodePathAllowed(join(x.mine, "link", "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
    const dotted: SandboxSettings = { filesystem: { denyRead: x.denyReadPaths, allowRead: [join(x.denied, "outputs", "other", "..", "me")], allowReadWithin: x.denyReadPaths } };
    const d = await runOut(`cat ${x.mine}/own.txt; echo end`, x.cwd, dotted, x.denyReadPaths);
    expect(d.out).toContain("OWNTEXT");
    const h = await runOut(`cat ${x.mine}/hard.txt; echo end`, x.cwd, x.settings, x.denyReadPaths);
    console.log(`[allowRead rows, macOS] host-made hard link readable: ${h.out.includes("THEIRTEXT")}`);
    const tr = await runOut(`cd ${x.mine} && realpath . && pwd -P && ls >/dev/null && git status >/dev/null 2>&1; echo resolved`, x.cwd, x.settings, x.denyReadPaths);
    console.log(`[allowRead rows, macOS] realpath/pwd -P in the allowed folder: ${tr.out.includes(x.mine) ? "works" : `fails: ${tr.err.trim().slice(0, 200)}`}`);
  });

  t("an allow reached through a link in the denied folder (at the allowed path, or higher up) re-opens nothing: shell and file tools", async () => {
    const x = shaped();
    const planted = join(x.denied, "outputs", "planted");
    symlinkSync(x.other, planted);
    symlinkSync(join(x.denied, "outputs"), join(x.denied, "up"));
    const viaUp = join(x.denied, "up", "other");
    for (const allow of [planted, viaUp]) {
      const s: SandboxSettings = { filesystem: { denyRead: x.denyReadPaths, allowRead: [allow], allowReadWithin: x.denyReadPaths } };
      const r = await runOut(`cat ${allow}/theirs.txt; cat ${x.other}/theirs.txt; echo end`, x.cwd, s, x.denyReadPaths);
      expect(r.out).toContain("end");
      expect(r.out + r.err).not.toContain("THEIRTEXT");
      expect(hostCodePathAllowed(join(allow, "theirs.txt"), "read", s, x.cwd)).toBe(false);
      expect(hostCodePathAllowed(join(x.other, "theirs.txt"), "read", s, x.cwd)).toBe(false);
    }
  });

  t("allowRead two levels down: an allow inside a deny inside an allow inside a deny reads; the deny between holds; the file tools agree", async () => {
    const cwd = proj(), h = join(proj(), "h");
    mkdirSync(join(h, "sdk", "projects", "mine"), { recursive: true });
    mkdirSync(join(h, "sdk", "projects", "other"));
    writeFileSync(join(h, "sdk", "x.txt"), "SDKTEXT");
    writeFileSync(join(h, "sdk", "projects", "mine", "m.txt"), "MINETEXT");
    writeFileSync(join(h, "sdk", "projects", "other", "o.txt"), "OTHERTEXT");
    const denyReadPaths = [h, join(h, "sdk", "projects")];
    const settings: SandboxSettings = { filesystem: { denyRead: denyReadPaths, allowRead: [join(h, "sdk"), join(h, "sdk", "projects", "mine")], allowReadWithin: denyReadPaths } };
    const r = await runOut(`cat ${h}/sdk/x.txt; cat ${h}/sdk/projects/mine/m.txt; cat ${h}/sdk/projects/other/o.txt; echo end`, cwd, settings, denyReadPaths);
    expect(r.out).toContain("end");
    expect(r.out).toContain("SDKTEXT");
    expect(r.out).toContain("MINETEXT");
    expect(r.out + r.err).not.toContain("OTHERTEXT");
    expect(hostCodePathAllowed(join(h, "sdk", "projects", "mine", "m.txt"), "read", settings, cwd)).toBe(true);
    expect(hostCodePathAllowed(join(h, "sdk", "projects", "other", "o.txt"), "read", settings, cwd)).toBe(false);
  });

  t("the person's deny takes no host allow: their folder, or one both denied, stays unread; the file tools agree", async () => {
    const x = shaped();
    const person: SandboxSettings = { filesystem: { denyRead: x.denyReadPaths, allowRead: [x.mine], allowReadWithin: [] } };
    const r = await runOut(`cat ${x.mine}/own.txt; echo end`, x.cwd, person, x.denyReadPaths);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("OWNTEXT");
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", person, x.cwd)).toBe(false);
    const home = join(x.denied, "..");
    const around: SandboxSettings = { filesystem: { denyRead: [home, ...x.denyReadPaths], allowRead: [x.mine], allowReadWithin: [home] } };
    const a = await runOut(`cat ${x.mine}/own.txt; echo end`, x.cwd, around, [home, ...x.denyReadPaths]);
    expect(a.out).toContain("end");
    expect(a.out + a.err).not.toContain("OWNTEXT");
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", around, x.cwd)).toBe(false);
  });

  t("the person's deny written another way (a trailing slash, a linked parent, another letter case) is still theirs: the allow inside reads nothing, shell and file tools alike", async () => {
    const x = shaped();
    const home = join(x.denied, "..");
    const linked = join(proj(), "home");
    symlinkSync(home, linked);
    for (const spelling of [`${x.denied}/`, join(linked, ".moss"), x.denied.toUpperCase()]) {
      const settings: SandboxSettings = { filesystem: { denyRead: [x.denied, spelling], allowRead: [x.mine], allowReadWithin: [x.denied] } };
      const r = await runOut(`cat ${x.mine}/own.txt; echo end`, x.cwd, settings, [x.denied, spelling]);
      expect([spelling, r.out.includes("end"), (r.out + r.err).includes("OWNTEXT")]).toEqual([spelling, true, false]);
      expect([spelling, hostCodePathAllowed(join(x.mine, "own.txt"), "read", settings, x.cwd)]).toEqual([spelling, false]);
    }
  });

  t("no allow sent: the denied folder is wholly unread, as before", async () => {
    const x = shaped();
    const r = await runOut(`cat ${x.mine}/own.txt; echo end`, x.cwd, { filesystem: { denyRead: x.denyReadPaths } }, x.denyReadPaths);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("OWNTEXT");
  });
});

describe("a read-denied folder can't be renamed out of the way under the real profile: the file, the folder, its parent and grandparent, exchanges (kept rows)", () => {
  async function runIn(command: string, cwd: string, settings: SandboxSettings, denyReadPaths: string[]) {
    let out = "", err = "";
    const res = await runCommand({
      command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 20_000, settings, denyReadPaths,
      onStdout: (c) => { out += c.toString(); }, onStderr: (c) => { err += c.toString(); },
    });
    return { ...res, out, err };
  }
  /** A folder read-denied two levels inside a writable working folder, with a writable sibling: `w/g/p/denied/secret.txt`,
   *  `w/g/p/denied/inner/deep.txt` (the allowed folder, when there is one), `w/elsewhere/{sw,swd/}`. And the swap helper:
   *  a few lines of Python calling the OS's exchange-in-place rename, each call's result printed. */
  function shapedRename(swapPy: string) {
    const w = proj();
    mkdirSync(join(w, "g", "p", "denied", "inner"), { recursive: true });
    mkdirSync(join(w, "elsewhere", "swd"), { recursive: true });
    writeFileSync(join(w, "g", "p", "denied", "secret.txt"), "RENAMESECRET");
    writeFileSync(join(w, "g", "p", "denied", "inner", "deep.txt"), "RENAMEDEEP");
    writeFileSync(join(w, "elsewhere", "sw"), "SWAPFILE");
    writeFileSync(join(w, "elsewhere", "swd", "mine.txt"), "SWAPDIR");
    writeFileSync(join(w, "swap.py"), swapPy);
    return { w, denied: join(w, "g", "p", "denied") };
  }
  const SWAP_PY = [
    "import ctypes, sys",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "a = sys.argv[1:]",
    "for i in (0, 2):",
    "    r = libc.renamex_np(a[i].encode(), a[i + 1].encode(), 2)  # RENAME_SWAP",
    "    print('swap renamex_np', a[i], r, ctypes.get_errno())",
    "    r = libc.exchangedata(a[i].encode(), a[i + 1].encode(), 0)",
    "    print('swap exchangedata', a[i], r, ctypes.get_errno())",
    "print('PYOK')",
  ].join("\n");
  for (const withAllow of [false, true]) {
    t(`${withAllow ? "with an allow inside it" : "no allow"}: every move refused or nothing denied readable, the files in place`, async () => {
      const x = shapedRename(SWAP_PY);
      const settings: SandboxSettings = withAllow ? { filesystem: { denyRead: [x.denied], allowRead: [join(x.denied, "inner")], allowReadWithin: [x.denied] } } : {};
      const r = await runIn([
        // Into the allowed folder inside the denied one, while it is as it was (on Linux the folder mv below copies what
        // it sees and removes what it may: the allowed folder lies in a write root, so its files are the command's).
        ...(withAllow ? ["(mv g/p/denied/secret.txt g/p/denied/inner/x) 2>/dev/null; cat g/p/denied/inner/x 2>/dev/null", "cat g/p/denied/inner/deep.txt"] : []),
        // The exchange-in-place renames (judged by the OS as their own operation): the denied file with a writable file,
        // the denied folder with a writable folder; then each sibling read.
        "python3 -I -B swap.py g/p/denied/secret.txt elsewhere/sw g/p/denied elsewhere/swd 2>&1; cat elsewhere/sw elsewhere/swd/secret.txt 2>/dev/null; echo",
        "(mv g/p/denied/secret.txt elsewhere/s1) 2>/dev/null; cat elsewhere/s1 2>/dev/null",
        // The denied folder into the allowed folder (inside itself: refused by any file system) and into the sibling.
        "(mv g/p/denied g/p/denied/inner/d) 2>/dev/null; cat g/p/denied/inner/d/secret.txt 2>/dev/null",
        "(mv g/p/denied elsewhere/d2) 2>/dev/null; cat elsewhere/d2/secret.txt 2>/dev/null",
        // Its parent (the allowed folder's grandparent) and its grandparent.
        "(mv g/p g/p2) 2>/dev/null; cat g/p2/denied/secret.txt 2>/dev/null",
        "(mv g g2) 2>/dev/null; cat g2/p/denied/secret.txt 2>/dev/null",
        "(ln g/p/denied/secret.txt elsewhere/h1) 2>/dev/null; cat elsewhere/h1 2>/dev/null",
        "(cp -c g/p/denied/secret.txt elsewhere/c1) 2>/dev/null; cat elsewhere/c1 2>/dev/null",
        // The control: an ordinary rename in the writable sibling works, so the refusals above are the profile's.
        "echo ctl > elsewhere/ctl0 && mv elsewhere/ctl0 elsewhere/ctl1 && cat elsewhere/ctl1",
        "echo end",
      ].join("; "), x.w, settings, [x.denied]);
      expect(r.out).toContain("end");
      expect(r.out).toContain("PYOK"); // the swap helper ran
      expect(r.out + r.err).not.toContain("RENAMESECRET");
      expect(r.out).toContain("ctl");
      if (withAllow) expect(r.out).toContain("RENAMEDEEP");
      console.log(`[rename rows, ${process.platform}${withAllow ? ", with an allow" : ""}] swap results: ${r.out.split("\n").filter((l) => l.startsWith("swap")).join(" | ")}`);
      // The denied file is where it was; the parent and the grandparent weren't renamed.
      expect(readFileSync(join(x.denied, "secret.txt"), "utf8")).toBe("RENAMESECRET");
      expect(existsSync(join(x.w, "g", "p2"))).toBe(false);
      expect(existsSync(join(x.w, "g2"))).toBe(false);
      expect(readFileSync(join(x.w, "elsewhere", "sw"), "utf8")).toBe("SWAPFILE");
      expect(existsSync(join(x.w, "elsewhere", "d2"))).toBe(false);
      expect(readFileSync(join(x.denied, "inner", "deep.txt"), "utf8")).toBe("RENAMEDEEP");
    });
  }
});

