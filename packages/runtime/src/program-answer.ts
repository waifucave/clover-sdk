// What a short program prints, asked for in a blocking call, that always comes back.
//
// Read through a pipe, the call ends when the pipe closes, not when the program does. Whatever else holds the pipe keeps the session's thread standing still: a
// program the asked one started and left behind (on every system), and on Windows any program another thread starts in the same moment, which inherits every
// handle that may be inherited. A session begins with such a question (where the project's root is), while the host starts its plugins beside it. So the answer
// goes to a file: nobody waits for that to close. And a program that gives none in its time is ended.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProgramAnswer {
  /** Its exit code; null when it couldn't be started or was ended at its limit. */
  code: number | null;
  stdout: string;
}

export function programAnswer(command: string, args: readonly string[], o: { cwd?: string; limitMs: number }): ProgramAnswer {
  const shared = { ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), timeout: o.limitMs, killSignal: "SIGKILL" as const, windowsHide: true };
  let folder: string | undefined;
  let file: string | undefined;
  let fd: number | undefined;
  try {
    folder = mkdtempSync(join(tmpdir(), "agent-answer-"));
    file = join(folder, "out");
    fd = openSync(file, "w", 0o600);
  } catch { /* no folder for temporary files that can be written: the pipe then, with the limit */ }
  try {
    if (fd === undefined || file === undefined) {
      const r = spawnSync(command, [...args], { ...shared, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return { code: r.error === undefined ? r.status : null, stdout: `${r.stdout ?? ""}` };
    }
    const r = spawnSync(command, [...args], { ...shared, stdio: ["ignore", fd, "ignore"] });
    return { code: r.error === undefined ? r.status : null, stdout: readFileSync(file, "utf8") };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
    if (folder !== undefined) try { rmSync(folder, { recursive: true, force: true }); } catch { /* a program left behind still writes there (Windows): the system's own cleaning takes it */ }
  }
}

/**
 * The same without holding the thread meanwhile. What is waited for is the program's own end, never that its output closes: a program another thread starts in the
 * same moment can hold that open for as long as it runs (a plugin's server: for ever), and a turn waited for it with nothing to end the wait.
 */
export function programAnswerLater(command: string, args: readonly string[], o: { cwd?: string; env?: Record<string, string | undefined>; limitMs: number }): Promise<ProgramAnswer> {
  let folder: string | undefined, file: string | undefined, fd: number | undefined;
  try {
    folder = mkdtempSync(join(tmpdir(), "agent-answer-"));
    file = join(folder, "out");
    fd = openSync(file, "w", 0o600);
  } catch { /* no folder for temporary files that can be written: the pipe then */ }
  return new Promise<ProgramAnswer>((resolve) => {
    let said = "", over = false, limit: ReturnType<typeof setTimeout> | undefined;
    const end = (code: number | null): void => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      let stdout = said;
      try { if (fd !== undefined && file !== undefined) stdout = readFileSync(file, "utf8"); } catch { /* nothing was written */ }
      if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
      if (folder !== undefined) try { rmSync(folder, { recursive: true, force: true }); } catch { /* a program left behind still writes there (Windows): the system's own cleaning takes it */ }
      resolve({ code, stdout });
    };
    try {
      const child = spawn(command, [...args], { ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), ...(o.env !== undefined ? { env: o.env as NodeJS.ProcessEnv } : {}), windowsHide: true, stdio: ["ignore", fd ?? "pipe", "ignore"] });
      limit = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } child.stdout?.destroy(); end(null); }, o.limitMs);
      child.on("error", () => end(null));
      if (child.stdout === null) child.on("exit", (code) => end(code));
      else {
        // (Only without a file: its last words may come a moment after its end.)
        child.stdout.setEncoding("utf8").on("data", (d: string) => { said += d; });
        child.on("close", (code) => end(code));
        child.on("exit", (code) => { setTimeout(() => { child.stdout?.destroy(); end(code); }, 250); });
      }
    } catch { end(null); }
  });
}
