// A small `expect` over `node:assert/strict`, for the rows that came from a `bun:test` suite (the media entry's): the
// same matchers they used, so each row reads as it did, and the file runs under Node's test runner as well as Bun's.
import assert from "node:assert/strict";

interface Matchers {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toContain(v: unknown): void;
  toMatch(re: RegExp | string): void;
  toMatchObject(v: Record<string, unknown>): void;
  toHaveLength(n: number): void;
  toBeUndefined(): void;
  toBeDefined(): void;
  toBeNull(): void;
  toBeGreaterThan(n: number): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toStartWith(s: string): void;
  toThrow(): void;
}

const contains = (have: unknown, v: unknown): boolean =>
  typeof have === "string" ? have.includes(String(v)) : Array.isArray(have) ? have.some((x) => Object.is(x, v)) : false;

function matchers(have: unknown, not: boolean): Matchers {
  const check = (ok: boolean, what: string) => {
    if (ok === not) assert.fail(`expected ${JSON.stringify(have)?.slice(0, 2000)} ${not ? "not " : ""}${what}`);
  };
  const deep = (v: unknown): boolean => {
    try { assert.deepStrictEqual(have, v); return true; } catch { return false; }
  };
  return {
    toBe: (v) => check(Object.is(have, v), `to be ${JSON.stringify(v)}`),
    toEqual: (v) => (not ? check(deep(v), `to equal ${JSON.stringify(v)}`) : assert.deepStrictEqual(have, v)),
    toContain: (v) => check(contains(have, v), `to contain ${JSON.stringify(v)}`),
    toMatch: (re) => check(typeof have === "string" && (typeof re === "string" ? have.includes(re) : re.test(have)), `to match ${String(re)}`),
    toMatchObject: (v) => check(have !== null && typeof have === "object" && Object.entries(v).every(([k, x]) => { try { assert.deepStrictEqual((have as Record<string, unknown>)[k], x); return true; } catch { return false; } }), `to match ${JSON.stringify(v)}`),
    toHaveLength: (n) => check((have as { length?: unknown } | null)?.length === n, `to have length ${n}`),
    toBeUndefined: () => check(have === undefined, "to be undefined"),
    toBeDefined: () => check(have !== undefined, "to be defined"),
    toBeNull: () => check(have === null, "to be null"),
    toBeGreaterThan: (n) => check(typeof have === "number" && have > n, `to be over ${n}`),
    toBeLessThan: (n) => check(typeof have === "number" && have < n, `to be under ${n}`),
    toBeLessThanOrEqual: (n) => check(typeof have === "number" && have <= n, `to be at most ${n}`),
    toStartWith: (s) => check(typeof have === "string" && have.startsWith(s), `to start with ${JSON.stringify(s)}`),
    toThrow: () => {
      let threw = false;
      try { (have as () => unknown)(); } catch { threw = true; }
      check(threw, "to throw");
    },
  };
}

export function expect(have: unknown): Matchers & { not: Matchers; rejects: { toBeDefined(): Promise<void> } } {
  return Object.assign(matchers(have, false), {
    not: matchers(have, true),
    rejects: {
      async toBeDefined() {
        let err: unknown;
        try { await (have as Promise<unknown>); } catch (e) { err = e ?? new Error("rejected"); }
        assert.notEqual(err, undefined, "expected a rejection");
      },
    },
  });
}
