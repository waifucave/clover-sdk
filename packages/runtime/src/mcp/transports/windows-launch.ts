// Windows: how a configured MCP stdio server is started. Most are configured through a batch shim (`npx`, `pnpm dlx`, `yarn dlx` are `.cmd` files on
// Windows), which a plain `spawn` with `shell: false` neither finds (no PATHEXT lookup) nor may run (a `.bat`/`.cmd` is refused by the spawn itself). So:
//   - the command is resolved the way the system does: on PATH (from the environment the server is given) with each PATHEXT extension in order, or, for a
//     command that names a folder, at that place with those extensions; the current folder is NOT searched (a file planted in a project never shadows a
//     tool on PATH);
//   - an `.exe`/`.com` (or anything else found) is spawned directly, as before;
//   - a `.bat`/`.cmd` (its name read as Windows reads it, trailing dots and spaces dropped) is run through `cmd.exe` (by its absolute path under the
//     ENGINE'S own `SystemRoot`, never one from the server's configured environment), with every argument passed LITERALLY, quoted by the
//     algorithm of Rust's standard library after CVE-2024-24576 ("BatBadBut"), ported line by line from `make_bat_command_line` and `append_bat_arg` in
//     `library/std/src/sys/args/windows.rs` of rust-lang/rust at commit 2338216e556b4c91771ea75cf04caab1cce02bb3:
//     `cmd.exe /e:ON /v:OFF /d /c ""<script>" <args>"` (`/e:ON`: command extensions, which the `%` rule needs; `/v:OFF`: no delayed expansion, so `!VAR!`
//     stays as written); an argument is quoted when it is empty, ends in `\`, or holds an ASCII character other than a letter, a digit or one of
//     `#$*+-./:?@\_`, or a control character (so `^`, `&`, `|`, `<`, `>`, `(`, `)`, spaces and tabs are inside quotes; non-ASCII is not quoted by itself);
//     inside it a `"` is doubled, with the backslashes before it doubled, the backslashes before the closing quote are doubled, and each `%` (and `\r`)
//     becomes `%%cd:~,%`, so `%VAR%` is never expanded. REFUSED, as the source refuses: an argument holding a line break (`\r`, `\n`) or a NUL, and a script
//     path holding `"`, `^` or `%` or ending in `\`: the start fails with a plain sentence, never a best-effort escape.
// Nothing here runs on macOS or Linux.
import { statSync } from "node:fs";
import { win32 } from "node:path";

/** A start refused because an argument (or the script's own path) can't be handed to a batch file literally. */
export class WindowsBatchArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WindowsBatchArgumentError";
  }
}

/** How to start a command on Windows: the file, its arguments, and whether those are the final command line as written (`windowsVerbatimArguments`). */
export interface WindowsLaunch { file: string; args: string[]; verbatim: boolean; resolved?: string }

/** An environment variable by name, its case ignored (Windows keeps `Path` as often as `PATH`). */
function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lower && v !== undefined) return v;
  return undefined;
}

const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

/** The file a command names on Windows, found as the system finds it (PATH × PATHEXT, in their orders; a command that names a folder, at that place),
 *  or undefined when there is none. */
/** A Windows name as the system reads it: trailing dots and spaces dropped (`foo.cmd.` and `foo.bat ` name `foo.cmd` and `foo.bat`). */
export function windowsCleanName(path: string): string {
  return path.replace(/[. ]+$/, "");
}

/** Whether a name is a batch file once Windows has cleaned it. */
const isBatchName = (path: string): boolean => /\.(bat|cmd)$/i.test(windowsCleanName(path));

export function resolveWindowsCommand(command: string, env: Readonly<Record<string, string | undefined>>, cwd?: string, exists: (p: string) => boolean = isFile): string | undefined {
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith("."));
  // The extension is read on the name as Windows reads it (trailing dots and spaces dropped), and what is found is that cleaned name.
  const candidates = (raw: string): string[] => { const base = windowsCleanName(raw); return exts.includes(win32.extname(base).toLowerCase()) ? [base] : exts.map((e) => base + e); };
  if (/[\\/]/.test(command) || /^[A-Za-z]:/.test(command)) {
    // A relative command naming a folder is taken from the server's own working folder; with none given it is not resolved (the start fails as before).
    if (!win32.isAbsolute(command) && cwd === undefined) return undefined;
    const base = win32.isAbsolute(command) ? command : win32.resolve(cwd!, command);
    return candidates(base).find(exists);
  }
  for (const dir of (envValue(env, "PATH") ?? "").split(";")) {
    const d = dir.trim().replace(/^"(.*)"$/, "$1");
    if (d === "" || !win32.isAbsolute(d)) continue;
    const found = candidates(win32.join(d, command)).find(exists);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Rust's `append_bat_arg` (see the header): one argument as `cmd.exe` and the batch file's `%*` hand it on, literally. */
function appendBatArg(arg: string): string {
  // An empty argument, or one ending in `\` (a trailing backslash would escape the closing quote), is always quoted.
  let quote = arg === "" || arg.endsWith("\\");
  for (const ch of arg) {
    const cp = ch.codePointAt(0)!;
    const ascii = cp < 0x80;
    const asciiNeedsQuotes = ascii && !/[A-Za-z0-9]/.test(ch) && !"#$*+-./:?@\\_".includes(ch);
    if (asciiNeedsQuotes || /\p{Cc}/u.test(ch)) quote = true;
  }
  let out = quote ? "\"" : "";
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") backslashes++;
    else {
      // Before a `"`: the backslashes doubled (2n), and the `"` doubled.
      if (ch === "\"") out += "\\".repeat(backslashes) + "\"";
      // A `%` (or a carriage return): `%%cd:~,` first, a substring of `%cd%` that is always empty, so cmd.exe expands nothing here.
      else if (ch === "%" || ch === "\r") out += "%%cd:~,";
      backslashes = 0;
    }
    out += ch;
  }
  if (quote) out += "\\".repeat(backslashes) + "\"";
  return out;
}

/** Rust's `make_bat_command_line` (see the header), without its leading `cmd.exe /e:ON /v:OFF /d /c `: `""<script>" <args>"`. Throws
 *  `WindowsBatchArgumentError` for what can't be passed literally. */
export function batchCommandLine(script: string, args: readonly string[]): string {
  if (/["^%]/.test(script) || script.endsWith("\\")) throw new WindowsBatchArgumentError(`the batch file ${JSON.stringify(script)} can't be started: its path holds a double quote, a caret or a percent sign, or ends with a backslash`);
  let line = `""${script}"`;
  args.forEach((arg, i) => {
    if (/[\r\n\0]/.test(arg)) throw new WindowsBatchArgumentError(`argument ${i + 1} can't be passed to the batch file ${JSON.stringify(win32.basename(script))} literally (it holds a line break or a NUL character), so the server was not started`);
    line += ` ${appendBatArg(arg)}`;
  });
  return `${line}"`;
}

/** How to start `command` with `args` on Windows (see the header). A command found nowhere is left as given (its start fails as before). */
/** cmd.exe's own limit on a command line it reads. */
export const CMD_LINE_MAX = 8_191;

export function windowsLaunch(command: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>, o: { cwd?: string; exists?: (p: string) => boolean; engineSystemRoot?: string | undefined } = {}): WindowsLaunch {
  const resolved = resolveWindowsCommand(command, env, o.cwd, o.exists);
  if (resolved === undefined) {
    // Never a batch file through the plain spawn (its own quoting): one not found as such is refused.
    if (isBatchName(command)) throw new WindowsBatchArgumentError(`the batch file ${JSON.stringify(command)} was not found, so the server was not started (a batch file is only ever run through cmd.exe with its arguments passed literally)`);
    return { file: command, args: [...args], verbatim: false };
  }
  if (!isBatchName(resolved)) return { file: resolved, args: [...args], verbatim: false, resolved };
  // cmd.exe from the ENGINE'S OWN system folder: never from a SystemRoot in the server's configured environment.
  const systemRoot = "engineSystemRoot" in o ? o.engineSystemRoot : envValue(process.env, "SystemRoot");
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new WindowsBatchArgumentError(`the batch file ${JSON.stringify(win32.basename(resolved))} can't be started: this engine has no absolute SystemRoot to find cmd.exe in`);
  const cmd = win32.join(systemRoot, "System32", "cmd.exe");
  const line = batchCommandLine(resolved, args);
  const full = `${cmd} /e:ON /v:OFF /d /c ${line}`;
  if (full.length > CMD_LINE_MAX) throw new WindowsBatchArgumentError(`the command line for the batch file ${JSON.stringify(win32.basename(resolved))} would be ${full.length} characters, past cmd.exe's ${CMD_LINE_MAX}, so the server was not started`);
  return { file: cmd, args: ["/e:ON", "/v:OFF", "/d", "/c", line], verbatim: true, resolved };
}
