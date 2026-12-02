// Regenerates fixtures/baseline-seatbelt-and-plan.txt from the code in THIS checkout. Run it from a checkout of the baseline commit (the fixture header records which): copy baseline-input.ts, this file and fixtures/ into that checkout's sandbox folder, then `bun make-baseline.ts <commit>`.
import { writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { makeBaselineCase, normaliseBaseline } from "./baseline-input.ts";
import { buildSeatbeltProfile, linuxSandboxListsFor } from "./profile.ts";

const { T, input } = makeBaselineCase();
const profile = buildSeatbeltProfile(input as never);
const plan = JSON.stringify(linuxSandboxListsFor(input as never, (_p: string, rs: readonly RegExp[]) => rs.map(() => [])), null, 1);
const body = normaliseBaseline(`${profile}\n===== linux lists\n${plan}\n`, T, homedir(), userInfo().username);
writeFileSync(join(import.meta.dir, "fixtures", "baseline-seatbelt-and-plan.txt"), `# Baseline emitted by clover-sdk main at commit ${process.argv[2] ?? "(unspecified)"} for baseline-input.ts's settings (no glob allowReadWithin entry). Regenerate with make-baseline.ts from that commit.\n${body}`);
