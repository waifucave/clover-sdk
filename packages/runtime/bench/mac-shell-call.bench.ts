// @ts-nocheck
// Timing of one sandboxed Bash call, phase by phase. CI only (it refuses to run elsewhere).
//   bun packages/runtime/bench/mac-shell-call.bench.ts <parts|rc|tool>
// Every sandboxed case goes through the runtime's own code. Phases the runtime does not export on their own are
// measured BY DIFFERENCE between two real runs that differ in one switch, and are labelled so.
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("mac-shell-call bench: runs on a CI runner only");
  process.exit(2);
}
const group = process.argv[2] ?? "parts";
const N = 30;
const WARM = 5;

// ---- throwaway folders; nothing else is touched -------------------------------------------------------------------
const root = realpathSync(mkdtempSync(join(tmpdir(), "l4-measure-")));
const HOME = join(root, "home");
const RHOME = join(root, "runtime-home");
const TMP = join(root, "tmp");
const CWD = join(root, "work");
for (const d of [HOME, RHOME, TMP, CWD]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.TMPDIR = TMP;
writeFileSync(join(CWD, "small.txt"), "hello\n");

const sdk = await import("@waifucave/clover-agent-sdk");
const { WINTER_BRAND, envName, installBrand, encodeFrame, splitFrames } = sdk;
installBrand(WINTER_BRAND);
process.env[envName(WINTER_BRAND, "HOME")] = RHOME;
const HOLDER_ENV = envName(WINTER_BRAND, "PROCESS_HOLDER");
delete process.env[HOLDER_ENV];

await import("../src/tools/impl/index.ts");
const registry = await import("../src/tools/registry.ts");
const bashMod = await import("../src/tools/impl/bash.ts");
const spawnMod = await import("../src/sandbox/spawn.ts");
const violations = await import("../src/sandbox/violations.ts");
const profileMod = await import("../src/sandbox/profile.ts");
const readStateMod = await import("../src/tools/read-state.ts");
const pwdMod = await import("../src/tools/bash-pwd-capture.ts");
const runInputs = await import("../src/tools/sandbox-run-inputs.ts");
const testing = await import("../src/testing.ts");

const DARWIN = process.platform === "darwin";
const realBash = registry.getRegisteredTool("Bash").executor;
const realRead = registry.getRegisteredTool("Read").executor;

// ---- the process holder, as a host supplies it (built on the runner, as the runtime's own tests do) ---------------------
let holder;
if (DARWIN) {
  const out = join(root, "process-holder");
  const r = spawnSync("/usr/bin/clang", ["-O2", "-o", out, join(import.meta.dir, "../native/process-holder.c")]);
  if (r.status === 0) holder = out;
}

// ---- output -------------------------------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escTitle = (s) => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
function notice(title, msg) {
  console.log(`${title}: ${msg}`);
  console.log(`::notice title=${escTitle(title)}::${esc(msg)}`);
}
const fmt = (x) => x.toFixed(1);
function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return { med, p90: s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)], max: s[s.length - 1] };
}
/** fn returns nothing (wall time is the sample) or { total?, ...marks } (each key is its own series). */
async function bench(name, fn, meta) {
  try {
    for (let i = 0; i < WARM; i++) await fn();
    const total = [];
    const marks = {};
    for (let i = 0; i < N; i++) {
      const t = performance.now();
      const m = await fn();
      const wall = performance.now() - t;
      total.push(m && m.total !== undefined ? m.total : wall);
      if (m) for (const [k, v] of Object.entries(m)) if (k !== "total") (marks[k] ??= []).push(v);
    }
    const a = stats(total);
    let msg = `median ${fmt(a.med)} ms, p90 ${fmt(a.p90)} ms (n=${N})`;
    for (const [k, v] of Object.entries(marks)) {
      const b = stats(v);
      msg += ` | ${k} median ${fmt(b.med)} p90 ${fmt(b.p90)}`;
    }
    if (a.max > 3 * a.med + 50) msg += ` | max ${fmt(a.max)}`;
    if (meta) msg += ` | ${meta()}`;
    notice(name, msg);
  } catch (e) {
    notice(name, `FAILED ${String(e && e.stack ? e.stack : e).slice(0, 400)}`);
  }
}
const skip = (name, why) => notice(name, `skipped: ${why}`);

// ---- contexts (fresh throwaway folders; one bounded root: the working folder) ---------------------------------------------
function makeCtx(settings) {
  const tempDir = realpathSync(mkdtempSync(join(TMP, "t-")));
  return {
    cwd: CWD, home: HOME, winterHome: RHOME, sessionId: "s-bench", toolUseId: "tu-bench", brand: WINTER_BRAND,
    readState: readStateMod.createSessionReadState({ cwd: CWD }),
    emitFrame: () => {}, permissions: { probeReadAccess: () => "silent" },
    tempDir, sandboxSettings: settings,
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [CWD], getPermissionMode: () => "default", getSessionRoot: () => CWD, setSessionRoot() {} },
  };
}
const ctxS = makeCtx({ enabled: true });
const ctxU = makeCtx({ enabled: false });

// ---- a runCommand run, the way the Bash tool starts one ------------------------------------------------------------------
async function rc(o) {
  const ctx = o.sandboxed ? ctxS : ctxU;
  const base = bashMod.buildRunCommandOptions({ command: o.command }, ctx);
  const pwdFile = join(ctx.tempDir, `.bash-cwd-${randomUUID()}`);
  const t0 = performance.now();
  let spawnedAt, firstOut;
  const opts = {
    ...base,
    command: o.pwd ? pwdMod.buildPwdCaptureScript(o.command, pwdFile) : o.command,
    matchCommand: o.command,
    ...(o.pwd ? { pwdCapturePath: pwdFile } : {}),
    timeoutMs: 120_000,
    reportViolations: o.violations,
    onSpawned: () => { spawnedAt = performance.now() - t0; },
    onStdout: () => { firstOut ??= performance.now() - t0; },
    onStderr: () => {},
  };
  delete opts.processHolder;
  if (o.holder && holder) opts.processHolder = holder;
  const res = await spawnMod.runCommand(opts);
  const total = performance.now() - t0;
  try { unlinkSync(pwdFile); } catch {}
  const wantPosture = o.sandboxed ? "sandboxed" : "config-disabled";
  if (res.posture !== wantPosture) throw new Error(`posture ${res.posture}, wanted ${wantPosture}`);
  if (res.exitCode !== (o.exit ?? 0)) throw new Error(`exit ${res.exitCode}, wanted ${o.exit ?? 0} (${res.spawnError ?? ""})`);
  const m = { total, "start-to-spawned": spawnedAt ?? NaN };
  m["spawned-to-resolved"] = total - (spawnedAt ?? 0);
  if (firstOut !== undefined) m["first-stdout"] = firstOut;
  return m;
}

// ---- the Bash tool's own entry ----------------------------------------------------------------------------------------------
async function toolBash(ctx, command, wantExit, withHolder) {
  if (withHolder && holder) process.env[HOLDER_ENV] = holder; else delete process.env[HOLDER_ENV];
  const r = await realBash.execute({ command, description: "x" }, ctx);
  delete process.env[HOLDER_ENV];
  const out = String(r.output);
  if (!out.includes(`[exit ${wantExit}]`)) throw new Error(`unexpected result: ${out.slice(0, 200)}`);
  if (ctx === ctxS && !/sandbox/i.test(out) && out.includes("unavailable")) throw new Error("sandbox unavailable");
}

// ================================================================================================================================
if (group === "parts") {
  notice("env", `${process.platform}/${process.arch} bun ${Bun.version} holder=${holder !== undefined} cwd=empty-folder shellSnapshot=none (the runtime starts /bin/bash -c, no login shell, no snapshot)`);
  const spawnWait = (cmd) => async () => { const p = Bun.spawn({ cmd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }); await p.exited; };
  await bench("baseline zsh -c true (Bun.spawn)", spawnWait(["/bin/zsh", "-c", "true"]));
  await bench("baseline bash -c true (Bun.spawn)", spawnWait(["/bin/bash", "-c", "true"]));
  await bench("baseline bash -c true (node spawn, detached, pipes)", () => new Promise((res, rej) => {
    const c = spawn("/bin/bash", ["-c", "true"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", () => {}); c.stderr.on("data", () => {});
    c.once("error", rej); c.once("close", () => res());
  }));
  await bench("parse and run-options (parseBashInput, extractBashPaths, buildRunCommandOptions, withPerCommandSandbox)", async () => {
    const parsed = bashMod.parseBashInput({ command: "true", description: "x" });
    bashMod.extractBashPaths({ command: "true" });
    const opts = bashMod.buildRunCommandOptions(parsed, ctxS);
    const r = await runInputs.withPerCommandSandbox(ctxS, opts, { command: "true", background: false });
    if (!r.ok) throw new Error(r.reason);
  });
  if (DARWIN) {
    const dut = spawnMod.resolveDarwinUserTempDir();
    const input = { cwd: CWD, writableRoots: [ctxS.tempDir], denyWritePaths: [spawnMod.seatbeltProfileDir()], allowNetwork: false, home: HOME, winterHome: RHOME, brand: WINTER_BRAND, ...(dut ? { darwinUserTempDir: dut } : {}) };
    let drawn = "";
    await bench("profile draw (fitSeatbeltProfile, input mirrors runCommand's, minimal denies)", () => { drawn = profileMod.fitSeatbeltProfile(input).profile; }, () => `profile ${drawn.length} bytes`);
    // the profile a real run drew (RunCommandResult.profile), for the two units below
    const real = await spawnMod.runCommand({ ...bashMod.buildRunCommandOptions({ command: "true" }, ctxS), command: "true", timeoutMs: 60_000 });
    const profile = real.profile ?? drawn;
    let tagged = "";
    await bench("profile denial tagging (tagSeatbeltDenials)", () => { tagged = violations.tagSeatbeltDenials(profile, violations.newSandboxViolationTag()) ?? ""; }, () => `real profile ${profile.length} bytes, tagged ${tagged.length}`);
    const dir = spawnMod.seatbeltProfileDir();
    await bench("profile file write and remove (exclusive create, same folder)", () => {
      const f = join(dir, `${randomUUID()}.sb`);
      const fd = openSync(f, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try { writeFileSync(fd, tagged || profile); } finally { closeSync(fd); }
      rmSync(f, { force: true });
    });
    let undef = 0, started = 0;
    await bench("violation monitor start to ready, then stop", async () => {
      const m = await violations.startViolationMonitor(violations.newSandboxViolationTag(), { lifetimeSeconds: 125 });
      if (m === undefined) { undef++; return; }
      started++; m.stop();
    }, () => `monitors started ${started}, unconfirmed ${undef}`);
    undef = 0; started = 0;
    await bench("violation monitor start to ready, then drain (the failure path)", async () => {
      const m = await violations.startViolationMonitor(violations.newSandboxViolationTag(), { lifetimeSeconds: 125 });
      if (m === undefined) { undef++; return; }
      started++; await m.drain();
    }, () => `monitors started ${started}, unconfirmed ${undef}`);
  } else {
    skip("profile draw, tagging, file write, violation monitor", "macOS only");
  }
}

// ================================================================================================================================
if (group === "rc") {
  const T = { sandboxed: true, violations: false, holder: false, pwd: true, command: "true" };
  await bench("rc unsandboxed true, no pwd script", () => rc({ ...T, sandboxed: false, pwd: false }));
  await bench("rc unsandboxed true, with pwd script", () => rc({ ...T, sandboxed: false }));
  await bench("rc sandboxed true (no monitor, no holder)", () => rc(T));
  if (DARWIN) {
    await bench("rc sandboxed true + violation monitor", () => rc({ ...T, violations: true }));
    await bench("rc sandboxed true + holder", () => rc({ ...T, holder: true }));
    await bench("rc sandboxed true + monitor + holder (the macOS tool path)", () => rc({ ...T, violations: true, holder: true }));
  } else skip("rc with monitor / holder", "macOS only");
  await bench("rc sandboxed echo hi (first stdout byte)", () => rc({ ...T, command: "echo hi" }));
  await bench("rc sandboxed false (no monitor): the failure path", () => rc({ ...T, command: "false", exit: 1 }));
  if (DARWIN) await bench("rc sandboxed false + monitor + holder: the failure path", () => rc({ ...T, command: "false", exit: 1, violations: true, holder: true }));
}

// ================================================================================================================================
if (group === "tool") {
  // timing wrappers around the REAL executors, so an engine round can be split into "inside the tool" and "everything else"
  let toolMs = 0;
  for (const [name, real] of [["Bash", realBash], ["Read", realRead]]) {
    registry.replaceExecutor(name, { async execute(i, c) { const s = performance.now(); try { return await real.execute(i, c); } finally { toolMs = performance.now() - s; } } });
  }
  await bench("tool Bash true, sandboxed, holder on", () => toolBash(ctxS, "true", 0, true));
  await bench("tool Bash true, sandboxed, no holder", () => toolBash(ctxS, "true", 0, false));
  await bench("tool Bash false, sandboxed, holder on (failure path)", () => toolBash(ctxS, "false", 1, true));
  await bench("tool Bash true, unsandboxed", () => toolBash(ctxU, "true", 0, false));
  await bench("tool Read of a small file", async () => {
    const r = await realRead.execute({ file_path: join(CWD, "small.txt") }, ctxS);
    if (r.isError) throw new Error(String(r.output).slice(0, 200));
  });

  // one in-memory engine session (settings, rules, store and frames as production wires them), many rounds
  async function engineCase(name, o) {
    let proc;
    try {
      if (o.holder && holder) process.env[HOLDER_ENV] = holder; else delete process.env[HOLDER_ENV];
      let t0 = 0, t1 = 0, n = 0, bad = "";
      const provider = {
        async generate(req) {
          const last = req.messages[req.messages.length - 1];
          if (last && last.role === "tool") {
            t1 = performance.now();
            const text = JSON.stringify(last);
            if (!text.includes(o.expect)) bad = text.slice(0, 300);
            return { kind: "text", text: "done" };
          }
          n++;
          const input = o.tool === "Bash" ? { command: o.command, description: "x" } : { file_path: join(CWD, "small.txt") };
          t0 = performance.now();
          return { kind: "tool_use", calls: [{ id: `tu-${n}`, name: o.tool, input }] };
        },
      };
      const config = {
        sessionId: randomUUID(), cwd: CWD, model: "winter-test/echo", winterHome: RHOME, settingSources: [],
        sandbox: { enabled: true, autoAllowBashIfSandboxed: true },
        ...(o.mode === "bypass" ? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true } : { permissionMode: "default", allowedTools: ["Bash", "Read"] }),
      };
      proc = testing.inMemoryProcess(["--config-json", JSON.stringify(config)], provider, undefined, { ...process.env, WINTER_HOME: RHOME, HOME, TMPDIR: TMP });
      let waiter;
      const reader = (async () => {
        let carry = "";
        for await (const chunk of proc.stdout) {
          const s = splitFrames(chunk, carry);
          carry = s.carry;
          for (const f of s.frames) if (f.type === "data" && f.message && f.message.type === "result") waiter && waiter(f);
        }
      })();
      const round = async () => {
        bad = "";
        const done = new Promise((res) => { waiter = res; });
        proc.stdin.write(encodeFrame({ type: "user", text: "go" }));
        await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("round timed out")), 60_000))]);
        if (bad) throw new Error(`unexpected tool result: ${bad}`);
        return { total: t1 - t0, "inside-tool": toolMs, "outside-tool": t1 - t0 - toolMs };
      };
      await bench(name, round);
      proc.stdin.write(encodeFrame({ type: "control_request", requestId: "e", subtype: "end_input", payload: undefined }));
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 5000))]);
      void reader;
    } catch (e) {
      notice(name, `FAILED ${String(e && e.stack ? e.stack : e).slice(0, 400)}`);
    } finally {
      delete process.env[HOLDER_ENV];
      try { proc && proc.kill(); } catch {}
    }
  }
  await engineCase("engine round Bash true (bypass mode, holder on)", { mode: "bypass", tool: "Bash", command: "true", expect: "[exit 0]", holder: true });
  await engineCase("engine round Bash true (default mode + allow rule, holder on)", { mode: "default", tool: "Bash", command: "true", expect: "[exit 0]", holder: true });
  await engineCase("engine round Bash false (bypass mode, holder on)", { mode: "bypass", tool: "Bash", command: "false", expect: "[exit 1]", holder: true });
  await engineCase("engine round Read small file (default mode)", { mode: "default", tool: "Read", expect: "hello", holder: false });
}

try { rmSync(root, { recursive: true, force: true }); } catch {}
process.exit(0);
