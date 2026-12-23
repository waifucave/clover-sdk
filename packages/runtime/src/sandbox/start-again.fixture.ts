// Saves one file over and over, each time by replacing it, as settings are saved (`start-again.linux.test.ts`), until its input ends.
import { renameSync, writeFileSync } from "node:fs";

const path = process.argv[2]!;
let going = true;
void (async () => { for await (const _ of Bun.stdin.stream()) { /* only its end matters */ } going = false; })();
console.log("saving");
for (let n = 0; going; n++) {
  writeFileSync(`${path}.tmp`, `{"n":${n}}\n`);
  renameSync(`${path}.tmp`, path);
  // Never in a beat: on a computer whose starts take just as long as the pause, one start after another met the next save.
  await new Promise((r) => setTimeout(r, 3 + Math.random() * 9));
}
process.exit(0);
