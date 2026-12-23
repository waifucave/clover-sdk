// Saves one file by replacing it, as settings are saved (`start-again.linux.test.ts`): four times for each line on its input, at any moments of a start
// on a fast computer or a slow one, and says so when they are done. One save can take away one start at most, so of a command's five starts one is left.
import { renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const SAVES = 4;
const path = process.argv[2]!;
let n = 0;
for await (const _ of createInterface({ input: process.stdin })) {
  const within = Math.random() * 60;
  const at = Array.from({ length: SAVES }, () => Math.random() * within).sort((a, b) => a - b);
  const began = performance.now();
  for (const ms of at) {
    await new Promise((r) => setTimeout(r, Math.max(0, ms - (performance.now() - began))));
    writeFileSync(`${path}.tmp`, `{"n":${n++}}\n`);
    renameSync(`${path}.tmp`, path);
  }
  console.log("saved");
}
