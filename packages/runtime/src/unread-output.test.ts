// The wait before the exit for output nobody has taken yet, over a real pipe between two processes.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODULE = fileURLToPath(new URL("./unread-output.ts", import.meta.url));
const SIZE = 600_000;

/** A child that writes SIZE bytes at once and then waits for them to be taken, with `silenceMs` as the bound. */
function writer(silenceMs: number) {
  const script = `import { CountedOutput } from ${JSON.stringify(MODULE)};
const output = new CountedOutput(process.stdout);
output.write("é".repeat(${SIZE / 2}));
await output.taken(new AbortController().signal, ${silenceMs});
process.exit(0);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  return { child, exited: new Promise<number | null>((resolve) => child.on("exit", resolve)) };
}

test("output that nobody takes holds the exit for the bound and no longer", async () => {
  const { child, exited } = writer(700);
  child.stdout.pause(); // the pipe stays open, unread
  try {
    expect(await Promise.race([exited, new Promise((r) => setTimeout(() => r("still waiting"), 8_000))])).toBe(0);
  } finally {
    child.kill("SIGKILL");
  }
}, 15_000);

test("a reader that takes a little at a time gets all of it, though the whole takes longer than the bound", async () => {
  const { child, exited } = writer(1_200);
  const startedAt = Date.now();
  const taken: Buffer[] = [];
  let size = 0;
  for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
    taken.push(chunk);
    size += chunk.length;
    await new Promise((r) => setTimeout(r, 250 * (chunk.length / 65_536)));
  }
  expect(size).toBe(SIZE);
  expect(Buffer.concat(taken).toString("utf8")).toBe("é".repeat(SIZE / 2));
  expect(await exited).toBe(0);
  expect(Date.now() - startedAt).toBeGreaterThan(1_200);
}, 15_000);
