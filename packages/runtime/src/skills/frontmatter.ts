// Phase 5 Lane S (WS-11 §2.1/§2.5): SKILL.md parsing, the slug jail, and the byte caps -- PORTED
// from Norma's `packages/core/src/agent/skills.ts`, semantics only.
//
// WHAT CARRIES OVER, verbatim in behaviour: the frontmatter reader (a `---` fence at the very top,
// flat `key: value` lines, `name`/`description` both REQUIRED, quotes stripped), the slug jail
// `[a-z0-9][a-z0-9-]{0,63}` checked BEFORE any fs op touches a name, and the byte-boundary body cap.
//
// WHAT DOES NOT: the `claudeFormat` compat preamble RETIRES (WS-11 §2.5 -- Winter's tools are
// CC-shaped natively, so no tool-name translation context is needed). `author` stamping is KEPT as a
// flagged Winter extension, and is the only field beyond name/description this parser reads.
//
// WHY NOT `subagents/definitions.ts`'s `parseFrontmatter`: that one is TOTAL (an unterminated fence
// yields `{attrs:{}, body: raw}` -- an agent file with no frontmatter is still a usable prompt). A
// SKILL.md with no parseable frontmatter is NOT a usable skill: `description` is what the listing
// carries and what the model selects on, so the absence of one must make the whole file invisible,
// never a nameless entry in the index. Two different totality contracts over the same file shape;
// sharing one function would have to lose one of them.

/** WS-11 §2.5's jail, verbatim: lowercase alnum + dash, 1-64 chars, no separators/dots/underscores/uppercase. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * A PLUGIN name may additionally carry the leading dot the canonical project plugin has
 * (the project dot-dir, WS-01 §2.4 / WS-11 §4) -- so the qualified form `<projectDir>:<skill>` is expressible.
 * Otherwise the same jail: no path separators, no `..`, no whitespace.
 */
export const PLUGIN_NAME_PATTERN = /^\.?[a-z0-9][a-z0-9-]{0,63}$/;

/** Norma parity: the body cap applied at LOAD time (never at index time -- bodies are not read at index time at all). */
export const DEFAULT_SKILL_BODY_BYTES = 32_768;

/**
 * WINTER ADDITION, disclosed: a description byte cap applied at PARSE time so a pathological
 * SKILL.md cannot grow the in-memory index without bound. Deliberately far above
 * `skillListingMaxDescChars`' pinned default of 1536 CHARS (listing.ts), so the observable listing
 * is decided by that cap and never by this one -- this bounds memory, not presentation.
 */
export const DEFAULT_SKILL_DESCRIPTION_BYTES = 4_096;

/** Norma parity, byte-for-byte. */
export const SKILL_TRUNCATION_MARKER = "\n[…truncated]";

/**
 * `null` when the name is a legal slug; an error string otherwise.
 *
 * WHEN IT RUNS, precisely (fix round 1, corrected -- this used to say "before any fs op", which is
 * true of only one of the two callers): on the EXECUTOR path (`isLegalSkillIdentity`) it runs before
 * anything touches the filesystem, because the name comes from the model. On the INDEX path
 * (`SkillIndex.build`) the SKILL.md has already been read by then -- the jail is applied to the
 * RESOLVED name, which may come from the file's own `name:` frontmatter and so cannot be known
 * earlier. That is safe because the PATH the index reads is always built from `readdirSync` output,
 * never from a declared name; the jail's job there is to keep an escaping declared name out of the
 * index, not to protect the read.
 */
export function skillNameError(name: string): string | null {
  return SKILL_NAME_PATTERN.test(name) ? null : `invalid skill name "${name}": a skill name is 1-64 lowercase letters, digits and hyphens, starting with a letter or digit`;
}

/** `null` when the plugin name is legal (the leading-dot form included). */
export function pluginNameError(name: string): string | null {
  return PLUGIN_NAME_PATTERN.test(name) ? null : `invalid plugin name "${name}": a plugin name is 1-64 lowercase letters, digits and hyphens, starting with a letter or digit, with one leading dot allowed`;
}

export interface ParsedSkillFile {
  name: string;
  description: string;
  body: string;
  /** Winter extension (WS-11 §2.5): the `author:` stamp `self`-tier skills carry. */
  author?: string;
}

/**
 * Cap `s` to `maxBytes` UTF-8 bytes on a byte boundary, appending the truncation marker when cut.
 * Norma's `capBytes`, unchanged -- including the deliberate detail that `subarray` may split a
 * multi-byte sequence, which `toString("utf8")` then renders as a replacement character rather than
 * throwing. A byte cap that silently became a character cap would stop bounding memory.
 */
export function capBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  return buf.byteLength <= maxBytes ? s : buf.subarray(0, maxBytes).toString("utf8") + SKILL_TRUNCATION_MARKER;
}

/**
 * The `key: value` lines of a frontmatter block, each with its whole value: one written as a block (`|`
 * keeps its line breaks, `>` joins its lines) or carried on over more-indented lines is gathered from those
 * lines, and one pair of surrounding quotes is taken off. A key nested under another (`author` under
 * `metadata:`) is an entry too, placed before the keys of the level above it: a caller that keeps the last
 * entry of a name takes the outermost one, and the nested one only when there is no other. A key left empty
 * is placed before all of them, so it hides none. The lines of a block value are text, never keys. This is a
 * reader of flat `key: value` frontmatter, not a YAML parser: anything else is passed over.
 */
export function frontmatterEntries(fm: string): Array<[key: string, value: string]> {
  const lines = fm.split("\n").map((raw) => {
    const line = raw.replace(/\r$/, "");
    const text = line.trim();
    return { text, indent: line.length - line.trimStart().length, key: /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(text) };
  });
  const empty: Array<[string, string]> = [];
  const out: Array<[string, string]> = [];
  const read = (from: number, to: number): void => {
    const entries: Array<[string, string]> = [];
    for (let i = from; i < to; ) {
      const { key, indent } = lines[i]!;
      if (!key) {
        i++;
        continue;
      }
      let next = i + 1;
      while (next < to && (lines[next]!.text === "" || lines[next]!.indent > indent)) next++;
      let value = key[2]!.trim();
      const block = /^([|>])[+-]?$/.exec(value);
      if (block) {
        value = lines.slice(i + 1, next).map(line => line.text).join(block[1] === "|" ? "\n" : " ").trim();
      } else {
        // Plain continuations end at the first nested key. The key and its
        // children are still read independently with the usual precedence.
        let end = i + 1;
        while (end < next && !lines[end]!.key) end++;
        const more = lines.slice(i + 1, end).map(line => line.text);
        value = [value, ...more].filter(Boolean).join(" ");
        read(end, next);
      }
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      entries.push([key[1]!, value]);
      i = next;
    }
    for (const entry of entries) (entry[1] === "" ? empty : out).push(entry);
  };
  read(0, lines.length);
  return [...empty, ...out];
}

/**
 * Parse a SKILL.md's raw text. `null` for anything that is not a usable skill: no leading fence, or
 * an unterminated fence.
 *
 * WS-21 §6.3 items 9-10 (claude's `getSkillCommandName`, measured 2026-09-23): a skill's IDENTITY is
 * always the directory it was discovered under -- `fallbackName` -- never a frontmatter `name:` key.
 * Earlier this parser let a declared `name:` override the directory, which meant a checked-in
 * SKILL.md could claim any identity a caller had not yet validated; now the frontmatter's `name:`
 * line, if present, is not even read. A missing `description:` no longer invalidates the file either
 * -- it yields `""` and the skill is kept (claude does not drop undescribed skills; the model still
 * sees the name, and `renderSkillListingLine` already prints a name-only line for an empty
 * description).
 *
 * The fence must start at byte 0 (after one optional byte-order mark) -- a `---` deeper in the file
 * is body text, never frontmatter.
 */
export function parseSkillFile(file: string, fallbackName: string): ParsedSkillFile | null {
  // Exactly one leading byte-order mark is skipped when looking for the fence.
  const raw = file.charCodeAt(0) === 0xfeff ? file.slice(1) : file;
  if (!raw.startsWith("---")) return null;
  const end = raw.indexOf("\n---", 3);
  if (end < 0) return null;
  const fm = raw.slice(3, end);
  // Consume the REST of the closing fence LINE (so `---\r\n` and a fence with trailing characters
  // both work), then one optional blank separator line. Norma's port stripped only a single leading
  // newline, which left the conventional blank line after the fence at the head of every body --
  // harmless there, visible here because a skill body is handed to the model verbatim.
  const afterFence = raw.slice(end + 4);
  const eol = afterFence.indexOf("\n");
  const body = (eol === -1 ? "" : afterFence.slice(eol + 1)).replace(/^\r?\n/, "");
  let description = "";
  let author = "";
  for (const [key, value] of frontmatterEntries(fm)) {
    if (key === "description") description = value;
    else if (key === "author") author = value;
  }
  return {
    name: fallbackName,
    description: capBytes(description, DEFAULT_SKILL_DESCRIPTION_BYTES),
    body,
    ...(author ? { author } : {}),
  };
}
