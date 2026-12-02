// The permission rules' own paths as the command sandbox takes them, for a HOST that has a coding session's rules and runs its own sandbox (a Windows fence, another computer's shell): the same mapping the
// runtime's wiring uses for a session (`production-wiring.ts`), so a host never needs a second rule parser. `Edit(...)` allow -> `allowWrite`, `Edit(...)` deny -> `denyWrite`, `Read(...)` deny -> `denyRead`.
// The runtime's anchoring is kept: `//abs`, `~/`, `./` and bare patterns against `cwd`/`home`, and a `/`-anchored pattern against the settings source's own root (`sourceHome`, or the entry's `sourceDir`).
// An ALLOW that is not a plain path contributes nothing; a DENY keeps its glob characters (the sandbox renders them as a pattern deny: `splitDenyPathsByGlobShape`); an inert anchor is skipped. De-duplicated.
import { parseRule } from "./grammar.ts";
import { resolveFileRuleAbsoluteGlobText, resolveFileRuleAbsolutePath } from "./file-rules.ts";

/** One permission rule: its text (`Read(**\/.env)`) and its behavior; `sourceDir`, the root a `/`-anchored pattern means in the settings source it came from (default: the call's `sourceHome`). */
export interface RuleForSandbox { readonly rule: string; readonly behavior: "allow" | "deny" | "ask"; readonly sourceDir?: string }

export interface RuleSandboxPaths { allowWrite: string[]; denyWrite: string[]; denyRead: string[] }

export function ruleSandboxPathsFor(rules: readonly RuleForSandbox[], opts: { cwd: string; home: string; sourceHome?: string }): RuleSandboxPaths {
  return ruleSandboxPathsOf(rules.map((r) => { const p = parseRule(r.rule); return { toolName: p.toolName, behavior: r.behavior, pattern: p.specifier?.kind === "pattern" ? p.specifier.source : undefined, sourceDir: r.sourceDir ?? opts.sourceHome }; }), opts);
}

/** The shared core: parsed entries (`pattern` undefined for a rule with no path pattern). */
export function ruleSandboxPathsOf(entries: readonly { toolName: string; behavior: string; pattern: string | undefined; sourceDir: string | undefined }[], opts: { cwd: string; home: string }): RuleSandboxPaths {
  const allowWrite = new Set<string>(), denyWrite = new Set<string>(), denyRead = new Set<string>();
  for (const e of entries) {
    if (e.pattern === undefined) continue;
    const entryOpts = e.sourceDir !== undefined ? { ...opts, sourceDir: e.sourceDir } : opts;
    if (e.toolName === "Edit" && e.behavior === "allow") { const p = resolveFileRuleAbsolutePath(e.pattern, entryOpts); if (p !== undefined) allowWrite.add(p); }
    else if (e.toolName === "Edit" && e.behavior === "deny") { const p = resolveFileRuleAbsoluteGlobText(e.pattern, entryOpts); if (p !== undefined) denyWrite.add(p); }
    else if (e.toolName === "Read" && e.behavior === "deny") { const p = resolveFileRuleAbsoluteGlobText(e.pattern, entryOpts); if (p !== undefined) denyRead.add(p); }
  }
  return { allowWrite: [...allowWrite], denyWrite: [...denyWrite], denyRead: [...denyRead] };
}
