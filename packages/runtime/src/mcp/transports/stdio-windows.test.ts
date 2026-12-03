// On Windows, the runtime's MCP stdio transport (its own spawn, never `cross-spawn`) started on a batch file with arguments that carry `cmd.exe`'s special
// characters: each argument reaches the batch file literally or the start is refused; nothing else runs. The `windows-runtime-start` job runs this file.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinterStdioTransport } from "./stdio.ts";

const temps: string[] = [];
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

describe.skipIf(process.platform !== "win32")("the MCP stdio transport on a batch file (Windows)", () => {
  test("arguments with `&`, `|`, `^`, `\"` and `%VAR%`: the batch file gets them literally, or the start is refused; nothing else runs", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-bat-")));
    temps.push(dir);
    const out = join(dir, "args.txt"), pwned = join(dir, "pwned.txt");
    // The batch file writes what it was given and exits (it is no MCP server: only its arguments matter here).
    writeFileSync(join(dir, "server.cmd"), `@echo off\r\n>"${out}" echo [%*]\r\n`);
    const args = [`a&echo PWNED>"${pwned}"`, `b|echo PWNED2>"${pwned}"`, "c^d", `"e"`, "%MCPBATPROBE%"];
    const transport = new WinterStdioTransport({ command: join(dir, "server.cmd"), args, env: { MCPBATPROBE: "EXPANDED-dummy" }, cwd: dir });
    let refused = false;
    try {
      await transport.start();
      await new Promise((r) => setTimeout(r, 1500));
    } catch { refused = true; }
    await transport.close().catch(() => {});
    const got = existsSync(out) ? readFileSync(out, "utf8").trim() : "";
    const ran = existsSync(pwned);
    const expanded = got.includes("EXPANDED-dummy");
    console.log(`mcp stdio [batch file, Windows]: refused=${refused} ran another command=${ran} %VAR% expanded=${expanded} received=${JSON.stringify(got)}`);
    expect(ran).toBe(false);
    expect(expanded).toBe(false);
  }, 30_000);
});
