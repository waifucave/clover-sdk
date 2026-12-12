// MOSS-shaped Seatbelt inputs for the darwin rows that need them (`__corpus__/moss-draw-shape.json`: the write and read denies of one MOSS
// bot's draw, its home and engine home written as `$HOME` and `$ENGINE`), laid out in a fresh folder under /private/tmp with the write roots
// of each of MOSS's levels, and a reader of a drawn profile's anatomy (`profileAnatomy`): how many rules and filters of each kind it holds.
// Test support only: nothing here is used by the runtime.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { globDenyEntriesOf, splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import type { SandboxBrand, SeatbeltProfileInput } from "./profile.ts";

export const MOSS_LEVELS = ["read-only", "ask", "ask-risky", "accept-edits", "automatic"] as const;
export type MossLevel = (typeof MOSS_LEVELS)[number];

interface Shape {
  denyWrite: string[];
  denyRead: string[];
}

let shape: Shape | undefined;
function mossShape(): Shape {
  shape ??= JSON.parse(readFileSync(join(import.meta.dir, "__corpus__", "moss-draw-shape.json"), "utf8")) as Shape;
  return shape;
}

export function userTempDir(): string {
  return realpathSync(String(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout).trim());
}

const GLOB = /[*?[\]{}]/;

/** A name as a glob that matches it in any letter case, as MOSS hands a secret place to the runtime on macOS (`[mM][aA][iI][lL]`). */
function anyCase(name: string): string {
  return name.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

/**
 * MOSS's macOS deny forms (its `runtimeDenyForms`), approximated on the corpus: each plain read deny in the home that is not one of the
 * engine homes' (the secret places), and every plain deny at or under one, with that place's own last name spelled in any letter case; any
 * other plain deny that would not resolve now (a name under a file) on its deepest name whose spelling resolves. Applied after the layout is made.
 */
function withDenyForms(write: string[], read: string[], home: string, engine: string): { write: string[]; read: string[] } {
  const engineHomes = /^\/\.(winter|winter-dev|norma|norma-dev|clover|clover-dev)(\/|$)/;
  const places = read.filter((p) => !GLOB.test(p) && p.startsWith(`${home}/`) && !p.startsWith(`${engine}/`) && p !== engine && !engineHomes.test(p.slice(home.length)));
  // Any other entry only when it would not resolve now (a name under a file): from its last name, up while that spelling still would not.
  const resolves = (path: string): boolean => {
    for (let at = path; ;) {
      try {
        realpathSync(at);
        return true;
      } catch (err) {
        if ((err as { code?: unknown }).code !== "ENOENT") return false;
      }
      const up = dirname(at);
      if (up === at) return true;
      at = up;
    }
  };
  const fold = (p: string): string => {
    if (GLOB.test(p)) return p;
    const place = places.find((s) => p === s || p.startsWith(`${s}/`));
    if (place === undefined) {
      if (resolves(p)) return p;
      const names = p.split("/");
      for (let i = names.length - 1; i >= 1; i--) {
        const folded = anyCase(names[i]!);
        if (folded === names[i]) continue;
        const spelled = [...names.slice(0, i), folded, ...names.slice(i + 1)].join("/");
        if (resolves(spelled)) return spelled;
      }
      return p;
    }
    const name = place.slice(place.lastIndexOf("/") + 1);
    const folded = anyCase(name);
    if (folded === name) return p;
    return `${place.slice(0, place.lastIndexOf("/") + 1)}${folded}${p.slice(place.length)}`;
  };
  return { write: [...new Set(write.map(fold))], read: [...new Set(read.map(fold))] };
}

/** The home `listedRoots` lays out besides the corpus's own folders: about a hundred entries, as an ordinary home has. */
export const LISTED_HOME: { folders: readonly string[]; files: readonly string[] } = {
  folders: [
    "Music", "Pictures", "Movies", "Public", ...Array.from({ length: 20 }, (_, i) => `Folder${i}`), ...Array.from({ length: 12 }, (_, i) => `.dot${i}`),
    ".config/tool", ".config/git", ".config/pip", ".local/bin", ".local/share/uv", ".cargo/bin", ".aws", ".gnupg", ".docker", ".kube", ".npm", ".jupyter", ".vscode/extensions",
    ".oh-my-zsh/custom", ".bun/bin", "go/bin", "tools/bin", "dotfiles", "Library/Application Support/Code/User", "Library/Application Support/Google/Chrome",
    "Library/LaunchAgents", "Library/Preferences", "Library/Keychains", "Library/Containers", "Library/Group Containers",
  ],
  files: [...Array.from({ length: 10 }, (_, i) => `.rc${i}`), ...Array.from({ length: 10 }, (_, i) => `file${i}.txt`)],
};

export interface MossLayout {
  base: string;
  home: string;
  engine: string;
  cwd: string;
  roots: string[];
  input: SeatbeltProfileInput;
  /** The plain write denies, as laid out (`$HOME` and `$ENGINE` filled in). */
  plainWrite: string[];
  /** The plain read denies, as laid out. */
  plainRead: string[];
  /** The per-user temp folder's entries this layout made: a write root two levels down with a deny in it, an entry holding a deny outside
   *  every root, an entry that is denied itself. */
  temp: { root: string; out: string; entry: string; denies: string[]; reads: string[] };
  /** `heldRoot`: a read-denied folder (`place`, two levels under `base`) holding a write root of its own (`root`), not in `roots`. */
  held?: { place: string; root: string };
  /** Everything this layout made, removed by `cleanupMossLayout`. */
  made: string[];
}

/** A fresh MOSS-shaped home under /private/tmp, and three entries of the per-user temp folder, with the write roots of `level`. `forms`: the
 *  secret places spelled as MOSS hands them to the runtime on macOS (`withDenyForms`). `tempReads`: two more entries of the per-user temp
 *  folder with read denies, one denied itself and one holding a denied folder (`temp.reads`). `heldRoot`: a read-denied folder holding a
 *  write root (`held`), the root added to the input's write roots only. `listedRoots` (automatic only): the home as MOSS draws it for a bot at
 *  that level, a home of the ordinary shape (visible folders, dot-folders, files, a Library, a project) written out as its entries, each a write
 *  root, but the engine home and the entries a write deny names whole (`LISTED_HOME`). */
export function mossLayout(level: MossLevel, o: { forms?: boolean; prefix?: string; brand?: SandboxBrand; tempReads?: boolean; heldRoot?: boolean; listedRoots?: boolean } = {}): MossLayout {
  const base = realpathSync(mkdtempSync(`/private/tmp/${o.prefix ?? "moss-shape-"}`));
  const home = join(base, "home");
  const engine = join(home, ".moss");
  const sub = (p: string): string => p.replace(/^\$HOME/, home).replace(/^\$ENGINE/, engine);
  let write = mossShape().denyWrite.map(sub);
  let read = mossShape().denyRead.map(sub);
  // Laid out from the plain spelling (the folders made are the same whatever the forms).
  const plainWriteAsDrawn = write.filter((p) => !GLOB.test(p));
  for (const d of ["Desktop", "Documents/notes", "Downloads", "Projects/app/src", "Projects/app/.git/hooks", "Projects/app/.husky", "Library/Application Support/OtherApp", "Library/Mail", ".config/gh", ".ssh"]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "Projects/app/.envrc"), "x");
  if (o.listedRoots === true) {
    for (const d of LISTED_HOME.folders) mkdirSync(join(home, d), { recursive: true });
    for (const f of LISTED_HOME.files) writeFileSync(join(home, f), "x");
  }
  plainWriteAsDrawn.forEach((p, i) => {
    if (i % 3 !== 0 || !p.startsWith(`${base}/`) || existsSync(p)) return;
    try {
      if (/\/[^/.][^/]*\.[a-z]+$/i.test(p)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "x"); }
      else mkdirSync(p, { recursive: true });
    } catch {
      /* left missing */
    }
  });
  if (o.forms === true) ({ write, read } = withDenyForms(write, read, home, engine));
  const cwd = join(engine, "scratch/alpha");
  const bot = ["outputs/b_alpha", "routines/alpha", "bots/alpha/memory", "bots/alpha/instructions", "plugins", "bots/alpha"].map((r) => join(engine, r));
  const temp = userTempDir();
  const tRoot = realpathSync(mkdtempSync(join(temp, "moss-shape-r-")));
  const tOut = realpathSync(mkdtempSync(join(temp, "moss-shape-x-")));
  const tEntry = realpathSync(mkdtempSync(join(temp, "moss-shape-e-")));
  mkdirSync(join(tRoot, "root/held"), { recursive: true });
  mkdirSync(join(tOut, "a/b"), { recursive: true });
  const tempDenies = [join(tRoot, "root/held"), join(tOut, "a/b"), tEntry];
  const tReads = o.tempReads === true ? [realpathSync(mkdtempSync(join(temp, "moss-shape-rd-"))), realpathSync(mkdtempSync(join(temp, "moss-shape-ro-")))] : [];
  if (tReads[1] !== undefined) mkdirSync(join(tReads[1], "a/b"), { recursive: true });
  const tempReadDenies = tReads.length === 0 ? [] : [tReads[0]!, join(tReads[1]!, "a/b")];
  const levelRoots: Record<MossLevel, string[]> = {
    "read-only": [],
    ask: [bot[0]!],
    "ask-risky": bot,
    "accept-edits": [...bot, ...["Desktop", "Documents", "Downloads", "Projects"].map((d) => join(home, d))],
    automatic: [...bot, ...(o.listedRoots === true ? readdirSync(home).map((e) => join(home, e)).filter((e) => e !== engine && !plainWriteAsDrawn.includes(e)).sort() : [home])],
  };
  const roots = [...levelRoots[level], join(tRoot, "root")];
  for (const r of [cwd, ...roots]) if (!existsSync(r)) mkdirSync(r, { recursive: true });
  const held = o.heldRoot === true ? { place: join(base, "up/held"), root: join(base, "up/held/proj") } : undefined;
  if (held !== undefined) mkdirSync(held.root, { recursive: true });
  const w = splitDenyPathsByGlobShape([...write, ...tempDenies]);
  read = [...read, ...tempReadDenies, ...(held !== undefined ? [held.place] : [])];
  const rd = splitDenyPathsByGlobShape(read);
  const input: SeatbeltProfileInput = {
    cwd,
    writableRoots: held !== undefined ? [...roots, held.root] : roots,
    denyWritePaths: w.paths,
    denyWriteRegexes: w.regexes,
    denyWriteGlobFixedPrefixes: w.globFixedPrefixes,
    denyReadPaths: rd.paths,
    denyReadRegexes: rd.regexes,
    denyReadGlobFixedPrefixes: rd.globFixedPrefixes,
    denyReadGlobEntries: globDenyEntriesOf(read),
    allowNetwork: false,
    darwinUserTempDir: temp,
    home,
    winterHome: engine,
    ...(o.brand !== undefined ? { brand: o.brand } : {}),
  };
  return { base, home, engine, cwd, roots, input, plainWrite: w.paths, plainRead: rd.paths, temp: { root: tRoot, out: tOut, entry: tEntry, denies: tempDenies, reads: tempReadDenies }, ...(held !== undefined ? { held } : {}), made: [base, tRoot, tOut, tEntry, ...tReads] };
}

export function cleanupMossLayout(l: MossLayout): void {
  for (const d of l.made) rmSync(d, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------
// A drawn profile's anatomy
// ---------------------------------------------------------------------------------------------

interface SList {
  items: SItem[];
  start: number;
  end: number;
}
type SItem = SList | { atom: string } | { str: string };

const isList = (x: SItem | undefined): x is SList => x !== undefined && "items" in x;
const atomOf = (x: SItem | undefined): string | undefined => (x !== undefined && "atom" in x ? x.atom : undefined);
const strOf = (x: SItem | undefined): string | undefined => (x !== undefined && "str" in x ? x.str : undefined);

/** The top-level forms of an SBPL text (strings unescaped as Seatbelt reads them: `#"..."` raw, `"..."` with `\` escapes). */
function parseSbpl(text: string): SList[] {
  const top: SList[] = [];
  const stack: SList[] = [];
  const push = (x: SItem): void => {
    const at = stack[stack.length - 1];
    if (at !== undefined) at.items.push(x);
  };
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === ";") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? text.length : e;
      continue;
    }
    if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "(") {
      const l: SList = { items: [], start: i, end: -1 };
      if (stack.length > 0) push(l);
      else top.push(l);
      stack.push(l);
      i++;
      continue;
    }
    if (ch === ")") {
      const l = stack.pop();
      if (l === undefined) throw new Error(`unbalanced ) at ${i}`);
      l.end = i + 1;
      i++;
      continue;
    }
    if (ch === "#" && text[i + 1] === '"') {
      const e = text.indexOf('"', i + 2);
      if (e < 0) throw new Error(`unterminated #" at ${i}`);
      push({ str: text.slice(i + 2, e) });
      i = e + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = "";
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") { s += text[j + 1] ?? ""; j += 2; } else { s += text[j]; j++; }
      }
      push({ str: s });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < text.length && !" \n\t\r()\";".includes(text[j]!)) j++;
    push({ atom: text.slice(i, j) });
    i = j;
  }
  if (stack.length > 0) throw new Error("unbalanced (");
  return top;
}

/** The literal path an anchored regex starts with (`^` then literal characters, `\x` for a non-alphanumeric x), and where it ends. */
function regexLeadingLiteral(source: string): { literal: string; end: number } {
  if (!source.startsWith("^")) return { literal: "", end: 0 };
  let literal = "";
  let i = 1;
  for (; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === undefined || /[A-Za-z0-9]/.test(next)) break;
      literal += next;
      i++;
      continue;
    }
    if ("^$.|?*+()[]{}".includes(ch)) break;
    literal += ch;
  }
  return { literal, end: i };
}

/** A regex whose match set is a literal's (`^<literal>$`) or a subpath's (`^<literal>(/.*)?$`), with that path; else undefined. */
export function regexPlainShape(source: string): { kind: "literal" | "subpath"; path: string } | undefined {
  const { literal, end } = regexLeadingLiteral(source);
  if (!literal.startsWith("/")) return undefined;
  const rest = source.slice(end);
  if (rest === "$") return { kind: "literal", path: literal };
  if (rest === "(/.*)?$") return { kind: "subpath", path: literal };
  return undefined;
}

/** The case-pair classes in a regex (`[aA]`, `[Aa]`). */
function casePairs(source: string): number {
  let n = 0;
  for (const m of source.matchAll(/\[([A-Za-z])([A-Za-z])\]/g)) if (m[1] !== m[2] && m[1]!.toLowerCase() === m[2]!.toLowerCase()) n++;
  return n;
}

/** A regex with every case-pair class written as its lower-case letter. */
export function withoutCasePairs(source: string): string {
  return source.replace(/\[([A-Za-z])([A-Za-z])\]/g, (m, a: string, b: string) => (a !== b && a.toLowerCase() === b.toLowerCase() ? a.toLowerCase() : m));
}

export interface ProfileAnatomy {
  bytes: number;
  lines: number;
  rules: number;
  /** Rules holding a `(with message ...)` modifier. */
  modified: number;
  /** By filter kind (`subpath`, `literal`, `regex`, `require-all`, ...): how many and their bytes in the profile's text. */
  filters: Record<string, { n: number; bytes: number }>;
  regex: { n: number; withCasePairs: number; casePairs: number; anyDepth: number; literalShaped: number; subpathShaped: number; other: number };
  /** Filters repeated in another rule of the same action, operations and modifiers (the extra copies). */
  duplicates: number;
  /** Filters (literal, subpath, or a literal- or subpath-shaped regex) whose match set lies inside a subpath filter of a rule with the same action,
   *  operations and modifiers: `before` such a rule (always removable under last-match-wins), or only `after` one (removable only when no rule between
   *  them decides otherwise). Case folded, as Seatbelt matches. */
  contained: { before: number; afterOnly: number };
  /** Path filters per operation named (a filter counted once for each operation its rule names). */
  perOperation: Record<string, number>;
}

const PATH_KINDS = new Set(["subpath", "literal", "regex", "path"]);

export function profileAnatomy(profile: string): ProfileAnatomy {
  const forms = parseSbpl(profile);
  const a: ProfileAnatomy = { bytes: Buffer.byteLength(profile), lines: profile.split("\n").length, rules: 0, modified: 0, filters: {}, regex: { n: 0, withCasePairs: 0, casePairs: 0, anyDepth: 0, literalShaped: 0, subpathShaped: 0, other: 0 }, duplicates: 0, contained: { before: 0, afterOnly: 0 }, perOperation: {} };
  const seen = new Set<string>();
  // Per rule key: each subpath filter's folded path with the indexes of the rules holding it; and each filter checked against them at the end.
  const subpaths = new Map<string, Map<string, number[]>>();
  const checks: { key: string; path: string; rule: number; self: "subpath" | "other" }[] = [];
  forms.forEach((form, ruleIndex) => {
    const action = atomOf(form.items[0]);
    if (action !== "allow" && action !== "deny") return;
    a.rules++;
    const ops: string[] = [];
    const filters: SList[] = [];
    const modifiers: string[] = [];
    for (const item of form.items.slice(1)) {
      const at = atomOf(item);
      if (at !== undefined) { ops.push(at); continue; }
      if (!isList(item)) continue;
      if (atomOf(item.items[0]) === "with") { modifiers.push(profile.slice(item.start, item.end)); continue; }
      filters.push(item);
    }
    if (modifiers.length > 0) a.modified++;
    const key = `${action} ${ops.join(" ")} ${modifiers.join(" ")}`;
    for (const f of filters) {
      const kind = atomOf(f.items[0]) ?? "?";
      const text = profile.slice(f.start, f.end);
      const k = (a.filters[kind] ??= { n: 0, bytes: 0 });
      k.n++;
      k.bytes += Buffer.byteLength(text);
      if (PATH_KINDS.has(kind)) for (const op of ops) a.perOperation[op] = (a.perOperation[op] ?? 0) + 1;
      const dup = `${key}\0${text}`;
      if (seen.has(dup)) a.duplicates++;
      else seen.add(dup);
      const value = strOf(f.items[1]);
      if (value === undefined) continue;
      if (kind === "regex") {
        a.regex.n++;
        const pairs = casePairs(value);
        a.regex.casePairs += pairs;
        if (pairs > 0) a.regex.withCasePairs++;
        if (value.includes("(.*/)?")) a.regex.anyDepth++;
        const plain = regexPlainShape(value);
        if (plain?.kind === "literal") a.regex.literalShaped++;
        else if (plain?.kind === "subpath") a.regex.subpathShaped++;
        else a.regex.other++;
        if (plain !== undefined) checks.push({ key, path: plain.path.toLowerCase(), rule: ruleIndex, self: plain.kind === "subpath" ? "subpath" : "other" });
      } else if (kind === "subpath" || kind === "literal") {
        const path = value.toLowerCase();
        if (kind === "subpath") {
          const m = subpaths.get(key) ?? new Map<string, number[]>();
          m.set(path, [...(m.get(path) ?? []), ruleIndex]);
          subpaths.set(key, m);
        }
        checks.push({ key, path, rule: ruleIndex, self: kind === "subpath" ? "subpath" : "other" });
      }
    }
  });
  for (const c of checks) {
    const m = subpaths.get(c.key);
    if (m === undefined) continue;
    let before = false;
    let after = false;
    // The containers: each folder above the path, and the path itself when the filter is not that same subpath.
    const parts = c.path.split("/");
    for (let n = parts.length; n >= 1; n--) {
      const p = parts.slice(0, n).join("/") || "/";
      if (p === c.path && c.self === "subpath") continue;
      for (const r of m.get(p) ?? []) {
        if (r > c.rule) before = true;
        else if (r < c.rule) after = true;
        else if (p !== c.path) before = true; // the same rule: the union already holds it
      }
    }
    if (before) a.contained.before++;
    else if (after) a.contained.afterOnly++;
  }
  return a;
}

/** One line of an anatomy, for a notice. */
export function anatomyLine(a: ProfileAnatomy): string {
  const f = (k: string) => `${a.filters[k]?.n ?? 0}/${a.filters[k]?.bytes ?? 0}B`;
  const ops = Object.entries(a.perOperation).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k}=${v}`).join(",");
  return `bytes=${a.bytes} lines=${a.lines} rules=${a.rules} modified=${a.modified} | literal=${f("literal")} subpath=${f("subpath")} regex=${f("regex")} require-all=${f("require-all")} | regex: case-pair-classes=${a.regex.casePairs} in=${a.regex.withCasePairs} any-depth=${a.regex.anyDepth} literal-shaped=${a.regex.literalShaped} subpath-shaped=${a.regex.subpathShaped} other=${a.regex.other} | duplicates=${a.duplicates} contained-before=${a.contained.before} contained-after-only=${a.contained.afterOnly} | per-op ${ops}`;
}
