// Which `git` the runtime runs for its own questions: where a project's instruction files end, the `gitStatus` of the system
// prompt, whether a folder is in a repository, and worktrees. `git` of the PATH, unless the host names one
// (`RuntimeConfig.gitProgram`). Why a host would: on a Mac `/usr/bin/git` is a stand-in of Apple's that starts `xcodebuild`
// when it has forgotten where the real one lies, which takes seconds. The agent's own commands are not touched by it: a `git`
// in Bash is the PATH's, as ever.
import { isAbsolute } from "node:path";

let named: string | undefined;

/** Names the program for this session's whole life (one session per process or Worker). The answer puts back what was named before. */
export function setGitProgram(program: string | undefined): () => void {
  if (program !== undefined && !isAbsolute(program)) throw new Error(`gitProgram must be an absolute path, not ${JSON.stringify(program)}`);
  const previous = named;
  named = program;
  return () => { named = previous; };
}

export function gitProgram(): string {
  return named ?? "git";
}
