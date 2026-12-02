// Shared by the "nothing else moved" row and by make-baseline.ts: one input (settings WITHOUT a glob allowReadWithin entry) and the normalisation that makes the emitted text machine-independent.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface BaselineCase { T: string; input: Record<string, unknown> }

export function makeBaselineCase(): BaselineCase {
  const T = realpathSync(mkdtempSync(join(tmpdir(), "clover-baseline-")));
  const mk = (...p: string[]): string => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
  const denied = mk(T, "denied"), mine = mk(denied, "mine"), secret = mk(mine, "secret"), cwd = mk(T, "cwd");
  return { T, input: { cwd, writableRoots: [cwd], denyReadPaths: [denied, secret], denyReadRegexes: [`^${T}/pat/.*$`], allowReadPaths: [mine], allowReadWithin: [denied, secret], denyWritePaths: [join(T, "w")], denyWriteRegexes: [], allowNetwork: false } };
}

/** The test's temp root becomes `<T>`; every proper ancestor of it (the machine's temp chain: `/private/var/folders/…`, `/tmp`, `/home/runner/…`) becomes `<TMP-ANCESTOR>` and runs of it collapse to one line; the home folder and user name become `<HOME>`/`<USER>`. */
export function normaliseBaseline(text: string, T: string, home: string, user: string): string {
  const ancestors: string[] = [];
  for (let d = dirname(T); d !== dirname(d); d = dirname(d)) ancestors.push(d);
  let out = text.split(T).join("<T>");
  for (const a of ancestors.sort((x, y) => y.length - x.length)) out = out.split(`"${a}"`).join('"<TMP-ANCESTOR>"');
  if (home.length > 1) out = out.split(home).join("<HOME>");
  if (user.length > 0) out = out.split(`/${user}/`).join("/<USER>/");
  const lines = out.split("\n"), kept: string[] = [];
  for (const l of lines) { if (/"<TMP-ANCESTOR>"/.test(l) && kept.length > 0 && /"<TMP-ANCESTOR>"/.test(kept[kept.length - 1]!)) continue; kept.push(l); }
  return kept.join("\n");
}
