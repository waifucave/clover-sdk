// Shared by Edit, Write and apply_patch. The result retains every line.
export interface DiffLine {
  type: "context" | "add" | "remove";
  oldLineNumber?: number;
  newLineNumber?: number;
  content: string;
}

// An empty string has ZERO lines, not one blank line -- `"".split("\n")` disagrees (`[""]`), which
// would inject a spurious leading "remove the empty line" artifact into every diff against a brand
// new (previousContent === "") or fully-emptied file. Any NON-empty string still splits normally,
// correctly preserving a genuine trailing "" element for content that ends in a newline.
function splitLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

// Match the maximum middle used by lineChanges. A whole-file table for a one-line
// edit in a 50,000-line file used to require over two billion entries after saving.
const MAX_CELLS = 250_000;

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const m = oldLines.length;
  const n = newLines.length;

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  const keep = () => {
    result.push({ type: "context", oldLineNumber: i + 1, newLineNumber: j + 1, content: oldLines[i]! });
    i++;
    j++;
  };
  const remove = () => {
    result.push({ type: "remove", oldLineNumber: i + 1, content: oldLines[i]! });
    i++;
  };
  const add = () => {
    result.push({ type: "add", newLineNumber: j + 1, content: newLines[j]! });
    j++;
  };
  while (i < m && j < n && oldLines[i] === newLines[j]) keep();
  const start = i;
  let endOld = m;
  let endNew = n;
  // Keep the original LCS tie breaking for small diffs (including read-state mapping).
  if ((m - start) * (n - start) > MAX_CELLS) {
    while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
      endOld--;
      endNew--;
    }
  }

  // For a large rewrite, show the unmatched middle as a replacement. For a
  // small middle compute its exact LCS in a single bounded, row-major table.
  const cells = (endOld - start) * (endNew - start);
  if (cells > 0 && cells <= MAX_CELLS) {
    const width = endNew - start + 1;
    const dp = new Uint32Array((endOld - start + 1) * width);
    for (let a = endOld - 1; a >= start; a--) {
      for (let b = endNew - 1; b >= start; b--) {
        const k = (a - start) * width + (b - start);
        dp[k] = oldLines[a] === newLines[b] ? dp[k + width + 1]! + 1 : Math.max(dp[k + width]!, dp[k + 1]!);
      }
    }
    while (i < endOld && j < endNew) {
      const k = (i - start) * width + (j - start);
      if (oldLines[i] === newLines[j]) keep();
      else if (dp[k + width]! >= dp[k + 1]!) remove();
      else add();
    }
  }
  while (i < endOld) remove();
  while (j < endNew) add();
  while (i < m) keep();
  return result;
}
