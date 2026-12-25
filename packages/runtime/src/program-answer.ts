// What a short program prints, asked for in a blocking call, that always comes back.
//
// Read through a pipe, the call ends when the pipe closes, not when the program does. Whatever else holds the pipe keeps the session's thread standing still: a
// program the asked one started and left behind (on every system), and on Windows any program another thread starts in the same moment, which inherits every
// handle that may be inherited. A session begins with such a question (where the project's root is), while the host starts its plugins beside it. So the answer
// goes to a file: nobody waits for that to close. And a program that gives none in its time is ended.
import { spawnSync } from "node:child_process";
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
