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
const compiler = () => join(system(), "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

export function windowsWorkerAvailable(): boolean {
  return process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64") && typeof Bun !== "undefined" && existsSync(compiler());
}

// Windows' own .NET Framework compiler. Only this constant is compiled. Keep the
// launcher outside the folder granted to the AppContainer.
async function buildLauncher(dir: string): Promise<string> {
  const file = join(dir, "launch.exe");
  await writeFile(join(dir, "launch.cs"), WINDOWS_LAUNCHER, { flag: "wx" });
  const built = Bun.spawn([compiler(), "/nologo", "/target:exe", "/out:launch.exe", "launch.cs"], {
    cwd: dir, windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { SystemRoot: system(), WINDIR: system(), TEMP: dir, TMP: dir, PATH: join(system(), "System32") },
  });
  const [code, out, err] = await Promise.all([built.exited, new Response(built.stdout).text(), new Response(built.stderr).text()]);
  if (code !== 0) throw new Error("Windows couldn't prepare the script launcher: " + (out + err).slice(0, 400));
  return file;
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
  let stopped = false, stopFile: string | undefined;
  let last: (() => string | undefined) | undefined;
  const launch = async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "script-worker-"));
    try {
      const directory = await mkdtemp(join(rootDir, "bridge-"));
      stopFile = join(directory, "stop");
      const launcher = await buildLauncher(rootDir);
      const args = await stage(command, directory);
      if (stopped) { for (const cb of exit) cb(null); return; }
      const root = system();
      const p = child = spawn(launcher, [], {
        cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        env: {
          SystemRoot: root, WINDIR: root, TEMP: tmpdir(), TMP: tmpdir(), PATH: join(root, "System32"),
          LOCALAPPDATA: process.env.LOCALAPPDATA,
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
      await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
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
    kill: () => {
      if (stopped) return;
      stopped = true;
      if (child && stopFile) {
        void writeFile(stopFile, "").catch(() => child?.kill("SIGKILL"));
        setTimeout(() => child?.kill("SIGKILL"), 5_000).unref();
      }
    },
  };
}
