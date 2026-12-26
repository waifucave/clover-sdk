// The same stdio bridge as the other platforms. Only trusted, fixed worker entries
// are staged. In particular no project file, model text or host login is put there.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import { trackProcessGroup } from "../process-groups.ts";
import type { WorkerProcess } from "./runtime.ts";
import type { WorkerCommand } from "./sandbox.ts";
import { WINDOWS_LAUNCHER } from "./windows-launcher.ts";

const system = () => process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
const powershell = () => join(system(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export function windowsWorkerAvailable(): boolean {
  return process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64") && typeof Bun !== "undefined" && existsSync(powershell());
}

// The executable in a packaged host already contains the entry. Under Bun, bundle the
// host's entry and imports into the staging folder instead of opening the source tree.
// Only the launcher command's argument vector is translated. Script input stays on stdin.
async function stage(command: WorkerCommand, directory: string): Promise<string> {
  const args = [...command.args];
  if (args[0] && isAbsolute(args[0])) {
    const source = args.shift()!;
    const build = await Bun.build({ entrypoints: [source], target: "bun", format: "esm", splitting: false, throw: false });
    if (!build.success || build.outputs.length !== 1) throw new Error("Windows couldn't prepare the script worker entry.");
    await writeFile(join(directory, "entry.mjs"), new Uint8Array(await build.outputs[0]!.arrayBuffer()), { flag: "wx" });
    args.unshift("entry.mjs");
  }
  if (!args.includes("--bridge") || !args.every((a) => /^[a-zA-Z0-9._-]+$/.test(a))) throw new Error("Windows needs a script worker bridge command.");
  await copyFile(command.file, join(directory, "worker.exe"));
  return args.join(" ");
}

export function windowsWorker(command: WorkerCommand, tail: (stream: NodeJS.ReadableStream) => () => string | undefined): WorkerProcess {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const exit: Array<(code: number | null) => void> = [];
  const failed: Array<(error: Error) => void> = [];
  let child: ChildProcess | undefined;
  let stopped = false;
  let last: (() => string | undefined) | undefined;
  const launch = async () => {
    const directory = await mkdtemp(join(tmpdir(), "script-worker-"));
    try {
      const args = await stage(command, directory);
      if (stopped) return;
      const root = system();
      const p = child = spawn(powershell(), [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_LAUNCHER, "utf16le").toString("base64"),
      ], {
        cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        env: {
          SystemRoot: root, WINDIR: root, TEMP: tmpdir(), TMP: tmpdir(), PATH: join(root, "System32"),
          WORKER_FOLDER: directory, WORKER_ARGS: args,
        },
      });
      const untrack = p.pid === undefined ? undefined : trackProcessGroup(p.pid, "workflow");
      last = tail(p.stderr);
      p.stdin.on("error", () => { /* close reports the worker's exit */ });
      p.stdout.pipe(stdout);
      stdin.pipe(p.stdin);
      await new Promise<void>((resolve) => {
        p.once("error", (e) => { for (const cb of failed) cb(e); });
        p.once("close", (code) => {
          untrack?.();
          child = undefined;
          for (const cb of exit) cb(code);
          resolve();
        });
      });
    } finally {
      stdin.destroy();
      stdout.end();
      // The job closes with the launcher. Windows can still hold the executable
      // for a moment while it finishes tearing the process down.
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  };
  void launch().catch((e: unknown) => {
    const error = e instanceof Error ? e : new Error("Windows couldn't start the script worker.");
    last = () => error.message;
    for (const cb of failed) cb(error);
  });
  return {
    stdin, stdout, lastStderrLine: () => last?.(),
    onExit: (cb) => exit.push(cb), onError: (cb) => failed.push(cb),
    kill: () => { stopped = true; child?.kill("SIGKILL"); },
  };
}
