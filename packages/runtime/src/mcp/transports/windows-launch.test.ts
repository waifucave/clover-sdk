// The Windows launch of an MCP stdio server (windows-launch.ts): the lookup (PATH × PATHEXT), and the command line a batch shim gets. The pure rows run on
// every OS; the rows on a real batch shim, `npx` and the PATHEXT order run on the Windows runner (`windows-runtime-start`).
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { batchCommandLine, resolveWindowsCommand, windowsLaunch, WindowsBatchArgumentError } from "./windows-launch.ts";
import { WinterStdioTransport } from "./stdio.ts";

const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

describe("the Windows launch, as data (every OS)", () => {
  const files = new Set(["C:\\tools\\npx.cmd", "C:\\tools\\tool.exe", "C:\\tools\\tool.cmd", "C:\\bin\\node.exe", "C:\\w\\rel\\srv.bat"]);
  const exists = (p: string) => files.has(p);
  const env = { Path: "C:\\bin;C:\\tools;relative", PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: "C:\\Windows" };
  test("PATH × PATHEXT in their orders; a command naming a folder at that place; the current folder never searched", () => {
    expect(resolveWindowsCommand("npx", env, "C:\\w", exists)).toBe("C:\\tools\\npx.cmd");
    expect(resolveWindowsCommand("tool", env, "C:\\w", exists)).toBe("C:\\tools\\tool.exe");
    expect(resolveWindowsCommand("tool", { ...env, PATHEXT: ".CMD;.EXE" }, "C:\\w", exists)).toBe("C:\\tools\\tool.cmd");
    expect(resolveWindowsCommand("node", env, "C:\\w", exists)).toBe("C:\\bin\\node.exe");
    expect(resolveWindowsCommand("rel\\srv", env, "C:\\w", exists)).toBe("C:\\w\\rel\\srv.bat");
    expect(resolveWindowsCommand("srv", env, "C:\\w\\rel", exists)).toBeUndefined();
    expect(resolveWindowsCommand("C:\\tools\\npx.cmd", env, "C:\\w", exists)).toBe("C:\\tools\\npx.cmd");
  });
  test("an .exe is started directly; a .cmd through cmd.exe under SystemRoot with the command line Rust's algorithm writes", () => {
    const o = { cwd: "C:\\w", exists, engineSystemRoot: "C:\\Windows" };
    expect(windowsLaunch("node", ["a b"], env, o)).toEqual({ file: "C:\\bin\\node.exe", args: ["a b"], verbatim: false, resolved: "C:\\bin\\node.exe" });
    const w = windowsLaunch("npx", ["-y", "pkg@1"], env, o);
    expect(w).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: ["/e:ON", "/v:OFF", "/d", "/c", "\"\"C:\\tools\\npx.cmd\" -y pkg@1\""], verbatim: true, resolved: "C:\\tools\\npx.cmd" });
    expect(windowsLaunch("nothere", ["x"], env, o)).toEqual({ file: "nothere", args: ["x"], verbatim: false });
  });
  test("cmd.exe from the ENGINE'S own SystemRoot: a SystemRoot in the server's environment is never used; none or a relative one refuses", () => {
    const o = { cwd: "C:\\w", exists };
    expect(windowsLaunch("npx", [], { ...env, SystemRoot: "C:\\proj" }, { ...o, engineSystemRoot: "C:\\Windows" }).file).toBe("C:\\Windows\\System32\\cmd.exe");
    for (const root of [undefined, "Windows", ""]) expect(() => windowsLaunch("npx", [], env, { ...o, engineSystemRoot: root })).toThrow(WindowsBatchArgumentError);
  });
  test("a batch name with trailing dots or spaces is a batch file (run through cmd.exe); one not found as such is refused, never spawned plainly", () => {
    const o = { cwd: "C:\\w", exists, engineSystemRoot: "C:\\Windows" };
    for (const name of ["C:\\tools\\npx.cmd.", "C:\\tools\\npx.cmd  ", "C:\\tools\\npx.cmd. ."]) {
      const w = windowsLaunch(name, ["a"], env, o);
      expect([name, w.file, w.resolved]).toEqual([name, "C:\\Windows\\System32\\cmd.exe", "C:\\tools\\npx.cmd"]);
    }
    for (const name of ["C:\\nope\\x.cmd.", "x.bat ", "C:\\nope\\y.BAT"]) expect(() => windowsLaunch(name, ["a"], env, o)).toThrow(WindowsBatchArgumentError);
  });
  test("a command line past cmd.exe's 8,191 characters is refused before the start", () => {
    const o = { cwd: "C:\\w", exists, engineSystemRoot: "C:\\Windows" };
    expect(() => windowsLaunch("npx", ["x".repeat(8_200)], env, o)).toThrow("past cmd.exe's 8191");
    expect(windowsLaunch("npx", ["x".repeat(7_000)], env, o).verbatim).toBe(true);
  });
  test("each argument as Rust's append_bat_arg writes it", () => {
    const line = (a: string) => batchCommandLine("C:\\s.cmd", [a]).slice("\"\"C:\\s.cmd\" ".length, -1);
    expect(line("plain-arg_1.2:@/x")).toBe("plain-arg_1.2:@/x");
    expect(line("")).toBe("\"\"");
    expect(line("a b")).toBe("\"a b\"");
    expect(line("a&b|c^d<e>f(g)")).toBe("\"a&b|c^d<e>f(g)\"");
    expect(line("say \"hi\"")).toBe("\"say \"\"hi\"\"\"");
    expect(line("%PATH%")).toBe("\"%%cd:~,%PATH%%cd:~,%\"");
    expect(line("dir\\")).toBe("\"dir\\\\\"");
    expect(line("a\\\"b")).toBe("\"a\\\\\"\"b\"");
    expect(line("é中")).toBe("é中");
    expect(line("a\tb")).toBe("\"a\tb\"");
    expect(line("!VAR!")).toBe("\"!VAR!\"");
  });
  test("what can't be passed literally refuses the start with a plain sentence", () => {
    for (const bad of ["a\nb", "a\rb", "a\0b"]) expect(() => batchCommandLine("C:\\s.cmd", ["ok", bad])).toThrow(WindowsBatchArgumentError);
    expect(() => batchCommandLine("C:\\s.cmd", ["a\nb"])).toThrow("argument 1 can't be passed to the batch file \"s.cmd\" literally");
    expect(() => batchCommandLine("C:\\a\"b.cmd", [])).toThrow(WindowsBatchArgumentError);
    for (const script of ["C:\\a^b.cmd", "C:\\a%b%.cmd", "C:\\dir\\"]) expect(() => batchCommandLine(script, [])).toThrow(WindowsBatchArgumentError);
  });
});

describe.skipIf(process.platform !== "win32")("on Windows: a real batch shim, npx, and the PATHEXT order", () => {
  const ARGS = ["two words", "a&b", "a|b", "a^b", "a<b", "a>b", "(a)", "say \"hi\"", "%PATH%", "%CD%", "%%", "!PATH!", "dir\\", "a\tb", "é中文", "", `x&echo PWNED>pwned.txt`];
  test("every argument (`%CD%` and `%PATH%` among them) reaches the program behind the shim byte for byte; nothing else runs", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-shim-")));
    temps.push(dir);
    const echo = join(dir, "echo.js"), out = join(dir, "argv.json");
    writeFileSync(echo, `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
    // A shim as npm writes them: run node on the script with every argument forwarded (`%*`).
    writeFileSync(join(dir, "shim.cmd"), `@"${process.execPath}" "${echo}" %*\r\n`);
    const transport = new WinterStdioTransport({ command: join(dir, "shim.cmd"), args: ARGS, env: { PATH: process.env.PATH ?? "" }, cwd: dir });
    let startError: unknown;
    try { await transport.start(); } catch (e) { startError = e; }
    for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
    await transport.close().catch(() => {});
    const got: unknown = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined;
    const pwned = existsSync(join(dir, "pwned.txt"));
    const same = JSON.stringify(got) === JSON.stringify(ARGS);
    console.log(`mcp stdio [batch shim, Windows]: start error=${startError instanceof Error ? startError.message : "none"} arrived literally=${same} ran another command=${pwned} got=${JSON.stringify(got)}`);
    expect(pwned).toBe(false);
    expect(same).toBe(true);
  }, 60_000);
  /** A shim as npm writes them at `dir`, the arguments it forwards written to `argv.json` there; what the transport did with `command` and `args`. */
  async function viaShim(dir: string, shimName: string, command: string, args: string[], env: Record<string, string>) {
    const echo = join(dir, "echo.js"), out = join(dir, "argv.json");
    writeFileSync(echo, `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
    writeFileSync(join(dir, shimName), `@"${process.execPath}" "${echo}" %*\r\n`);
    const transport = new WinterStdioTransport({ command, args, env: { PATH: process.env.PATH ?? "", ...env }, cwd: dir });
    let error: string | undefined;
    try { await transport.start(); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    for (let i = 0; i < 100 && error === undefined && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
    await transport.close().catch(() => {});
    const got: unknown = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined;
    return { error, got, literal: JSON.stringify(got) === JSON.stringify(args), pwned: existsSync(join(dir, "pwned.txt")) };
  }
  const HARD = ["a&b", "%PATH%", "x&echo PWNED>pwned.txt", "say \"hi\""];
  test("a batch name with a trailing dot or space: through the batch path with the arguments literal, or refused; never run another way", async () => {
    for (const [file, command] of [["shim.cmd", "shim.cmd."], ["shim.bat", "shim.bat "]] as const) {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-trail-")));
      temps.push(dir);
      const r = await viaShim(dir, file, join(dir, command), HARD, {});
      console.log(`mcp stdio [${JSON.stringify(command)}, Windows]: error=${r.error ?? "none"} arrived literally=${r.literal} ran another command=${r.pwned}`);
      expect(r.pwned).toBe(false);
      expect(r.literal || (r.error !== undefined && r.got === undefined)).toBe(true);
    }
  }, 60_000);
  test("a script path with `^` or `%` is refused with the sentence; nothing runs", async () => {
    for (const name of ["a^b.cmd", "a%b%.cmd"]) {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-badname-")));
      temps.push(dir);
      const r = await viaShim(dir, name, join(dir, name), ["x"], {});
      console.log(`mcp stdio [script ${name}, Windows]: refused=${r.error ?? "no"} ran=${r.got !== undefined}`);
      expect(r.error).toContain("can't be started");
      expect(r.got).toBeUndefined();
    }
  }, 60_000);
  test("`%cd%` and `50%` with `cd` defined in the server's environment arrive literally", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-cdvar-")));
    temps.push(dir);
    const args = ["%cd%", "50%", "%cd:~0,1%"];
    const r = await viaShim(dir, "shim.cmd", join(dir, "shim.cmd"), args, { cd: "SERVER-CD-dummy" });
    console.log(`mcp stdio [cd in the server's environment, Windows]: error=${r.error ?? "none"} arrived literally=${r.literal} got=${JSON.stringify(r.got)}`);
    expect(r.literal).toBe(true);
  }, 60_000);
  test("a SystemRoot in the server's environment pointing at a folder with its own System32\\cmd.exe: the engine's cmd.exe runs", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-sysroot-")));
    temps.push(dir);
    // A stand-in cmd.exe that is not cmd (it can't run the shim): if it were chosen, the shim would never write its arguments.
    mkdirSync(join(dir, "fake", "System32"), { recursive: true });
    copyFileSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), join(dir, "fake", "System32", "cmd.exe"));
    const r = await viaShim(dir, "shim.cmd", join(dir, "shim.cmd"), HARD, { SystemRoot: join(dir, "fake") });
    console.log(`mcp stdio [server SystemRoot, Windows]: error=${r.error ?? "none"} the shim ran (so the engine's cmd.exe ran)=${r.got !== undefined} arrived literally=${r.literal}`);
    expect(r.literal).toBe(true);
  }, 60_000);
  test("an argument with a line break refuses the start with the sentence; nothing runs", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-shim-nl-")));
    temps.push(dir);
    writeFileSync(join(dir, "shim.cmd"), `@echo ran>"${join(dir, "ran.txt")}"\r\n`);
    const transport = new WinterStdioTransport({ command: join(dir, "shim.cmd"), args: ["a\nb"], env: { PATH: process.env.PATH ?? "" }, cwd: dir });
    let err: unknown;
    try { await transport.start(); } catch (e) { err = e; }
    await transport.close().catch(() => {});
    console.log(`mcp stdio [line break, Windows]: refused=${err instanceof Error ? err.message : "no"} ran=${existsSync(join(dir, "ran.txt"))}`);
    expect(err).toBeInstanceOf(WindowsBatchArgumentError);
    expect(existsSync(join(dir, "ran.txt"))).toBe(false);
  }, 30_000);
  test("`npx --version` (the runner's own shim, no download) starts through the transport and answers", async () => {
    const env = { PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot ?? "C:\\Windows" };
    const w = windowsLaunch("npx", ["--version"], env, { cwd: process.cwd() });
    const direct = spawnSync(w.file, w.args, { encoding: "utf8", windowsVerbatimArguments: w.verbatim, env: { ...process.env } });
    const transport = new WinterStdioTransport({ command: "npx", args: ["--version"], env, cwd: process.cwd() });
    let startError: unknown;
    try { await transport.start(); } catch (e) { startError = e; }
    await new Promise((r) => setTimeout(r, 3000));
    await transport.close().catch(() => {});
    console.log(`mcp stdio [npx, Windows]: resolved=${w.resolved} verbatim=${w.verbatim} version=${JSON.stringify(`${direct.stdout ?? ""}`.trim())} transport start error=${startError instanceof Error ? startError.message : "none"}`);
    expect(w.resolved?.toLowerCase().endsWith("npx.cmd")).toBe(true);
    expect(`${direct.stdout ?? ""}`.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(startError).toBeUndefined();
  }, 60_000);
  test("a command found as both .exe and .cmd: the PATHEXT order decides", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-pathext-")));
    temps.push(dir);
    mkdirSync(join(dir, "bin"));
    copyFileSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), join(dir, "bin", "tool.exe"));
    writeFileSync(join(dir, "bin", "tool.cmd"), "@echo cmd\r\n");
    const env = { PATH: join(dir, "bin"), SystemRoot: process.env.SystemRoot ?? "C:\\Windows" };
    const exeFirst = resolveWindowsCommand("tool", { ...env, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, dir);
    const cmdFirst = resolveWindowsCommand("tool", { ...env, PATHEXT: ".CMD;.EXE" }, dir);
    console.log(`mcp stdio [PATHEXT order, Windows]: default=${exeFirst} cmd first=${cmdFirst}`);
    expect(exeFirst?.toLowerCase().endsWith("tool.exe")).toBe(true);
    expect(cmdFirst?.toLowerCase().endsWith("tool.cmd")).toBe(true);
  });
});
