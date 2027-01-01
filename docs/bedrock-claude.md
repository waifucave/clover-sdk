# Claude on Amazon Bedrock

Models and prices checked on 26 December 2026, the two APIs on 1 January 2027.

## Which API is used

Claude Haiku 4.5, Opus 4.5, Sonnet 4.5 and every later model in the table go through `InvokeModelWithResponseStream`, whose
body is Anthropic's Messages format. Only that API keeps the cached beginning of a conversation when something changes in the
middle of it:

| What changes | Models | Page |
|---|---|---|
| A tool is declared but withheld until it is needed | all of them | [AWS, tool use](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html) |
| A tool appears or goes | Opus 4.8, 5, 5.5 and 5.6, Sonnet 5.5 and 5.6, Fable, Mythos | the same page and [Anthropic](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages) |
| A later instruction | the same and Haiku 5.5 | the same Anthropic page |
| The effort | Opus 5.5 and 5.6, Sonnet 5.6, Fable 5.1 and 5.2, Mythos 5.2 | [AWS](https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html) and [Anthropic](https://platform.claude.com/docs/en/build-with-claude/effort-per-message) |

Where the two pages disagree the feature is off: a tool's definition in the middle of a conversation (Anthropic's page leaves
Bedrock out), later instructions on Sonnet 5, tool changes on Haiku 5.5, and effort changes on Mythos 5.1, Sonnet 5.5 and Haiku 5.5.

Opus 4.1, older models, models that aren't in the catalog (an ARN for instance) and every other maker's models go through
Converse. So does a place that doesn't serve InvokeModel, such as a gateway made for Converse, or that doesn't know a part of what was
asked: the turn that finds out is sent again through Converse, and for an hour the later ones go there at once. On a
company's own address that includes a 403. On AWS's own, a 403 is told as it is. IAM asks for the same permission,
`bedrock:InvokeModelWithResponseStream`, for [both](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html).

## Models and Regions

Choose a source Region on the connection. For a profile, join a prefix, a dot, `anthropic.claude-` and the ID ending below.
For example, `bedrock/eu.anthropic.claude-sonnet-5-5` uses the EU profile. For global routing use
`bedrock/global.anthropic.claude-sonnet-5-5`. A geography can include more than one country. Check the
[source and destination Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html)
on the linked AWS card for the source Region you use. AWS decides access to each profile. Mythos requires separate approval.

For a single Region use the base ID without a profile prefix from a location in the single-Region column.
That column follows the **bedrock-runtime Regional Availability** tables. On Opus 5, Sonnet 5, Opus 4.6 and Sonnet 4.6
those tables list single-Region support even though Programmatic Access lists no single-Region URL. Confirm availability
in your account. The connection's endpoint and signing Region stay fixed.

| AWS model card | ID ending | Profile prefixes | Single Region | Context / output | Input / output / cache read (USD per million) | End date |
|---|---|---|---|---|---|---|
| [Opus 5.6](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-6.html) | `opus-5-6` | global us | — | 1M / 128K | 4 / 20 / 0.2 | — |
| [Sonnet 5.6](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5-6.html) | `sonnet-5-6` | global us in | — | 1M / 128K | 2 / 10 / 0.1 | — |
| [Fable 5.2](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-fable-5-2.html) | `fable-5-2` | global us eu | — | 1M / 128K | 8 / 40 / 0.2 | — |
| [Mythos 5.2](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-mythos-5-2.html) | `mythos-5-2` | global us eu | — | 1M / 128K | 8 / 40 / 0.2 | — |
| [Haiku 5.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html) | `haiku-5-5` | global us ca eu au jp in | London | 1M / 128K | 0.1 / 0.5 / 0.01 | — |
| [Sonnet 5.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5-5.html) | `sonnet-5-5` | global us ca eu au jp | London | 1M / 128K | 2 / 10 / 0.1 | — |
| [Opus 5.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html) | `opus-5-5` | global us eu au jp | London or Seoul | 1M / 128K | 4 / 20 / 0.2 | — |
| [Fable 5.1](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-fable-5-1.html) | `fable-5-1` | global us | — | 1M / 128K | 10 / 50 / 0.25 | — |
| [Mythos 5.1](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-mythos-5-1.html) | `mythos-5-1` | global us | — | 1M / 128K | 10 / 50 / 0.25 | — |
| [Opus 5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5.html) | `opus-5` | global us eu au in | Seoul | 1M / 128K | 5 / 25 / 0.5 | — |
| [Sonnet 5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5.html) | `sonnet-5` | global us eu au in | London, Seoul or Singapore | 1M / 128K | 2 / 10 / 0.2 | — |
| [Fable 5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-fable-5.html) | `fable-5` | global us | — | 1M / 128K | 10 / 50 / 1 | — |
| [Opus 4.8](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-8.html) | `opus-4-8` | global us eu au jp | — | 1M / 128K | 5 / 25 / 0.5 | — |
| [Opus 4.7](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-7.html) | `opus-4-7` | global us eu au jp | — | 1M / 128K | 5 / 25 / 0.5 | — |
| [Sonnet 4.6](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html) | `sonnet-4-6` | global us eu au jp | London | 1M / 64K | 3 / 15 / 0.3 | — |
| [Opus 4.6](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-6.html) | `opus-4-6-v1` | global us eu au | London | 1M / 128K | 5 / 25 / 0.5 | — |
| [Opus 4.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-5.html) | `opus-4-5-20251101-v1:0` | global us eu | — | 200K / 64K | 5 / 25 / 0.5 | 2027-05-23 |
| [Sonnet 4.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-5.html) | `sonnet-4-5-20250929-v1:0` | global us eu au jp | — | 200K / 64K | 3 / 15 / 0.3 | 2027-04-08 |
| [Haiku 4.5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-4-5.html) | `haiku-4-5-20251001-v1:0` | global us eu au jp in | — | 200K / 64K | 1 / 5 / 0.1 | — |
| [Opus 4.1](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-1.html) | `opus-4-1-20250805-v1:0` | us | — | 200K / 32K | 15 / 75 / 1.5 | 2027-01-08 |

## Prices and dates

The table gives standard global prices from [AWS Bedrock pricing](https://aws.amazon.com/bedrock/pricing/)
and the [AWS price list for N. Virginia](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json)
published on 22 December 2026. A geographic profile or single Region costs 1.1 times those rates.
Opus 4.1 only has a US price, shown directly. Haiku 5.5 above 100,000 prompt tokens costs
$0.50 / $2.50 / $0.05 globally for the whole request. Cache writes cost 1.25 times input for five minutes
or twice input for one hour. Opus 4.1 offers only five minutes.

[GovCloud](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-gov-west-1/index.json)
charges 1.2 times global on its regional profiles. Sonnet 4.5 ends there on 27 April 2027.
Use `bedrockModelForRegion(row, region)` on the original catalog row to get the connection's terms.
Only an announced [AWS end date](https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.html) retires a model.
A dash means no date was announced. Legacy models can require prior access.

## Saved choices

The five earlier short IDs for Haiku 4.5, Opus 4.6 and 4.7, and Sonnet 4.5 and 4.6 remain usable.
They select a local or geographic route where available and otherwise use global. To require a particular
geography, save its exact profile. A named profile is sent unchanged, including on retry.
A Claude slot without a geographic choice defaults to global on Bedrock, or US in GovCloud.
If a slot is unavailable in a chosen geography, select a model that lists that geography.

[Anthropic's Bedrock Runtime guide](https://platform.claude.com/docs/en/build-with-claude/claude-on-amazon-bedrock-legacy)
explains profile IDs. AWS adds profiles over time, so the AWS cards above determine the list here.
[Mythos 5](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-mythos-5.html)
is available only on the separate Mantle endpoint and has no Converse profile.
