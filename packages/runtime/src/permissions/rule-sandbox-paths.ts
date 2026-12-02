// The permission rules' own paths as the command sandbox takes them, for a HOST that has a coding session's rules and runs its own sandbox (a Windows fence, another computer's shell): the same mapping the
// runtime's wiring uses for a session (`production-wiring.ts`), so a host never needs a second rule parser. `Edit(...)` allow -> `allowWrite`, `Edit(...)` deny -> `denyWrite`, `Read(...)` deny -> `denyRead`.
// The runtime's anchoring is kept: `//abs`, `~/`, `./` and bare patterns against `cwd`/`home`, and a `/`-anchored pattern against the settings source's own root (`sourceHome`, or the entry's `sourceDir`).
// `allowWrite` is what the Edit ALLOW rules name: a SESSION does not widen its write roots from a settings file's rules (a settings file only tightens the sandbox), so a host should use it only for rules that are its own.
// An ALLOW that is not a plain path contributes nothing; a DENY keeps its glob characters (the sandbox renders them as a pattern deny: `splitDenyPathsByGlobShape`); an inert anchor is skipped. De-duplicated.
import { parseRule } from "./grammar.ts";
import { resolveFileRuleAbsoluteGlobText, resolveFileRuleAbsolutePath } from "./file-rules.ts";

/** One permission rule: its text (`Read(**\/.env)`) and its behavior; `sourceDir`, the root a `/`-anchored pattern means in the settings source it came from (default: the call's `sourceHome`). */
export interface RuleForSandbox { readonly rule: string; readonly behavior: "allow" | "deny" | "ask"; readonly sourceDir?: string }

/** Why a rule contributed nothing to the sandbox lists: `no-path` (a whole-tool rule or one with no path pattern: `Read`, `Edit(*)`), `unresolvable-anchor` (its pattern's anchor resolves to nothing: a `/`-anchored
 *  pattern with no `sourceHome`/`sourceDir`, or an `Edit` allow that is not a plain path), `tool-not-mapped` (any tool other than `Edit` and `Read`, and a `Read` allow, which has no list), `ask` (an ask rule: the sandbox has no ask list). In a session the
 *  permission evaluator still enforces every one of them on the tool call; a host's own fence does NOT unless it tells the person. */
export type RuleUnmappedWhy = "no-path" | "unresolvable-anchor" | "tool-not-mapped" | "ask";

export interface RuleSandboxPaths { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; unmapped: { rule: string; why: RuleUnmappedWhy }[] }

/** `allowWrite` from this is INFORMATION about what the Edit allow rules name, never a reason for a host to widen its own write roots: a session does not widen them from a settings file's rules. */
export function ruleSandboxPathsFor(rules: readonly RuleForSandbox[], opts: { cwd: string; home: string; sourceHome?: string }): RuleSandboxPaths {
  return ruleSandboxPathsOf(rules.map((r) => { const p = parseRule(r.rule); return { toolName: p.toolName, behavior: r.behavior, pattern: p.specifier?.kind === "pattern" ? p.specifier.source : undefined, sourceDir: r.sourceDir ?? opts.sourceHome, text: r.rule }; }), opts);
}

/** The shared core: parsed entries (`pattern` undefined for a rule with no path pattern). */
export function ruleSandboxPathsOf(entries: readonly { toolName: string; behavior: string; pattern: string | undefined; sourceDir: string | undefined; text?: string }[], opts: { cwd: string; home: string }): RuleSandboxPaths {
  const allowWrite = new Set<string>(), denyWrite = new Set<string>(), denyRead = new Set<string>();
  const unmapped: { rule: string; why: RuleUnmappedWhy }[] = [];
  const skip = (e: { toolName: string; pattern: string | undefined; text?: string }, why: RuleUnmappedWhy): void => { unmapped.push({ rule: e.text ?? (e.pattern === undefined ? e.toolName : `${e.toolName}(${e.pattern})`), why }); };
  for (const e of entries) {
    if (e.toolName !== "Edit" && e.toolName !== "Read") { skip(e, "tool-not-mapped"); continue; }
    if (e.behavior === "ask") { skip(e, "ask"); continue; }
    if (e.pattern === undefined) { skip(e, "no-path"); continue; }
    const entryOpts = e.sourceDir !== undefined ? { ...opts, sourceDir: e.sourceDir } : opts;
    if (e.toolName === "Edit" && e.behavior === "allow") { const p = resolveFileRuleAbsolutePath(e.pattern, entryOpts); if (p !== undefined) allowWrite.add(p); else skip(e, "unresolvable-anchor"); }
    else if (e.toolName === "Edit" && e.behavior === "deny") { const p = resolveFileRuleAbsoluteGlobText(e.pattern, entryOpts); if (p !== undefined) denyWrite.add(p); else skip(e, "unresolvable-anchor"); }
    else if (e.toolName === "Read" && e.behavior === "deny") { const p = resolveFileRuleAbsoluteGlobText(e.pattern, entryOpts); if (p !== undefined) denyRead.add(p); else skip(e, "unresolvable-anchor"); }
    else skip(e, "tool-not-mapped"); // a Read allow: the sandbox has no read-allow list from rules
  }
  return { allowWrite: [...allowWrite], denyWrite: [...denyWrite], denyRead: [...denyRead], unmapped };
}
