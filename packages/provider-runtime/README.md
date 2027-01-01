# `@waifucave/clover-provider-runtime`

Winter's provider layer: the adapter registry, the shipped provider adapters (OpenAI Responses and
Chat Completions, Anthropic Messages, Google generateContent, Bedrock Converse and InvokeModel, the OAuth-backed
codex/xAI/Console flows), the credential-ref surface, endpoint policy, retry/stall handling and the
honest-identity headers every request carries.

This package is published to GitHub Packages under restricted access (`@waifucave` scope). The
registry is chosen by the release workflow, not by a committed pin — see [RELEASING.md](https://github.com/waifucave/clover-sdk/blob/main/RELEASING.md).

## What it ships

| Import | What it is |
| --- | --- |
| `@waifucave/clover-provider-runtime` | The full barrel: the registry, the adapters, credential refs and stores, endpoint policy, the error taxonomy, and the identity surface. |
| `@waifucave/clover-provider-runtime/testing` | Test-support helpers a consumer's own adapter tests need: descriptor/context builders, the SigV4 and event-stream primitives, the loopback OAuth/chat fakes, and the fixture catalog. |

## Install

A **supported library** as of 0.0.56: a host with its own agent loop -- in-process, under Node 18+ or
Bun, on any platform -- installs this package and `@waifucave/clover-provider-catalog` and nothing
else. It depends on the catalog alone: it does not pull in `@waifucave/clover-agent-sdk` or the
compiled `winter` runtime binary (a release gate packs both packages, installs them offline, and refuses
any other package in the tree). The wrapper `@waifucave/clover-agent-sdk` spawns the `winter` runtime
rather than importing this package, so a consumer of the wrapper never needs it.

### From public npm (anyone)

```sh
npm install @waifucave/clover-provider-runtime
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
literal in the file. Then `npm install @waifucave/clover-provider-runtime` as usual.

**The published packages contain COMPILED OUTPUT ONLY.** Each tarball ships `dist/` — the bundled
JavaScript a consumer imports and the `.d.ts` declarations their type-checker reads — plus its data
files, `README.md` and `LICENSE`. It does **not** ship `src/`: the TypeScript sources live at
<https://github.com/waifucave/clover-sdk>, which is where to read them, file an issue, or send
a patch.

## Speech to text

```ts
import { SPEECH_MODELS } from "@waifucave/clover-provider-catalog";
import { transcribe } from "@waifucave/clover-provider-runtime";

const { text, language, seconds, costUsd } = await transcribe({
  model: "openai/gpt-transcribe", // an id from SPEECH_MODELS
  audio, // a Uint8Array: a wav, mp3, flac, ogg, m4a or webm file, or raw samples as "pcm16"
  format: "pcm16",
  sampleRate: 16_000,
  language: "de", // optional: what the person speaks
  apiKey,
});
```

A host that keeps the key to itself passes its placeholder as `apiKey` and runs the call inside `runWithProviderTransport(keyedTransport(fetch, placeholder, authName), ...)`. A failure is a `ProviderRequestError` with the same codes as a
model call's (`auth`, `billing`, `rate_limit`, `capability`, `aborted` ...); neither the sound nor the words are ever in it.

A plugin whose host keeps the key exports `speechListenerHandlers({ model, auth, name })`: its `listen` and `ready`. `listen` answers the `text` with its `seconds` and `costUsd`,
both absent where nobody says how long the sound was.

As it is spoken, for a model whose `live` in the catalogue is built:

```ts
const live = openTranscription({ model: "openai/gpt-transcribe", sampleRate: 16_000, apiKey, onWords: ({ settled, turn }) => show(settled, turn) });
live.send(samples); // 16-bit mono, as they come; they wait until the provider is ready
const { text } = await live.finish(); // or live.stop()
```

It needs Bun or a host's socket (`runWithProviderSocket` with `keyedSocketDoor`). For Google, declare `placement: { header: "x-goog-api-key" }` on the host's auth entry. The key stays out of the address. Google, xAI and Fish Audio need a host whose socket carries bytes (`KeyedSocketOptions.bytes`). If the provider ends it in the middle, `onCut` is told and `finish()` answers with the words so far.

## Text to speech

```ts
import { VOICE_MODELS } from "@waifucave/clover-provider-catalog";
import { openSpeech, speechVoices } from "@waifucave/clover-provider-runtime";

const speech = openSpeech({
  model: "fish-audio/s3-pro", // an id from VOICE_MODELS whose `built` is true
  voice, // optional: an id from speechVoices({ model, apiKey, search: "warm" })
  apiKey,
  onAudio: (samples) => player.write(samples), // 16-bit mono at 24 kHz, in order; a promise it returns is waited for
  onWords: (words, sentence) => highlight(words), // optional: when each word sounds, for a model whose `timing` says so
});
speech.say("The first sentence. The sec"); // as it is written, cut anywhere: each sentence is spoken as soon as it is whole
speech.say("ond one.");
const { seconds, costUsd } = await speech.finish();
```

`stop()` ends it at once, and `heard(seconds)` says which words had sounded after so many seconds of it and which hadn't: what a conversation goes on from when
the person talks over it. Brackets in the text are said as signs; `marks: true` lets the provider's own directions (`[laugh]`) through. What makes no sense to
the ear, such as code or a table, is the caller's to leave out.

A failure is a `ProviderRequestError`, and what came before a sentence that failed is still handed over. The key works as for `transcribe`. A plugin whose host
keeps it exports `speechSpeakerHandlers({ models, auth, name })`: its `speak`, `ready` and `voices`. For a text still being written, `speak({ take, voice })` answers
a stream that stays open, `say({ take, text })` adds to it, the last call with `end: true`, and `heard({ take, seconds })` answers as above. ElevenLabs takes its key in `xi-api-key`, so the plugin's
`auth` entry places it there. `spent({ take })` answers the characters, seconds and `costUsd` of a take so far, also after it was cut off, for a minute after its end; a text spoken
whole is given a `name` (`speak({ text, name })`) and asked for with `spent({ name })`. `costUsd` is absent while the provider has taken nothing.

## A spoken conversation

```ts
import { CONVERSATION_MODELS } from "@waifucave/clover-provider-catalog";
import { openConversation } from "@waifucave/clover-provider-runtime";

const talk = openConversation({
  model: "fish-audio/live-3", // an id from CONVERSATION_MODELS
  apiKey,
  onAudio: (samples) => player.write(samples), // 16-bit mono at 24 kHz
  onStopSound: () => player.clear(), // the person talked over it: what waits to be played goes
  onAsk: async (ask) => {
    const answer = talk.answer(ask.id);
    for await (const text of agent.reply(ask.text)) answer.say(text); // as it is written
    answer.end();
  },
  onAnswered: ({ heard, unheard }) => agent.wasHeard(heard, unheard),
});
await talk.ready;
microphone.on("samples", (samples) => talk.send(samples)); // 16-bit mono, `sampleRate`; the voice's echo taken out
```

A model is one of two things, and its row says which (`words`):

- `agent`: the person talks with your own agent. The model hears each turn to its end and speaks your agent's words as they stand. It tells what was heard of
  each answer. A cough that cut the voice off isn't a turn: the answer goes on where it stopped.
- `itself`: the model talks by itself, by its `instructions`, and hands work over. An ask carries what was said since the last one, and the answer is retold in
  the model's own words. `note(text)` is something for it to know and not to say. Nothing says how much was heard; a turn it was cut off in is marked `cut`.
  GPT Live, GPT Realtime (at OpenAI and on Azure), Grok Voice, Gemini Live (at Google and on Google Cloud), Fish Audio Realtime, Deepgram, AssemblyAI, Inworld,
  Qwen Omni, Qwen Audio, StepAudio and GLM Realtime are such models. Its one tool is asking your agent: what the agent may do stays with the agent.

What a model can be told is in its row (`settings`); anything else is refused, not dropped. Its price is by the hour (`price`) or by tokens (`tokens`), where an
hour depends on who speaks how much: `spent()` counts what the provider has billed so far. Where the row holds no price in dollars (Inworld, Google Cloud, Zhipu, StepAudio 2.5), `costUsd` is absent, and so it is for a price by tokens until the provider's first count. A row with
`built: false` is listed and not spoken with, and its `$comment` says why: ElevenLabs documents only a browser's way in to its two, Gemini Live Duplex takes no
answer to work that lasts longer than about 20 seconds, Amazon's Nova Sonic has no socket, and Meta's takes its key in a message.
Gemini Live, Deepgram and AssemblyAI take no silent text: a `note` goes along with the next thing they are told. A model whose row says
`onlyAsked` (Qwen Omni) can be given one whole answer to each ask and nothing else: `answer()` without an ask, and `note`, are refused.

A row with `ownAddress` in place of `endpoint` is reached at an address of the account's own: give it as `baseUrl` (Google Cloud's holds the project and the
location, and its `apiKey` is a sign-in's token). Where the row is `deployed`, `deployment` is the name the account gave the model. On Azure the person's words
are written down only where `transcriber` names another of the account's models.

Silence is sent while the microphone gives none, since the providers reckon time by the sound. An answer to a newer ask takes the place of the one before;
`answer()` without an ask waits until the voice is free. `hush()` stops the voice, `listen(false)` the hearing. It ends once, with `onEnd`: `time` means it lasted
as long as one may, nothing is wrong, and another can be opened; its `costUsd` is the conversation's alone, without the agent's work. What the person said is
heard, so it may be misheard, and it is no approval of anything.

It needs Bun, or a host's own door that carries bytes for Fish Audio and Deepgram (`runWithProviderSocket` with `keyedSocketDoor`), as live transcription does.

A plugin whose host keeps the key exports `speechConversationHandlers({ models, auth, name })` (with `baseUrl`, `deployments` and `transcriber` as above): `talk`, an object of handlers, and `ready`. `talk.open({ talk, model,
voice })` answers all that comes out as one stream of frames (a byte for the kind, four for the length, little-endian, then the frame): 1 is sound, 0 an event as
JSON (`ConversationEvent`), in the order they happened. `talk.hear({ talk, audio })` takes the microphone's sound, `talk.answer({ talk, answer, ask, text, end })`
the agent's text as it is written, and `talk.tell` the rest (`note`, `hush`, `listen`, `finish`, `stop`). A stream that ends without an `end` event is taken up with
`talk.open({ talk, again: true })`; a conversation nobody reads for five seconds is over. What a model has no place for is left out here, not refused.

## Image generation

```ts
import { IMAGE_MODELS } from "@waifucave/clover-provider-catalog";
import { makeImages } from "@waifucave/clover-provider-runtime";

const { images, costUsd } = await makeImages({
  model: "openai/gpt-image-2.6-flare", // an id from IMAGE_MODELS whose `built` is true
  prompt: "a red boat on a lake",
  images: [{ bytes, format: "png" }], // optional: pictures to change or to go by; `mask` beside them where the row takes one
  size: "1536x1024", // optional, like `aspectRatio`, `quality`, `count`, `format` and `transparent`
  apiKey,
});
```

Each picture comes back as its bytes and its format. What the model's row doesn't list is refused before anything is sent. OpenAI's and Google's models are
called; the others are listed with `built: false`. The key works as for `transcribe`, and so do failures; a prompt the provider refuses is a `capability` error
with its reason. A failed call isn't tried again unless `retries` says so, since a picture whose answer was lost may be paid for.

## Decisions

```ts
import { DECISION_MODELS } from "@waifucave/clover-provider-catalog";
import { decide } from "@waifucave/clover-provider-runtime";

const { how, answer, probability, all, costUsd } = await decide({
  model: "liquid/d1.3", // an id from DECISION_MODELS
  question: "Which team is this for?",
  input: mail, // a text, or data
  choices: ["billing", { name: "support", means: "something doesn't work" }], // or `score: { from: 1, to: 5 }`, or `rubric: ["low", "mid", "high"]`; none: yes or no
  sure: 0.8, // optional: less likely than that is unsure
  apiKey,
});
```

A decision model picks among the answers it is given and says how likely each is; it writes nothing. `how` is `answered`, `unsure` or `refused`, and only an
answered one has an `answer`: `true` or `false`, a choice's name, a number, or a level's name. Half and half is unsure, never a yes. `probability` is how likely the
answer is by the maker's own estimate, and absent where the maker gives none; a score is a mean, so it has none, but `all` says how likely each number is. An
answer that wasn't among those asked for is an error.

The key works as for `transcribe`, and so do failures. A question is asked once and never again by itself. A row with `ownAddress` (Azure, Google Cloud,
Cloudflare) needs `baseUrl`, one that is `deployed` takes `deployment`, and a server on the person's own machine (llama.cpp, Strands Decider) needs no key. Pictures go
to the models whose row `sends` them. A plugin whose host keeps the key exports `decisionHandlers({ models, auth, name })`: its `decide`, `models` and `ready`.

An answer allows nothing by itself. Nothing in the engine asks these models: who may do what is decided where it was before.

## Supported public API and versioning (0.0.56)

**What is supported.** Every name exported from the two entry points below, with the types they
declare, is this package's public API. Anything reached by a deep path (`dist/...`) is not.

| Entry point | Supported for |
| --- | --- |
| `@waifucave/clover-provider-runtime` | Production use. The pieces a host's own agent loop is built from: `createRegistry` / `resolve` and `createShippedAdapters`; `ProviderAdapter.streamTurn` with `TurnRequest` and the `ProviderEvent` stream; the stream assembler `foldProviderStream` (with its `StreamAssemblySink` -- `onTextDelta` for an SSE forwarder), `assembledToMessage`, `stampNativeState` and `ProviderStreamError`; `createHistoryRenderer` and `stripOpaque`; `estimateCostUsd` and `pricingTierFor`; the credential stores (`createEnvCredentialStore`, `createMemoryCredentialStore`, `createFileCredentialStore`, `createCompositeCredentialStore`); `withRetry` / `createRetryPolicy`; the error helpers (`isProviderError`, `normalizeThrown`, `parseRetryAfterMs`, `ProviderRequestError`) and the `ProviderErrorCode` taxonomy (0.0.57: `billing` -- the account cannot pay -- beside `rate_limit`, `auth`, `bad_request` and the rest); and the identity surface (`setWinterIdentity`, `activeWinterIdentity`, `winterUserAgent`, `WINTER_DEFAULT_IDENTITY`). |
| `@waifucave/clover-provider-runtime/testing` | Tests only. `createFakeProviderAdapter` with `fakeTextTurn` / `fakeToolCallTurn` / `fakeErrorTurn` (runs under Node and Bun), plus the fixture helpers Winter's own conformance harness uses. Supported, but a helper here may change shape in any release that says so. |

**How versions move.** Both provider packages are released in lockstep with the rest of this repository,
from one `VERSION`, and every release has a `CHANGELOG.md` entry. While versions are `0.0.x`:

- a release may ADD exports, optional `TurnRequest` fields, optional result fields and `ProviderEvent`
  fields, catalog rows and optional catalog fields at any time -- a host that ignores unknown fields is
  never broken by one;
- a change that can break a host using the supported surface -- a removed or renamed export, a changed
  signature, a field made required, a narrowed union, a changed default, a catalog row removed or
  renamed -- ships only under a **"Breaking for provider-package hosts"** heading in that release's
  CHANGELOG entry, naming each affected export and what to do instead;
- a supported export is **deprecated** (documented as such in the CHANGELOG and its doc comment) for at
  least one release before it is removed, unless the removal closes a security problem;
- catalog DATA (prices, limits, efforts) tracks the vendors and changes in any release; the row KEYS a
  host stores are covered by the rules above.

Pin an exact version (`"@waifucave/clover-provider-runtime": "0.0.56"`) and read the CHANGELOG entry
before moving it. The two packages must be the same version.

**`stripOpaque`** is part of the supported surface: `stripOpaque(message)` returns the message's content
with every opaque provider artefact removed -- in-dialect `thinking` / `redacted_thinking` blocks and
anything else only the producing model can read -- and object identity preserved when there was nothing
to strip. A host copying kept turns into a new context (a compaction epoch) uses it so no signed state
travels past the conversation it was minted for.

## A host's agent loop, in brief

```ts
import { createRegistry, createShippedAdapters, createHistoryRenderer, createEnvCredentialStore, foldProviderStream, assembledToMessage, estimateCostUsd, setWinterIdentity } from "@waifucave/clover-provider-runtime";
import type { ProviderContext, ProviderMessageLike } from "@waifucave/clover-provider-runtime";
import { loadCatalog } from "@waifucave/clover-provider-catalog";

setWinterIdentity({ product: "example-host", codexOriginator: "example-host", contactUrl: "https://example.com/contact", version: "1.0.0" });
const catalog = loadCatalog();
const registry = createRegistry(catalog);
for (const adapter of createShippedAdapters(catalog)) registry.register(adapter);
const renderer = createHistoryRenderer(registry);

const resolved = registry.resolve({ model: "anthropic/claude-haiku-5.5", provider: { providerId: "openrouter" } });
if (!("adapter" in resolved)) throw resolved;
const origin = { providerId: resolved.providerId, modelKey: resolved.modelKey, family: resolved.adapter.family, ...(resolved.continuationDomain !== undefined ? { continuationDomain: resolved.continuationDomain } : {}) };
const ctx: ProviderContext = { connection: { providerId: "openrouter" }, credentials: createEnvCredentialStore({ env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY } }), authRef: { kind: "env", name: "OPENROUTER_API_KEY" }, stallTimeoutMs: 60_000, log: () => {} };

const history: ProviderMessageLike[] = [{ role: "user", content: "Hello" }];
const messages = renderer.render(history, new Map(), { ...origin, readableState: "none" });
const turn = await foldProviderStream(resolved.adapter.streamTurn({ model: resolved.providerModelId, messages }, ctx), { sink: { onTextDelta: (text) => process.stdout.write(text) } });
history.push(assembledToMessage(turn, origin));
const cost = estimateCostUsd(turn.usage ?? { inputTokens: 0, outputTokens: 0 }, resolved.descriptor);
```

`setWinterIdentity` puts the host's own product on every request's `User-Agent` (`example-host/1.0.0`)
instead of Winter's; it validates what it is given (a lowercase product token, a codex originator that is
never a first party, an https contact URL, a plain version token) and throws `TypeError` otherwise.

### Type-checking under Node: `skipLibCheck`, or `@types/bun`

One shipped declaration names a Bun type: `AnthropicConsoleBrokerOptions.spawn?: typeof Bun.spawn`
(`dist/adapters/anthropic/console-broker.d.ts`, the host-brokered Console login, which needs Bun anyway --
see the next section). A Node project whose `tsconfig` has `skipLibCheck: false` and no Bun types gets
`TS2868: Cannot find name 'Bun'` from that file, even if it never imports the Console broker. Set
`"skipLibCheck": true` (what `tsc --init` writes for a new project), or add `@types/bun` as a dev
dependency. Nothing at runtime depends on it.

## Bun-only surface

This package declares `engines.node` and every entry point **imports** cleanly under Node 18+ (the
compiled emit under `dist/` is what a non-Bun runtime resolves, via each export's `default`
condition; Bun resolves the `bun` condition and gets the TypeScript source unchanged). Importable is
not the same as runnable on every path — these exports need the Bun runtime:

| Function | Import | Needs | Why |
| --- | --- | --- | --- |
| `startCodexLogin()` | `@waifucave/clover-provider-runtime` | `Bun.serve` | The authorization-code flow receives the vendor's redirect on `127.0.0.1`, which needs a real HTTP listener. |
| `startXaiOauthFake()` | `@waifucave/clover-provider-runtime/testing` | `Bun.serve` | Binds a loopback server on `127.0.0.1:0` to stand in for the vendor. |
| `startXaiChatFake()` | `@waifucave/clover-provider-runtime/testing` | `Bun.serve` | Same. |
| `startAnthropicConsoleBrokerLogin()` | `@waifucave/clover-provider-runtime` | `Bun.spawn` | Spawns Anthropic's own `ant` binary (`auth login`) and pipes its stdin/stdout/stderr for the host-brokered Console login (P10a-1 amendment) — never a loopback listener, since this SDK is not itself a party to the OAuth exchange. |
| `refreshAnthropicBearer()` | `@waifucave/clover-provider-runtime` | `Bun.spawn` | Spawns `ant auth print-credentials` to mint the native provider's bearer token from the profile the login above wrote. |
| `logoutAnthropicConsole()` | `@waifucave/clover-provider-runtime` | `Bun.spawn` | Spawns `ant auth logout`. |
| `openTranscription()` | `@waifucave/clover-provider-runtime` | Bun's `WebSocket` | The key goes in the handshake's headers, which another runtime's `WebSocket` can't set. Inside a host's own socket door it runs without Bun. |

(`startCodexLogin()` and the two loopback fakes go through one `runLoginFlow`/`Bun.serve` seam, which
is not on either barrel and which a consumer cannot call. The Console-broker trio is a SEPARATE
mechanism — each of the three guards itself directly, with no shared seam, since spawning a
subprocess and piping its stdio is a different shape from opening a listener.)

**`startAnthropicConsoleLogin()` is RETIRED (P10a-1, 2026-09-13)**: the derived PKCE login it ran —
re-implementing Claude Code's private OAuth client — was deleted after the platform refused its grant
for every derivable request shape. Console OAuth is host-brokered now, through the three functions
above; this SDK must never re-implement the OAuth protocol itself again.

Each throws `BunRequiredError` (exported from both barrels) as its FIRST action — before any network
call, file write or credential read — naming the function, the Bun API and what to do instead. Catch
it by identity:

```ts
import { startCodexLogin, BunRequiredError } from "@waifucave/clover-provider-runtime";

try {
  await startCodexLogin(store, options);
} catch (err) {
  if (err instanceof BunRequiredError) {
    // Complete the login in a Bun process, then pass the resulting credential ref to this session.
  }
  throw err;
}
```

### `BunRequiredError` is THIS package's own class

`@waifucave/clover-conformance` exports a class with the same name and shape, and the two are
deliberately **not** the same type — the packages share no dependency, so there is no module either
could import it from. **Catch the one you imported.** Within this package it is one type across every
subpath: an error thrown by `./testing`'s fakes satisfies `instanceof BunRequiredError` imported from
the main barrel, and vice versa, under Node as well as Bun (the compiled emit gives each export entry
its own bundle, so the class carries a package-scoped `Symbol.for` brand to make that hold).

**`startXaiLogin()` is NOT on this list**, deliberately: xAI's login is RFC 8628 device-code, which is
`fetch` and polling only — no listener, no spawn — so it runs under Node like the rest of the package.

Everything else — the registry, every adapter's `streamTurn`, discovery, the credential stores, the
endpoint policy and the identity helpers — is plain Node-compatible code over `fetch` and `node:*`.

## License

MIT — see [`LICENSE`](./LICENSE), which ships in the published tarball.

This package's xAI OAuth provider derives its client id, endpoints, scope set and request field names
from the Apache-2.0 licensed `xai-org/grok-build`; that attribution is in [`NOTICE`](./NOTICE), which
ships in the tarball beside this file.
