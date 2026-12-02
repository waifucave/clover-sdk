import { describe, expect, test } from "bun:test";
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
    expect(r.allowWrite).toEqual(["/opt/build", "/Users/p/notes"]); // a trailing /** is the folder itself, as in the session
    expect(r.denyWrite).toEqual(["/w/proj/dist"]);
    expect(r.denyRead).toContain("/Users/p/.cfg/secrets"); // `/`-anchored: the settings source's root
    expect(r.denyRead).toContain("/Users/p/keys");
    expect(r.denyRead.some((p) => p.endsWith("/.env"))).toBe(true); // a glob deny keeps its glob characters
    expect(r.denyRead.some((p) => p.includes("**"))).toBe(true);
    expect(ruleSandboxPathsFor([{ rule: "Read(/secrets)", behavior: "deny", sourceDir: "/other" }], opts).denyRead).toEqual(["/other/secrets"]);
    expect(ruleSandboxPathsFor([{ rule: "Read(/a)", behavior: "deny" }, { rule: "Read(/a)", behavior: "deny" }], opts).denyRead).toEqual(["/Users/p/.cfg/a"]);
  });
  test("it is on the light sandbox entry", () => {
    expect(typeof sandboxEntry.ruleSandboxPathsFor).toBe("function");
  });
});
