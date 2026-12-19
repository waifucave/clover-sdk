# `@waifucave/clover-agent-runtime`

Winter's agent engine: the turn loop, the built-in tools, the session store and the provider wiring
that the compiled `winter` binary runs. Most hosts never install this package — they install
`@waifucave/clover-agent-sdk`, whose `query()` spawns that binary.

This package is for a host that wants to run sessions **in its own process** instead. It is Bun-only.

## Install

This package is published to **two registries**, and which one you want depends on who you are.

### From public npm (anyone)

```sh
npm install @waifucave/clover-agent-runtime
```

Nothing else is needed: the `@waifucave` scope is public on npm.

### From GitHub Packages (the `waifucave` org)

GitHub Packages needs the scope pointed at it and an authenticated read, even for a public package.
In your project's `.npmrc`:

```
@waifucave:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

…with `GITHUB_TOKEN` in the environment — a personal access token carrying `read:packages`, never a
literal in the file. Then `npm install @waifucave/clover-agent-runtime` as usual.

**The published packages contain COMPILED OUTPUT ONLY.** Each tarball ships `dist/` — the bundled
JavaScript a consumer imports and the `.d.ts` declarations their type-checker reads — plus
`README.md`, `NOTICE` and `LICENSE`. The TypeScript sources live at
<https://github.com/waifucave/clover-sdk>, which is where to read them, file an issue, or send
a patch.

This package, `@waifucave/clover-agent-sdk` and its platform binary package are released together
at one version, and each pins the others exactly.

## Embedding a session

The runtime keeps per-process state (its tool registry, MCP executors, background-task table), so
each session needs its own JavaScript realm: run one session per Bun `Worker`.

- `@waifucave/clover-agent-runtime/embedded-host` — `spawnEmbeddedWorker(...)` constructs the Worker
  and returns a `SpawnedRuntimeProcess`. Hand it to `query()` through `Options.spawnClaudeCodeProcess`.
  The frames on the wire are exactly the ones the spawned binary writes. This module does not load
  the engine, so it is safe to import on a host's main thread.
  A session's shell commands, stdio MCP servers and hooks run as their own process groups. A Worker
  that is `terminate()`d or crashes never runs the teardown that kills them, so once `exited` settles,
  SIGKILL every group the returned process still lists in `processGroups()`
  (`process.kill(-pgid, "SIGKILL")`). After a clean exit the list is empty.
- `@waifucave/clover-agent-runtime/embedded-worker` — the Worker entry. A compiled
  (`bun build --compile`) host passes its own one-line worker file as an extra entrypoint and
  constructs the Worker from that file's plain relative path. Compile the host with
  `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`, as the `winter` binary is: a session
  runs in a user's repository, and otherwise the binary reads that directory's `bunfig.toml` and `.env`.
- `@waifucave/clover-agent-runtime/embedded` — `runEmbeddedSession(...)`, one session with every
  process global (argv, env, stdio, exit) as a parameter.
- `@waifucave/clover-agent-runtime/workflow-worker` — the Workflow tool's sandboxed worker entry,
  for a host that routes its own binary's argv to it.
- `@waifucave/clover-agent-runtime/version` — `RUNTIME_VERSION`, with no other imports. A host
  should check that it equals the wrapper's `SDK_VERSION` before it runs a session.

## License

MIT — see [`LICENSE`](./LICENSE), which ships in the published tarball.

## Host sandbox reports

For a host-owned folder of projects, put the parent in both `filesystem.denyWrite` and
`filesystem.allowWriteWithin`, then list each existing project directory in
`filesystem.allowWrite`. Set `sandboxFromHost: true` for session settings. Each project
costs one path regardless of key length. Only its contents reopen. Siblings, new names
beside it, and nested denies stay closed. Check `writeNotReopened` on the command result.
Command sandboxing uses Seatbelt on macOS and bubblewrap on Linux. Windows has no
command sandbox.

On Linux, `RunCommandResult.denyPatternsNotWalkedEverywhere` lists distinct read regexes
searched only under writable roots. Matches elsewhere are outside that command's search.
`denyPatternWalkDetails` gives one `{ pattern, folder, why }` per distinct cause.
`filesystem-root` means the search would start at `/`. `unbounded-above-root` means
an unbounded pattern starts at or above a writable root. `paired-folder-holds-root`
means a caller-supplied search folder contains a writable root.

A read regex with no identifiable or supplied folder throws `SandboxConfigError` with
`code === "unwalkable-read-pattern"` before walking. Its `denyPatternWalkDetails` has
`folder: null` and `why: "no-walkable-folder"`. A walk that starts and hits a limit
instead reports `unfinishedReadWalks` with its patterns, folder, limits (`by`) and
masked paths. The command can still run.
