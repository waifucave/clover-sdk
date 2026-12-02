import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { buildProductionWiring } from "../production-wiring.ts";
import { ruleSandboxPathsFor } from "./rule-sandbox-paths.ts";
import * as sandboxEntry from "../sandbox.ts";

const opts = { cwd: "/w/proj", home: "/Users/p", sourceHome: "/Users/p/.cfg" };
describe("ruleSandboxPathsFor", () => {
  test("Edit allow, Edit deny and Read deny map to the sandbox lists with the runtime's anchoring; other rules and ask contribute nothing", () => {
    const r = ruleSandboxPathsFor([
      { rule: "Edit(//opt/build/**)", behavior: "allow" },
      { rule: "Edit(~/notes)", behavior: "allow" },
      { rule: "Edit(./dist)", behavior: "deny" },
      { rule: "Read(**/.env)", behavior: "deny" },
      { rule: "Read(/secrets)", behavior: "deny" },
      { rule: "Read(~/keys)", behavior: "deny" },
      { rule: "Read(/x)", behavior: "ask" },
      { rule: "Bash(rm *)", behavior: "deny" },
      { rule: "Read", behavior: "deny" },
    ], opts);
    expect(r.unmapped).toEqual([
      { rule: "Read(/x)", why: "ask" },
      { rule: "Bash(rm *)", why: "tool-not-mapped" },
      { rule: "Read", why: "no-path" },
    ]);
    expect(r.allowWrite).toEqual(["/opt/build", "/Users/p/notes"]); // a trailing /** is the folder itself, as in the session
    expect(r.denyWrite).toEqual(["/w/proj/dist"]);
    expect(r.denyRead).toContain("/Users/p/.cfg/secrets"); // `/`-anchored: the settings source's root
    expect(r.denyRead).toContain("/Users/p/keys");
    expect(r.denyRead.some((p) => p.endsWith("/.env"))).toBe(true); // a glob deny keeps its glob characters
    expect(r.denyRead.some((p) => p.includes("**"))).toBe(true);
    expect(ruleSandboxPathsFor([{ rule: "Read(/secrets)", behavior: "deny", sourceDir: "/other" }], opts).denyRead).toEqual(["/other/secrets"]);
    expect(ruleSandboxPathsFor([{ rule: "Read(/a)", behavior: "deny" }, { rule: "Read(/a)", behavior: "deny" }], opts).denyRead).toEqual(["/Users/p/.cfg/a"]);
  });
  test("every kind of unmapped rule is returned with its why: a Read allow, an Edit allow that is not a plain path, a `/`-anchored rule with no source root", () => {
    const r = ruleSandboxPathsFor([
      { rule: "Read(/etc/hosts)", behavior: "allow" },
      { rule: "Edit(**/*.ts)", behavior: "allow" },
      { rule: "Edit()", behavior: "deny" },
      { rule: "WebFetch(domain:x.com)", behavior: "deny" },
    ], { cwd: "/w", home: "/h" });
    expect((r.unmapped.map((u) => u.why) as string[]).sort()).toEqual(["no-path", "tool-not-mapped", "tool-not-mapped", "unresolvable-anchor"]);
    expect(r.allowWrite).toEqual([]);
  });
  test("it is on the light sandbox entry", () => {
    expect(typeof sandboxEntry.ruleSandboxPathsFor).toBe("function");
  });
});

describe("the export and the session wiring agree", () => {
  test("one table of rules through ruleSandboxPathsFor and through the real wiring (settings file, rule seed, derive): the deny lists are equal and the allow list differs only as documented", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "clover-rsp-cwd-"))), home = realpathSync(mkdtempSync(join(tmpdir(), "clover-rsp-home-")));
    try {
      const allow = ["Edit(//opt/agree/out)", "Edit(~/agree-notes)", "Edit(./agree-gen)", "Edit(**/*.ts)", "Read(//opt/agree/ro)"];
      const deny = ["Edit(./agree-dist)", "Edit(//opt/agree/locked)", "Read(**/.env)", "Read(~/agree-keys)", "Read(//opt/agree/secret)", "Bash(rm *)", "Read"];
      mkdirSync(join(cwd, WINTER_BRAND.projectDirName), { recursive: true });
      writeFileSync(join(cwd, WINTER_BRAND.projectDirName, "settings.json"), JSON.stringify({ permissions: { allow, deny } }));
      const w = await buildProductionWiring({ config: { sessionId: "s", cwd, model: "winter-test/echo", winterHome: home, settingSources: ["project"] } as never, env: {}, winterHome: home });
      try {
        const fs = ((w.config.sandbox ?? {}) as { filesystem?: { allowWrite?: string[]; denyWrite?: string[]; denyRead?: string[] } }).filesystem ?? {};
        const viaExport = ruleSandboxPathsFor([...allow.map((rule) => ({ rule, behavior: "allow" as const })), ...deny.map((rule) => ({ rule, behavior: "deny" as const }))], { cwd, home: homedir() });
        const sorted = (v: string[] | undefined): string[] => [...(v ?? [])].sort();
        // Deliberate, documented difference: a SESSION never widens its write roots from a settings file's Edit allow rules (a settings file only tightens the sandbox), while the export reports what the allow rules name.
        expect(fs.allowWrite ?? []).toEqual([]);
        expect(viaExport.allowWrite.length).toBeGreaterThan(0);
        expect(sorted(fs.denyWrite)).toEqual(sorted(viaExport.denyWrite));
        expect(sorted(fs.denyRead)).toEqual(sorted(viaExport.denyRead));
        expect(viaExport.denyWrite.length + viaExport.denyRead.length).toBeGreaterThan(3);
      } finally { w.dispose(); }
    } finally { rmSync(cwd, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  }, 60_000);
});
