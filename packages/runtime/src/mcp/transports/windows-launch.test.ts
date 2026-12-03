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
    expect(windowsLaunch("node", ["a b"], env, { cwd: "C:\\w", exists })).toEqual({ file: "C:\\bin\\node.exe", args: ["a b"], verbatim: false, resolved: "C:\\bin\\node.exe" });
    const w = windowsLaunch("npx", ["-y", "pkg@1"], env, { cwd: "C:\\w", exists });
    expect(w).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: ["/e:ON", "/v:OFF", "/d", "/c", "\"\"C:\\tools\\npx.cmd\" -y pkg@1\""], verbatim: true, resolved: "C:\\tools\\npx.cmd" });
    expect(windowsLaunch("nothere", ["x"], env, { cwd: "C:\\w", exists })).toEqual({ file: "nothere", args: ["x"], verbatim: false });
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
