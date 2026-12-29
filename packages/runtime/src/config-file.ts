// `--config-file <path>`: the session's config for a host whose options are too long for a command line (Linux takes no
// single argument over 128 KiB). The SDK writes it for the one child it starts (sdk/src/transport.ts), in a folder made
// for it, both readable by their owner only.
import { readFileSync, rmdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/** Reads the file, REMOVES it and its folder (when nothing else is in it), and puts its text where `--config-json` has it. */
export function inlineConfigFile(argv: string[]): void {
  const at = argv.indexOf("--config-file");
  if (at === -1) return;
  const path = argv[at + 1];
  if (path === undefined) throw new Error("--config-file names no file");
  let config: string;
  try {
    config = readFileSync(path, "utf8");
  } finally {
    rmSync(path, { force: true });
    try {
      rmdirSync(dirname(path));
    } catch {
      /* not empty, or not ours: left */
    }
  }
  argv.splice(at, 2, "--config-json", config);
}
