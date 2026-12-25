// How places are walked and compared by the sandbox's rules, on every system. Paths elsewhere here are written with `/`; Windows gives `C:\Users\x` and `\\server\share\x`,
// where a climb that waits for `/` never ends (0.0.145: a session with a folder re-opened inside a denied one never answered).
import * as native from "node:path";

/** `path` and every folder above it, the root itself (`/`, `C:\`, `\\server\share\`) and `.` left out. It ends where a folder is its own parent, on every system. */
export function placeAndAbove(path: string, on: Pick<typeof native, "normalize" | "dirname" | "sep"> = native): string[] {
  const out: string[] = [];
  const whole = on.normalize(path).replace(on.sep === "\\" ? /[\\/]+$/ : /\/+$/, "") || on.sep;
  for (let x = whole; x !== on.dirname(x); x = on.dirname(x)) out.push(x);
  return out;
}

/** A path as places are compared: on Windows with `/`, no separator at the end and no difference in letter case (its disk makes none); anywhere else as it is. */
export function comparedPlace(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() || "/";
}
