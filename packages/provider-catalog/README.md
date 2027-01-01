# `@waifucave/clover-provider-catalog`

Winter's provider and model catalog as inert, validated DATA: 228 provider rows and 1870 model rows
with their endpoints, auth kinds, pricing evidence, admission tier and provenance, plus the validator
and the vocabularies the JSON Schema restates.

No network, no filesystem, no Bun API — the catalog is a bundled JSON module import, which is what
lets it be decoded anywhere. `PROVENANCE.md` records where every row came from and under what
evidence; `bun run provenance:tiers -- --check` regenerates its census from the shipped data.

## Supported public API (0.0.56)

Every name exported from `@waifucave/clover-provider-catalog` and `@waifucave/clover-provider-catalog/families`
is supported: `loadCatalog`, `validateCatalog`, the descriptor types (`WinterCatalog`,
`WinterModelDescriptor`, `WinterProviderDescriptor`, `ModelPricing`, `PricingTier`, `CapabilityEvidence`,
...) and the family helpers. It follows the same versioning rules as `@waifucave/clover-provider-runtime`
(its README, "Supported public API and versioning"): the two packages move in lockstep and must be the
same version; additive changes (rows, optional fields) can come in any release; anything that can break a
host -- a removed or renamed export or row key, a field made required -- ships only under a "Breaking for
provider-package hosts" heading in the CHANGELOG, after a release of deprecation. Catalog DATA (prices,
limits, efforts, evidence) follows the vendors and changes in any release.

**Prices.** `pricing.value` is USD per million tokens. 0.0.56 adds `longContextTiers`: a request whose
whole prompt (input + cache reads + cache writes) reaches a tier's `minPromptTokens` (inclusive) is priced
entirely at that tier -- Claude Haiku 5.5's "over 100,000 tokens" prices, OpenRouter's
`min_prompt_tokens` overrides. A row without tiers is flat-priced, as before.
`@waifucave/clover-provider-runtime`'s `estimateCostUsd` applies them.

**Announced price changes.** `pricing.value.changes` holds rates the maker has announced, each whole and from its own
instant (`from`) on; `validUntil` says when the rates beside it stop. A host reads a price through
`pricingAt(pricing.value, at)`, never the plain fields, so it counts the new rate on its day without a new release.
A reader that knows only `validUntil` sees what it saw before.

**Claude on Amazon Bedrock.** Choose a full key such as `bedrock/global.anthropic.claude-sonnet-5-5`
or `bedrock/eu.anthropic.claude-sonnet-5-5`. The AWS connection still needs a source Region.
`bedrockInferenceId(row.upstreamId, region)` gives the ID for Converse and InvokeModel. `bedrockUsesInvokeModel(row)` says which
of the two the adapter takes: InvokeModel for Claude 4.5 and later, Converse for the rest. Pass the original catalog row to
`bedrockModelForRegion(row, region)` for that connection's prices and end date.

**Claude on Google Cloud.** Provider `vertex-anthropic`, apart from `vertex`, which speaks Gemini's dialect. There is one row per
model; the place is the connection's `location`: `global`, `us`, `eu` or a region (`project` is needed too). The catalog holds the
global prices, `vertexClaudeModelForLocation(row, location)` gives a place's. `vertexClaudeLocations(row)` lists where Google
serves a model: 4.7 and later at `global`, `us` and `eu`, the older ones at `global` and a few regions. A model that isn't served
in the connection's place is refused before a request (`vertexClaudeRefusal(row, location)` has the words). The [table](../../docs/vertex-claude.md) has them all.

**Claude in Microsoft Foundry.** Provider `azure-anthropic`, on the Claude API's adapter. The connection's `baseUrl` is
`https://<resource>.services.ai.azure.com/anthropic`, the credential the deployment's own key. A request names the deployment:
the rows carry the default names, so a deployment with a name of its own is reached by that name (`allowUnlisted`).

**Prompt caches.** `promptCache.value` is what the maker states about its prompt cache: `how` it works (`automatic` or `marks`),
the `life` a plain request gets, the `longer` lives a request can ask for (with the request field and the price of a write as a
multiple of the input price), `minPrefixTokens`, and announced `changes` with their date. A number that is missing is not
stated by the maker. Read it through `promptCacheLifeOf(row, { upToSeconds?, at? })`, which always gives a time to reckon with
and says in `stated` whether it is the maker's.

**Families for decision, image and audio models.** See the [family table and picker example](SPECIALTY-FAMILIES.md).
The five lists keep their own order, provider ids and request spellings. Only the family helpers group versions and routes.

**Image generation.** `IMAGE_MODELS` is a list of its own, as `SPEECH_MODELS`, `VOICE_MODELS` and `CONVERSATION_MODELS` are: no session's model picker shows
it, and `catalog.json` doesn't hold it. It is written by hand in `src/image.ts`, a row per provider and model:

| Field | What it says |
| --- | --- |
| `id`, `provider`, `upstreamId`, `displayName` | `id` is `<provider>/<upstream id>`. A provider that only makes pictures is in `IMAGE_ONLY_PROVIDERS`. |
| `endpoint`, `protocol` | Where the call goes and which call it is (`ImageProtocol`). |
| `authKinds`, `keyHeader` | How one signs in, and the header the key goes in. |
| `takes` | The most pictures of one request to change or to go by (0: words alone), whether it takes a `mask`, and what each picture may be. |
| `sizes`, `aspectRatios` | Sizes by name, the exact ones, or the bounds of any size; the shapes a request can name. |
| `qualities`, `maxCount`, `formats`, `transparent`, `maxPromptChars` | What else a request can ask for, and its limits. |
| `price`, `tokens`, `area`, `perInputImageUsd` | USD per picture (by size, quality and day), per million tokens, or per megapixel. `estimated`: the price per picture follows from `tokens`. |
| `streams` | Whether unfinished pictures can be streamed. |
| `built` | Whether `@waifucave/clover-provider-runtime` calls it (`makeImages`). |
| `endsOn`, `successor` | The first day it is no longer served, and what its provider names instead. A `successor` alone: deprecated, with no day named. |
| `sources`, `readOn`, `$comment` | The maker's pages, the day they were read, and what the fields can't say. |

A field that is absent is one the maker doesn't state, or states in two ways. `imagePriceAt(row, date, { size, quality })` gives one picture's price,
`imageModelsOf(provider)` a provider's rows, `imageModelEnded(row)` whether it is over.

**Decision models.** `DECISION_MODELS` (`src/decision.ts`) is a list of its own likewise: small models that pick among given answers and say how likely each is. A row
says who serves the model (`provider`, `maker`), where (`endpoint` and `path`, or `ownAddress` where the address is the account's own), by which call (`protocol`),
what can be asked (`kinds`, `maxChoices`, `maxLevels`), what it reads (`inputs`, and `sends` for what `decide` sends), its limits, and its price for a million tokens
read, by day (`decisionPriceAt(row, date)`). `languages` is absent everywhere: no maker lists them. A provider with no language model is in `DECISION_ONLY_PROVIDERS`.

## Install

This package is published to **two registries**, and which one you want depends on who you are.

### From public npm (anyone)

```sh
npm install @waifucave/clover-provider-catalog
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
literal in the file. Then `npm install @waifucave/clover-provider-catalog` as usual.

**The published packages contain COMPILED OUTPUT ONLY.** Each tarball ships `dist/` — the bundled
JavaScript a consumer imports and the `.d.ts` declarations their type-checker reads — plus its data
files, `README.md` and `LICENSE`. It does **not** ship `src/`: the TypeScript sources live at
<https://github.com/waifucave/clover-sdk>, which is where to read them, file an issue, or send
a patch.

## License

MIT — see [`LICENSE`](./LICENSE), which ships in the published tarball.

This package's generated catalog data cites the Apache-2.0 licensed `xai-org/grok-build` as the
source for several xAI model-catalogue rows; that attribution is in [`NOTICE`](./NOTICE) — identical
to the [root `NOTICE`](../../NOTICE) — which ships in the tarball beside this file.

The separate OmniRoute-corpus extraction this package's catalog **data** is built from (no code
copied, two licence/notice files registered verbatim under `third_party/`) is documented in
[`PROVENANCE.md`](./PROVENANCE.md), which also ships in the tarball.
