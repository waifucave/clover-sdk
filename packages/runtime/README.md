# `@waifucave/clover-agent-runtime`

Winter's agent engine: the turn loop, the built-in tools, the session store and the provider wiring
that the compiled `winter` binary runs. Most hosts never install this package — they install
`@waifucave/clover-agent-sdk`, whose `query()` spawns that binary.

This package is for a host that wants to run sessions **in its own process** instead. It is Bun-only.

## Windows network folders

When the host explicitly sets `sandbox.enabled` to `false`, the file tools can use a remote share such as
`\\storage\team\notes`. Write a rule for that folder as `Read(//UNC/storage/team/notes/**)`. A deny also applies
through a mapped drive. A deny on a mapped drive such as `Read(//Z:/notes/**)` is checked when the same
folder is named by its share path. A rule for every folder, such as `Read(//**/.env)`, applies there too.

The runtime still refuses device paths and shares known to point back to this environment. When the storage
doesn't report a volume number, rules still apply to the share and its known drive letters. An offline folder
reports a file error. A sandboxed session gets no new access. These rules apply to file tools. A command run
without a sandbox has the access of the Windows account that runs it.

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
at one version. This package pins the wrapper exactly, and the wrapper pins its platform package.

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
  for a host that routes its own binary's argv to it. On Windows the worker starts in a fresh
  AppContainer with no capabilities and a one-process job. `windowsWorkerConfined()` checks the
  running process before the bridge reads input. Hosts can use that same check at their own entry.
  The parent evaluates each tool call and agent request under the session's permissions.
- `@waifucave/clover-agent-runtime/version` — `RUNTIME_VERSION`, with no other imports. A host
  should check that it equals the wrapper's `SDK_VERSION` before it runs a session.

## A host's own sandbox rules

A command's sandbox is Seatbelt on macOS and bubblewrap on Linux. Windows has none.

For a folder of projects the host owns, put the parent in both `filesystem.denyWrite` and
`filesystem.allowWriteWithin`, and each project's existing folder in `filesystem.allowWrite`, with
`sandboxFromHost: true` in the session's settings. Each project costs one path, however long its name is.
Only what is inside it opens again: its neighbours, new names beside it and denies inside it stay closed.
`writeNotReopened` on the command's result names what did not open, and why.

On Linux a read pattern is searched for on the disk before the command starts:

- `denyPatternsNotWalkedEverywhere` lists the patterns searched only under the writable roots.
- `unfinishedReadWalks` lists the searches that met a limit, with the folder and what was masked instead.
- A pattern that names no folder to search throws `SandboxConfigError` with the code `unwalkable-read-pattern`.

## License

MIT — see [`LICENSE`](./LICENSE), which ships in the published tarball.
