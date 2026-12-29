# winter-agent-sdk

Winter is a from-scratch TypeScript/Bun agent SDK with a drop-in surface: the same option names,
message shapes and ordering as `@anthropic-ai/claude-agent-sdk`, measured against it by a conformance
corpus of committed golden traces rather than asserted in prose.

Host execution floors are defense in depth for the processes the host enrolls.
They do not establish confidentiality against arbitrary processes running as the
same macOS user or against work delegated to another service. Cowork's private
VM disk encryption is deferred for the first version, accepting weaker direct
same-user/copied-image protection. Ordinary Code retains its existing sandbox
and approved escape behavior; host path checks add defense in depth. Required
generic floor enrollment uses a native runtime; embedded Workers explicitly
refuse that stronger requirement. See the
[host authority contract](docs/host-code-authority.md) for integration limits.

## Packages

| Package | What it is | Registries |
| --- | --- | --- |
| [`@waifucave/clover-agent-sdk`](packages/sdk) | The wrapper: `query()`, the `Options` surface, session management, settings, the transcript store, the brand profile. | npm + GitHub Packages |
| [`@waifucave/clover-agent-runtime`](packages/runtime) | The agent engine itself, for a host that runs sessions in its own process. Bun only. | npm + GitHub Packages |
| [`@waifucave/clover-agent-sdk-darwin-arm64`](packages/platform/darwin-arm64) | The compiled `winter` binary the wrapper spawns, for macOS on Apple Silicon. No JavaScript API. | npm + GitHub Packages |
| [`@waifucave/clover-provider-catalog`](packages/provider-catalog) | The provider/model catalog as inert validated data — 222 providers, 1823 models, with provenance. | npm + GitHub Packages |
| [`@waifucave/clover-provider-runtime`](packages/provider-runtime) | The provider layer: adapters, credential refs, endpoint policy, retry and identity headers. | npm + GitHub Packages |
| [`@waifucave/clover-conformance`](packages/conformance) | The drop-in conformance corpus: trace normalizer, goldens, pinned-upstream mechanics. | npm + GitHub Packages |
| [`@waifucave/clover-provider-conformance`](packages/provider-conformance) | The provider-layer conformance harness and its loopback fakes. Bun only. | npm + GitHub Packages |
| [`@waifucave/clover-web`](packages/web) | Web search (Exa) and SSRF-guarded web fetching for agents -- what the runtime's WebSearch/WebFetch use. No dependencies; Node >= 20 and Bun. | npm + GitHub Packages |

Public npm carries the **closure of three kinds of root**: the wrapper — what
`npm install @waifucave/clover-agent-sdk` needs at run time — the runtime, which a host that runs
sessions in its own process installs by name, and the two conformance harnesses, which are the org's own test tooling but are consumed out of this repository by the router package
`@yanlinglabs/winter-runtime-sdk`, whose CI would otherwise need a cross-repo token solely to fetch
test fixtures. `@waifucave/clover-provider-runtime` follows by closure: the provider-conformance
harness imports it, and a published manifest pins its dependencies at an exact version.
`@waifucave/clover-web` follows by closure too: the runtime's WebSearch and WebFetch import it.

The opt-in [required current-context RPC](docs/runtime-context.md) transports
trusted host-resolved guidance through ordinary query transports. It remains
refused by current confined Linux profiles and does not admit Cowork children.

## Install

### From public npm (anyone)

```sh
npm install @waifucave/clover-agent-sdk
```

Nothing else is needed: the `@waifucave` scope is public on npm. (For now the packages are published to
GitHub Packages only, the owner's choice: the npm job runs once the repository has an npm token. Until
then, install from GitHub Packages below.)

### From GitHub Packages (the `waifucave` org)

GitHub Packages needs the scope pointed at it and an authenticated read, even for a public package.
In your project's `.npmrc`:

```
@waifucave:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

…with `GITHUB_TOKEN` in the environment — a personal access token carrying `read:packages`, never a
literal in the file.

**The published packages contain COMPILED OUTPUT ONLY.** Each tarball ships `dist/` — the bundled
JavaScript a consumer imports and the `.d.ts` declarations their type-checker reads — plus its data
files, `README.md` and `LICENSE`. It does **not** ship `src/`: the TypeScript sources live in this
repository, <https://github.com/waifucave/clover-sdk>, which is where to read them, file an
issue, or send a patch.

## Development

```sh
pnpm install --frozen-lockfile   # never `bun install`
bun run typecheck                # all three tsconfigs
bun test                         # the whole suite; run it alone
bun run build:packages           # the compiled emit every published tarball ships
```

Run `bun test` from the repository root or from a package's own directory, never from anywhere else:
Bun reads the `bunfig.toml` of the directory it starts in, and those are what preload the three
test guards -- no test reaches a non-loopback host (`scripts/test-network-guard.ts`), the real macOS
Keychain (`scripts/test-keychain-guard.ts`) or the real home folder (`scripts/test-home-guard.ts`). The compiled-binary gates (`bun run verify:*`) and
`differential` run outside `bun test` and keep off the Keychain through `scripts/test-keychain-env.ts`.

In-repo, Bun resolves each package's `bun` export condition and runs the TypeScript **source**
directly — which is why the monorepo needs no build to develop against itself. The `default`
condition (`dist/`) is what a published consumer resolves, and `publishConfig.exports` drops the
`bun` condition from the packed manifest so a tarball never names a path it does not contain.

## Releasing

See [`RELEASING.md`](./RELEASING.md): the packages must be packed and published with **pnpm** (npm
ignores the `publishConfig` overrides and produces a tarball broken for every Bun consumer — a
`prepack` guard refuses it), how the two registries are chosen, the version/tag gate, and the
re-drive procedure when one job fails after the other succeeded.

## License

MIT — see [`LICENSE`](./LICENSE). Every published package ships a copy.

The root [`NOTICE`](./NOTICE) records the Apache-2.0 attribution for `xai-org/grok-build`. Every
publishable package whose source (or, for `winter-provider-catalog`, whose generated catalog data)
derives from that repository ships an identical copy of it, byte-for-byte (`scripts/release-
gates.test.ts`'s r3 (I3) derives the carrier set from the source rather than a hand-kept list):

- `@waifucave/clover-provider-runtime` — the xAI OAuth provider's client id, endpoints, scope set
  and request field names;
- `@waifucave/clover-agent-runtime` — its source names that repository too;
- `@waifucave/clover-provider-conformance` — its xAI OAuth fake mirrors the same flow;
- `@waifucave/clover-provider-catalog` — several xAI model-catalogue rows in `generated/
  catalog.json` cite the same pinned commit as their `sourceRef`.

`winter-provider-catalog`'s OTHER upstream dependency — the OmniRoute corpus its catalog **data** is
extracted from, with no code copied — is unrelated to `xai-org/grok-build` and is documented
separately in [`PROVENANCE.md`](packages/provider-catalog/PROVENANCE.md), which records where every
row came from and under what evidence, and in that same file's "Copied-files register (WS-13 §13)"
section.
