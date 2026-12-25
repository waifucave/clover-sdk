// The `./project-keys` entry gives the main entry's own answers and brings nothing of the model catalog along: that is what it is for.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as whole from "../index.ts";
import * as alone from "./project-keys.ts";

test("it is the main entry's own functions, and their answers", () => {
  expect(alone.compatibilityKeys).toBe(whole.compatibilityKeys);
  expect(alone.transcriptProjectKey).toBe(whole.transcriptProjectKey);
  expect(alone.compatibilityKeys(import.meta.dir).transcriptProjectKey).toBe(whole.transcriptProjectKey(import.meta.dir));
});

test("it loads without the catalog: bundled alone it stays under 100 KB", async () => {
  const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("./project-keys.ts", import.meta.url))], target: "bun" });
  expect(built.success).toBe(true);
  expect(built.outputs[0]!.size).toBeLessThan(100_000);
});
