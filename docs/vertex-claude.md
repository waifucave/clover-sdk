# Claude on Google Cloud

Checked on 27 December 2026. Provider `vertex-anthropic`, adapter `winter.vertex-anthropic`: the Messages code of the Claude API
over Google's address and sign-in. `vertex` stays Gemini's. Nothing here has been tried with a real Google Cloud account.

The connection needs `project` and `location`. The sign-in is the one Gemini on Vertex uses: a service account's JSON file, or an
access token. The project needs the [model enabled in Model Garden](https://platform.claude.com/docs/en/build-with-claude/claude-on-vertex-ai)
and the account the role Agent Platform User. Opus 5.6 also needs data sharing with Anthropic turned on for the project; without
it Google answers 403 and says so.

| Google model card | Model ID | Places | Context / output | Input / output / cache read (USD per million, `global`) | Shortest cached prompt |
|---|---|---|---|---|---|
| [Fable 5.2](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/fable-5-2) | `claude-fable-5-2` | global us eu | 1M / 128K | 8 / 40 / 0.2 | 512 |
| [Fable 5.1](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/fable-5-1) | `claude-fable-5-1` | global us eu | 1M / 128K | 10 / 50 / 0.25 | 512 |
| [Fable 5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/fable-5) | `claude-fable-5` | global us eu | 1M / 128K | 10 / 50 / 1 | 512 |
| [Opus 5.6](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-5-6) | `claude-opus-5-6` | global us eu | 1M / 128K | 4 / 20 / 0.2 | 512 |
| [Opus 5.5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-5-5) | `claude-opus-5-5` | global us eu | 1M / 128K | 4 / 20 / 0.2 | 512 |
| [Opus 5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-5) | `claude-opus-5` | global us eu | 1M / 128K | 5 / 25 / 0.5 | 512 |
| [Opus 4.8](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-4-8) | `claude-opus-4-8` | global us eu | 1M / 128K | 5 / 25 / 0.5 | 1024 |
| [Opus 4.7](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-4-7) | `claude-opus-4-7` | global us eu | 1M / 128K | 5 / 25 / 0.5 | 2048 |
| [Opus 4.6](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/opus-4-6) | `claude-opus-4-6` | global us-east5 europe-west1 asia-southeast1 | 1M / 128K | 5 / 25 / 0.5 | 4096 |
| [Sonnet 5.6](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/sonnet-5-6) | `claude-sonnet-5-6` | global us eu | 1M / 128K | 2 / 10 / 0.1 | 512 |
| [Sonnet 5.5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/sonnet-5-5) | `claude-sonnet-5-5` | global us eu | 1M / 128K | 2 / 10 / 0.1 | 512 |
| [Sonnet 5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/sonnet-5) | `claude-sonnet-5` | global us eu | 1M / 128K | 2 / 10 / 0.2 | 1024 |
| [Sonnet 4.6](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/sonnet-4-6) | `claude-sonnet-4-6` | global us-east5 europe-west1 asia-southeast1 | 1M / 128K | 3 / 15 / 0.3 | 1024 |
| [Haiku 5.5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/haiku-5-5) | `claude-haiku-5-5` | global us eu | 1M / 128K | 0.1 / 0.5 / 0.01 | 512 |
| [Haiku 4.5](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/haiku-4-5) | `claude-haiku-4-5@20251001` | global us-east5 europe-west1 | 200K / 64K | 1 / 5 / 0.1 | 4096 |

`claude-fable-5-2-fast` and `claude-opus-5-6-fast` are the same models in fast mode, at twice the price.

- [Prices](https://cloud.google.com/model-garden/partner-models/pricing) outside `global` are 1.1 times these. A cache write costs
  1.25 times the input price for five minutes and twice for an hour. Haiku 5.5 costs 0.5 / 2.5 / 0.05 from 100,000 input tokens on.
- Haiku 4.5 retires on 28 February 2027. Its ID has the date because Anthropic's table and Google's advice ("the full Model ID
  including the version date") give it so; Google's own card shows `claude-haiku-4-5`, which works here as another name for the row.
- Opus 4.5 is left out (deprecated, ends 22 January 2027), as are Sonnet 4.5 (no card) and Mythos (limited access).

A model that isn't served in the connection's place is refused before a request, with the places that do. Slots leave it out.
Tokens are [counted](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/count-tokens) in `global`, `us`,
`eu` and `asia-southeast1` only.

What this offering doesn't have is not sent: tools defined in the middle of a conversation (tools already declared can still be
added and removed), message threads, cache diagnostics, and pictures by address. "Anthropic managed" Claude on Google Cloud is
another product with its own address and is not supported here.
