// The filters of a drawn Seatbelt profile that decide nothing, left out (`pruneSeatbeltProfile`), so `sandbox-exec` applies it faster: its apply
// time grows faster than its path-filter count (measured on macOS 15, `profile-cost.darwin.test.ts`: 472 filters 78 ms, 1,624 filters 1,025 ms,
// 3,160 filters 4,076 ms), and a MOSS-shaped profile holds many filters that repeat or lie inside another. Pure text work: no file system.
//
// Seatbelt decides an operation on a path by the LAST rule that matches it, with one measured exception: a rule that names `file-write-unlink` or
// `file-write-create` explicitly beats one that reaches them only through `file-write*` (profile.ts, `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT`).
// Two rules with the same KEY (the same action, the same operation list as written, the same modifiers) are in the same class for that exception,
// so between them only the order counts. A rule's filters are a union: the rule matches a path when any of its filters does. So, for a filter F of
// a rule R, with the same verdict for every operation on every path:
//   1. F is left out when the same filter text appears again in R or in a LATER rule with R's key: that copy matches every path F matches and comes
//      at or after R, so the last matching rule for any such path is at or after it; F never decides. Each filter so appears once, at its last place.
//   2. F, a `literal` or `subpath` filter on path P, is left out when a `subpath` filter on a path S that holds P (P is S, or lies below it, compared
//      exactly as written) sits in R itself (another filter of the union) or in a LATER rule with R's key: every path F matches, that subpath matches
//      too (both kinds compare a path the same way), at or after R. Only `subpath` filters contain; a regex, `require-all` or any other filter is
//      never taken as a container nor left out by this rule.
// A rule left with no filter is left out whole (it matched nothing any later rule of its key does not). Nothing else changes: every other rule and
// filter keeps its text and place.

interface Span {
  start: number;
  end: number;
}
interface SList extends Span {
  items: SItem[];
}
type SItem = SList | (Span & { atom: string }) | (Span & { str: string });

const isList = (x: SItem | undefined): x is SList => x !== undefined && "items" in x;
const atomOf = (x: SItem | undefined): string | undefined => (x !== undefined && "atom" in x ? x.atom : undefined);
const strOf = (x: SItem | undefined): string | undefined => (x !== undefined && "str" in x ? x.str : undefined);

/** The top-level forms of an SBPL text, with their spans; undefined when it does not read cleanly (unbalanced, an unterminated string). */
function parseForms(text: string): SList[] | undefined {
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
      if (l === undefined) return undefined;
      l.end = i + 1;
      i++;
      continue;
    }
    if (ch === "#" && text[i + 1] === '"') {
      // Seatbelt reads `#"..."` raw: it ends at the first quote.
      const e = text.indexOf('"', i + 2);
      if (e < 0) return undefined;
      push({ str: text.slice(i + 2, e), start: i, end: e + 1 });
      i = e + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = "";
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") { s += text[j + 1] ?? ""; j += 2; } else { s += text[j]!; j++; }
      }
      if (j >= text.length) return undefined;
      push({ str: s, start: i, end: j + 1 });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < text.length && !" \n\t\r()\";".includes(text[j]!)) j++;
    push({ atom: text.slice(i, j), start: i, end: j });
    i = j;
  }
  return stack.length === 0 ? top : undefined;
}

const holds = (s: string, p: string): boolean => p === s || s === "/" || p.startsWith(`${s}/`);

/** `profile` without the filters that decide nothing (see the file's header); the text as it is when it does not read cleanly. */
export function pruneSeatbeltProfile(profile: string): string {
  const forms = parseForms(profile);
  if (forms === undefined) return profile;
  interface Filter { rule: number; at: number; text: string; kind: string; path?: string; removed: boolean }
  interface Rule { form: SList; key: string; parts: { item: SList; filter?: Filter }[] }
  const rules: (Rule | undefined)[] = forms.map((form) => {
    const action = atomOf(form.items[0]);
    if (action !== "allow" && action !== "deny") return undefined;
    const ops: string[] = [];
    const modifiers: string[] = [];
    for (const item of form.items.slice(1)) {
      const a = atomOf(item);
      if (a !== undefined) ops.push(a);
      else if (isList(item) && atomOf(item.items[0]) === "with") modifiers.push(profile.slice(item.start, item.end));
    }
    return { form, key: `${action}\0${ops.join(" ")}\0${modifiers.join(" ")}`, parts: [] };
  });
  const filters: Filter[] = [];
  rules.forEach((rule, r) => {
    if (rule === undefined) return;
    for (const item of rule.form.items.slice(1)) {
      if (!isList(item)) continue;
      const kind = atomOf(item.items[0]) ?? "";
      if (kind === "with") { rule.parts.push({ item }); continue; }
      const value = strOf(item.items[1]);
      const f: Filter = { rule: r, at: filters.length, text: profile.slice(item.start, item.end), kind, removed: false, ...((kind === "subpath" || kind === "literal") && value !== undefined && item.items.length === 2 ? { path: value } : {}) };
      filters.push(f);
      rule.parts.push({ item, filter: f });
    }
  });
  // 1. Each filter once per key, at its last place.
  const last = new Map<string, number>();
  for (const f of filters) last.set(`${rules[f.rule]!.key}\0${f.text}`, f.at);
  for (const f of filters) if (last.get(`${rules[f.rule]!.key}\0${f.text}`) !== f.at) f.removed = true;
  // 2. A literal or subpath filter held by a subpath filter of its own rule or of a later rule with its key. Per key, each absolute subpath's path
  // with the last rule holding it.
  const lastSubpath = new Map<string, Map<string, number>>();
  for (const f of filters) {
    if (f.kind !== "subpath" || f.path === undefined || !f.path.startsWith("/")) continue;
    const key = rules[f.rule]!.key;
    const m = lastSubpath.get(key) ?? new Map<string, number>();
    m.set(f.path, Math.max(m.get(f.path) ?? -1, f.rule));
    lastSubpath.set(key, m);
  }
  for (const f of filters) {
    if (f.removed || f.path === undefined || !f.path.startsWith("/")) continue;
    const m = lastSubpath.get(rules[f.rule]!.key);
    if (m === undefined) continue;
    const p = f.path;
    // The folders that could hold it: `/`, then each folder above it, then the path itself (a subpath on the same path holds a literal; a subpath
    // filter of the same text is the same filter, settled by step 1).
    const candidates = ["/"];
    for (let i = p.indexOf("/", 1); i > 0; i = p.indexOf("/", i + 1)) candidates.push(p.slice(0, i));
    if (f.kind === "literal" || p !== "/") candidates.push(p);
    for (const s of candidates) {
      if (s === p && f.kind === "subpath") continue;
      if (!holds(s, p)) continue;
      const r = m.get(s);
      if (r !== undefined && r >= f.rule) { f.removed = true; break; }
    }
  }
  if (!filters.some((f) => f.removed)) return profile;
  // Rendered again: a rule with nothing left out keeps its text; one left with no filter goes with its line; any other keeps its header and its
  // remaining filters (and modifiers), in their order, one a line when they were so written.
  let out = "";
  let from = 0;
  rules.forEach((rule) => {
    if (rule === undefined) return;
    const form = rule.form;
    const kept = rule.parts.filter((p) => p.filter === undefined || !p.filter.removed);
    if (kept.length === rule.parts.length) return;
    const left = rule.parts.filter((p) => p.filter !== undefined).length;
    const remaining = kept.filter((p) => p.filter !== undefined).length;
    out += profile.slice(from, form.start);
    from = form.end;
    if (remaining === 0 && left > 0) {
      // The rule's own line goes too.
      if (profile[from] === "\n") from++;
      else if (out.endsWith("\n")) out = out.slice(0, -1);
      return;
    }
    const first = rule.parts[0]!.item;
    const second = rule.parts[1]?.item;
    const header = profile.slice(form.start, first.start).replace(/\s+$/, "");
    const lead = profile.slice(form.start, first.start).slice(header.length);
    const sep = second !== undefined ? profile.slice(first.end, second.start) : lead;
    out += `${header}${lead}${kept.map((p) => profile.slice(p.item.start, p.item.end)).join(sep)})`;
  });
  out += profile.slice(from);
  return out;
}
