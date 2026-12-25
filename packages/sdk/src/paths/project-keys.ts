// `@waifucave/clover-agent-sdk/project-keys`: the names a project's transcripts, memory and temp folder are kept under, alone. For a thread that answers only that: the
// package's main entry brings the whole model catalog with it (8 MB), which such a thread would read at every start for nothing.
export { transcriptProjectKey } from "./project-key.ts";
export { compatibilityKeys } from "./keys.ts";
export type { CompatibilityKeys } from "./keys.ts";
