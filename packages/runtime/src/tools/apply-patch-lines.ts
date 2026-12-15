// A file's text as lines that remember their own line endings, for `apply_patch`.
//
// "\n", "\r\n" and a lone "\r" each end a line, as in Codex; an unterminated last line has no ending.
// The first ending found is the file's preferred one: lines a patch adds are written with it.
export interface SourceLine {
  text: string;
  /** The ending the line had, or undefined for an unterminated last line. */
  ending: string | undefined;
  /** Where the line's text starts in the whole text. */
  offset: number;
}

export interface SourceLines {
  lines: SourceLine[];
  /** The first ending in the file; "\n" when it has none. */
  preferredEnding: string;
}

export function splitSourceLines(contents: string): SourceLines {
  const lines: SourceLine[] = [];
  let preferred: string | undefined;
  let start = 0;
  let i = 0;
  while (i < contents.length) {
    const c = contents.charCodeAt(i);
    let ending: string | undefined;
    if (c === 13) ending = contents.charCodeAt(i + 1) === 10 ? "\r\n" : "\r";
    else if (c === 10) ending = "\n";
    if (ending === undefined) {
      i++;
      continue;
    }
    preferred ??= ending;
    lines.push({ text: contents.slice(start, i), ending, offset: start });
    i += ending.length;
    start = i;
  }
  if (start < contents.length) lines.push({ text: contents.slice(start), ending: undefined, offset: start });
  return { lines, preferredEnding: preferred ?? "\n" };
}
