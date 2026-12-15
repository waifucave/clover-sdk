// `apply_patch` -- several file changes in one call, in Codex's patch format (apply-patch-format.ts).
// NESTED-ONLY: an opt-in built-in (the same switch as Search), so no session advertises it unless the host's `tools`
// list names it; the `exec` script tool calls it as `tools.apply_patch`. Scheduled serially like Write and Edit:
// a built-in outside CONCURRENCY_SAFE_BUILTINS runs alone.
import { stub } from "./_shared.ts";

stub({
  canonicalName: "apply_patch",
  advertisedName: "apply_patch",
  source: "builtin",
  inputSchema: {
    type: "object",
    properties: {
      patch: { type: "string", description: "The whole patch text, from \"*** Begin Patch\" to \"*** End Patch\"." },
    },
    required: ["patch"],
  },
  description: [
    "Changes one or more files with one patch. The patch is plain text between a \"*** Begin Patch\" line and a \"*** End Patch\" line, and holds any number of file operations:",
    "",
    "*** Add File: <path>      the new file's lines follow, each starting with +",
    "*** Delete File: <path>   removes the file",
    "*** Update File: <path>   changes a file; an optional \"*** Move to: <new path>\" line right after it renames the file as well",
    "",
    "An update holds one or more chunks. A chunk is made of lines that start with a space (the line stays), - (the line is removed) or + (a line is added). Show about three unchanged lines before and after each change so the place is unambiguous. To change a file in several places, start each further chunk with a line of @@, optionally followed by one line of the file (a class or function header) that comes before the chunk. If a chunk's lines are the end of the file, finish it with a line of *** End of File.",
    "",
    "Paths are relative to the working folder, or absolute. Every operation is checked against the files first: if one cannot be applied, or two operations name the same file, nothing is written. The files are then written in patch order. It returns the paths it changed.",
    "",
    "Example:",
    "*** Begin Patch",
    "*** Update File: src/greet.js",
    "@@ function greet()",
    " const name = getName();",
    "-const msg = \"Hello\";",
    "+const msg = \"Hello, \" + name;",
    " return msg;",
    "*** End Patch",
  ].join("\n"),
  exposure: "eager",
  permissionClass: "edit",
  availability: { optIn: true },
  capabilityRequirements: [],
  disposition: "implement-now",
});
