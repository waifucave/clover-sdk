# Changelog

All notable changes to the Winter Agent SDK are recorded here. Versions follow the repo's own
`VERSION` file (bumped via `bun run version:bump`, synced via `bun run version:sync`); each entry
corresponds to one `chore(release): vX.Y.Z` commit.

## 0.0.175

- Messages API: a note about the date or plan mode, or a tool change, that stood before a reply without a word was sent between two turns of the user. The API refuses that, and with a note every later request of the conversation too. The place is now settled over what is really sent: a text stands as the user's text where it is, a tool change waits for the next reply or the end. A conversation that was stuck goes on. It holds wherever Claude, or DeepSeek Flash, is asked in this format. Requests that were in order before are the same as before.

## 0.0.174

- Claude on Amazon Bedrock is asked through InvokeModel from Claude 4.5 on, and Claude on OpenRouter over its Messages API. There a tool that is loaded, one that comes or goes, a later instruction and a changed effort leave the cached beginning of a conversation as it is, each on the models for which the pages of both makers say so (`docs/bedrock-claude.md` has Bedrock's list). Every other model is asked as before. Where that API isn't served, or not for what was asked, the same turn goes the old way, and for an hour the next ones do too.
- For a host: what a Claude model on OpenRouter cost is no longer always the amount OpenRouter charged. Its Messages API isn't documented to say the cost in a streamed answer, and without it `modelUsage[..].costBasis` is "list", the catalogue's prices. Should the cost come without a word on whose provider key it was, it isn't taken either: on a person's own key it is OpenRouter's fee alone.

## 0.0.173

- Adding a tool, hiding one, changing the effort and adding an instruction in a running conversation leave the cached beginning of a request as it is wherever the maker documents a way. Every provider was checked on its maker's pages on 2027-01-01; what isn't documented stays as it was.
  - OpenAI: models before GPT-5.4 take `allowed_tools` and a later developer message too. From GPT-6.2 the session's instructions stand in the first developer message, since top-level ones are no longer part of the cached beginning. GPT-5.4 nano and GPT-5.5 Pro are off the tool search list, as their pages say.
  - ChatGPT sign-in: the effort can change in a conversation on the 16 rows whose model list says so.
  - Azure OpenAI on the v1 or preview Responses API: tool search by the client from GPT-5.4, `allowed_tools`, developer messages and a cache key. A connection with a dated API version is asked as before.
  - DeepSeek Flash on its Messages API loads deferred tools by reference.
  - OpenRouter: the effort can change in a conversation on 11 models, tools that were loaded later stand behind the first ones, and a session keeps its route (`session_id`). Meta, xAI and Tencent TokenHub (China) get their cache key or session header.
- Decision, picture, voice, listening and conversation models have `modelFamily`, `canonicalModelId` and `maker`. `specialtyFamiliesOf`, `specialtyModelsOfFamily` and `specialtyAlternatives` give a picker the families of a kind, a family's models and the same model at other providers. `maker` is there on every entry now, also where the provider made the model itself.

## 0.0.172

- New frame `system/request_sent` (`SDKRequestSentMessage`): the provider has the session's request. It goes out once for each of the session's own generations, before any other frame of its answer, as the provider's good answer begins (its headers, or the first event over a WebSocket), which can be long before the first `stream_event`. None comes for a request that got no answer; one the provider refused says so with its status, as before. Not gated on `includePartialMessages`; a subagent's carries its `parent_tool_use_id`.
- Provider adapters emit `request_sent`. It carries nothing of the answer and never counts as the stream's start: what fails after it is retried, or goes to a fallback, as before.
- For a host of the local engine: its door takes `sent(chat)`, called when the loaded model has a request of that chat.

## 0.0.171

- A session's temp folder, its commands' `TMPDIR`, has a short path: `<base>/<root>-<uid>/<8 digits>/<16 digits>`, under 50 characters on macOS and Linux. It was `<base>/<root>-<uid>/<root>-<uid>/<the project's path>/<session id>`, 110 characters for an ordinary folder, and a program that puts a Unix socket into `TMPDIR` failed there, since a socket's whole path may have 103 bytes on macOS and 107 on Linux. A folder of the older form stays where it is with its files; a resumed session's commands get the new one.
- For a host: `sessionTempPath(options)` names that folder without making it. The two short names are the project's key and the session's id, so the same session's folder has the same last name under every project.

## 0.0.170

- What a provider says a generation cost now counts as its cost. The ledger takes that amount in place of the price reckoned from the catalogue, `total_cost_usd` and `maxBudgetUsd` follow it, and it counts where the catalogue has no price. A provider that says 0 is 0; one that says nothing is priced as before.
- For a host: `modelUsage[..].costBasis` has two new values. "list": the catalogue's prices, as before. "reported": the provider said what every generation of the row cost. "mixed": it said so for some; the rest are at the catalogue's price, or at nothing where it has none. `reportedCostUSD` on a row is the part of `costUSD` the provider stated. The pinned type knows "list", "managed" and "unknown" only, so these two are this runtime's own.
- It is read from OpenRouter, xAI, Vercel AI Gateway and OpenCode Go (`provider-runtime/src/reported-cost.ts` has each field and its source). On a key of your own behind OpenRouter or Vercel, and where OpenCode calls its figure an estimate, it isn't taken: the list price stands. The same holds for OpenRouter's transcriptions and decisions, which counted the gateway's fee alone. Requesty, LLM Gateway and Cline state a figure that isn't read, since on a key of one's own it may be a fee alone and the answer doesn't say so.
- A compaction's summary and the permission reviewer's calls are in the ledger too: their tokens on the row of the model that made them, their cost in `total_cost_usd` and against `maxBudgetUsd`. They were counted nowhere. The result of `/compact` carries the session's `total_cost_usd` and `modelUsage`.

## 0.0.169

- OpenAI's image models have a price per picture (`estimated: true`): the output tokens its guide states for 1024x1024, 1536x1024 and 1024x1536 at each quality, at the row's price for them. `imagePluginHandlers`' `quote` gives it where both a size and a quality are named. It leaves out what goes in and unfinished pictures. For another size, or a size or quality left to the model, there is none.
- A conversation billed by tokens alone has no `costUsd` until the provider's count of something has come, instead of 0: in `spent()` and in its end.
- Google's models, AI Studio's and Google Cloud's, say how many of a turn's output tokens were thoughts (`usage.reasoningTokens`), where Google sends a count. `outputTokens` holds them as before.

## 0.0.168

- `decide({ model, question, input })`: one question with a bounded answer, asked of a decision model: yes or no, one of `choices`, a `score` or a level of a `rubric`. It answers how likely each is, as far as the maker says, and what it cost. A question that is refused or comes out undecided has no `answer`, so it is never taken for a yes. A question is asked once and never again by itself.
- `DECISION_MODELS`: the decision models of OpenAI, Google, TypeSafe AI, Liquid AI, Cloudflare and Microsoft, those DeepInfra and OpenRouter serve, and two servers for the person's own machine (llama.cpp, Strands Decider). A list of its own: none of them shows among the chat models.
- `decisionHandlers({ models, auth, name })`: the same as the `decide`, `models` and `ready` a plugin that owns the key exports. The key stays with the host. Nothing in the engine asks these models, and the permission reviewer is as it was.
- `openConversation` speaks with more makers' models: Qwen3.8 Omni Flash, Qwen3.5 Omni Flash and Plus and Qwen Audio 3.1 at Alibaba Cloud, StepAudio 3 and 2.5, GLM Realtime Flash and Air, GPT Realtime 2.1 and its mini on Azure, Gemini 3.8 Live on Google Cloud, Deepgram's Voice Agent, AssemblyAI's Voice Agent and Inworld Realtime. Amazon Nova 2.5 Sonic, Muse Realtime Voice, Gemini 4 Live, Baidu's Qianfan Realtime and Doubao's Seed Realtime are listed, with the reason they aren't spoken with.
- A conversation model that is `onlyAsked` (Qwen Omni) can be given one whole answer to each ask. What an agent says by itself, and a note, are refused there.
- A conversation's `costUsd` is absent where its model has no price in dollars, instead of 0. A host that reads it has to expect that.
- A conversation model's `endpoint` is absent where the address is the account's own (`ownAddress` says what it looks like). `openConversation` and `speechConversationHandlers` take it as `baseUrl`, and the account's names for its models as `deployment` and `deployments`.
- OpenAI, xAI, Codex and Azure over a WebSocket: a finished answer keeps its connection, so the next step sends only what is new. Since 0.0.165 the engine closed it after every answer, and each step connected again and sent the whole conversation. An answer that is stopped still ends the connection.
- A lost network no longer switches the WebSocket off for every conversation with a provider. Only the conversation that lost its line goes over ordinary requests, for a minute, then twice as long each time in a row, up to a quarter of an hour. A provider that refuses the WebSocket twice in a row is still left alone for an hour. A server that is busy (429 or 5xx) counts as a lost line, and a key that is refused (401 or 403) as neither.
- Every fall back from the WebSocket to ordinary requests is logged once, as `provider.request.connection` with the provider and the reason. New reasons: `socket_refused`, `socket_auth_refused`, `socket_error` (an error before the answer began), `socket_skipped` and `socket_busy`. A conversation that skips the WebSocket says so once, not at every step. A refused handshake was `socket_open_failed` before; that is now a lost line alone.
- `speechSpeakerHandlers` has `spent({ take })`: what a take has cost so far, also after it was cut off. A text spoken whole can be given a `name` and asked for by it. `speechListenerHandlers`' `listen` answers `seconds` and `costUsd` beside the text. A cost nobody knows is absent, never 0; a free model's is 0.

## 0.0.167

- `imagePluginHandlers({ provider, auth, name })`: OpenAI's and Google's image models as the `ready`, `models`, `quote` and `draw` a plugin that owns the key exports. `draw` is a stream: a line of JSON, then the pictures' bytes. A refusal is a plain sentence that passes on what the provider wrote, and says when the call may be billed all the same (`billed: "maybe"`). A quote without a size is for the size that is drawn unasked.
- `makeImages`: a picture that comes without its token counts is kept, and `costUsd` is then absent.
- The mock provider counts a resumed agent’s report consistently across transports regardless of elapsed time.
- Background task updates list the session’s own work, including tasks started by its agents, when several sessions run in one process.
- `run`: a child stopped by its timeout or its signal is answered when it is gone, with what it had written. A program that child had started kept the call waiting until it ended too.
- `JobManager`: a `waitMs` or `pollMs` longer than a timer can hold is clamped, and one that is negative or NaN is the default, as is a `pollMs` of 0. A call answered "started" at once, however short the download. A `waitMs` of 0 still answers at once with the progress.
- A runtime stopped by SIGTERM or SIGINT in the middle of a turn takes the command its tool is running with it, as it does background commands. With no turn running, a hook or a stdio tool server is left to finish, as before.
- `query()`: with a custom transport whose `stdin.write` throws because the runtime is gone, the host's prompt stream is closed (its `return()` is called) and no further prompt is asked for.
- The review before a model switch reads a compaction boundary without its summary as resuming does: it cuts nothing, and the turns before it count.
- The runtime's wait for its last output to be taken ends when nobody has taken any of it for ten minutes. A host that kept the pipe open and stopped reading held it forever.
- A write to a session's file that fails partway (a full disk) is cut off again, so the session goes on and opens later. The next line was glued to the broken one, and the session could not be resumed.
- A session file with a bare `null` among a message's blocks is read without it, by resuming too, which failed on such a file. One with a bare `null` for a line is refused with the same `WinterStoreError` as a line that is not JSON, naming the file and the line; it was a plain type error.
- A finished agent that `SendMessage` starts again reports to its parent when it is done, once per resumed run and in the form of a first report, also after the parent session was resumed. Each resumed run is a background task of its own: it has its own `task_started` and `task_notification`, a session whose input is closed waits for it, and the answer of `SendMessage` names it (`taskId`). It ran and nobody heard of it.
- A background agent that ended because the subagent that started it finished says so ("stopped because the agent that started it finished"). It said "stopped by request". A subagent that starts background work is told that the work ends with its reply.
- When the conversation can no longer be written to its file (a full disk), the host gets one `informational` message with level `warning` that says so and why, and another only after a write succeeded in between. The turns go on, as before. The failure was silent.
- A resumed session tells the model once, with the first prompt, which background agents, commands, monitors and workflows never reported before the session stopped: no report will come. The model went on waiting for them.
- `fetchWebPage`: a cached page that was cut short is fetched again for a call that allows more bytes than it was cut at. It was served the short copy. A cut entry carries `cutAt`; an entry stored whole is served as before.
- `viaYtDlp`, `viaDirect`, `viaWeChat`: a video is refused, or its download stopped, when the disk would have under 2 GB free, as the README says. A download went on until the disk was full. What a stopped yt-dlp or direct download got is kept, and the next call carries it on.
- Plugins: changes asked for together in one process (several `installPlugin` calls at once) run one after another, and all of them hold. Only the last one stayed.
- The advisor tool answers with an error result when its reviewer has not answered within ten minutes (`timeoutMs` of the handler sets another limit), and the reviewer's request is stopped. It waited forever.
- `query()` sends options over 100 KB through a temporary file readable only by its owner when the installed runtime advertises support. Older runtimes, explicit executable paths and custom launchers keep `--config-json`.
- `query()`: a control call made before the first read (`setModel()`, `setPermissionMode()`, `interrupt()` and others) settles: it takes effect, or is refused when the runtime is gone. It waited until somebody read.
- Leaving `query()` during a turn interrupts it, drops queued prompts and stops the runtime after 65 seconds if necessary. Leaving after a result and a status update lets background tasks finish. A background report keeps any new prompt pending unless the runtime folded it into that turn.
- `query()` refuses options that cannot work before anything is started, with a `TypeError` that names the option (`configProblem` gives the same sentence): negative or nonfinite turn limits, non-text effort values, malformed thinking or output settings, invalid memory paths and incomplete agent definitions. Models determine which effort names they accept. An agent whose definition is `undefined` is left out, as before.
- MCP: a server that connects but whose tool list cannot be read no longer leaves its process running.
- MCP: a server whose process exits while connected is reported as failed, with the last it wrote to stderr, and its tools are withdrawn until it is reconnected; the call that met it says so. A server that is switched off stays disabled when its process exits, and is started again when it is switched on.
- MCP: a tool result that carries only structured content reaches the model as that JSON instead of as an empty answer.
- MCP: when a stdio server that fails to connect has printed something other than protocol messages on stdout, the failure quotes the first such line and says where logs belong.
- MCP: the text of a failed call or connection (an HTTP error page, a JSON-RPC error message) is cut at 10,000 characters, with a note of its full length.
- MCP: when an HTTP server no longer knows a connection's session (it restarted, or the session ran out), the runtime opens a new session once and repeats the call or tool refresh, instead of failing every call until a manual reconnect. A 404 from a server that never gave a session id is that call's own error, with the server's text. A tool list change announced while the new session is being opened is applied.
- Hooks: a command hook that has printed its whole JSON answer and leaves a process running in the background is answered a second after its shell exits, instead of waiting out its timeout and losing its answer; an async hook of that kind finishes too. A hook that has not answered yet, or is fail-closed, is still waited for, and the background process can go on printing.
- Hooks: a hook `timeout` that cannot be kept (zero or below, not a number, or longer than a timer can hold), in a settings file, a plugin or the host's own options, is noted in the session's warnings and the hook runs with the default timeout, instead of timing out at once.
- Hooks: a `matcher` that is not text (a list, a number) is noted in the session's warnings, with the fact that its hooks then run for every call.
- Hooks: an async hook that exits with an error is reported, with its exit code and the first line it wrote to stderr.
- Skills, commands and plugin commands: a file saved with Windows (CRLF) line endings keeps its description and argument hint.
- Skills, commands and plugins: a file that starts with a byte-order mark (a skill, a command, a plugin manifest, a plugin's MCP or hooks file, the install registry) is read like one without.
- Plugins: an empty (null) entry in the marketplace registry or in a marketplace's plugin list is skipped over instead of stopping the session from starting.
- Plugins: a plugin's MCP config that is not valid JSON or not an object, a manifest `mcpServers` that is not an object, and a plugin skill whose SKILL.md cannot be used are reported in the session's warnings instead of vanishing.
- A plugin, MCP or install file that is not valid JSON is reported by its path and the kind of mistake, without any of its text.
- Commands: a command file whose name is empty or holds whitespace, which no typed slash command can reach, is no longer listed.
- Skills and plugins: a refused skill or plugin name is reported with the rule a name has to follow.
- Skills, commands and plugin commands: a description written as a YAML block (`|` or `>`) or carried over indented lines is read whole, instead of reaching the model as a bare `|` or its first line; an indented key stays separate from the preceding description and is used only when the file has no such key at the top.
- MCP: a stdio server that cannot be started says so usefully when its `command` holds its arguments in one string, when no program is found at a path with a space in it, or when the folder it is started in does not exist (before, the program itself was reported missing).
- Hooks: a command hook whose working folder no longer exists fails naming that folder (code `working_folder_missing`) instead of reporting the shell as missing.
- Plugins: a plugin that settings turn on but that is not installed, and an install registry that cannot be read, are reported in the session's warnings instead of the plugin silently not loading.
- MCP: a call the server does not answer in time fails saying how many seconds were waited, in place of "Request timed out".
- Settings: an `env` block that is not a map of names to values (null, a string, a list) is ignored and reported with its file instead of stopping the start or setting stray variables; a value that is null, a list or an object is left out and named, and a number or a boolean sets its text, as before.
- Settings: an `autoMemoryDirectory` that is not text is read as absent instead of ending the session.
- Rules: a folder link that leads back into a rules folder no longer loads every rule again and again.
- Output styles: a selected style whose file is missing or has no frontmatter is reported as not applied, and a style file may start with a byte-order mark.
- Agents: a rejected agent definition file is reported with the remedy for its own reason (an unclosed frontmatter block, a name that is not text, an empty body) instead of always "add name and description".
- MCP: a malformed server entry in an MCP config or a settings `mcpServers` block is named on stderr with where it was declared and why it was not loaded, instead of vanishing.
- MCP: a server that can never be reached as its entry is written (an empty `command`, `args` that is not a list, a `url` that is not an http(s) address) is listed as failed with the field and what it must be, and named on stderr, instead of failing with the system's own words. A wrong `url` is shown by its scheme and host only. An entry with an unusual field that does not keep its server from starting (`args`, `env` or `headers` null or empty, `env` as a list) is started as before; when it fails, the failure says how the field is written.
- Read refuses a named pipe, a device or a socket at once and says so; it no longer waits on one for ever. `/dev/null` still reads as an empty file.
- Bash and Monitor: when the session's working folder has been removed, the command is not run, the session moves to the nearest of its own folders that still exists, and the answer says so. Before, every later command ended with `[exit null]`. The move waits until every call of that model message is answered, and the message's other calls that depend on the working folder (a command, a relative path, a subagent) are not run either. When none of the session's folders is left, as after a worktree the session entered was deleted by hand, the answer says that and the session does not move. A folder that is there but cannot be reached (no permission, a lost mount) is reported as such, and the session does not move.
- `run_command`: a command the host starts while the session's working folder is gone is refused, and never moves the session.
- Bash: a command too long for the system to start (on Windows too) is an error that says to put the text in a file; it no longer ends the turn.
- Bash: when a command has run and its long output cannot be saved (a full disk), the answer keeps its exit code and the part of the output that is shown, and says the rest could not be saved.
- Bash: a command a signal ended, or one that never started, says so in place of `[exit null]`.
- NotebookEdit: a cell id the notebook does not hold is answered with the ids it does hold; for a notebook whose cells have no ids, the answer says so and names Edit.
- An `.ipynb` file whose JSON is not a notebook is read as text, and NotebookEdit refuses it in plain words.
- Grep applies filename patterns such as `*.ts` and exclusions such as `!*.md` in every folder, including when it checks files one by one. An exclusion that names a folder, such as `!node_modules`, leaves out everything in it.
- WebFetch and the web package's `fetchWebPage` read a page in the encoding it names (its byte-order mark, its header, or its `<meta>`), so a Shift_JIS or Latin-1 page no longer reaches the model as broken characters. A page whose `<meta>` names UTF-16 is read as UTF-8, a body that is valid UTF-8 is read as UTF-8 also under a single-byte label (a server's default ISO-8859-1), and a header label no decoder knows leaves the page's `<meta>` to say. The web package exports `decodeFetchedText`.
- Edit: when `old_string` differs from the file only in its line endings (LF against a CRLF file, or the reverse), the error says so and how to write them.
- Grep: a file named as the path that is too large to search is an error that says so. It was an empty result.
- Worktrees (EnterWorktree and a subagent's isolation): the folder they are made in carries a `.gitignore`, so `git add -A` in the main checkout no longer stages a worktree as an embedded repository.
- A `SKILL.md`, a command file or an output style saved with a byte-order mark is read like any other. The skill and the style were left out of the session, and the command lost its description.
- `exec`: a tool call the script did not await, and that failed, before or after the script's end, is named in the result with its error; so is one that failed after the script had stopped waiting for it. The result read as a success.
- CronCreate: a date that is in no year (31 February) is refused. It was accepted as scheduled and could never run.
- Workflow: a named pipe given as the script is refused at once; the session no longer waits on it for ever.
- A tool that meets a system error whose code holds a digit (`E2BIG`) answers with that error, as for the other system errors.
- WebSearch: a call in which no search worked is marked as failed; its text is unchanged.
- CronDelete: an id no job has is an error that says nothing was deleted. It was answered like a job that was deleted.
- TaskUpdate: an update that was not made (an unknown task, an unknown or own id in `addBlocks` or `addBlockedBy`) is marked as failed, with the same payload; a call that names nothing to change is refused, where it was answered as an update that worked.
- ReadMcpResourceTool: a resource past the MCP output bound (`MAX_MCP_OUTPUT_TOKENS`) is cut as an MCP tool's answer is: its size, its start and end, and the file that holds all of it. It was returned whole.
- WebFetch and the web package's `fetchWebPage`: a body sent as text that is not text (an archive or an image under `text/plain`, an Office document) is treated as binary: WebFetch saves it to a file and says so. The web package exports `isBinaryText`.
- A tool that answers with nothing says so: Glob names the pattern and the folder with no match, Read says that the file (or the one line asked for) is empty, WebFetch says that the page has no text, and any other tool's empty answer (an MCP tool's, a script's that printed nothing) reads `(no output)`. A script run by `exec` still gets the empty text.

## 0.0.166

- A model that can only think or not, with no levels of its own, no longer refuses a turn carrying a level chosen for another model: the level means on, and none means off.
- Volcano Ark's Seed 2.0 models dated 15 February carry the days its retirement notice gives: Code preview, Lite and Mini have ended, Pro ends on 22 January 2027.
- Grok: the reasoning a turn was billed for is counted in its output tokens, on the API key and on the account sign-in. xAI reports it beside the answer's tokens rather than inside them.
- Mistral: an answer cut off by the model's context window (`model_length`) is no longer shown as finished.
- Mistral: a conversation's requests name its prompt cache (`prompt_cache_key`), so what was already sent is read from the cache at its lower price.
- Cohere: a request carries the fields its compatibility API documents: the answer's cap is `max_tokens` on the reasoning models too.
- Meta over the Anthropic dialect: a chosen effort and a thinking summary are sent; thinking off, a named tool and a one-hour cache, which that endpoint refuses, are not; and an answer on the Spark models is no longer capped at 4096 tokens but at 64,000, Winter's own default for the large Claude models, since Meta publishes no maximum.
- Meta Muse Spark: a turn that asks for thinking without naming an effort runs at Meta's default, `high`, instead of being refused.
- Gemini, on an API key and on Vertex: a tool's parameters are sent as JSON Schema (`parametersJsonSchema`), so a tool whose schema closes its object or offers choices no longer gets the whole turn refused.
- Gemma 4 on an API key: its thinking is asked for as a level, `high`, and turned off as `minimal`, not as a token budget.
- Gemini 3.5 Flash and 3.7 Flash on an API key: thinking is asked for as a level, which Google's Gemini 3 models take, not as a token budget.
- Vertex: the DeepSeek V4, GLM 5.1 and Qwen 3.6 rows are no longer offered.
- A model the catalog marks blocked is refused with a sentence that says it cannot be reached through that provider and to pick another.
- Announced price changes are in the catalog and counted from their day: Gemini 3.6, 3.7 and 3.8 Flash from 1 January 2027, GPT-6.2 Ultrafast from 1 March 2027. A price can hold `changes`, and `pricingAt` picks the rate in force; a host that reads a price should read it through that.
- Gemini 3.5 Flash and 3.7 Flash on an API key are deprecated, as Google now serves them with 3.6 and 3.8 Flash: a session can be moved there, and 3.5 Flash is priced at the rate that is billed.
- Gemini 3.1 Pro Preview on an API key: a prompt over 200,000 tokens is priced at Google's higher rate.
- Amazon Nova Micro, Lite and Pro: an answer may be up to 10,000 tokens, as AWS's model cards now say, not 5,000.
- Claude: the cache tokens an answer grows while it runs (a server tool's loop) are counted, not only those it started with.
- Gemini 3 and 4 models that take a thinking level: a call that asks for no thinking, as the engine's own side calls do (reading a web page), runs at the model's lowest level instead of failing.
- Claude: a reached spend limit, the tier's or one set on the account, is reported as billing, not retried for minutes as a rate limit and not as an invalid request.
- A provider that answers `x-should-retry: false` is not sent that request again; a faster mode refused that way still runs at standard speed, and a fallback model still takes over.
- Bedrock: a tool result carries `status` only for the Claude and Nova models, the ones that take it, so a tool loop on another maker's model is no longer refused.
- Claude 4.5 and earlier on Bedrock: adaptive thinking, which they do not take, is refused before the request is sent.
- Bedrock: a tool with no description is declared without one; an empty one had the whole request refused.
- Bedrock: a context window that fills mid-answer is reported as that, so the conversation is compacted and tried again, not reported as a reached output cap.
- Claude on Bedrock: thinking turned off is said to the model, so the models that think unasked stop. Claude Opus 5 takes that at `high` effort or below; at `xhigh` and `max` it thinks, as before.
- Bedrock: a named tool choice, which only Claude and Nova take, goes to another maker's model as `any`.
- Bedrock Nova 2 Lite: its thinking is asked for in Nova's own `reasoningConfig`, with the efforts low, medium and high.
- Azure OpenAI: a connection can name each model's deployment (`deployments`), so a deployment called differently from its model is reached, on `/openai/v1` too, and a model left out of the map is refused by name. The one `deployment` addresses the classic surface, as before.
- OpenAI, Codex, Grok and Azure: an answer that fails as overloaded, slowed down, rate limited or a server fault before any of it arrived is asked for again, after the wait the message names, over HTTP and the WebSocket alike.
- OpenAI: a key's own reached spend limit (`api_key_spend_limit_exceeded`) is billing, not retried as a rate limit.
- Mistral: the announced retirement days of Codestral (31 December 2026), Mistral Large 3 and Medium 3.5 (30 April 2027) are on their rows, with Large 4 where Mistral names it as the replacement.
- Grok: a GIF, which xAI doesn't read, goes as a note in its place, so a conversation that holds one isn't refused from then on.
- Codex: a plan with no Codex in it, and a reached gateway spend limit, are reported as billing instead of being retried as rate limits.
- The adapter contract gains an optional `contextWindow` on an error and on a usage event (additive).
- A local Ollama is spoken to on its own chat API and asked to refuse rather than cut a conversation that doesn't fit. Where its window is smaller than 32k the model is loaded at 32k (or its own maximum); a larger window of the person's own is kept, and the 32k is looked at again after a restart or once half an hour old and the model put out. A path in front of the server's address is kept, and an address without Ollama's own API gets the ordinary Chat Completions turn. A model that can't hold the instructions, or can't be loaded, ends the turn with a plain sentence and a `provider_error_code` (`local_model_window_too_small`, `local_model_load_failed`). A release before 0.12.6 keeps the earlier way, with the window read before the turn.
- A session that started in plan mode because its saved mode was unreadable explains why bypass is unavailable and how to start a new session.
- Plan mode asks for approval without claiming a review occurred when no reviewer is configured.
- A scoped permission denial keeps the familiar “Denied by permission rule” wording and identifies the particular call it blocks.
- A later action can be reviewed again after an outage. Separate patches and host receipts stay independent, and repeating the current mode keeps an open approval valid.
- Approval requests retain the affected path and the reason a call needs review when the reviewer cannot answer.
- Host code now uses the same permission defaults and checks as the session when a saved mode is unknown.
- A saved permission mode of the wrong type now follows the same plan-mode fallback as an unknown name.
- When a `query()` host omits the permission mode, default approvals stay in effect. A saved plan applies, an unknown mode falls back to plan, and other nondefault modes require an explicit choice. The host is notified once when a saved mode is ignored.
- A session with an unknown saved permission mode starts in plan mode, names the unrecognized value once and leaves settings unchanged.
- When the configured reviewer is unavailable, auto mode requests approval once for the action. Without approval the action stays blocked.
- Tool denials keep saved command arguments and path patterns out of the model's explanation. The host still receives the matched rule.
- Plan mode explains when an automatic review could not decide and a person needs to review the action.
- When a saved rule requires approval in dontAsk mode, the denial explains why the tool did not run.
- When an approval is declined without a note, the tool result and the host both say permission was denied.
- `query()`: a prompt stream that throws ends the query with that error, once the turns already sent have finished. It waited for input forever.
- `query()`: `return()` or `throw()` on a query that was never read closes the runtime's input, so the runtime leaves, and a control call still waiting on it is refused. The runtime stayed and the call never settled.
- `renameSession`, `tagSession` and `forkSession` release the session when they are done. Another process was refused it until the host exited.
- `listSessions` and `listSubagents` list sessions and subagents only. The files the runtime keeps beside a transcript were listed as sessions of their own.
- A folder named like a session's summary file reads as no summary. `listSessions` and `getSessionInfo` failed for the whole project.
- A blank line in the middle of a transcript is skipped, and a line that is not JSON is reported as a `WinterStoreError` that names the file and the line. Both ended `getSessionMessages` and `forkSession` with a bare parse error.
- ACP: `RpcPeer.request` with a signal that is already aborted is refused at once and nothing is sent. It was sent and never settled.
- ACP: an `onNotification` handler that rejects is reported to `onBadLine`, as one that throws is. It was an unhandled rejection.
- The advisor tool handler answers `{ text, isError: true }` when the transcript source hands back something that is not a list of entries, or the reviewer answers with nothing. It rejected.
- The `sendMessage` tool handler answers `{ text, isError: true }` when the caller function throws, as `listAgents` and `readNotifications` do. It rejected.
- Messaging: a notification listener that throws stops neither the other listeners nor the notices owed to the other subscribers of the same idle target. They were lost.
- `installBrand()` with no profile is refused with the same "the profile must be complete" message as an incomplete one.
- `removeMarketplace`, `updateMarketplace` and a plugin install refuse a marketplace name such as `constructor` or `toString` as not known. `removeMarketplace` reported success.
- `viaDirect`: a body longer than the size the server said stops there. It was written to the disk to its end.
- `fetchWebPage`, `fetchWebResource`, the Exa client and `run`: a timeout longer than a timer can hold is clamped. The call timed out at once.
- `fetchWebPage`, `fetchWebResource`: a `maxBytes` with a fraction truncates at the whole byte below. A larger body ended as a network error.
- `fetchWebPage`: an office document (`application/vnd.openxmlformats-…`) is binary. It was read as text.
- `viaDirect`: a `requestMaxMs` of 30 seconds or less, or one that is no number, no longer throws. One request then runs a second at least, or the default time.
- `audioOnly` on a one-file path: when ffprobe or ffmpeg cannot be started, the full file stays and the result says why. The call was rejected.
- `viaYtDlp`: a video whose info has `"requested_formats": null` is saved as one file. The call was rejected.
- Exa `search`: a `query` that is missing, no string or empty is refused with a `TypeError`. It was searched as the word "undefined".
- README: `retryAfter` on an `http_error` is a string of digits, as the code returns it. The README said a number.
- `viaYtDlp`, `viaDirect`: a cancelled call is refused with a `MediaError`, as the README says. It was a plain `Error`.
- The digest request and Exa results: a text cut at its cap keeps its last character whole. An emoji at the cap was cut in half.
- The runtime leaves only when all it wrote has been taken. A result of a few hundred KB, or one a slow host had not read yet, was cut off, and the query ended as "unexpected process death".
- `query()`: when the runtime could not be started (no such program, no such working directory), or died in the middle of a turn, the error's `reason` says why. It said only that the runtime had exited.
- `query()`: a prompt, or an item of a prompt stream, that is no string and has no `text` is refused with a `TypeError` that says what a prompt is. The runtime was started and died on it. `options` may be left out where a brand is installed.
- `query()`: a prompt stream that ends without an item ends the query without an error. It was reported as "unexpected process death".
- README: all eight packages, the size of the catalog, the three tsconfigs and the three test guards are listed as they are.
- RELEASING: the number of packages and the roots of the npm set are as the scripts have them.
- Package READMEs: the organisation that owns the packages, the registries of the conformance package, and which package pins which.
- SDK README: `WINTER_DISABLE_GIT_INSTRUCTIONS` is turned on by any value but a falsy one, and only a query with a prompt stream sees the `idle` state.
- SDK README: the `/acp` subpath is listed with the others.
- Documents: the plan view and Git settings cases that run on Linux are named, and the guided owner runs say that their workflows were removed.
- Messaging: with `notify_when_idle`, a subscription that fails after the message was delivered is reported beside the delivery, and a retry of the same call does not deliver the message again.
- Plugins: an `installed_plugins.json` or `known_marketplaces.json` that is empty, cut short or not shaped as it should be is refused with a `PluginManagerError` that names the file, and the file is left as it is. The calls ended with a bare parse or type error, or read it as empty.
- Plugins: `removeMarketplace` and `updateMarketplace` before the plugins folder exists answer that the marketplace is not known. They ended with a raw `ENOENT` for a lock.
- ACP: a value that cannot be sent as JSON (a BigInt, a cycle) refuses that one `request` or `notify` with a `TypeError`, and a handler's result of that kind is answered with an internal error. It closed the whole link.
- `renameSession` with a name that is no string and `tagSession` with tags that are no array of strings are refused with a `TypeError` before anything is written. The value was stored as it came.
- Messaging: `releaseAccepted` with a negative count, or one that is no number, releases nothing. The count of accepted messages went wrong.
- `findMedia`, `pageTitle`, `pickVariant`: a page of many tags that never close, or a playlist of many variant lines, is read in one pass. A few hundred KB took many seconds.
- Exa `search`: a `resolveKey` that never answers ends with the signal, as `aborted`. The search waited forever.
- `fetchWebPage`: a cache whose `get` or `set` never answers is waited for no longer than `timeoutMs` or the `signal`, and is then a miss. The call never ended.
- `run`: a child stopped by its timeout or its signal is answered when it is gone. A program that child had started kept the call waiting until it ended too.
- Exa `search`: an `includeDomains` whose entries name no domain says so. The message said the client's configuration blocked them.
- Exa client: a `callTimeoutMs` or `connectTimeoutMs` that is NaN, zero or negative is the default, as with the fetch options. The search timed out at once.
- `fetchWebPage`, `fetchWebResource`: a timeout's message says the time to a tenth of a second. A `timeoutMs` of 1400 was reported as "1s".
- `JobManager`: a `waitMs` or `pollMs` longer than a timer can hold is clamped, and one that is no positive number is the default. A call answered "started" at once, however short the download.
- `directFetch`: a `requestMs` that is negative, zero or NaN is the default time, and one longer than a timer can hold is clamped. The download was rejected with a range error.
- A resumed session whose file lacks a tool's result (a write that failed) answers that call before the model's next reply. Providers refused such a history, on every later turn.
- Several prompts sent together with the input then closed: an agent started by a later one is waited for and its report reaches the model. It was stopped at the session's end.
- A process that ends in the middle of writing a compaction loses nothing: the boundary and its summary are written together, and a boundary without a summary no longer cuts the resumed conversation.
- `exec`: the manual names the runtime's own tools only. Whether a session can work on other computers, and with which tools, is said by the host in `execManualNote`. A script's basic tools take no `computer` field: a call that carries one is refused by name, as any field its tool does not declare.
- Claude Haiku 5.5: instructions and tool changes between messages, tools loaded on demand, structured output, parallel calls and the way out of a changed thinking prefix, as Anthropic's pages list them. Claude Sonnet 5 loads tools on demand.
- Claude in Microsoft Foundry: provider `azure-anthropic`, sixteen models with their limits, prices and cache rules. The connection takes the resource's address (`https://<resource>.services.ai.azure.com/anthropic`) and its key.
- A provider with an address of the person's own that this session has none for is treated as having no credential: a slot no longer picks it (and says `no address configured`), and a child on it is refused by name.
- Claude in Microsoft Foundry: checking a key answers `unsupported`, since Foundry has no Models API, instead of a failed check.
- Image models in the catalogue: `IMAGE_MODELS` in `@waifucave/clover-provider-catalog`, a list of its own with each model's call, sizes, limits, price and end. The package's README has the format.
- ElevenLabs: Eleven Multilingual v2 speaks, and Eleven v3 is listed. Flash v2.5 and Multilingual v2 take a `speed` from 0.7 to 1.2.
- OpenAI: GPT Realtime 2.1 and 2.1 mini say how long a conversation may last, GPT Realtime 2 is listed with its end on 2027-06-01, and the three speech models have their longest text and range of speed.
- xAI: Grok Voice 3.0 says how long a conversation may last, two hours.
- OpenAI's image models: GPT Image 2.6 and 2.5, Sunburst and Flare, and GPT Image 2 with its end on 2027-02-10.
- Google's image models: Gemini Nano Banana 3 and 2.1, Gemini 3 Pro Image, 3.1 Flash Image and Flash-Lite Image, and 2.5 Flash Image with its end on 2027-03-15.
- xAI's image models: Grok Imagine Image 2.0 and the first Grok Imagine Image.
- OpenRouter's image call, with the two GPT Image 2.6 models.
- Black Forest Labs' image models: FLUX 3.1 Image, FLUX 3 Image and its Klein, and the five of FLUX.2.
- Recraft's image models: V4.1 and its Pro, their vector forms, and V4.1 Flash V2.
- Ideogram's image models: 4.6 and 4.5.
- `makeImages({ model, prompt, images?, mask?, size?, aspectRatio?, quality?, count?, format?, transparent?, apiKey? })` in `@waifucave/clover-provider-runtime` makes pictures with OpenAI's and Google's image models. What a model's row doesn't list is refused before anything is sent.
- A stop while a picture or a transcription is arriving is reported as `aborted`, like a stop before it. A picture has ten minutes to begin and five to arrive (`timeoutMs`, `bodyTimeoutMs`).

### Asian providers

- A session that asks Ling 3.3 Flash to think is no longer refused.
- InternLM's current API address closes on 26 January 2027, and its Intern-S2 rows say they end then; InternVL 3.5, forwarded to Intern-S2 since November, is marked ended.
- Ant Ling's retired 2.6 models and retiring 3.0 Flash models name the replacements its page lists now (3.3 Flash, and 3.2 Flash for the VL model).
- Alibaba Model Studio US (Virginia) (`alibaba-us`) is offered: the user gives the workspace's own address and the model id; no models or prices are listed for it yet.
- Sarvam 30B, which Sarvam's API now rejects, is marked ended.
- SenseNova gets the output limit as `max_tokens`, the field its reference lists.
- Kimi K3.2 Flash has its list price and is offered on Moonshot's Messages endpoints too.
- SiliconFlow China (`siliconflow-cn`, `api.siliconflow.cn`) is offered beside the international site; its models are discovered from the account.
- StepFun International (`stepfun-intl`, `api.stepfun.ai`) is offered beside the China site, with its USD prices.
- Tencent TokenHub International's address from the international site (`tokenhub-intl.tencentcloudmaas.com`) is offered as its own providers (`tencent-tokenhub-intlsite` and its Anthropic one), not yet tried with a real call; `tencent-tokenhub-intl` keeps `tokenhub-intl.tencentmaas.com`.
- GLM-5.2 has its Alibaba Model Studio price in both regions.
- Tencent TokenHub's Hy4 and Hy4 flash have their list prices, in China and internationally.
- Alibaba's and Baidu's Messages rows carry the same length tiers as their chat rows; a long prompt there was counted at the short rate.
- Baidu's ERNIE 5.0 and 5.1 are priced by prompt length; most rows charged every prompt at the longer tier.
- Ark's prices: Seed Evolving at its new list, the length tiers of Seed 2.0 Pro, Lite and Mini and of Seed 1.8, and Seed 1.8's output at the rate for an answer over 200 tokens (it was a quarter of that).
- Alibaba's China prices record the ordinary tier with the longer ones beside it; several rows charged every prompt at the top tier.
- Alibaba's international prices follow its list again, with each length tier: several rows charged every prompt at the top tier or at older figures, and Qwen3 VL Plus had no price.

### Hosts and local servers

- Hyperbolic is available again, at its current address with its current models and their prices; their thinking can be turned off where its page says so.
- Only OpenRouter's `X-RateLimit-Reset` is read as a time; another service's reset header no longer ends a turn early.
- llama.cpp: a picture its model can't read is not sent ten times over.
- A session named by its host is never sent to a service as written: only the runtime's own random ids are, anything else goes as its hash.
- The adapter contract gains one optional field, `mayFallBack` on an error (additive).
- Baseten answers are no longer cut at 4096 tokens, and a request to Novita names the output limit its API requires, for the models whose maximum Novita publishes.
- Wafer: cached prompt tokens are counted and priced as cached, and thinking that was asked for is turned on.
- A limit or a local server's refusal that ends the turn without further tries still lets the fallback model answer.
- Vercel AI Gateway: Claude models are cached instead of paid for in full on every turn.
- Vercel AI Gateway: reranking models are no longer listed as ones to chat with.
- Groq: a tool call it could not read is asked for once more before anything of the answer is shown, and a turn that still fails says what happened and what to do.
- llama.cpp without tool support, and an Ollama model that doesn't fit the machine or its version, end the turn with the server's words instead of being tried ten times.
- Groq: Qwen and MiniMax thinking no longer appears inside the answer.
- Fireworks, Together, Cloudflare, Vercel and OpenCode Zen: a conversation's requests name it, so its cached prefix is found again. Cached tokens Together reports at the top of its usage are counted as cached.
- A limit that no wait inside a turn lifts ends it at once and says why: OpenRouter's daily free limit (with its reset time), Cloudflare's used-up daily allocation and a suspended Fireworks account. A prompt OpenRouter's moderation flags is no longer reported as a bad key.
- A local model server that isn't running is reported after about twenty seconds, the while one that is still starting needs, with the address nothing answers at, instead of after ten silent attempts.
- Model lists: Together's is read (it was empty), without its picture, audio and embedding models, and the context window is read from vLLM and Hugging Face too.
- A prompt that no longer fits is recognised on Fireworks, Cerebras, Groq, Hugging Face, Together, Cloudflare, Ollama, LM Studio and older vLLM, so the conversation is compacted instead of ending in the same refusal.
- Fireworks: a catalog model is asked for by its full name (`accounts/fireworks/models/...`), and its model list reads under the same names as the catalog's.
- Cloudflare Workers AI, Fireworks and NVIDIA: a request names an output limit when the host sets none and the service's own would cut ordinary answers (256 tokens on many Cloudflare models, 2048 on Fireworks, 512 to 2048 on some NVIDIA models). Where the service's own is already large, nothing is named. Cloudflare, DeepInfra, Hugging Face, NVIDIA and Together are sent `max_tokens` on reasoning models too.

## 0.0.165

- Stopping before a request or during a retry wait now gives speech and model callers the same cancellation code as stopping an active request.
- An effort change queued during a tool round is checked against the model selected for the next turn.
- When Stop interrupts a parallel batch, a stalled tool keeps its interrupted result even if another tool threw.
- Cache writes with a twelve-hour lifetime or a thirty-minute model default stay in the total without being labeled as five-minute writes.
- Cache diagnostics stop comparing against a stale reply when the latest response has no id.
- A repeated message start opens one reply. A different response id stops the stream before two answers can be joined.
- Nested stream errors keep their original failure type and cannot trigger fallback after output has started.
- Once a response starts, a feature error no longer resends the prompt or disables a feature for later turns.
- Stop releases a stalled stream reader and keeps late text and calls out of the next turn.
- A model can finish silently, including after a tool call. An empty reply cut off by the output limit reports that limit.
- Cancellation at a retry boundary prevents the next request and any further retry notice.
- Repeated tool events keep one call and its original arguments. Conflicting or out-of-order events stop the response.
- Compaction keeps the conversation intact when a model refuses, pauses or cuts off a summary.
- A provider cancellation ends the turn as interrupted, leaving partial output and calls out of the conversation.
- The first stop ends a response. Late events can no longer replace a refusal with a tool call.
- A stream that ends without a stop reports an incomplete response and never runs its tool calls.
- Read goes through a file in pieces and holds only the lines it shows, for a PDF's page count too. What the model gets is unchanged. Two lines out of a 224 MB log took 600 MB of memory before and take 13 MB now.
- Read on a very large file (a disk image, a log of many gigabytes) answers from what it needs: a range asked for ends when it is complete, a file that isn't text is refused at its first NUL byte, and nothing past the first 2 GiB is counted or looked for, which it says. Such a file was refused as too big before. Other work goes on meanwhile, and Stop ends the read.
### Asian providers

- Xiaomi's MiMo V2.5 and V2.5 Pro, retired on 21 October, are marked ended with their V2.6 successors.
- Tencent's Hy3 and Hy4 are no longer sent `thinking: enabled`, which came with a budget of 8,192 thinking tokens; they think by default at the chosen effort.
- A forced tool choice goes as `auto` on a model that keeps thinking because it has no off switch.
- DeepSeek's Messages endpoint is sent a forced tool choice as it is when thinking is off.
- MiniMax M4 Highspeed, which takes `auto` only, is no longer sent a forced tool choice.
- Qwen3 Coder and Qwen3 VL Plus are sent a named tool the host forces; it went as `auto`.
- MiMo's thinking switch goes to the V2.6 series only, which is what Xiaomi's page names.
- MiniMax M3 is asked to think with `adaptive`, the value its model page lists.
- Thinking off and on reaches GLM-4.5 too.
- InternLM's Intern-S2 is offered; the S1 ids, which InternLM now forwards to it, are marked ended with it as their successor.
- Ant Ling's Ling 3.3 Flash, 3.2 Flash and 3.2 Air are offered.
- Ant Ling's retired 2.6 models are marked ended with their replacement, and 3.0 Flash ends on 31 December.
- The Kimi K2 rows still work for accounts that have them, so they are no longer marked ended.
- iFlytek's Max-32K and Pro-128K take an output limit up to 32,768, as iFlytek states; a larger host limit was refused before the request.
- CLOVA Studio is no longer sent `stream_options`, which it lists as unsupported.
- CLOVA Studio is asked for the model's full answer when the host sets no limit; its own default is 512 tokens.
- Sarvam is asked for the model's full answer when the host sets no limit; its own default is 2,048 tokens.
- Thinking off reaches Sarvam, as the explicit `reasoning_effort: null` it documents.
- Thinking off and on reaches SiliconFlow's Qwen3 and the other models it lists.
- Thinking off and on reaches Ant Ling's Ling 3 models.
- Thinking off and on reaches LongCat.
- Thinking off and on reaches InternLM as `thinking_mode`.
- InternLM answers whole when tools are declared, which it requires; a tool turn was asked for as a stream.
- iFlytek, InternLM, SiliconFlow, LongCat and Sarvam get the output limit as `max_tokens`, the only field they define.
- An iFlytek Spark refusal is shown, and a history too long asks for compaction; it read as a cut stream.
- iFlytek Spark is asked for its tool calls in the array form (`tool_calls_switch`); without it a call came back as one object and was not run.
- MiniMax's status envelope is read on MiniMax's own answers only.
- A MiniMax refusal sent as a single JSON document is shown instead of reported as a cut stream, and StepFun's cache hits are counted as cache reads instead of fresh input.
- Kimi K3.2 Flash is offered on both Moonshot platforms (no price stated yet), and the K2 models there, closed to new accounts, carry their expected end.
- Doubao reasoning models are asked for a full answer when the host sets no output limit (Ark stopped the answer at 4,096 tokens); a host's limit above 65,536 goes as `max_tokens`. StepFun gets its limit as `max_tokens`.
- Moonshot and MiMo on the Messages protocol get the key as `Authorization: Bearer`, as they document. MiMo's `content_filter` and `repetition_truncation` endings are read as a refusal and a cut-off answer, and a forced tool choice goes as `auto` on MiMo, and so does a named tool on Moonshot's Messages rows.
- A tool loop on Tencent TokenHub's `hy4` and `hy4-flash` and on Doubao's Seed 1.8 and 2.x models gets its `reasoning_content` back, and Ark's `encrypted_content` is kept and returned with it; neither was sent.
- A forced tool choice goes as `auto` where the maker refuses or ignores it (Zhipu and Z.ai; DeepSeek, Alibaba and Tencent TokenHub while thinking; MiniMax before M4), and the model rows say so; the permission review there still counts only the verdict tool's call, never a text reply.
- Thinking off and on now reaches DeepSeek, Zhipu and Z.ai, Kimi, MiniMax, Xiaomi, Doubao/Ark and Alibaba through each one's own switch; it was not sent, so these models went on thinking. Thinking on is no longer refused for models without effort levels, and Z.ai keeps the replayed reasoning of GLM before 5.4.
- Zhipu and Z.ai, Kimi, Alibaba and MiniMax refusals are read by their own codes: an empty account or a used-up plan is no longer retried as a rate limit, Alibaba's per-minute token limit is retried instead of reported as an empty account, a prompt too long asks for compaction, and a MiniMax refusal without an HTTP error is shown.
- DeepSeek and Z.ai: an answer the provider cut off (`insufficient_system_resource`, `aborted`, `network_error`) is an error, `sensitive` is a refusal and `model_context_window_exceeded` asks for compaction. They were reported as finished answers.

## 0.0.164

- OpenAI adapters: a turn whose reader leaves while a retry waits, or while the request is still open, ends that work, as on the other adapters.

## 0.0.163

### Providers

- Every request that expects one document (sign-in, model lists, token counts) ends when the provider stalls halfway, and a refusal is reported even when its text never finishes.
- Stop and the header deadline hold even when the host's transport ignores its signal, and Stop takes a waiting Codex turn out of the line.
- After two full waits without an answer, the second on a new connection, the turn ends with a plain message.
- A Codex usage window longer than a minute is reported with the time it ends.
- Bedrock: throttling sent as HTTP 400 is a rate limit, a stalled reply without streaming ends, and malformed output is an error before any of its tool calls runs.
- Gemini: blocked, malformed and unfinished answers are told apart from finished ones.
- Chat Completions: a refusal is shown and reported as one. Responses: text that arrived in part is completed from its final copy, and two different sets of arguments for one call are refused.
- A repaired history is kept for the model that needed it. A refused xAI renewal asks for a new sign-in, and device sign-in stops when its code expires.
- Refusals say what to do next.

### Tools

- Edit and NotebookEdit leave a file that is not UTF-8 as it is and say so.
- The line diff of a large file is bounded. A patch's final blank line matches only at the end of the file, and a case-only rename that fails still reports the saved edit.
- Grep builds only the asked page and counts Windows lines without their carriage return. Its numbers and Read's must be whole.
- Read keeps characters whole at its line cap and shows each notebook cell's id.
- TaskOutput reads only the start of a large file and ends with the turn.
- Command output is decoded across chunks. Scripts are told where the full output is.

## 0.0.162

- Claude on Google Cloud: provider `vertex-anthropic`, with the sign-in Gemini on Vertex uses and a place on the connection (`global`, `us`, `eu` or a region). Fifteen models and two fast modes, each with its limits, cache rules and the price of its place. See the [table](docs/vertex-claude.md).
- Gemini on Vertex reaches Google's `global`, `us` and `eu` places at their own addresses. An access token its host has renewed is used from the next request on.
- After a change of network, a request to a model no longer waits on a dead connection. Connections are kept for requests that follow each other, and given up after a failed attempt, half a minute without use, or when none of the computer's addresses is left. A running answer isn't touched. Each attempt without an answer leaves one line in the log, without contents.

## 0.0.161

- Google's live transcription sends its key in the request header, never in the address, and also works through a host's own connection.
- When a provider rejects the shape of an earlier exchange before answering, the session can send a simpler copy and remember the accepted form. Compaction uses the same repair. No tool runs again and the saved conversation stays intact.
- Chat accepts complete calls with changing or missing ids, reused slots, split names or a missing finish reason before the end marker. A text answer survives a stray tool finish.
- A damaged event inside a function call cannot turn incomplete arguments into a runnable call.
- Mixed line endings no longer join two streamed events. A gateway that returns an error page instead of a stream is identified as such.
- Meta and Z.AI Messages use the documented bearer header for a model API key.
- Azure OpenAI accepts a v1 base URL directly for model listing, credential checks and Responses. A resource key uses the same header on all three.
- DeepSeek, Mistral and GLM requests use the host's output limit field even on reasoning models. Mistral receives only the stream flag its chat API declares.
- Messages and Converse accept complete inputs even if the host misses a block close. A Messages host can supply the input on the opening block, and Gemini uses just one candidate.
- Responses keeps text and tool calls delivered only in the final answer. A complete streamed input survives a reformatted final copy or a missing item close. A partial input still needs a matching suffix.
- Chat Completions and local models keep parallel calls separate when indices are missing, accept a late tool name and use only the first answer. An ambiguous fragment ends the turn before a tool can run.
- A malformed request refused on a Responses socket is no longer repeated over HTTP. Errors inside an answer carry the provider's reason and stop the stream once.
- A refused request keeps its HTTP status if the connection closes during the explanation. Fast mode stops on account and billing limits.
- A busy provider's millisecond or fractional wait and Google's retry delay are honoured before the next attempt.
- Reopening a parallel batch keeps later tool results even if the first result came with a note.
- When Gemini takes over during a tool loop, it receives the documented marker for calls imported from another model. The original model's saved state is unchanged.
- An empty reply or an answer cut after reasoning no longer leaves empty text or an isolated reasoning item on later requests. Empty tool results still answer their calls.
- Switching to Messages, Bedrock Converse or Mistral can replay calls with IDs from a different provider. A compatible ID is used for both the call and its reply without changing the saved conversation.
- A long sequence of tools can compact more than once in the same turn, even when earlier prompts still fill the retention window.
- A saved conversation now sends the same summary before and after reopening. The next compaction carries that summary forward once, so details survive restarts.
- When a conversation has an extra tool result or a missing reply, reopening and sending can continue. Requests keep each real result with its call, mark unanswered calls interrupted, and report repair kinds without logging the conversation.
- Compacting again after reopening or forking keeps the same prompts and replies in order. Resuming at a named entry also restores the messages kept across an earlier compaction.
- A tool call with unreadable JSON arguments gets an error result without running the tool or its hooks. Other complete calls in the batch can still finish.
- Compaction keeps parallel calls stored in separate entries together, even when their results share a message with ordinary text. Changing effort also leaves those results beside their calls.

## 0.0.160

- A tool that returned a picture and then failed no longer stops the conversation. Claude takes only text in a failed result, so the picture now follows the results of that turn. Conversations that already hold such a result go on. The same on Bedrock.

## 0.0.159

- A compaction no longer cuts a tool round in two. A tool list kept beside the transcript was counted as one of its entries, so the kept part could begin with a result whose call was gone, and the provider refused that request and every later one. A session that was cut this way repairs itself when it is next opened.
- A compaction keeps as many of the person's turns as it says: the engine's own tool-list entries no longer count as turns.

## 0.0.158

- Command answers keep the exit line and report sandbox exceptions without repeating the ordinary sandbox label. Time limits, cuts and saved output now say how long, how much and where to continue. Read resumes at the first unfinished line after a character cut.
- Grep adds the total rows found before pagination, counting files in count mode and including context in content mode. A scan that timed out or skipped oversized files gives a lower bound. Hosts filtering hits should omit the total on filtered pages.
- Task reports say `stopped` and give tokens, tool uses and elapsed time before the result. Host status patches and usage fields are unchanged. File, search, agent and memory messages give shorter next steps. Compaction recognizes the earlier transcript note too.
- Claude on Amazon Bedrock has separate choices for global, geographic and single-Region inference. Saved short IDs still work. Claude slots prefer global by default and keep a chosen geography. Sonnet 4.6 can return 64,000 tokens. The catalog gives the retirement dates and replacements for Sonnet 4.5, Opus 4.5 and Opus 4.1. See the [profile and price table](docs/bedrock-claude.md).
- The coding agent over ACP accepts pictures from the first message on. `query` takes a string or `{ text, images: [{ mimeType, data }] }` (base64) for a single turn or for each item in a prompt stream. Pictures stay with the message on resume. A picture sent during a tool round waits for its own turn.

## 0.0.157

- Models on Amazon Bedrock have prices, so a session on them shows a cost: Claude, Nova and gpt-oss-120b, from AWS's own price list of 22 and 23 December 2026 (input, output, cache read, and a cache write for five minutes and for the hour; Haiku 5.5 also over 100,000 tokens). An id that begins with `global.` has the global rate; the other Claude ids have the regional one, which is a tenth more. Nova and gpt-oss cost more in most other Regions: their rows hold N. Virginia's rate and name the highest. A row can't hold a price per Region, so in AWS GovCloud (US) and for Nova or gpt-oss outside the US the shown cost can be too low. Claude 3.5 Sonnet v2 isn't in the list and stays without a price. The cache records of Claude on Bedrock now state the price of a five-minute write too (1.25 times the input rate).

## 0.0.156

- A Bash command started with `run_in_background: true` runs until it ends, is stopped, reaches the output limit or its session ends. It used to get the foreground's two minutes. An explicit `timeout` still limits a background command, up to two hours. The same applies to `exec_command`. Foreground commands keep their two minutes by default and ten at most.

## 0.0.155

- Claude on Amazon Bedrock is cached. Its instructions, the conversation's end and, after a long tool round, the end of the request before get a checkpoint (`cachePoint`), four at most, for five minutes or for the hour a conversation asks for. Bedrock caches Claude only where a request says so, and none did, so a conversation was paid for whole at every call. The hour's written tokens are read from the answer's `cacheDetails`. The current Claude rows on Bedrock say that they cache and how; `cachePoint.ttl` is a new word for how a longer life is asked for. Nova is sent as before.
- `Options.promptCacheSharedWith`: the session id of the conversation whose prompt cache a session shares, for one its host copied from another and resumed. OpenAI and the Codex backend look a cache up by the session's id, so such a copy sent the same beginning and found nothing; now its requests name the copied conversation's cache, as a fork's inside the runtime do. Its forks follow, and on the Codex backend its other subagents. The life isn't taken over: give both the same `promptCacheLife`. Without the option a request is what it was.

## 0.0.154

- The catalog states how long each maker keeps a prompt cache: new optional field `promptCache` on a model row (`overlay/prompt-cache.json`), read on each maker's own page. How the cache works, its life and whether a read renews it, the longer lives a request can ask for with the price of writing them, the shortest prompt that is cached, and an announced change with its date (Gemini 4, 12 January 2027). What a page doesn't state is left out. A record is on 318 rows; the others haven't been looked up.
- `Options.promptCacheLife`: `"default"`, or `{ upToSeconds }` for the longest life the running model offers up to that time, for a conversation's instructions and its messages. `3600` is Claude's hour and leaves GPT's thirty minutes alone. A fork takes the life of the conversation it began in, every other subagent has the default, and a switch of model is followed. Without the option a request is what it was. `promptCacheTtl` keeps its meaning (the instructions alone).
- `Query.promptCacheLife()` says how long the running conversation's cache lives, and whether the maker states it. `promptCacheLifeOf(row)` of `@waifucave/clover-provider-catalog` gives the same for a conversation that isn't open. A ChatGPT plan states nothing: thirty minutes are reckoned with, which is an assumption and is marked as one.
- Cost: a write for an hour or for twelve is counted at its maker's own price. OpenAI's written tokens (`cache_write_tokens`) are read on the Responses API: from GPT-5.6 on they cost 1.25 times the input price and were counted as plain input, so the cost of such a session was shown too low. They also appear as `cache_creation_input_tokens` in the usage.
- The Codex backend: a subagent's requests go under its main conversation's id (`session-id` and `prompt_cache_key`), with its own as the thread's, as OpenAI's own client sends them.
- After a switch back to a model, its earlier tool list is taken up again while that model's own cache still lives (GPT: thirty minutes). It was five minutes for every model.

## 0.0.153

- A fork (`Options.forkSubagent`) asks the provider for its parent's cache. Its requests begin with the bytes its parent sent, but they carried a cache key of their own, which OpenAI and the Codex backend send to another cache. New optional field `TurnRequest.cacheGroup`: the parent's key, sent as `prompt_cache_key` and as Codex's `session-id`; `cacheKey` still says which conversation it is (`thread-id`, the WebSocket, a conversation header). Anthropic's requests are unchanged. Checked on the requests only: whether more tokens are answered from the cache was not measured.
- A fork's first words name the host's product, from its brand. They said "Winter" for every host.
- With forks on, an ordinary agent keeps `run_in_background`, so a turn can still wait for it, and the Agent tool's text says when a fork is worth it and that it costs far more than an ordinary agent. A deliberate difference from claude, which drops the input for every agent once forks are on. A fork itself always runs in the background, as before.

## 0.0.152

- A session whose settings say `sandbox.enabled: false` asks its host's `sandboxFor` for each shell command too (embedded runtimes, only where the host gives the function). The answer must say `enabled: false`; it may name outer launcher stages for that one command (Linux), which hand on to a bubblewrap that holds nothing back (`--dev-bind / /`, nothing unshared but the mount table), so a command with no sandbox can have a mount made just for it. Without a launcher the command starts as before. `sandboxForEnded` is called once per answer, as for a sandboxed command. An answer with a sandbox, an inner stage, a socket rule or a network namespace is refused there. A host that gives `sandboxFor` to such a session must now answer it.

## 0.0.151

- A session's first message no longer waits for ever on a git question. Its answer was read through a pipe until that closed, and on Windows any program another thread starts in the same moment (a plugin's server) inherits the pipe and holds it open for as long as it runs. The answer goes to a file now, git's own end is waited for, and past ten seconds the session goes on without it.

## 0.0.150

- Web: a video's captions are read in the language spoken before any translation (YouTube holds back its machine translations first), with a second try after a 429, a 5xx or a network fault, then the next track. SubRip, inline captions and captions in pieces are read too; an error page no longer counts as captions. They are asked for before a long download, and a video's chapters are in its document.
- Web: after a 403 or 429, as after a sign-in wall, a video's page, the video and its captions are tried once more with the person's own cookies for that one site, through the host's sign-in seam. `SignInWhat` has a new value, `captions`.

## 0.0.149

- Windows: the git questions a session asks at its first message run without a console of their own. In a host that has none, one was made for each (about 200 ms, in which the session's thread stood still), so the first request came seconds later.
- The provider packages no longer carry a copy of the model catalog inside: they use the catalog's own package. A session's thread loads one catalog and not two (8 MB less code to read at each start, and less memory for every open session).
- The coding agent over ACP: a call that was refused (by the person, a rule or a fence) is reported as failed. It was reported as completed, so a client said "wrote a file" of a file that was never written.
- `@waifucave/clover-agent-sdk/project-keys`: a project's keys (`compatibilityKeys`, `transcriptProjectKey`) without the model catalog, for a host's thread that answers only that. The main entry keeps them.

## 0.0.148

- Windows: an agent can keep notes in its project's memory folder. The rule that keeps the runtime's store closed has an opening for that folder (and for a workflow's kept script), which knew paths with `/` only, so each such write was refused there.
- Windows: the protected folders and files (`.git`, the settings folders, shell profiles and the like) are recognised by Windows' own paths, so a write to them is asked about as on the Mac.

## 0.0.147

(0.0.146 was tagged and never published.)

- Linux: a command leaves the project as it was. The protected folders that are made there so that a mount can hold them (`.vscode`, `.idea`, `.claude/commands`, `.claude/agents`, the project folder, `.git/hooks` in a repository) are taken away at the command's end: the ones this very start made, still the same and still empty. While a command runs they are there and held exactly as before; a mount needs its place.
- A folder another command holds stays until that one ends. Every command claims the empty folders it holds with a kernel lock on the folder itself, from before its sandbox is drawn until its end, across processes and homes; a start whose folder was taken away in between draws its sandbox again. What stays that way is noted in the home (`sandbox-runs/folders-*.json`) and goes at a later command's end or start, as do the folders of a runtime whose process died.
- A write root the runtime made stays, as before. Without a home there is no such note: a folder another command still held then stays, empty.
- Windows: a session with a folder re-opened inside a denied one (`allowRead`, `allowWriteWithin`; a session's memory folder in the host's closed home) answers. The check of links on the way climbed the path until `/`, which a drive's path never reaches, so its first file check never came back.
- Windows: the places in a session's sandbox settings are compared by Windows' own path rules (either separator, no letter case), for the file tools too.
- A tool the conversation still holds is not put into it a second time by another load. It is loaded again after a compaction took it away, after it was withdrawn, or when its definition changed.
- A session's start no longer stands still over git's answer: a program's answer goes to a file, with a limit, so nothing another thread starts in the same moment can hold it up (seen on Windows).
- Windows and macOS: a process knows its own session lease by its process number and start time, whatever the boot time says. Two threads that read the boot time a step apart no longer refuse the session as held by another process.

## 0.0.145

- `workflowAgents` (an option of a session): the host has a word in what a workflow starts.
  - `atOnce`: how many agents of one workflow work at the same time, in place of the runtime's own number. An agent over the session's limit of subagents waits for a place; the most agents of one workflow, 1000, stays.
  - `onStart`: the host is asked before each agent starts, with the workflow's id, the agent's id and label, and how many have started, work now and what the session used. Until it answers, that agent waits and those at work go on. A stop ends the workflow without a failure: no further agent starts, those at work finish, and the task is `stopped`, with how many ran in its result. A host that is gone counts as a stop.
  - With `onStart` each agent is a task of its own. Its `task_started` names the workflow's task (`workflow_task_id`), its own frames carry its id as `parent_tool_use_id`, and `stopTask` stops it alone. The model hears of the workflow only, as before.
- Without the option a workflow runs as before.

## 0.0.144

- A request that has to be sent again is told when it happens, on every provider: each `api_retry` frame comes before its wait, the first one at once. On Anthropic's messages and on Google they came together, once the provider answered or the last try was over, so without a connection nothing was seen until then. The frames' form, the waits and what a turn does after a retry are as before.

## 0.0.143

- Signing in to an MCP server: `oauth.callbackHost: "localhost"` makes the way back `http://localhost:<port>/callback`, for a service that lets an app registered with it name no other (Slack). It needs `clientId` and `callbackPort`. The listener then answers on both of that name's addresses, and a port that is taken on either is said. Without it the way back is `127.0.0.1`, as before.
- An app that registers itself with a service at sign-in is named MOSS there; it was Clover, the name before.

## 0.0.142

- `gitProgram` (an option of a session): the host names the `git` the runtime runs for its own questions, by an absolute path: where a project's instruction files end, the git state in the prompt, whether a folder is in a repository, and worktrees. On a Mac `/usr/bin/git` can start `xcodebuild` first, which takes seconds. Without the option it is the `git` of the PATH, as before, and an agent's own `git` in a command always is.

## 0.0.141

- Linux: a command writes in its own folder again when a protected file is missing in a folder between it and a larger writable one, such as a project in `~/Projects` while `~/Projects/node_modules` doesn't exist. That folder between is held read-only so that the missing file can't be made; until now the project inside it was read-only with it. The protected file is protected as before.
- When a write is refused because a folder is held read-only, the command's note says which folder and why, also when the command ends without an error.

## 0.0.140

- Linux: a command starts in its own folder, and writes there, when that folder lies in a larger one that is too full to look through whole, such as a project under a full `/tmp`. The larger folder is still read-only in that command, and what wasn't looked through in it still hidden. Until now the project went with it, and the command ended with "Can't chdir".

## 0.0.139

- A session whose last writer was stopped opens again whoever has that writer's process number now. macOS and Windows can give the number to a program of another user, whose start time the runtime couldn't read, and the session then looked open for as long as that program ran. The start time comes from the system's own process list now. A session another live process writes to is refused as before.
- A runtime that ends before it is up says why: `CLIConnectionError.reason` holds its own last fatal line, and an ACP session that couldn't be started or opened again is answered with an error, where it was a session that answered nothing.
- Deleting a session takes what the runtime keeps beside it as well: its permission journal, its approvals and its counters.

## 0.0.138

- `speechConversationHandlers({ models, auth, name })`: a live spoken conversation as the handlers a plugin exports, beside those for speaking and listening. The key stays with the host, whose keyed socket opens the line; sound and events come out as one stream, which can be taken up again where the host's own streams end sooner than a conversation. What goes wrong is one plain sentence for the person.
- A conversation whose key was refused says so with its status, and Fish Audio's "spending limit reached" is a `billing` error; it was `server`.
- Nothing here has been run against a real account.

## 0.0.137

- The model is told what a connected MCP server says about using it (its `instructions`), which was left out until now: once, and again when a server comes, goes or says something else. Each text is cut at 4,096 characters, as claude documents for its own; all together hold 32,000, and a server whose text no longer fits is named with its length. They are quoted, and under a heading that names the server and says that these are its words and not the user's. Only servers the session can use; a host's own in-process servers have none. It counts as `parts.mcpInstructions` in `Query.contextUsage()`. `mcpServerInstructions: false` leaves them out, for the session's agents too.

## 0.0.136

- `openConversation` speaks with Google's Gemini Live 1, over its Live Interactions connection. A server that is about to restart ends the conversation as its time, and another can be opened with what was said (`history`). Gemini Live Duplex 1 is listed and not built: it takes no text during a conversation, and no tool's answer after about 20 seconds, so an agent's answer has no way back to it.
- Nothing here has been run against a real account; the tests answer in the shapes the provider documents. Google's page describes the message that opens a conversation by its fields and shows no example of it.

## 0.0.135

- `Query.contextUsage()`: what a session's context holds now, for a host that shows it: the model, its window and the share it is made short at, the tokens the next request would hold (`counted` of them by the provider itself; what came after its last count, such as a large tool result, is estimated, and all of it after a compaction) and the parts they are made of: messages, system prompt, system tools, MCP tools, memory files, skills, agents. The parts add up. Tools that are loaded only when needed are listed beside it, each with its server. It only reads: no request goes out, and it answers at rest, during a turn and right after `compact()`; a resumed session that has sent nothing yet is estimated, and a new one gives `null`. Names, paths and counts, never content.
- `compactionRoom(tokens)`: the room to leave above the point where a conversation is made short, 33,000 tokens or a sixth of a smaller window. `compactionThreshold` still takes up to 1.
- `Query.compact()` rejects with the code `nothing_to_compact` when the conversation is short already; it was `compaction_failed`, as for a real failure.

## 0.0.134

- `openConversation` speaks the Realtime protocol: GPT Realtime 2.1 and 2.1 mini, Grok Voice 3.0 and Fish Audio Realtime 1 mini, by one adapter. Work handed to the host's agent is promised at once and told when it is done, once nobody speaks. Talked over, the player empties, and OpenAI and xAI learn how much of the sound was played.
- Conversation models say what they can be told (`settings`), and OpenAI's two their price by tokens; `conversationPriceAt` gives none for those. Eleven Realtime v1 Mini and Max are listed and not built: only a browser's way in is documented. A voice's turn that was talked over carries `cut`.
- Nothing here has been run against a real account; the tests answer in the shapes the providers document.

## 0.0.133

- A live spoken conversation: `openConversation({ model, onAudio, onAsk, ... })` in `@waifucave/clover-provider-runtime`. With Fish Audio Live 3 the person talks with the host's own agent: a turn that ended is an ask, the agent's text is spoken as it is written, talking over it stops the sound at once, and the host learns what was heard and what wasn't; a cough, or words to somebody else, cost the answer nothing. With GPT Live 1.2 and 1.1 the model talks by itself and hands work over, with what was said since the last time. The sound's clock, the answers' order, the price and one plain end (`time` when it lasted as long as one may) are the same for both. A host's socket says `time` through `keyedSocketDoor` too, which ends a conversation as its time and not as a fault.
- The catalogue of conversation models, `CONVERSATION_MODELS` in `@waifucave/clover-provider-catalog`: whose words are heard, voices, languages, the longest time and the price by the hour, read on December 23, 2026.
- Nothing here has been run against a real account; the tests answer in the shapes the providers document.

## 0.0.132

- The repository names its Bun in `.bun-version` (1.4.4, was 1.4.2 written out in each workflow): CI and releases read it, so the compiled runtime carries Bun 1.4.4. That makes the macOS platform package's program 27 MB bigger (75 to 102 MB, about 15 MB of it in the packed download), all of it Bun itself; it starts as fast as before. A host that takes the packages and not the program is no bigger for it. The Linux guest's review bundle stays on 1.3.14, the version of the base it is compiled onto.
- The keyed socket carries bytes where they are asked for: `KeyedSocketOptions.bytes`, `sendBytes` and `onbytes`, through `keyedSocketDoor` too, so xAI's and Fish Audio's live sound go through a host's socket. Without `bytes` a binary message closes it, as before. `waiting` says how much hasn't left yet, a host can hold the server back (`pause`, `resume`), and a socket closed because it was open for 65 minutes says `time`, which is no error. All of it is additive: the adapter interface stays at version 1.

## 0.0.131

- Text to speech, for a text that is still being written: `openSpeech({ model, voice?, language?, onAudio, onWords?, apiKey? })` in `@waifucave/clover-provider-runtime`, over Fish Audio, xAI, Google and ElevenLabs. Each sentence is spoken as soon as it is whole; `stop()` ends it at once, and `heard(seconds)` answers which words had sounded by then and which hadn't. `onWords` says when each word sounds, where the provider does (Google doesn't). All of it goes over HTTP, so also through a host's keyed fetch.
- `speechVoices({ model, search?, language? })`: a provider's voices to choose from.
- `speechSpeakerHandlers({ models, auth, name })`: a provider's speaking models as the handlers a speaking plugin exports: `speak` (a text as a stream of sound), `say` and `heard` for a text that is still being written, `ready` and `voices`. The key stays with the host.
- The voice catalogue, `VOICE_MODELS` in `@waifucave/clover-provider-catalog`: per model its price by bytes, characters or sound (with the day it changes: Google's doubles on 2027-01-01), languages, timing, sources, and the announced end and successor: OpenAI's three end on 2027-01-06 and Fish Audio's S1 after 2026-12-31. OpenAI's are listed for that and never built. `voiceModelEnded` and `voicePriceAt` read them for a day.
- A plugin's `auth` entry can place its key in `xi-api-key` (ElevenLabs), which is taken out of answers and off redirects as the others are.
- Nothing here has been run against a real account; the tests answer in the shapes the providers document.

## 0.0.130

- xAI: a request with the person's own API key goes to `https://api.grok.com/v1`, the address xAI's documentation names now. The older `https://api.x.ai/v1` still answered on 2026-12-23. An address a person set stays. The sign-in with a subscription is unchanged.
- The `message_delta` stream event carries `usage.output_tokens`, as the Messages stream has it: the tokens the request's model wrote. A host can add them up while a turn runs. Left out where the provider gives no count before the end.

## 0.0.129

- 0.0.128 was tagged but never published; this release holds everything listed under it.
- Linux: a sandbox that stopped before the command ran is always set up again. Now and then its report was judged before it had been read to its end, and the command failed with bubblewrap's words.
- Claude: a deferred tool that was withdrawn in a conversation (its server went away for a moment) and is loaded again is offered again with a `tool_addition`, the one way back the mid-conversation page documents. Before, only the load's own result named it.
- The local model engine says `off` once its process has ended; until then `stopping` (new in `LocalEngineState`). A turn that comes in between waits for it: before, it could start a second copy beside the first, or be refused for want of memory the first was about to give back.

## 0.0.128

- A session whose host brings its own search tool (`hostToolSearch`) is told of its deferred tools under that tool's name, never `ToolSearch`.
- A command started in the background no longer points to the deprecated TaskOutput.
- macOS: what the sandbox stopped is reported for a background command (with its end) and for a command that ends well (its refused writes), not only for a foreground command that failed. The host gets the refused writes as data, never out of a command's own output: `sandbox_stopped_writes` (`{ operation, path }[]`, at most 50) on the PostToolUse and PostToolUseFailure hook inputs and on a background command's `task_notification`. Cost: about 2 ms at the end of a command that ends well, and one `log stream` process for as long as a background command runs.
- An ended model names the model that takes its place: `successor` on a `deprecated` catalog row, read from the vendor's own page, and `successorOf(catalog, key)`. Filled in for every ended row of Anthropic, OpenAI, Google (Gemini API and Vertex) and xAI, and for OpenRouter's Grok Build 0.1. xAI names none for Grok Build 0.1; its models page names Grok 4.7 for code, so that row says `inferred`.
- A model with an announced end carries the day, `endsOn` (OpenAI, Anthropic, Google), and its successor; `modelEnded(row, now)` and `successorOf(catalog, key, now)` count it as ended from that day on, without a new catalogue.
- Speech to text for a recording: `transcribe({ model, audio, format, language?, apiKey? })` in `@waifucave/clover-provider-runtime`, over OpenAI (GPT Transcribe), Google (Gemini Transcribe 1), xAI (Grok Transcribe 2), Fish Audio (Transcribe 2) and OpenRouter. It answers the words, the language, the length and the cost. A host that keeps keys to itself runs it inside its keyed fetch (`keyedTransport`) and passes the placeholder instead of the key.
- `speechListenerHandlers({ model, auth, name })`: a speech model as the `listen` and `ready` a listening plugin exports, as `modelAdapterHandlers` is for a model plugin. The key stays with the host, and what goes wrong is one plain sentence.
- The speech catalogue, `SPEECH_MODELS` in `@waifucave/clover-provider-catalog`: per model its limits, languages, price per hour of sound (with the day a price changes), its live sibling and the pages it was read from. It is a list of its own: none of these models can be picked for a session. `SPEECH_KEY_ONLY` names the sign-ins a provider's pages don't allow for it (the Grok account).
- Live sound: `openTranscription({ model, sampleRate, onWords, language?, apiKey? })`, over the same providers but OpenRouter: samples go in as they are spoken, the words so far come back each time they change, and `finish()` answers with all of them. Through a host's keyed socket only OpenAI's runs today: that door carries text and places keys in headers, while xAI and Fish Audio send bytes and Google takes its key in the address. The others say so.
- Nothing here has been run against a real account; the tests answer in the shapes the providers document.

## 0.0.127

- A resumed session has its task list again: it is rebuilt from the TaskCreate and TaskUpdate calls in its transcript, with the same ids, across compactions and with its subagents' tasks.
- Linux: a command starts even while settings are being saved. A sandbox that stopped before the command ran is set up again, at most five times in all; a command that started is never run twice.

## 0.0.126

- New models: Claude Opus 5.6 and Sonnet 5.6, GPT-6.3 Astra and its fast mode, Gemini Helium, GLM-5.4, MiniMax M4, Kimi K3.2 Flash, Mistral 5 Flash and Nano, Muse Ember 1.1, Step 5, LongCat 2.5, Doubao Seed 2.2 Turbo and others, on the providers that sell them. 148 rows are marked deprecated and 83 prices corrected; no row is removed.
- Short names moved: `opus` and `sonnet` mean the 5.6 models, `astra` GPT-6.3 Astra, GLM `strong` GLM-5.4, Qwen `max` Qwen4-Max. Two slots have new names: Muse `contributor` is `ember`, MiniMax `m2.7` is `flash`.
- Claude Opus 5.6 needs an organisation that allows 30-day data retention; with zero retention, name Opus 5.5.
- Bedrock: a Claude model's effort goes in `output_config`, its thinking is adaptive and sent back unchanged, and a forced tool choice goes as `auto` where AWS accepts only `auto` and `none`.

## 0.0.125

- The local model: stopping the engine while another stop is under way waits until its process has ended.

## 0.0.124

- The local model (provider `local`): the runtime runs a language model itself on the person's computer, with no account, other app or network; streaming, tools, pictures, stopping and the context limit as with any provider. The engine is llama.cpp's own server, pinned; the model is the host's (`LocalModelPin`, `localModelCatalog`), staged beside it by a build (`stageLocalEngine`). It starts at the first request and is let go when idle; a host may have what it read of each chat kept, so coming back to a long one doesn't wait (`docs/local-model.md`).
- `Options.toolDescriptions`: shorter words for a session's tools, their schemas and checks unchanged.

## 0.0.123

- Web package: a public X post's pictures; a WeChat Channels post's text, author and date beside its video, and alone for a text-only request; the video versions a site offers are chosen by height and frame rate.

## 0.0.122

### `@waifucave/clover-web/signin`: the person's own sign-in for a site

- A third entry of the web package, moved from MOSS's sign-in plugin: finding the person's browsers (`defaultBrowser`, `browserOrder`), one site's cookies from one of them as a jar (`exportCookies`, `readSiteCookies`), a site's sign-in page opened in that browser (`openSiteSignIn`), `signInSeam(...)`, which answers the media entry's `SignInSeam`, and `WeChatSession`, the yuanbao.tencent.com session source for WeChat Channels. The root and media entries never import it; nothing in the package calls it by itself.
- The behaviours are MOSS's, unchanged: cookies are asked for only after a site refused, one site's cookies only, never a whole profile; the one temp jar a read writes is removed before it answers; Safari is never read; at most one read may ask for the Keychain, and the host's `announce` runs before any read (without it nothing is read). The browser's store is read by yt-dlp, run by the host's runner (`Outside`); the entry reads no database, decrypts nothing and adds no dependency, under Node and Bun alike.
- The media entry's seam gains two optional fields: `SessionSource.fetch` (every yuanbao call that carries the session goes through it; the media download stays on the public fetch with no cookie) and `SignInSeam.cookieFetch` (a post reader's retry with the person's cookies). `SessionSource.readsBrowser` lets a WeChat resolve ask the browser when the session it has was refused, or when it has none (then on the first call, after `announce`).
- Reddit, with the host's seam and cookie fetch: refused without a sign-in, the post JSON is retried once with reddit.com's cookies (the post, its body, pictures and first 100 comments). Not proven against Reddit yet: it needs a signed-in check. X never asks for cookies: no request the reader may make is known to use them (X's own post API also wants its web app's built-in key, which is not sent). yt-dlp's info step gives an X post's text, author and time but no picture addresses, so the X reader stays on oEmbed and its document says to open the post in the browser tool for its pictures.
- The first line the person is told names what is fetched ("for this video", "for this post", "for this page"); `SignInSeam.cookies` takes it as an optional second argument (`SignInWhat`). yuanbao rejecting a session partway through now says the person has to sign in to yuanbao.tencent.com again.

## 0.0.121

### `@waifucave/clover-web/media`: WebFetch's media half

- A second entry of the web package, moved from MOSS's web plugin: an image, video, audio or HLS address saved to a file; a page's declared media (meta tags, JSON-LD; with `"all"` what its `<main>`/`<article>` holds) found and saved, 1 video and 4 images by default, 3 and 10 with `"all"`; a known video site's video through yt-dlp, WeChat Channels through its own resolver, a direct video link as a background download job of Range requests. The root entry does not import it and keeps its size.
- The host passes everything outside the package: the fetch, the temp folder, the blocked-domain list, the size caps, the sign-in seam, the helper programs' paths (`programs()`), and optionally its own name and where its video limit is set (`words`). The package carries no program and never downloads or looks for one; without `programs()` a video site answers `unavailable`.
- The protections are MOSS's, unchanged: https upgrade and the unfetchable and blocked-domain checks before any request, on every media address; the 2 GB disk-space floor; download jobs remove only their recorded paths, after an `lstat`, never through a link; a run kills only the child it started.
- The ported engine's MIT notice is in the package's `NOTICE`, the programs' licences in `THIRD-PARTY.md`; both are in the published files. Runs under Node >= 20 and Bun.
- Documents (`pageDocument`, `readPost`, `isPostAddress`, `videoDocument`): one address as one whole markdown document with facts beside it; images as addresses, nothing saved. Post readers for Bluesky (its public AppView), X and Reddit (their public oEmbed answers); what a site gives only to a signed-in reader is said in the document. A video's page through one yt-dlp info run, with comments and a captions transcript.
- `ExaSearchResultItem.image`: the image Exa associates with a result, when it is an https address; nothing is fetched for it.
- `viaYtDlp`'s `document` option: the file and its document from one yt-dlp read. `viaWeChat` and `viaDirect` take the settings asked for: `audioOnly` copies the sound track out with the host's ffmpeg (stream copy, never a re-encode); size and frame rate apply where the site offers several versions (a seam; WeChat offers one today); `settingsNotApplied` names exactly what could not be applied, and the full file is then kept.
- `buildWebFetchMultiDigestRequest` (with `digestShares`, `webFetchMultiDigestPrompt`): one question over several fetched documents, the budget shared fairly; the one-document request is unchanged.

## 0.0.120

### Per-call concurrency for in-process tools

- `McpSdkServerConfig.concurrentCalls` (`{ <tool>: (input) => boolean }`, beside `concurrentTools` and `toolLanes`): a host can declare, per tool of an in-process (`sdk`) server, a synchronous pure function of a call's input that decides whether THAT call runs beside the round's other calls -- for a forwarding tool whose safety depends on the inner call its arguments name. Exactly `true` runs concurrently (up to 10 at once); `false`, any other value, or a throw is serial, and the throw is swallowed there, never failing the call. Asked after `readOnlyHint` and after a tool's lane (a laned tool stays in its lane), and before the blanket `concurrentTools` declaration. Scheduling only: it never makes the tool read-only anywhere else, and an external server, a plugin and a built-in have no way to declare it. The answers are functions, so they do not cross the `--config-json` wire to a spawned runtime, which schedules such calls serially; they take effect where the runtime runs in-process with the host's config. The same per-call answer decides the shared side of the `exec` lock for a nested call.

## 0.0.119

### Path keys without starting git

- The project keys (`compatibilityKeys`, the session and memory folders) find the repository root by reading git's own files (`.git` folders and files, `commondir`, `worktrees/*/gitdir`, the repository's `core.worktree`) instead of running `git`. Nothing in the computation starts a process, so it never waits on one. Results are the same for an ordinary checkout, a linked worktree, a submodule, a `--separate-git-dir` checkout and a folder in no repository; `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES` and `GIT_DISCOVERY_ACROSS_FILESYSTEM` are honoured.
- A result is kept for 5 seconds per folder (at most 256 folders), so repeated calls read nothing.
- New export `gitDiscover(cwd)`: `{ gitDir, commonDir, worktreeRoot }` or `null`, with the same rules, for a host that needs the repository's folders without running git (type `GitDiscovery`).

## 0.0.118

### `exec`: top-level tools and groups

- With `execTool` on, the model calls directly only the tools that change the turn, end it, wait for the person or put text into the conversation (for example `exec` itself, asking the person, plan mode and the plan, skills, agents and messages, worktrees); every other tool is called from inside `exec`. With `exec` disallowed or left out of the tool list, the session keeps the usual tools.
- On OpenAI Responses the top-level tools go out as namespace objects (`functions`, `collaboration`); on other providers as `group__tool` names. The renaming happens only at the provider boundary: hooks, rules, frames and stored sessions keep the plain names. The adapter interface's tool entries gain an optional `wireGroup`; adapters that don't read it are unaffected.
- An "always allow" from an `apply_patch` card saves a rule that names each path literally.

### A shell-task kit for hosts

- `createShellTasks(deps)` gives a host the runtime's own `exec_command`, `write_stdin`, `stop` and `list` on one process table, outside a session's tool loop, with an injectable spawner and output folder. `remote()` registers a command that runs elsewhere and is fed through `onOutput` (now returning a promise that resolves when the output is written), capped at `maxStreamedBytes`.
- `stopAll()` / `dispose()` stop a kit's commands, local and remote, and release it; `stopAllShellTasks(sessionId?)` does the same by session or for every kit.
- Exported types: `ShellSpawner`, `RunCommandOptions`, `RunCommandResult`, `SandboxSettings`, `BackgroundTaskStatus`.
- `apply_patch` built from host-made tool deps without a path judge refuses the patch and changes nothing.

## 0.0.117

### `exec`: a script tool, off by default

- A new built-in `exec` runs a short JavaScript script in a sandboxed worker. Inside it, `tools.<name>(input)` calls the session's own tools through the same per-call path as a direct call (permission level, cards, hooks, read rules, sandbox), with the nested names `exec_command`, `write_stdin`, `apply_patch`, `view_image` and the rest of the name table. `ALL_TOOLS` and `describe_tool(name)` list what is callable; `text`, `image`, `audio` and `notify` emit output; `store`/`load` keep small values for the session in memory; `texts.<name>` carries long literal inputs beside the code.
- Input is JSON `{code, texts?, timeout?, max_output?}`. A script has its own time limit (2 minutes by default, at most 15); the clock pauses while one of its calls waits on a card. Output over the cap goes to a file and the result names it.
- Nested calls run in parallel with `Promise.all` under one lock per computer: commands and reads together, writes alone in call order, and calls on different computers never wait for each other. The host sets the attached computer with the `set_attached_computer` control and reports cards with `exec_card`.
- Nested frames carry `parent_tool_use_id` set to the `exec` call; `notify` is the new `system/exec_notify` frame.
- Behind the `execTool` option, off by default, and offered only where a sandbox can hold the worker. With it off the tool list is unchanged. `execManualNote` adds a host line to the script tool's manual.

### `apply_patch`

- A built-in in Codex's patch format (Add, Delete, Update with Move, `@@` context). Every operation is checked against the files before anything is written; then files are written one by one, and a failure names the files already changed and the one that failed. Line endings, a byte-order mark and a missing final newline are kept; a file that is not UTF-8 text is refused unchanged. It returns the changed paths.
- Opt-in only. `parsePatch`, `patchTouches`, `applyHunks` and `applyPatchOps` (over an injected file interface) are exported so a host can apply a patch elsewhere with the same checks and the same error texts.

### Bash: `workdir`, and input to a background command

- Bash accepts `workdir`, a folder for this call only; it never moves the session's folder.
- A background command started with `interactive: true` keeps its input open; the new `write_stdin({task_id, chars?, eof?, yield_time_ms?})` writes to it and returns what it printed since. `runCommand`'s spawn info gains `closeStdin()` beside `writeStdin`. Without the option, input stays closed as before.

## 0.0.116

### Bash and PowerShell: the call's live working folder reaches the host

- `canUseTool`'s options carry an optional `cwd`, and the `PreToolUse` hook input an optional `tool_cwd`: the absolute folder a Bash or PowerShell call will run in, which is the folder an earlier call's `cd` carried to (inside the allowed folders), else the session's folder. Every other tool names none, and a host that ignores the fields is unchanged.
- The hook input's own `cwd` is unchanged: it stays the session's folder. The fields are set for the host's PowerShell tool by name (the runtime has no PowerShell executor of its own).
- A Bash command that can change the folder (`cd`, `pushd`, `popd`) no longer runs beside the other calls of its round, so a call after it runs in, and is judged in, the folder it carries to. It stays read-only for permission; only its scheduling changes.

## 0.0.115

### macOS: fewer path filters on the read side of a command's Seatbelt profile

- The read side's create-and-remove block (each read-denied place and every folder holding it, kept in place) is drawn by the rule the write side already uses in the profile a command gets (`fitSeatbeltProfile`, `compact`): a filter is kept only where a later rule allows creating or removing (inside a write root or a Unix socket root, an entry of the per-user temp folder, `/dev`) or where the place holds a write root, the temp folder or `/dev`; elsewhere `(deny default)` refuses the same. On MOSS-shaped homes, 811 path filters become 472 at the read-only level, 862 become 523 at accept-edits, and 1,511 become 1,261 at automatic with the home given as its entries (unchanged, 1,552, with the home as one root).
- The same verdict for every path: the probe table (`profile-verdicts.darwin.test.ts`) now also reads, lists, writes in, renames and removes every read-denied place, two read-denied entries of the per-user temp folder, a read-denied folder holding a write root and the temp folder held by a read deny, and renames every folder holding one; recorded on the code before this change, it gives the same answers after it.
- `buildSeatbeltProfile` without `compact` is unchanged.

### Bash: a command that exits nonzero is a tool error

- Bash: a command that exits nonzero, or is killed by a signal, is a tool error (`isError: true`), with `[exit N]` in its text as before; hooks see it as `PostToolUseFailure`, not `PostToolUse`.
- Unchanged: exit 0 is not an error, even with processes left behind (the left-behind note stays in the text, and a nonzero exit with processes left behind is an error); a timeout, a stop and a stream kill report in the text alone; a background command's finish notice and `TaskOutput` read as before.
- A failed Bash result now carries the error mark, so a count of completed tool results that leaves out errored results (the engine's own switch notice) no longer includes it. The count only words the "what carries over" line; it never decides whether a switch is warned.
- A PostToolUseFailure hook may return `updatedToolOutput` (and `updatedMCPToolOutput`) to replace a failed tool's result text, as a PostToolUse hook can; a hook that rewrote a failing Bash's text before keeps doing so. The replacement applies to a tool that returned a failure, not to one that threw.

### An interrupt ends the turn's provider request at once, on every transport

- An interrupt sent right after a message, before that message's turn has started (queued behind a turn that has written its result, or still being set up), ends that turn as interrupted, with no provider request. Only the oldest message already read when the interrupt arrives is ended; an interrupt while idle, with nothing read, still does nothing, and never ends a message sent later. An interrupt during a running turn is unchanged: it ends that turn, and a message queued behind it still runs as its own turn.
- A host-served model adapter: an interrupt that lands while the call is still being opened now cancels it (`model_adapter_cancel`), instead of leaving the host's request to run until its stall window ends.
- `boundedFetch`: an abort after the headers also aborts the signal the transport was handed, besides cancelling the body, so a host's own fetch drops the request whichever of the two it honours.
- `parseSse`: a signal aborted between reads ends the stream before the next read, instead of waiting out the stall window.
- Compaction and the `advisor` tool: their provider requests carry the turn's signal, so an interrupt stops them; an interrupted compaction ends the turn as interrupted. `/compact` keeps its interrupt in place while it runs.
- A subagent stopped before its next turn has started (`TaskStop`, or its session ending right after a resume) no longer runs that turn.

## 0.0.114

### Session leases: a reused pid no longer holds a session on macOS and Windows

- On macOS and Windows a session lease whose process is gone is taken over even if its pid was reused. A lease now records the process's start time (macOS: `proc_pidinfo` start time and `kern.boottime`; Windows: `GetProcessTimes` creation time and the boot time), as Linux already did with `/proc`, and a live pid with a different start time reads as another process.
- Unchanged: a lease with no identity (an older runtime's) is judged by its pid alone on macOS and Windows and still needs the host's confirmation on Linux; a lease whose start time cannot be read now counts as held; a lease written on one OS is never taken to match a process on another.
- An older runtime on macOS or Windows reads a lease this one wrote as unreadable and takes it over; run one runtime version per session store.

### macOS: a sandboxed command's Seatbelt profile applies faster

- `sandbox-exec`'s time to apply a profile grows faster than the profile's path filters (measured on macOS 15: 472 filters 78 ms, 1,624 filters 1,025 ms, 3,160 filters 4,076 ms), and a host with many deny paths drew many filters that decide nothing. The profile a command gets (`fitSeatbeltProfile`) now leaves them out (`pruneSeatbeltProfile`): a filter repeated in a later rule of the same action, operations and modifiers is written once, at its last place; a `literal` or `subpath` filter that a `subpath` of the same rule, or of a later rule of the same kind, holds is left out (only the order of rules of one kind decides between them, as Seatbelt takes the last matching rule); and it is always drawn `compact` (before, only past the filter budget). On a MOSS-shaped home at its automatic level, 2,401 path filters become 1,552.
- The same verdict for every path: a table of probes under the real `sandbox-exec` (`profile-verdicts.darwin.test.ts`, MOSS-shaped homes at every level, with and without their secret places spelled in any letter case) gives the same answers as before for each write and read deny, the renames of every enclosing folder, the control-plane and run-later places, the per-user temp folder and `/dev`.
- `buildSeatbeltProfile` is unchanged (the recorded corpus renders byte for byte as before).

## 0.0.113

### Model plugins: a keyed WebSocket (`AdapterContext.socket`)

- `AdapterContext.socket?: KeyedSocketOpen`, an optional member (the interface stays version 1): `socket(url, { headers?, protocols?, signal? }, { auth?, idleTimeoutMs? })` opens a text WebSocket to one of the plugin's `network:` hosts with the named `auth` entry's key on the handshake, where the entry's placement says. Absent, an adapter makes every request over `fetch`. New types `KeyedSocket`, `KeyedSocketInit`, `KeyedSocketOptions`, `KeyedSocketOpen`.
- `createKeyedSocket(config)` is the reference, with `createKeyedFetch`'s config: `wss:` only (plain `ws:` only to loopback), host and port declared, no user info; a socket that sets its entry's header is refused `credential_header`, one that sets a header the handshake owns (`host`, `connection`, `upgrade`, `sec-websocket-*`, `content-length`, `transfer-encoding`) `refused`; no extension (compression) is offered; nothing of the handshake's answer is handed over but the agreed sub-protocol; a 3xx is `redirect_refused` and never followed; a 401 is retried once with a newer token; a refused handshake's `KeyedFetchError` carries its HTTP status (`status`) and nothing else. One idle watchdog re-armed by every data frame either way (default five minutes, a socket's own `idleTimeoutMs` held to 1 s - 30 min, the same limit bounding the handshake) closes with 1001 and `idle_timeout`; a socket lives at most 65 minutes. Text only (a binary message closes it with 1003), at most 16 MiB per message either way (`send` returns false over it, nothing sent).
- It runs on a small RFC 6455 client of its own over `node:net` / `node:tls` (ALPN `http/1.1`): masked frames, fragments reassembled, pings answered, the close handshake waited for at most 2 seconds. Once a server breaks a rule (an oversize, binary or malformed frame) nothing more it sends is read while the close runs out.
- Message text is handed over as it came, as the keyed fetch hands over a body: the runtime redacts no frame (a host that shows one masks its text).
- A handshake header line (the key included) carrying CR, LF or NUL is refused before anything connects (a key or token: `no_credential`, its value never named). A message that starts with U+FEFF arrives with it. The keyed bridge keeps messages that arrive before its consumer sets `onmessage` (up to 16 MiB in all) and delivers them when it does. A close the server starts is answered and flushed before the connection is dropped.
- The keyed fetch's shared rules moved to `adapter-interface/keyed-rules.ts`; `keyed-fetch.ts` re-exports every name, unchanged.
- A family adapter run keyless on the keyed fetch (`modelAdapterFromProviderAdapter`) gets a socket door when the context has `socket` (`runWithProviderSocket` / `providerSocketDoor`, a store of its own beside `runWithProviderTransport`): the call's credential placeholder comes off the handshake and the `auth` entry is named instead, exactly as for a request. `providerAdapterFromModelAdapter` builds `socket` from the same hosts and token source as `fetch`; `modelAdapterHandlers` takes it from the plugin API's `net.socket` when the host offers one. An adapter in a process of its own (Bedrock, which signs) gets no socket. No adapter uses the door yet.
- The conformance kit asks any keyed socket the same questions: `runKeyedSocketConformance`, `KEYED_SOCKET_CASES`, against a loopback Responses WebSocket fake (`responsesWsFake.startResponsesWsFake`). The model adapter cases accept `socket` as a context member.
- Proven on loopback only (`ws://127.0.0.1`); the `wss:` path is checked through the connect seam, not against a TLS server.

### Codex and Azure: the Responses WebSocket mode, also through a model plugin's keyed socket

- A model plugin's adapter now takes the WebSocket mode through its keyed socket. A call that runs on the keyed fetch with a socket door in scope (`ctx.socket`, see above) opens the conversation's socket through the door. Before, such a call never opened one.
- The socket is known by its headers without the call's credential placeholder, so the turns of one conversation share one socket and chain. Before, a plugin's placeholder was fresh every call, so no two turns could ever have shared a socket.
- Without a door, a call on the keyed fetch still runs over HTTP. `websocket: { enabled: false }` turns the mode off through a door too.
- Codex (ChatGPT sign-in, `winter.codex-oauth`): the `codex-oauth` row takes the mode (`websocket: "responses"`, `continuity: "previous-response"`), at `wss://chatgpt.com/backend-api/codex/responses`.
  - The handshake carries `OpenAI-Beta: responses_websockets=2026-02-06` (`CODEX.socketHeaders`, from codex-rs's own client, `codex-rs/core/src/client.rs`) in place of the HTTP request's `responses=experimental`. The HTTP request is unchanged.
  - History is rendered with the options the request is sent with.
  - `CodexAdapterOptions.websocket` (`enabled: false` turns it off).
- Azure (`winter.azure-openai`), the preview surface only (`apiVersion: "preview"`): the `azure-openai` row takes the mode. Its endpoint is the user's own, so the socket goes to the `wss:` form of the turn URL, `wss://<resource>/openai/v1/responses?api-version=preview`, with the request's own key header. Only a remote `https:` endpoint is used, never a local one. `AzureAdapterOptions.websocket`. The classic deployment path has no socket.
- Catalog rows: a row with no `defaultEndpoints.api` may take `websocket: "responses"` only when it requires the user's own endpoint (`requiresUserEndpoint: true`) or is on the Azure adapter (`winter.azure-openai`), whose endpoint is always the user's; any other row still needs an `https:` api. As an adapter option, `websocketRowsOf` gives such a row as `{ userEndpoint: true }` (`ResponsesWebSocketRow`).
- A Codex turn waits out a known subscription window before its socket request, as it does before an HTTP request. Before, the socket path skipped the wait.
- Two `previous_response_not_found` answers in a row for one conversation stop chaining it: later turns send their whole input, still on the socket.
- Two refused handshakes in a row for one provider and socket URL skip the socket there for an hour (`closeResponsesWebSockets()` forgets it). A handshake refused 401 or 403 through a plugin's keyed socket (a stale token, which only the HTTP path renews) is not counted and does not keep the conversation on HTTP: that turn runs over HTTP and the next tries the socket with the token then current. The platform's own socket never shows the status, so without a plugin every refusal counts. Both rules, and the not-found rule above, apply to `openai` and `xai` directly too; the HTTP they send is unchanged.
- Every failure falls back to HTTP as before, and a request over the keyed socket's 16 MiB limit runs over HTTP.
- A plugin host turns the mode off with `familyModelAdapter({ ..., websocket: { enabled: false } })` (also `familyAdapterById(catalog, id, { websocket: { enabled: false } })`): the adapter is built as if no row took it. A host that offers no `net.socket` gets no socket either.
- Proven against a loopback fake only. Nothing was run against a real ChatGPT account or Azure resource.

### macOS: a command run under the process holder reports its own exit code

- A command run under the process holder reports its own exit code. Before, a command that failed with nothing left running reported 0.

## 0.0.112

### A host starts an approved command in the background (`Query.runCommand`)

- `Query.runCommand({ id, tool: "Bash" | "PowerShell", input: { command, timeout?, description? }, cwd?, notifyModel? })` resolves `{ taskId }` once the command runs as a background task of the session, exactly as the model's own `run_in_background: true` call of the runtime's built-in tool would run: the same per-command sandbox request, env, task registry and output file. Control request `run_command`.
- Only the runtime's own built-in runs it. A tool the HOST serves under that name (an SDK server's replacement, as on Windows) and a built-in this system lacks (PowerShell on a Mac) are refused `no_task` before anything runs (no hook, no call of the host's tool): the host starts and tracks such a command itself. There is no fallback to the runtime's own shell.
- No `canUseTool` prompt (the host approved this input). The PreToolUse and PostToolUse hooks still run, their input carrying `host_started: true` and the tool_use id `host:<id>`. A PreToolUse `ask` goes ahead on the host's approval; a deny refuses (`hook_denied`), and so does a stop, a `defer` or a hook's answer in place of the run.
- `cwd` must be an existing folder inside the session's allowed folders (the folders a `cd` of the tool carries to); otherwise `cwd_refused`. A built-in that starts no task (its per-command sandbox refused, say) rejects `no_task` with the tool's own error; a malformed request `invalid_request`.
- `task_started` carries `host_request_id: id`. The task's `task_notification` reaches the host only. Unless `notifyModel: true`, nothing about the call reaches the model or the conversation: not its end, not a stop, not what its hooks say (an async hook's later output included). With `notifyModel: true` the model is told as of a background task of its own. Callable while a turn runs or while idle; it never starts a turn itself.
- Idempotent by `id`: a repeat resolves the same `taskId`, also after the task ended. Once its task has started an id is never forgotten while that task runs, and a failure after the start (a PostToolUse hook's, say) is a notice to the host, never a rejection. Past 4096 remembered ids per runtime process the oldest whose task has ended is forgotten; a refused request is not remembered. Stop it with `Query.stopTask(taskId)`.

### macOS: a sandbox profile holds only the write denies that can decide

- A plain write deny is written into a command's Seatbelt profile only when it can change a verdict: inside or above a write root (or a Unix-socket root), at or above `/dev`, or at or above the per-user temp folder or one of its entries. The profile already refuses every other write, so leaving those out changes nothing allowed or refused; a same-verdict table over MOSS-shaped homes at five levels proves it. A dropped deny below a temp-folder entry pins that entry, and a deny written through a link keeps its link pins. The profile is still drawn per command, so a folder that becomes a write root is held by the next command. At a MOSS-shaped home's default level the profile goes from about 2,000 to about 900 path filters and compiles in about a third of the time. Read denies, glob write denies, the settings lists and Linux are unchanged.

## 0.0.111

### macOS: one violation stream per sandboxed command

- The per-command violation stream is the only one; the unused shared-stream path is removed (with its test seam and the embedded Worker's call to stop it). Each sandboxed foreground command starts its own `log stream`, confirmed by its canary before the command runs and killed at its end, as in 0.0.110.

### A sandboxed command starts at any deny-list size, and its plan is drawn faster

- macOS: the Seatbelt profile goes to `sandbox-exec` as a mode-600 file in a checked 0700 folder under `/private/tmp` that every profile write-denies; the file is removed after each spawn and the folder at exit. A rule holds at most 1,000 filters. Past 6,000 filters the profile is drawn compact, with the same verdict as the profile as drawn. If it is still too large, the roots holding the most filters are left out, pinned and reported (`too-many-mounts`); if the working directory alone is too large, the command is refused naming the limit.
- Linux: the same leave-out-then-refuse fallback past bubblewrap's 9,000 arguments. `buildBwrapPlan` and `linuxSandboxListsFor` are near-linear, and the plan is byte-identical under the limit.
- The host-code check memoizes realpath within one check.
- Not changed: compiling a large profile on macOS is still slow (a command starts, it does not start fast).

## 0.0.110

### Saving the transcript costs fewer fsyncs

- The transcript (`<session>.jsonl`) is still appended and fsynced on every entry, exactly as before. What changed is the work around it: the writer lease is read before anything is created, so a writer that already holds it no longer writes, fsyncs, links and unlinks a temporary lease file on every append (a second writer is refused and a dead writer's lease taken over exactly as before; on Linux the process's own boot id and start ticks are read once).
- The summary sidecar's counts (`entryCount`, `lastEntryType`, `lastTimestamp`) are written once per flush (a turn's end, a lease release, a metadata merge, any summary read through the store) instead of on every append; a change to the dialect fields (producer, provider identity, model history) and a session's first append are still written at once. The summary gains `coveredBytes`, the transcript length its counts cover, and `coveredEntries`, the count written with it; an older reader ignores both, and when an older runtime moves the count past them a reader recounts the whole transcript. A reader that finds the transcript at another length (a crash between an append and the next flush, or a turn still running in another process) recomputes the counts from the transcript, from `coveredBytes` on; the next writer's flush writes them right again. A summary without the field is trusted as before.
- One assistant entry's provider-state records go down in one write and one fsync, before the entry, in the same order and with the same bytes as one append per record. If the batch fails, each record is written alone as before, with the reasoning retry.
- Hook-audit lines in the permission journal are written in order without an fsync each; the journal is synced once at a turn's end and when the session closes (a permission-update line still syncs on its own append, which covers every line before it). `readHookAuditJournal` is unchanged.

### macOS: every sandboxed command has its own violations stream again

- The shared violation stream is turned off by default; each sandboxed foreground command starts its own stream, confirmed by its canary before the command runs and stopped at its end, as before 0.0.109 (about 70 ms more per command on macOS).

### Hooks: one host round trip for a run of host callbacks

- A run of two or more consecutive matched `Options.hooks` callbacks is sent to the host as ONE `hook_batch` control request instead of one `hook` request each. The host runs them in order, each with its own input, signal and timeout, and answers one result per callback with its duration. It stops after any answer that could deny the call or rewrite its input (`hookBatchStopsAfter`: on PreToolUse and PermissionRequest, a throw, a timeout, an `updatedInput`, a `toolResult`, a deny or anything not plainly inert); the runtime interprets each result exactly as a single answer and asks for the rest with the input it then holds. Results, the deny short-circuit, the input chain, fail-closed, the audit records and the `hook_started`/`hook_response` frames are the same as one request per callback; the one difference is that a batched callback after the first is announced (`hook_started`) when the batch answers, not while it runs.
- Negotiated: the wrapper sends `RuntimeConfig.hookBatch: true` beside `hooks`; a host that does not gets one `hook` request per callback, unchanged. A lone callback, a command hook and anything not from the host break a run. An interrupted turn cancels the batch: the host answers at once with what finished, the callback in flight reads as a cancelled `hook` request does, and nothing after it runs. A host that never answers is stopped by a backstop of the per-callback timeouts' sum plus one second, and every callback it gave no result for is then a timeout. A session that refuses the subtype (`unsupported_subtype`, `unhandled_subtype`) runs nothing and goes one by one from then on.
- Three PreToolUse and two PostToolUse callbacks of a call are two host round trips instead of five.

## 0.0.109

### Provider rows: the Responses WebSocket mode and continuity

- A provider row may say that its Responses API takes the WebSocket mode (`websocket: "responses"`, at the `wss:` form of its api endpoint plus `/responses`) and how an adapter may send only a turn's new input (`continuity`: `"previous-response"`, the Responses `previous_response_id` over the socket's own cache with `store: false` kept, or `"message-threads"`, Anthropic's message threads). The validator ties each value to the row's protocol; the schema states both.
- Set on `openai` and `xai` (`websocket: "responses"`, `continuity: "previous-response"`) and on `anthropic` and `console` (`continuity: "message-threads"`). No other row changes.

### OpenAI and xAI: the Responses WebSocket mode

- The plain Responses adapter (`winter.openai-responses`) sends a conversation's turns over one WebSocket to the provider's own endpoint (`wss:` form of the turn URL) when the provider's row takes the mode (`openai`, `xai`). A conversation is the request's `cacheKey`; `store: false` is kept.
- After a turn that completed on the socket, the next one sends `previous_response_id` and only the input items after that response, when every other field of the request is unchanged and the input extends the previous input and the previous response as the engine replays it. Anything else sends the whole input.
- `previous_response_not_found` resends the whole input on the same socket; a socket closed before the turn's first event (a drop, the connection limit) resends it on a new socket; any other failure before the first event runs the turn over HTTP as before; a handshake that does not open within `connectTimeoutMs` (5 seconds), a socket that sends no first event within the header timeout, or two turns in a row answered with an error before their first event keep the conversation on HTTP. A socket is replaced before a turn once it is 50 minutes old. A socket that drops after the first event ends the turn as a dropped HTTP stream does. Abort closes the socket.
- A user-entered endpoint, a request without a cache key, a second request of a conversation while one is in flight, and a call running inside `runWithProviderTransport` use HTTP. Idle sockets close after five minutes; `closeResponsesWebSockets()` closes them all. `createResponsesAdapter` takes `websocket` options (`enabled: false` turns the mode off); `createShippedAdapters` passes the rows of the catalog it is given.
- Proven against a loopback fake written from the OpenAI and xAI documents only; nothing was run against a real account.

### macOS: a sandboxed command starts sooner

- The `<sandbox_violations>` block's `log stream` is now one per runtime process (an embedded session: per Worker) instead of one per sandboxed foreground command. It starts at the first such command with the same canary handshake, every command keeps its own unguessable tag (its block holds only its own denials, with the same bounds, drain window and read cap), and it stops 30 s after the last command (the idle window). Its own `--timeout` (300 s, or a longer command's timeout plus 5 s) and the process-group ledger still end it if the process dies, and the process's exit stops it. A stream that cannot start or confirm falls back to a stream for that command alone within the same 1 s budget. What the sandbox allows or denies is unchanged.

### Anthropic message threads

- On a provider row whose `continuity` is `"message-threads"` (`anthropic`, `console`) a model Anthropic's message-threads page lists, and the row's own endpoint (generated, base equal to its `defaultEndpoints.api`; a user's `baseUrl` never), the Messages adapter uses message threads (beta `message-threads-2026-08-12`): a conversation's first request is the usual request plus `"thread": {"type": "create"}`, and each later request sends only the messages added since the last reply, with `"thread": {"type": "continue", "previous_message_id": …}` and no `system` or `tools`. The conversation is keyed on the request's `cacheKey`. The provider keeps the thread in its memory for up to an hour after its last use.
- A request continues only when it extends the conversation the thread holds exactly (the reply included, as the runtime renders it) with the same fixed fields, beta set and cache lifetime. Anything else sends the whole conversation in a new create: a rewrite of earlier messages (compaction, a model switch, a moved attachment, a trimmed image, a new tool epoch or effort marker), a change of model, `tool_choice`, `thinking`, `output_config`, `system`, `tools` or betas, a reply the API does not store (a refusal, a cut-off tool call, a fallback model's reply, any stop but `end_turn`, `tool_use` or `pause_turn`), a stream that did not finish, and a continue refused with `thread_not_found`, `thread_fingerprint_mismatch`, `thread_already_continued` or `thread_continue_in_flight`. Any other refusal of a threaded request that could be the thread's own doing (a 4xx that is not 401, 403, 408, 413, 429 or prompt-too-long; a refused create included) is sent once more exactly as without threads, in the same turn and with the same timeouts, and that conversation stays without threads from then on; `thread_unsupported_request` turns threads off for the adapter. `pause_turn` resumes with `"messages": []`. A second request for a conversation while one is streaming goes without a thread.
- Prompt caching: the create request carries today's breakpoints; each continue carries one breakpoint, on the last block of its new messages that may hold one. The system breakpoints of the create still count, so a request stays within four.
- Every other provider on the Messages adapter, a user endpoint, and every request without a `cacheKey`, is unchanged byte for byte.

## 0.0.108

### Faster modes are their own model rows

- A catalog row may be a faster mode of another row of the same provider: its `variant` field names the base row (`of`), the provider's own word for the mode (`label`, also the row id's ending), the request knob (`field` / `value`), an `anthropic-beta` where one is needed, and whether the account's own model list must show the tier (`accountListed`). A row is a mode of another ONLY by this field, never by its id's ending: real models named `…-fast` or `…-flash` stay ordinary models. The base row must exist in the same provider and not be a variant itself; the row schema gains the field (an additive change, still version 1).
- Shipped modes: Anthropic's fast mode on Claude Fable 5.2 and Claude Opus 5.5 (`anthropic/…-fast`, `console/…-fast`; `speed: "fast"`); OpenAI's fast on its documented models and ultrafast on GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra and GPT-6.1 Sol (`openai/…-fast`, `…-ultrafast`; `service_tier`); the Codex backend's Fast (`"priority"`) and Ultrafast tiers (`codex-oauth/…-fast`, `…-ultrafast`). Opus 5's waitlisted fast mode and the providers' "priority" tiers are not modes. Each priced row carries the mode's own price; a variant shares its base's canonical id, family, strength and continuation domain, and a family slot always means the base row.
- A session runs a variant like any model, and picking it is a model switch. On the wire it sends the base model id with the mode's knob. A 429 (Anthropic's 529 too) on such a request waits out one `retry-after` of at most 5 seconds, else the request is sent again at once at standard speed; any other refusal is reported as it is. The Codex tiers go out only where the account's own model list (`GET /models`) shows them, read once per account for ten minutes; otherwise the request runs at standard speed.
- The `usage` event says what really ran on a variant (`speed`: the mode's word or `"standard"`) and why a faster request ran at standard (`speedNote`); OpenAI's quiet downgrade (`service_tier: "default"`) and Anthropic's `usage.speed` are read. The engine prices a generation that ran at standard under the base row, sets `result.usage.speed` (now also `"ultrafast"`), and shows the note once per turn as a `system/informational` notice. `ModelDescription.variantOf` names the base.
- The Codex adapter's `listModels` reports each model's service tiers for the account (`serviceTiers`, a new optional field of a discovered model).

## 0.0.107

### Linux: the folders made for a command are kept at its end

- On Linux, folders the sandbox makes so it can protect them (`.vscode`, `.idea`, `.claude/commands`, `.claude/agents`, a root's project folder) are no longer removed when a command ends; an empty one may stay in the project.
- A write root the runtime made (a bot's memory or routines folder, a session's outputs folder, the plugins folder) stays too, with any folder made above it; the next command would make it again anyway.
- A protected folder's identity is taken when it is held and compared at the command's end: one that is not there is said (`RunCommandResult.heldGone`, and in Bash's note); another folder in its place is moved aside like any changed protected path. One made for the command that is not there when its sandbox is drawn is checked at its end like any protected path missing at the start: a folder there then is moved aside, whatever is in it.
- A protected path is moved aside (into the home's quarantine folder) only when no other command is live: none in this process or Worker, and no live run record of another process. Otherwise it is left where it is and said (`notMoved`, "another command still holds it"); the record of a run whose process died is finished by a later start when no other command is live.
- A root recorded when the make reaches it that this command did not make itself (another command made it a moment before) must also be this user's own folder; one another account made is left out of the command's sandbox (`writeRootsLeftOut`, `appeared`) and recorded like any root by the next command. A root this command made is the runtime's own, whatever owner the file system reports.

### Linux: the run record and the start report

- Write roots are bound shallowest first, whatever order the host gives them in: a root inside another root is mounted after it, so the folder the command sees there is the one checked for that root.
- A write root that a write deny at or above it keeps read-only (the runtime's home floor on `<winterHome>/plugins`, a host's deny on the root or on a folder above it inside another root), with nothing re-opening it, is named on the result and in the start report (`writeRootsReadOnly`: the root and the deny) and in Bash's note: "named writable but read-only to this command". Before, nothing said it.
- A run's record (what the next start reads when the process died before the run's end) names the write roots as they were when the sandbox was drawn, a left-out root never among them, however its path leads by the run's end.
- A write root lying where another root's path now leads (through a link that appeared while the sandbox was drawn) gets its protected folder made and held, or reported as not held, like any root.
- The write roots left out of a command's sandbox are in its start report too (`onSpawned`, and the host Code broker's reply: `HostCodeProcessStartReport.writeRootsLeftOut`), so a background command's start note names them.

### Windows

- A command hook that is stopped (its timeout, a turn interrupted) ends its shell (the system's `taskkill` over the shell's tree), and the invocation ends within seconds once the shell has exited: it no longer waits on a process that still holds the hook's output.
- A `hookShellPath` that names no file is refused when the session starts.
- A stdio MCP server gets each environment variable once whatever the case of its name: a config's `Path` replaces the baseline `PATH`.
- A network path whose host is an IPv4 address in the translated IPv6 form (`::ffff:0:127.0.0.1`) is read as that address.
- The local volume list is read again on a miss only once it is a few seconds old; an empty list is said once on stderr.

## 0.0.106

### Linux: a write root that does not exist yet is made and bound as checked again

- 0.0.105 refused every command whose sandbox named a write root that did not exist yet (a session's outputs folder, a bot's routines or memory folder, a plugins folder): `WriteRootChangedError`, the command not run. Such a root is again made by the runtime on the way to its project folder, as every release before 0.0.105 did, and bound as checked. Order: record the roots that exist, draw the lists, make the missing chains, plan, bind. A root that existed keeps its identity from before the lists.
- A root without an identity gets one when the make reaches it, whether this command's make created it or it is there by then (another command made it a moment before): opened without following a link, a directory, and its real place read back as exactly its path. It is then bound like any other root (by descriptor, or by path re-checked right before the spawn).
- A write root that cannot be made (a parent the runtime can't write), whose path is a link or leads elsewhere, or that is not a folder is left out of the command's sandbox: never bound (read-only to the command like the rest of the disk), nothing made in it, and the command runs. A root is judged by the path the host named, never by where a link there leads. The result names each (`writeRootsLeftOut`: `missing`, `appeared`, `not-a-folder`), and Bash says so in its note. A working directory that can't be made or leads elsewhere refuses the command (`WriteRootChangedError`), as before.
- A root that had an identity and is a link, another folder or gone at the bind is refused (`WriteRootChangedError`); a refused root is never given a bind argument.

## 0.0.105

### Linux, a joined network namespace (`launcher.networkNamespace`): the command's user and group id are the person's own; the held environment is an allow-list

- In a joined run the command is bubblewrap's child inside the user namespace the host's stage joined, where its caller is that namespace's root, so it saw itself as user id 0 (no capabilities, but `tar`, `cp -a`, a database server and a package manager behave differently as root). Bubblewrap is now told `--unshare-user --uid <the runtime process's real uid> --gid <its real gid>` in a joined run, so the command sees the person's own ids, as it does without the option, and a file it creates is the person's on the host.
- The environment held back from a joined run's stages (and from the namespace check) is now an ALLOW-list: every variable except `HOME`, `LANG` and `TERM` is held under another name and put back right before the command's bash starts, and `PATH` is system folders for the stages (the command's own `PATH` is restored). It was a list of the variables known to be read early (`LD_*`, `BASH_ENV`, …); now `GCONV_PATH`, `LOCPATH` and anything else a program reads before its first word is covered too. What a host's stages lose: every variable but those three (a `TMPDIR`, a proxy, `XDG_*`, a socket path such as `SSH_AUTH_SOCK`, a data folder named in the environment); a stage that needs one takes it as an argument.

### Windows: MCP servers configured through a batch shim (npx, pnpm, yarn) start

- On Windows a stdio MCP server's command is found as the system finds it: on `PATH` (from the environment the server is given) with each `PATHEXT` extension in order, or, for a command that names a folder, at that place; the current folder is not searched. An `.exe` or `.com` is started directly, as before. A `.cmd` or `.bat` (the `npx`, `pnpm dlx` and `yarn dlx` shims) (its name read as Windows reads it: `npx.cmd.` or `x.bat ` with trailing dots or spaces is a batch file too) is run through `cmd.exe` from the engine's own `SystemRoot` (never one set in the server's configured environment), with every argument passed literally by the quoting of Rust's standard library after CVE-2024-24576. Refused with a plain sentence (`WindowsBatchArgumentError`): an argument that can't be passed literally (a line break or a NUL), a script path holding `"`, `^` or `%` or ending in `\`, a command line past cmd.exe's 8,191 characters, an engine with no absolute `SystemRoot`, and a batch file not found as one (it is never started any other way). Before, such a server failed to start on Windows. Nothing changes on macOS or Linux.

### Windows and Linux: three checks tightened

- Windows: a drive mapped to a share of this computer's own disk is refused by the file tools when the share names this computer by one of its own addresses (a LAN address, IPv4 or IPv6, an `ipv6-literal.net` name, an IPv4 address written in IPv6 such as `::ffff:127.0.0.1`), by its name or `localhost` with trailing dots, or by any other name whose files sit on one of its own LOCAL volumes (`windowsShareIsLocal`). That last check reads this machine's local volume list (`mountvol`: local volumes and their own mount points only, kept a few seconds; never a mapped drive, so a mapped network drive is never taken for a local one and a dead mapping never holds the check). A drive mapped to another computer's share keeps working, as before.
- Linux: what the runtime learns about a bubblewrap (`--bind-fd`, `--disable-userns`, whether it runs, whether a descriptor handed to it stays out of the command) is kept for that binary FILE (its device, inode, size and times), not for its path: one replaced at the same path is probed again.
- Linux: a write root the sandbox recorded no identity for when it drew its lists (not there, or not a folder, then) refuses the command (`WriteRootChangedError`); it is never bound unchecked.

### Command hooks: a host names the shell they run in; on Windows they need one

- New option `hookShellPath` (`Options` and the runtime config): the absolute path of the shell command hooks (`{type:"command"}` entries from settings files and plugins) run in, each as `<shell> -c <command>`. Absent: `/bin/sh`, as before. The runtime never looks for a shell itself; a path that is not absolute refuses the session at start.
- Windows: with no shell named there is none to assume, so each command hook fails with one sentence ("On Windows a host must name a shell for command hooks (the hookShellPath option); none was named, so command hooks do not run."), and the session is told it once, as a warning after its first init. What a failing hook means for the call is unchanged. With a shell named (Git for Windows' `bash.exe`, for example) command hooks run, and a PreToolUse hook that exits 2 blocks the call. The hook's shell gets no console window of its own.

### Dependencies

- `@modelcontextprotocol/client` to `^2.3.0` (runtime dependency; resolved 2.4.0): GHSA-6qxp-vccf-f47h, GHSA-6prh-2h8m-c8cw. An HTTP or SSE MCP server that redirects to another origin no longer receives a configured header, the session id or a request body there. Such a server now FAILS to connect (the client refuses the redirect): configure it at its final address. A redirect within the same origin is still followed.
- `@modelcontextprotocol/server` to `^2.3.0` (development only, the test fixtures; not published with the runtime): GHSA-jm63-cq47-j5jp, GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq.
- Transitive, through the MCP client and `ajv`; the published ranges already admit the fixed versions, and this repository's lockfile now requires them (`pnpm.overrides`): `cross-spawn` 7.1.x (GHSA-ghv9-86vm-4v8m), `zod` 4.6.6 or later (GHSA-mrhx-c7xc-m3w5), `fast-uri` 3.1.9 or later (GHSA-hrr3-gc8f-f4qj, GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp).

## 0.0.104

### Windows: a file rule anchored at the filesystem root (`//`) holds

- SECURITY FIX (Windows). What was not enforced: a Read or Edit rule written with the filesystem-root anchor and a drive (`Read(//C:/Users/x/notes/**)`, `Read(//C:\Users\x\notes\**)`, `Read(//c/Users/x/notes/**)`) matched nothing on Windows, so the file tools (Read, Edit, Write, NotebookEdit, and Grep's and Glob's results) were not held to it. The matcher compared the rule's drive spelling with a path made relative to `/`, which on Windows drops the drive. This also covered the runtime's own floors for a home that is not the default one, which on Windows were written with a single `/` before the drive and so applied to nothing (`<home>/run`, `<home>/projects`, `<home>/file-history` and the provider-state files, when a host sets `WINTER_HOME` or a store home). Rules written from the home (`~/…`) or relative to the working folder (`**/.env`, `notes/**`) were not affected. Through 0.0.103; the oldest affected version is not established here. What a person should know: on Windows, an absolute file rule did not restrict the agent's file tools.
- The runtime's own floors for such a home are now written `//C:/…` (`fileRuleRootAnchor`) and hold on Windows.
- Now on Windows a `//` rule names a drive and is matched in one form, the drive as the first folder: `//C:/Users/x/…`, `//C:\Users\x\…` and `//c/Users/x/…` are the same rule, in any letter case, against the path in any letter case and with either separator. A `//` rule with no drive (`//Users/x/…`, the macOS spelling) matches the path with its drive dropped: a deny or ask on EVERY drive (before, the current drive only), an allow on the current drive only, as before. A first folder of one letter with no colon (`//c/…`) reads as that drive, so an ALLOW written `//c/proj/**` now means `C:\proj` (before, the folder `c\proj` on the current drive). Every deny or ask that names no explicit drive is matched both with its first folder taken as the drive and with no drive, so no deny holds less than before, and a glob in the drive's place (`//*/Users/x/**`) denies on every drive. Elsewhere nothing changes.
- Windows: a path whose drive is mapped to a share back onto this computer (an administrative share such as `C$`, or a share on `localhost`, a loopback address or this machine's own name) is refused by the file tools, as such a path named directly is; a drive mapped to another computer's share is judged by the path as given (its drive), as before. A stream of a file (`a.txt:s`, `a.txt::$DATA`) is judged as that file.
- Windows: a file rule whose spelling can't be placed where its author meant it (a `//` rule with no drive; a drive anywhere but straight after `//`, as in `/C:/…`, `C:\…` or `C:/…`) is named once, in a `system`/`informational` message with `level: "warning"`: the session's rules when it starts, and a rule added during the session once it is in force. Only rules that are consulted are named (Read, Edit, Glob, Grep; a Write(...) or NotebookEdit(...) rule never is).

### Linux: write roots bound as checked; served roots and the partial read mask, tightened

- Each ordinary write root is opened once, without following a link, when the plan is drawn, and must still be the folder (device and inode) the lists were drawn for. It is bound by that descriptor (`--bind-fd`, a bind-back handing the same one again) where this bubblewrap can bind a descriptor safely (`linuxAllowBindMode`, probed once per binary, now for every command, not only one with a read allow); elsewhere (a bubblewrap without `--bind-fd`: upstream added it in 0.10.0, and distributions carry it back in their security updates; or one where a descriptor handed to it would reach the command), on a file system where the root's place can't be read back as its path, or past 64 roots, it is bound by path and re-checked right before the spawn. `RunCommandResult.writeRootBind` says how (`allowReadBind` keeps its meaning: allowed paths only). A root that changed in between refuses the command with one exported type, `WriteRootChangedError`, on every path; Bash and Monitor return it as the command's error, never a run without the sandbox. A served root stays bound by path (what serves it is mounted over the point after the plan).
- A host's walk stop that lies under a host's own mount (`fuse.host-mount`) serves without a check; one at or above a home (the person's, `os.homedir()` when none is given, and the runtime's own) serves nothing and is not looked at (`stop-holds-a-home`).
- `RunCommandResult.deniesInServedRoots` (`{ read, write }`) names the caller's own denies at or inside a served root (plain paths, and patterns whose folder lies there), which this sandbox does not apply there.
- The partial read mask: a folder is never listed past what a walk may still read and classify; the clock is asked after each listing; classifying is bounded for the whole command (`UNWALKED_CLASSIFY_PER_COMMAND`, 4,096); masks are capped at 1,024 per command (`UNWALKED_MASKS_PER_COMMAND`), past which a walk's folders go under their nearest common parents. A pattern's match, or a folder masked only for a walk, that lies inside another read deny with no allowed path around it is left to that deny: not mounted on its own, so its name never shows as a mount point. A host reads `UnfinishedReadWalk.masked`, never the entry's presence: `masked: []` means nothing was hidden for reads.
- The start report (`RunCommandStartReport`, now exported) given to `onSpawned` is carried through the host Code broker's start reply too (`HostCodeProcessStartReply.startReport`, the SDK's `HostCodeProcessStartReport`), kept by the runtime only in its own shape. The broker runs commands on macOS only today, where a start report has nothing to say.

### macOS

- Inside a root re-opened with `allowWriteWithin`, the places that keep a write deny written through a link where it is (each written level, each link hop, the folders that hold them) are kept in place too.
- LIMIT (stated): for a host's hand-built regex, the real folder it resolves to, and the folders above that real folder that hold no link on the way, have no rename fence of their own; the links on the way to it and the folders that hold them do.
### Linux: one private network namespace for a host's session (`launcher.networkNamespace`)

- `config.sandbox.launcher.networkNamespace: "joined"` (Linux): the host's OUTER stage puts the session's commands in ONE private network namespace the host holds (loopback and no other interface), so a server one command starts is reached by the next command of that session and a build tool's daemon is reached by its client. Bubblewrap then makes no network namespace of its own for the command. A command still reaches no other host, and UDP to other hosts, broadcast, name lookups and Unix sockets stay refused; the computer's own listeners and addresses are not in the namespace.
- Before the command's bash starts, `/bin/sh` checks, as its own process, that it is not in the engine's own network namespace and that `lo` is the only interface it sees; a run that fails the check ends with exit 125 and says why, so a stage that joined nothing never opens the computer's network. The command's startup variables (`LD_*`, `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `PROMPT_COMMAND`, `GLIBC_TUNABLES`, exported functions) are held back under other names while the stages, bubblewrap and the check run, and put back right before the command's bash starts, so they are not loaded ahead of the verdict (the stages do not see those variables).
- Refused (`SandboxConfigError`, nothing runs): `joined` without an outer stage; `joined` with the network allowed (a host chooses loopback only or the whole network); `joined` with `hostFenced`. The `outer` stages run in array order and the check judges where the command ends up, so a mount stage before or after the network stage gives the same verdict. A host-code broker's commands go through the same path.
- Joining the namespace needs the user namespace that OWNS it: a host passes that one to `nsenter` (`ioctl(netFd, NS_GET_USERNS)` on the namespace's descriptor). `RunCommandResult.launcher.networkNamespace` says `joined`. New: `SandboxLauncher.networkNamespace`, `LauncherReport.networkNamespace`.
- Ignored on macOS and Windows. A process a command leaves running ends with the command, as before.

## 0.0.103

### macOS: a deny pattern on a folder reached through a link holds by the link's path and by the real path

- SECURITY FIX (macOS; the file tools on every OS). What was not enforced: a deny PATTERN (a person's glob deny for the shell, a host's glob, a host's hand-built regex) whose folder is reached through a symbolic link. Seatbelt judges an open by the RESOLVED path and the regex named the link's path, so on macOS the rule denied the shell nothing, by either path, for reads and for writes. That covered a glob under any link other than `/tmp` and `/var` (macOS's own `/etc` -> `/private/etc` included), and a hand-built regex under any link at all (`/tmp` and `/var` included). Since 0.0.21 (the first version that wrote glob denies as regexes) through 0.0.102. The file tools (`hostCodePathAllowed`: Read, Write, Edit, NotebookEdit, Glob, Grep) refused such a file when it was named through the link, but not by its real path, since 0.0.54. The same held for the runtime's own default write protections at any depth (`.git/hooks`, `.git/config`, the shell start-up files, `.mcp.json`, the editor and agent folders) when the working folder was spelled through a link: a nested repository's `.git/hooks` was writable by its real path. Plain (non-glob) denies were not affected: they are written on the real path. On Linux the walk already lists the real folder (the fix above).
- Now each pattern deny whose folder is reached through a link is written a second time, on that folder's real path (`realPrefixTwin`; every link on the folder's path, macOS's `/private` aliases included, and the last name too when the pattern ends there, as in `^/a/linked(/|$)`). This covers read and write, the host's glob denies, every other one and the default write protections. The written regex is kept beside it: denies only grow. The ancestor-rename fence and the keep-in-place block are written on both spellings. On macOS, inside a writable root, every link met resolving the written path (each hop of a chain, spelled as Seatbelt judges it, with its folder resolved, so a link above the root counts too), each level of the written path, and every folder that holds one of them can't be removed, moved or replaced by a command, so the deny, drawn again at the next spawn, stays where it is. Holding a link in place is macOS-only in this version: on Linux, the protection of a deny whose folder is reached through a link depends on that link staying as it is.
- The rewrite is drawn at each spawn: a link re-pointed between commands is followed by the next one. A link changed while a command runs is followed from the next command. The file tools resolve a pattern's folder at most one second old.
- The host-allow order of `allowReadWithin`'s glob entries is judged after the rewrite, in Seatbelt, the bubblewrap plan and the file tools. A regex that is both the host's and (spelled through a link, or as another's twin) the person's is the person's. `hostGlobReadRegexes`' floor guard compares by the place each regex names (`regexPlaceKey`: its folder's real path, case folded on macOS as Seatbelt matches). `writeReopens` tests a root against each pattern's twin too.
- LIMIT (both OSes, stated): only the path a pattern NAMES (its literal path before the first wildcard) is resolved. A link BELOW it is not: in `/a/*/x`, a link at `<any>` is followed to wherever it points. Such a match is denied by the path written through the link, and by its real path only where another deny names that path.
- LIMIT (macOS, stated): the real folder a host's hand-built regex resolves to has no rename fence of its own (as before this version); the links on the way to it and the folders that hold them do.
- NOT covered: a hand-built regex whose path is spelled with `/./`, `..` or `//` and has no link on it gets no twin, and on macOS matches nothing (Seatbelt judges the resolved path): a host writes its regexes on normalised paths, as the runtime's own glob split does.
- New internal helpers (module exports, not on the package's entry points): `realPrefixTwin`, `withRealPrefixTwins`, `regexPlaceKey`, `hostAndOtherReadRegexes`, `linkHopsOf` (profile.ts), and `escapeRegexLiteralPath` (file-rules.ts).

### Linux: a write root that is a live mount point gets nothing created, held or bound inside it

- FIXED (Linux): a write root that is a host's live mount of another computer's files could not run a command. The runtime made its project folder (`<root>/<projectDir>`) in EVERY write root on the host disk, and asked bubblewrap to bind it. A mount launcher stage had already mounted the other computer's files over the point, where that folder is the other computer's own home (refused by its server, or absent). So bubblewrap failed (`Can't find source path ...`) and the command never started. The runtime also left a folder inside what becomes another computer's home.
- Now a write root that is, or lies under, a host-named walk stop (`HostCodeProtection.walkStops`, honoured as named, since the mount may exist only where the command runs), or under a `fuse.host-mount` in the engine's mount table, is SERVED (`servedWriteRoots`). The runtime creates no folder in it, and draws no hold, bind or mask inside it. No pattern walk, start or end-of-run sweep enters it, and the crash recovery holds nothing there. The root itself is bound writable as before, also when a walk of a folder around it can't finish (that walk never enters it, and nothing in it is masked); every other root keeps its holds.
- Inside a served root the protections are the serving computer's (its holder refuses its own control folder and run-later places). A host names a stop only while its mount is live there: a stop named over an ordinary folder leaves a write root there unheld. No new host field: the stops a host already hands the runtime decide it. Only an embedding host can name a stop (`installHostCodeProtection`'s `walkStops`). A stop this process's mount table lists as a host's own mount (`fuse.host-mount`) serves without a check; one it lists with any other type (a separate `/home`, a subvolume, tmpfs, a network share) serves nothing and is not looked at (`stop-is-another-mount`). A stop it does not list serves only when no part of its path is a symbolic link (it is its own real path, every folder above it included) and it is an EMPTY folder on this computer (a point a launcher mounts over inside the command's namespace is empty here); a stop named through a link is refused, not matched. A root is served only when its real path lies at or under a stop that serves. A root at or under a stop that serves nothing keeps every protection of an ordinary root and is named on `RunCommandResult.servedRootsRefused` (`{ root, stop, why }`). A person's own deny rules for a path INSIDE a served root are not applied there by this computer's shell sandbox (the serving computer applies its own); the file tools still apply them.

### Linux: a deny pattern is enforced wherever its folder is

- SECURITY FIX (Linux). What was not enforced: a deny GLOB (a person's glob rules for the shell, a host's globs, a host's hand-built regexes) whose folder is reached through a symbolic link: Fedora Atomic's and Silverblue's `/home -> /var/home`, a home or a project folder on a linked volume, any folder named through a link. The glob's regex named the link's path while bubblewrap's walk listed the real one: the shell's sandbox masked or held NOTHING for that rule. Since: every version whose Linux sandbox finds pattern matches by a walk, through 0.0.102 (the oldest affected version is not established here). What a person should know: on such a system, their glob deny rules under a linked folder were not applied to shell commands on Linux. The runtime's own protections (the control plane, the default write protections) were not affected. Now the walk runs at the real folder, tests each path in its literal form and masks the real path.
- FIXED: a caller that passed a deny regex alone to `runCommand` (no `denyReadGlobFixedPrefixes`/`denyReadGlobEntries`; a host's hand-built regexes, through the host-code broker too) had it enforced on macOS and silently unmasked on Linux outside the writable roots. The walk now goes under the folder the regex itself names (`regexAnchorDir`, escapes unescaped), so MOSS's storage fence shape `^<base>/[^/]+/<entry>(/|$)` is enforced without a change on its side.
- REFUSED now (`SandboxConfigError` with `code: "unwalkable-read-pattern"` and `patterns`, which `@waifucave/clover-agent-runtime/sandbox` now exports, with `SandboxConfigErrorCode`): a READ regex that names no folder (not `^/` and a literal path, or a top-level `|`) unless a `denyReadGlobEntries` entry pairs it with one. No regex the runtime's own glob split renders is refused for its shape. A write pattern is never refused: only the writable roots can be written, and every pattern is walked under them.
- A READ walk that can't finish within one command's allowance (400,000 entries, 3 s, shared among the folders walked; not settable by a host), ANYWHERE (outside the writable roots or in one): only the part it did NOT REACH is masked for reads in that command. The walk goes level by level, each folder's names in order, so what it reaches is decided by the entries it may read; the clock is a backstop, and a walk it stopped says so (`by: ["time"]`). Every folder the walk did not enter is masked; the rest of a folder whose listing it did not finish is classified from that listing (a match masked as any match, a folder masked, a file left readable); what it walked stays readable, and the matches it found there are masked as any match. A folder past the depth a walk goes (16 levels, 64 in `node_modules`), and `node_modules` past its own allowance, are masked while the walk goes on elsewhere. Where every read pattern asked is bounded, a folder below their depth is not masked. Past 512 such folders in one walk (`UNWALKED_MASKS_PER_WALK`: each is a mount), the parents with the most of them are masked instead, deepest first, and named (`collapsed`). A folder reached with the command's allowance spent still has its own top level listed and classified (up to 4,096 entries per command), so its files read and the folders in it are masked, not the folder whole. `RunCommandResult.unfinishedReadWalks` is `{ folder, patterns, masked, by?, collapsed? }`; Bash's note names the masked folders (the first ten, the rest counted) and says when the clock stopped a walk. An `allowRead` at or inside a masked folder counts for nothing. The run is NOT refused (a command that fills its own folder can't refuse other sessions' commands), and a deny is never applied in part. The write side is unchanged: a write root an unfinished walk covers is not writable that run (`notWritable`); one inside it whose own walk finished whole stays writable and readable, and what lies in it is not masked. Before this, inside a writable root the root was made read-only while what the walk did not reach stayed readable to the command.
- LIMIT (Linux, stated): in three bounded cases a folder is still masked WHOLE for that command, and named like the others: a folder first reached after the command's top-level allowance (`UNWALKED_FLOOR_PER_COMMAND`, 4,096 classified entries) is spent; a folder with more unreached names than one walk may classify (`UNWALKED_CLASSIFY_PER_WALK`, 4,096); and a walk whose unwalked folders, past 512, collapse all the way up to the folder the walk started in. When that folder is the command's working folder, it can read as empty for that command.
- Linux: a masked folder (a read deny's folder, or one hidden for an unfinished walk) is an empty in-memory folder made READ-ONLY (`--remount-ro`) once what is bound back inside it is mounted: a write there fails, where it used to succeed into memory and vanish at the end.
- An UNBOUNDED read pattern at a folder that holds a writable root (`~/**/x`, `/**/x`) is walked under the roots only and reported, like the `/`-anchored residual below. The home itself is never walked, so a large home never hides itself from every command. The file tools judge such a rule at each call.
- A walk goes only as deep as a pattern's first match can lie (`regexMatchDepth`, exact or unbounded): MOSS's shape walks two levels under its base.
- A `/`-anchored read pattern (`/**/.env`, a rule's `**` form) stays walked under the writable roots only (the documented residual); `RunCommandResult.denyPatternsNotWalkedEverywhere` (Linux) now names each such pattern so a host can tell its person. Its paired entry (folder `/`) no longer starts a walk at `/` (which read the disk until its share of the allowance ran out and masked whatever it had reached).

### `allowReadWithin` names the host's own glob read denies

- A glob-shaped `allowReadWithin` entry (the same string as the host's `denyRead` glob) lets an `allowRead` inside a match of it count: the host can deny `<root>/**` and open its own subfolder. Host-only (`sandboxFromHost`; a person's identical glob makes it theirs). Precedence in Seatbelt, the bubblewrap plan and the file tools: the host's glob denies, then the host's allows, then every other deny (person, rule, managed, any other pattern, the protection), which an allow never re-opens. An allow reached through a link in a match is dropped; a link in the allowed subpath into another match stays denied. A regex the person's own denies also render (however either was spelled) is the person's, never the host's. New exports: `hostGlobReadRegexes`, `allowFreeOfLinksInGlobDenies`, `globHoldsAllow`.
- BEHAVIOUR CHANGE on the session path: the wiring already put all of the host's own `denyRead` entries (globs included) into `allowReadWithin` whenever the host sends an `allowRead`, and the glob entries were filtered out at spawn. From this version an existing host's `allowRead` inside one of its OWN glob matches starts to count without the host changing anything (host-only; a person's pattern deny, a rule's and the managed policy's still win). On Linux a glob's matches and the allow are decided once, at spawn.

## 0.0.102

### `filesystem.allowWriteWithin`: a write root inside a denied folder

- The write mirror of `allowRead`/`allowReadWithin`. A host's `allowWrite` entry inside a plain `denyWrite` folder the host also names in `allowWriteWithin` is re-opened: its contents are writable, a plain `denyWrite` nested in it still holds, and everything else in the denied folder stays read-only (a sibling, a new name beside it). The re-opened folder's own entry, and its parents up to the denied folder, can't be renamed, removed or replaced. Before this an `allowWrite` inside a `denyWrite` was a deny on macOS (the later deny wins) and, on Linux, silently open when the deny lay above every write root.
- Never re-opened: an entry equal to the deny; one a pattern (glob) deny matches or a protected path (the runtime's own carve-outs, the host's code protection) holds; one whose deny the host did not name. Only the host sets it: a settings file's is dropped, the inline `config.sandbox`'s counts only with `sandboxFromHost: true`, only for a deny the host itself set, and never for one a settings file, a permission rule or the managed policy also denies. A `sandboxFor` answer may carry it, and is refused when it names a path its own `denyWrite` lacks; the person's denies are never re-opened by an answer.
- What a host is told: `RunCommandResult.writeNotReopened` (path, reason and a typed `code`: denied-path-itself, floor, unnamed-deny, protected, pattern, link, missing) for a root named inside a deny that was not re-opened, on both OSes, and a `[sandbox: allowWriteWithin did not re-open: ...]` line in Bash's note. The file tools (`hostCodePathAllowed`) judge a write by the same rule.

### `ruleSandboxPathsFor` for hosts

- `@waifucave/clover-agent-runtime/sandbox` exports `ruleSandboxPathsFor(rules, { cwd, home, sourceHome? })`: the permission rules' paths as the command sandbox takes them (`Edit` allow to `allowWrite`, `Edit` deny to `denyWrite`, `Read` deny to `denyRead`), with the runtime's own anchoring (`//abs`, `~/`, `./`, bare against `cwd`; `/`-anchored against the settings source's root). A host that runs its own sandbox over a session's rules no longer needs a second parser; the session wiring uses the same core. Rules it cannot map come back in `unmapped: { rule, why }[]` (`no-path`, `unresolvable-anchor`, `tool-not-mapped`, `ask`), so a host's fence can tell the person which rule it does not enforce (a session's permission evaluator still does). `allowWrite` is what the Edit allow rules name; a session does not widen its write roots from a settings file's rules.

## 0.0.101

### The permission evaluator and the rewind know a file by its device and inode too

- Permission rules: a literal `Edit`/`Read` deny or ask rule (no glob), and the protected files (`.bashrc`, the lockfiles, the instructions file) in the home, the working folder and the bounded roots, also hold for another name of the file (a hard link), by device and inode. Only a target with more than one name is compared; the named files' identities have their own 2 s cache.
- `rewind_files`: each restore and delete asks the write deny lists (`assertHostCodePathAccess(..., "write")`) on the name and the real file before the open, and again with the opened descriptor (`fstat` against the real path); a refusal counts in `skippedLinks`. The fence is the session's live folder list (a replaced list, a granted folder, the live cwd), not the one taken at construction.
- macOS: the "has other names (hard links)" note is told only when the run was refused at the file (its tagged denial names it).
- `rewind_files` result: a real rewind that declined records names them in `skippedFiles` (beside the `skippedLinks` count). The fence's cwd is the session's START folder, never the live one a command walked to.
- Still matched BY NAME only: glob and folder rules (`Edit(~/.ssh/**)`, a trailing `/**`); protected files below the top of a root (a nested project's `.bashrc`, `package.json`, lockfiles); the protected path patterns (`.git/**`, `.vscode/**`, the hooks); a Bash READ through a hard link on macOS (the Seatbelt judges the name). Allow rules are not matched by another name of their file.
- The brand-gate allowlist is keyed by file, enclosing declaration and the line's text, not a line number.

### A per-command sandbox answer (`sandboxFor`) no longer drops what the person and the policy set

- 0.0.98 to 0.0.100: a `sandboxFor` answer was taken WHOLE. The runtime ran the command with the answer in place of the session's merged sandbox settings, so for that command every deny from a settings file (any tier), every deny derived from a permission rule and the managed policy's settings were gone, unless the host's callback happened to repeat them (it can't know them). The file tools and the permission evaluator never saw the answer, so only the shell's sandbox was affected.
- Now the session keeps the part of its merge that did not come from the host's own `config.sandbox` as a floor (`sandbox/person-floor.ts`: the settings files' `denyRead`/`denyWrite`, the rule-derived paths, and the tightenings `enabled: true`, `autoAllowBashIfSandboxed: false`, `denyLaunchServices`, `allowGitConfig: false`, `enforceWriteRootsInFileTools`, and the managed policy's `network`), and every answer is merged with it: denies are unioned, an answer's `allowReadWithin` loses any entry that is a floor deny (so an `allowRead` inside a person's deny opens nothing), a floor tightening wins over the answer's loosening, a floor's allowed network domains cut the answer's. The floors that already existed (an unsandboxed answer, a throw or a timeout refuses the command) are unchanged. A command with no `sandboxFor` behaves as before. The floor is recorded for every session the production wiring builds (an empty one too), and a session without one, whose answer would otherwise be taken whole, refuses the command with a reason. It is computed once when the session starts, like the merged settings it is part of. A host that builds an engine WITHOUT the production wiring (so with no recorded floor) now gets a refusal for every per-command answer, with the reason in the tool result, instead of the answer taken whole. The inline `config.sandbox` counts as the host's own (outside the floor) only with `sandboxFromHost: true`; without it its denies are a person's and stay.

## 0.0.100

### macOS: `unixSocketRoots` refuses a run where a socket could be moved in

- `SandboxSettings.unixSocketRoots` (macOS) now keeps a command away from sockets it cannot MOVE in: Seatbelt judges a socket by the current path of its file, so a command that can rename or link a socket from another folder it can write into a root reaches it there (measured: 300 of 300). `runCommand` therefore refuses a run, with `SandboxConfigError`, unless every place the profile lets the command write outside the roots (the cwd, each write root, the per-user temp folder's direct children) is on another disk than every socket root. Each socket root must also be the mount point of its own volume (a root nested in a volume is refused: a socket bound elsewhere on that disk could be moved in). The check runs at each spawn: a host must watch the volume and stop that session's commands that use socket roots if it is detached while they run. A host that accepts the limit sets the new `unixSocketRootsAllowMovesIn: true` (host-only, like the roots); a run that has it and socket roots says so in `RunCommandResult.unixSocketMovesInAccepted`. Breaking for a host that passed roots on macOS: add the flag, or put the socket folder on its own disk image.

### Another name of a denied file is the denied file; `set_additional_directories` rejects what it can't resolve

- File tools and `hostCodePathAllowed`: a regular file with several names is compared by device and inode with each literal denied file (sandbox `denyRead`/`denyWrite` and the host's protection list), so a hard link of a denied file at an ordinary name is the denied file for reads and writes. The denied files' identities are read once per 2 s window. Not covered: a deny given as a folder, the permission evaluator's own literal deny rules and protected files, `@`-file mentions and attachments.
- macOS: `RunCommandResult.deniedFilesWithOtherNames` lists literal denied files that have other names (the Seatbelt denies a regular file by the name used); a failed command is told of one only if its own text names the path.
- `Query.setAdditionalDirectories` / `set_additional_directories`: a folder that can't be resolved (a link loop, a folder no one may search) is rejected with `invalid_directories` instead of being kept as written. The doc lists the limits of the live list (the union with the cwd and rule grants, earlier processes keep their sandbox, the rewind fence is fixed at start).
- A hard-linked file's key on a case-sensitive volume: the name the caller used wins over the kernel's spelling.

### `Query.setAdditionalDirectories`: a host changes a running session's folders

- `Query.setAdditionalDirectories(dirs)` (the `set_additional_directories` control request; host-only, optional): REPLACES the session's additional folders and the host's write roots for them together. The permission check and every later spawn read the new list at once; each folder is resolved once when set, and both views hold that form. A folder a settings file put in `allowWrite` stays (one limit: an entry spelled exactly like a folder the host named at session start counts as the host's).
- Subagents follow the list: a child engine holds the session's live sandbox, so a child started after a withdrawal, and one already running, lose the folder too. What a withdrawn folder still allows: commands already running in the background keep the roots they started with; saved allow rules that name the folder survive (the host withdraws its own); separate processes started earlier (workflow workers, MCP stdio servers, hooks) keep their sandbox; the rewind fence is taken at session start.
- A per-command `sandboxFor` answer's write roots are joined with the session's live folders, the cwd, rule-derived grants and the temp folder: a host can't make one spawn narrower than the session by its roots.

### A hard-linked file resolves to the name the caller used

- macOS and Windows: for a regular file with more than one name, the runtime's real-path answer is now the name the caller used (its folder's real path plus its own name; a link on the way followed, at most 40 hops; the disk's spelling where the volume ignores case), never the kernel's pick of either name. The read-before-edit record, the permission rules, bounds and protected-path checks, the write-roots check and the sandbox profile's path lists are keyed by it; before, they matched or missed at random (measured on macOS: the other name 2 times in 6000). Linux is unchanged and reads nothing extra.
- A deny written for one name of a file does not see the same file under another name unless it is a LITERAL denied file (the entry above); a sandboxed command cannot make such a link itself (macOS rows pin it: a hard link from a source the command can't write, read-denied or held, is refused).

## 0.0.99

### The per-command sandbox reaches an embedded Worker, and Unix socket roots on macOS

- Embedded runtimes: `spawnEmbeddedWorker({ sandboxFor, sandboxForTimeoutMs, sandboxForEnded })` brings the per-command sandbox across the Worker: the host's function answers on the host's thread, the Worker runs the timeout and the same floors as in-process (a throw, a timeout, a malformed or unsandboxed answer, or a host that has gone refuse the command). In 0.0.98 `sandboxFor` could only be reached by a host that built the engine in-process. A descriptor an answer hands over is closed once, by the side that holds it: by the Worker once it has taken the answer (it says so before it closes anything), by the host for an answer the Worker never took (late, cancelled, the Worker gone). One stated exception: a Worker that dies between taking an answer and its own close after the spawn leaves those descriptors open until the process ends. Runtimes started as a separate process still have no per-command callback.
- macOS: `SandboxSettings.unixSocketRoots`. After the profile's network deny, bind, inbound and outbound are opened for Unix sockets under each canonical root, and for nothing else. A root must lie inside one of the command's own write roots and may never be the home, a folder above it, `/` or a relative path; otherwise the run is refused with the reason and nothing runs. A symlink in a root to a socket outside it is refused at connect. For a HARD link to an outside socket, what was measured, against a live listener, on one Mac and on a macos-15 runner: 40 connects per run through fresh links that something outside the sandbox had placed in a root, in both lookup orders, were all refused and the listener was never reached; and making such a link from inside the sandbox was refused. macOS can report a file that has several names by either of them, so this is a measurement, not a guarantee: a host should not keep hard links to sockets it wants unreachable inside a root. NOT yet measured: a socket, or a folder that holds one, MOVED into a root after it was bound; until it is, give socket roots only to commands that cannot rename the sockets (or their folders) you want kept out. A settings file can't set it.
- `EngineOptions.sandboxForEnded` (and the Worker's `sandbox-for-ended` message): called once per answer, with the host's own settings object, when its spawn is over (a background command's end included, or refused, late, never spawned). `SandboxForCall.attempt` now counts the spawns of one tool call only (kept on the call's own context), never across calls, sessions or engines that share a provider's `toolUseId`.
- `./testing` exports the runtime's renderers for a host's own sandbox rows: `buildSeatbeltProfile` (macOS) and `buildBwrapPlan` (Linux), with their input types. Test-only; never in the main entries.

## 0.0.98

### Linux: a host launcher chain around bubblewrap (`SandboxSettings.launcher`)

- A host can put its own programs around the sandbox: `launcher.outer` stages run in order BEFORE bubblewrap
  (`outer[0] … -- bwrap <its argv, unchanged>`), `launcher.inner` stages run inside it, before the command's shell. A
  stage is `{ argv, fds?, ready? }`; `{fd:K}` and `{ready}` in an argument are replaced by the child's descriptor
  numbers. Linux only; ignored elsewhere.
- A stage must be an executable regular file that is not inside, nor above, any writable root of the command, not
  group- or other-writable along its real path, and owned by root or the user; it is exec'd at the real path that was
  checked. `launcher.requireRootOwnedStages` (off by default) requires root ownership of the program and every folder
  up its real path. An argument that is exactly `--` is refused.
- `launcher.bwrap` is required with an outer stage and must equal the runtime's own bubblewrap path
  (`launcherBwrapPath()`); otherwise the run is refused. There is no fallback to a plain bubblewrap.
- A `ready` stage writes one byte just before its last exec. A run that ends with no byte from a ready stage is the
  sandbox not starting (`RunCommandResult.launcherFailed`, with the stage and its first stderr line), whatever the exit
  code; a command's own exit code is never taken for it once the byte was seen.
- The command never holds a launcher descriptor: the shell that runs it closes every one before the command's first
  word. `launcher.fdsOwned` makes the runtime close the stage descriptors in its own process on every path.
- `launcher.unixSockets: "host"` (only with an inner stage): the seccomp filter lets stream and seqpacket Unix sockets
  be made (datagram and raw ones stay refused, by `socket` and by `socketpair`) and the host's inner stage decides every
  `bind` and `connect`. This trusts that stage completely. Without it, every Unix socket is refused as before.
- `hostFenced` with a launcher is refused.

### A per-command sandbox from the host (`EngineOptions.sandboxFor`)

- Embedded runtimes only, a host-only function option: called before each sandboxed spawn of a shell command
  (foreground, background, Monitor, a retry) with `{ toolUseId?, command, cwd, background, attempt }`, it returns the
  WHOLE `SandboxSettings` for that one spawn. Everything it receives comes from the model or its provider: a host must
  not key authority on any of it.
- A callback that throws, does not answer within `sandboxForTimeoutMs` (default 10 s), or returns settings that turn
  the sandbox off refuses the command; it never runs with the session's settings. An omitted
  `allowUnsandboxedCommands` in a result is `false`, and a per-command run never honours the model's
  `dangerouslyDisableSandbox`. With a host Code process broker bound or required, the command is refused.
- The file tools and the permission evaluator keep the session's settings. `RunCommandResult.applied` says which
  settings a run used.
- Host note: a session whose own settings allow unsandboxed commands decides that before the callback is asked. A host
  that wants every command to pass through `sandboxFor` sets the session's `allowUnsandboxedCommands: false`.

### Host walk stops (`HostCodeProtection.walkStops`)

- Glob, Grep and the walks that expand deny patterns never enter a host's live mount: mounts of type
  `fuse.host-mount` are skipped on Linux, and a host can name further stops.
- The walks that draw denies honour a host-named stop only where the mount table shows a mount at exactly that path. A
  stale or too-broad stop is walked as local disk, so its `.git/hooks` and settings files get their denies. An
  unreadable mount table means no stop is honoured there. Glob and Grep honour host stops as named.
- A stop is a literal canonical absolute path; a bad spelling is refused.

## 0.0.97

### Linux `path-recheck`: an allowed path with ANY writable ancestor is left out of the shell

- In `path-recheck`, an allowed path is now left out of the shell's mounts when any ancestor of it (not only its
  parent) lies in a write root under no write deny. A writable grandparent let a concurrent command rename the
  write-denied parent aside and rebuild the path with a link between the re-check and the mount (Linux renames a folder
  holding mount points). Host note: with the working directory holding a host's home, the home's allowed folders are
  now all left out in this mode (reported in `allowReadLeftOut`); `descriptor` mode is unchanged.
- `forceAllowBindModeForTest` is marked internal (it is not exported from any entry point).

## 0.0.96

### Linux `path-recheck`: an allowed path whose parent the command can write is left out of the shell

- Linux, in `path-recheck` (a bubblewrap without a safe `--bind-fd`): an allowed path whose PARENT lies in a write root
  of the command and under no write deny is no longer bound for the shell. The command could swap it for a link between
  the re-check and the mount. It stays masked for that command and is named on the result
  (`RunCommandResult.allowReadLeftOut`). The file tools and the runtime's source reads keep the allow: each of their
  reads is checked when it happens, so there is no window. In `descriptor` mode nothing changes.
- macOS: `allowRead` two levels down (an allow inside a deny inside an allow inside a deny: a folder allowed, a folder
  in it denied, a folder in that allowed) now reads. The allows and the plain denies inside them are emitted
  interleaved by depth, so the deepest rule wins at every level, as on Linux and in the file tools. Before, every allow
  came first and the nested denies after, so the deepest allow lost.

## 0.0.95

### `allowRead` follow-ups: whose inline sandbox, the Linux bind window, links in a denied folder

- Changed (hosts sending `sandbox.filesystem.allowRead`): the inline `sandbox` (`Options.sandbox`, the "flag" settings
  tier) counts as the PERSON's unless the host says it built it itself, with the new `Options.sandboxFromHost: true`
  (`RuntimeConfig.sandboxFromHost`). A front end may pass a person's own `--settings` JSON through as `sandbox`, and
  the value can't show whose it is; without the mark no allow counts inside any of its read denies (it fails closed:
  the folder stays wholly unread). A host whose own config sends allows sets `sandboxFromHost: true` to keep 0.0.94's
  behaviour.
- Linux: an allowed path is opened when the sandbox's plan is made (no-follow, its real place checked through the
  descriptor) and bubblewrap binds the descriptor (`--bind-fd` / `--ro-bind-fd`, the child's fds 4 on): a folder
  swapped for a link between the plan and bubblewrap's start no longer mounts the link's target. The descriptors never
  reach the command (bubblewrap closes them before it starts; a live row checks the command and a grandchild, and
  `openat` through `..` on every descriptor they hold, on the runner's bubblewrap and on 0.10.0, the oldest with the
  option). Any throw before the spawn closes them all.
- For hosts, Linux: how an allowed path is bound is said on every run that binds one, `RunCommandResult.allowReadBind`
  (also `linuxAllowBindMode(bin)`, and `linuxAllowBindModeHere()` with the sandbox's own bubblewrap, from `./sandbox`): `descriptor`, or `path-recheck` on a bubblewrap without
  `--bind-fd` (before 0.10.0) or one whose first-use probe (a throwaway `--ro-bind-fd` run listing the command's
  descriptors) shows a descriptor reaching the command. In `path-recheck` the path is bound by path and re-checked
  against its descriptor right before the spawn (not a link, the same device and inode), and the command is refused
  if it changed. Its remaining window: something that can write the allowed path's PARENT folder between that check
  and bubblewrap's mount could swap it for a link to a denied place. A host where anything else can write there should
  not send allows on a machine in `path-recheck`. Other binds (a writable root bound back inside a read-denied folder)
  are still by path, unless the root is also an allowed path.
- The runtime's own source reads (its skills, settings, instructions, plugin views, its own MCP list) honour the host's
  `allowRead` inside its own denies, as the shell and the file tools do (0.0.94 checked them against `denyRead` alone,
  so a host that denied a folder whole and allowed the run home in it broke the session's own loading). The same
  precedence: only with `sandboxFromHost`, only inside the host's own denies, never inside a settings tier's deny or a
  person's permission-rule deny (installed as a restriction of their own).
- Note: a folder inside a read-denied one that the host reaches through its own link no longer takes an allow; name
  the real folder.
- Both OSes and the file tools: an allow whose path, as spelled, passes through a link that sits inside a read-denied
  folder (the allowed path itself, or a folder between the deny and it) re-opens nothing. A link above the denied
  folder (`/tmp`, `/var`) is the host's spelling and is followed as before.
- Kept rows on both OSes: with a folder read-denied two levels inside a writable folder, and a writable sibling, a
  sandboxed `mv` of the denied file, of the denied folder (to the sibling, and into the allowed folder), of its parent
  and of its grandparent, the exchange-in-place renames (macOS `renamex_np` with `RENAME_SWAP` and `exchangedata`,
  Linux `renameat2` with `RENAME_EXCHANGE`) of the denied file and folder with writable ones, and on Linux a move to
  another file system: each is refused or leaves nothing denied readable, the files in place (on macOS a hard link and
  a clone too).

## 0.0.94

### Reads re-permitted inside a denied folder (`sandbox.filesystem.allowRead`), on both OSes, for the shell and the file tools

- New: the host's `config.sandbox.filesystem.allowRead` is enforced. An allowed path re-opens reads INSIDE a plain
  `denyRead` folder: the shell's sandbox (macOS Seatbelt, Linux bubblewrap) and the file tools (Read, Glob, Grep and
  the source readers, through `hostCodePathAllowed`) give the same answer.
- The precedence, one rule on every backend:
  - an allow counts only strictly inside a plain `denyRead` folder the HOST set in its own config
    (`filesystem.allowReadWithin`, computed by the runtime's wiring); elsewhere (outside every deny, equal to a deny,
    or inside a deny the person set) it does nothing, so it never widens what was readable;
  - a deny the person set (any settings file, their permission rules, the managed policy) is never re-opened by a
    host allow, wherever it sits; a folder denied by both the host and the person is the person's;
  - the deepest rule wins: a plain `denyRead` at or inside an allowed folder closes that part again (deny inside allow
    inside deny);
  - an allow never re-opens a pattern (glob-shaped) deny, the host's code protection (`installHostCodeProtection`), the
    run folder or the provider-state files, wherever they sit;
  - plain absolute paths only (a relative one resolves against the session's working folder; a glob-shaped allow is
    ignored); writes are untouched.
- macOS: the allows are emitted right after the read denies (last match wins), then the nested plain denies, the
  host's protected paths and every pattern deny are emitted again.
- Linux: the denied folder is masked when the command starts and each allowed folder is bound back from the disk
  (writable when it lies in a writable root, read-only otherwise), with what lies inside it (its write protections,
  writable roots, nested read denies) mounted again after it. A folder made later beside an allowed one is not in the
  masked folder, so it stays unseen; new files inside the allowed folder are seen.
- For hosts:
  - nothing changes unless `config.sandbox.filesystem.allowRead` is set: with no allow (or none inside a deny), the
    Seatbelt profile and the bubblewrap arguments are byte-identical to 0.0.93;
  - a settings FILE's `allowRead` is still dropped (`tightenOnlySandbox`): only the host's own config re-opens;
  - a host allow re-opens only the host's own plain `denyRead` folders: never one the person set in a settings file
    or a permission rule, and never a folder both denied. A host calling `runCommand` itself names its own denies in
    `filesystem.allowReadWithin` (no list: no allow counts);
  - whose deny it is goes by the canonical place, never the spelling: links resolved, a trailing separator dropped, and
    letter case folded on macOS. A person's `/x/`, a linked spelling of `/x`, or (macOS) `/X` makes the host's `/x`
    the person's too, in the wiring, both sandboxes and the file tools alike;
  - the deny lists are fixed for a session's life (settings and permission rules are read when the session is wired):
    a `Read(...)` deny the person adds mid-session is enforced by the permission rules on the file tools and never
    reaches the sandbox's list, so `allowReadWithin` can't go stale against it;
  - Glob and Grep walk into a denied folder that holds an allowed one, and check each entry as before;
  - Linux: an allowed folder must exist when the command starts (make the session's folders before its commands); one
    that doesn't stays unseen for that command;
  - a hard link the host makes inside an allowed folder reads its file through it (a path rule and a mount can't tell
    the two apart); a sandboxed command can't make one to a file it can't read;
  - a host that today lists a denied folder's names one by one to keep a session's own folder readable (or rewrites a
    whole-folder deny as every-name-but-mine patterns) can deny the folder and allow the session's own: a folder made
    there after a command started is then covered on both OSes.

## 0.0.93

### A round's concurrent calls no longer wait on each other's hooks; the call id reaches MCP servers; Read says when a file isn't text

- Changed: a round's concurrent tool calls start their PreToolUse hooks together (at most `MAX_TOOL_CONCURRENCY`, up to
  the next serial or lane call, which is a barrier), instead of one call's hooks after the previous call's. Measured
  before: six Reads, three served through a host's PreToolUse hook of about 110 ms each, returned at 231, 409 and
  564 ms. Approval prompts (`canUseTool`, PermissionRequest hooks) are still raised one at a time, in call order; a
  serial call's hooks start only after every earlier call is done; PostToolUse and failure hooks are untouched.
- Behaviour change for hosts:
  - a call's PreToolUse hook can fire before an EARLIER sibling's approval card has been answered;
  - a call's PreToolUse hook can fire for a call the round then drops (a sibling's `continue: false`, an interrupt).
    Such a call gets its PreToolUse hook and the padded `tool_result` (`[not executed: …]`, `is_error`) and NO
    PostToolUse and NO PostToolUseFailure, because it never ran; the hook's answer is discarded;
  - hooks of different calls can be in flight at once: a hook that keeps state shared between calls must tolerate
    overlap (hooks keyed by call id are fine);
  - at the round's end a hook that was started early and not used is aborted, and the round waits at most 3 s for it
    (`PREFETCH_ABORT_GRACE_MS`); a hook that ignores the abort finishes detached, its answer dropped (it may still emit
    its own audit and lifecycle frames);
  - if the permission policy changes between the early start and the call's own evaluation (a card answer added a
    rule), the early answer is dropped and that call's hooks run again.
- New: every MCP `tools/call` carries the call's own id as `_meta["clover/toolUseId"]`. External servers (stdio, HTTP,
  SSE) get it in the request's `params._meta`; in-process SDK servers get it as `extra._meta` on
  `callTool(name, args, extra)`, beside `extra.signal`; the `sdk_mcp_call` control payload gained an optional `_meta`.
  A server that ignores `_meta`, or a two-parameter `callTool`, is unaffected.
- Changed (Read): a file with a NUL byte in the lines shown answers `Error: <path> is not a text file (N bytes)` and
  nothing is recorded as read, where it used to return the bytes decoded as characters. A file that is not valid
  UTF-8 and has no NUL byte is shown as before, with one closing line `[N bytes of <file> could not be shown as text]`
  counting only the text shown. The 100,000-character cut no longer ends inside a surrogate pair. Images, PDFs,
  notebooks, Edit and Write are unchanged.

## 0.0.92

### Linux sandbox: a working folder inside a root that can't be walked stays writable, and a dropped root is always said

- Fixed (0.0.90, 0.0.91): a write root whose own walk finished was dropped when a root that contains it couldn't be
  walked within its share (a project at `~/Projects/app` under a very large `~/Projects`), so a command's own working
  folder came up read-only. Now a root drops only when an unfinished walk lies at it or inside it; a root inside an
  unfinished walk is kept when its own walk finished and covered every pattern of the outer walk that can match in
  it. The outer root stays read-only, the inner one is bound writable inside it.
- Fixed: the "not writable this run" line was said only when the command failed. The dropped roots are now on every
  result (`notWritable`), and Bash says them in its note outside the output cap whatever the exit code.
- The opt-in end sweep (`sweepRoots`) also covers a kept writable root that lies inside a dropped swept root.
- A writable root bound back inside a read-denied folder gets its held (read-only) entries and its read denies
  mounted again after that bind, so they are no longer covered by it.

## 0.0.91

### A host entry for the Linux sandbox (`./sandbox`), and what a command leaves behind

- New package entry `@waifucave/clover-agent-runtime/sandbox` for a host that runs its own commands under the
  runtime's sandbox: `runCommand`, `linuxSandboxReady`, `buildHostSandboxRunInputs`, the deny splitter and
  `sweepLinuxRuns`. The entry's `runCommand` always requires the sandbox (a typed error before anything starts on any
  other posture; no override) and always runs locally, never through a broker bound in the calling thread.
- Held paths at a command's end (Linux, every run): an entry at a held path whose parent folder was swapped, or that
  was a folder or a link and is now something else (a link is compared by its target too), is moved to quarantine.
  A regular held file replaced in the same parent is left alone (a person's own save; the sandboxed command can't do
  it, the file is mounted read-only).
- New, opt-in per call (`sweepRoots`): at the command's end the named roots are walked again and anything the host's
  deny patterns match that wasn't there at the start is moved to quarantine, whole. A root the sweep can't finish
  (budget, an unreadable folder, more than 256 owner-closed folders) is reported in `unswept`; what can't be moved
  stays and is reported in `notMoved`. Nothing is deleted. The Bash tool doesn't set it, so a local command's
  behaviour for new matches is unchanged from 0.0.90.
- The moved-aside and not-writable lines are carried outside the command's capped output.
- Patterns match a folder name that holds a newline (Linux).

## 0.0.90

### Linux sandbox: the deny lists are gathered once, and the walk's budget is spent where it helps

- Fixed: with many deny globs (a host that hands thousands), gathering the lists took most of a minute per command and
  the write was then lost. Every pattern canonicalized every prefix again and was handed to every prefix, and the
  walk's 3 s clock had started before that gathering, so no prefix had walk time left and every root was dropped.
  Now each prefix is canonicalized once per command, each pattern is tried only under the prefixes it can match (read
  from the literal folder its regex starts at; a pattern that doesn't start that way, or has a top-level alternation,
  is tried everywhere), and the clock starts at the first walk. Measured on a 300,000-entry home with 5,884 globs and
  106 roots: 58.7 s and no write before; about 1 s and the write lands after.
- The walk's order: the working folder first, on the whole remaining budget; then the prefixes whose size an earlier
  walk in this process remembers, smallest first; a never-walked prefix gets a fair share of what is left. A giant
  folder is what drops, not the small ones after it. A prefix whose walk stops at its share still fails closed (its
  roots are not writable for that command), and the per-command cap (400,000 entries, 3 s) still binds.
- The time cap is also checked at every folder read.

## 0.0.89

### Linux sandbox: the held-names walk is budgeted and fails closed

- One budget per command for the walk that finds the names the sandbox holds (`.git`, the run-later names): 400,000
  entries and 3 s across all writable roots, the working folder first. Before, every root was walked separately at
  every command with no overall cap: a home drawn as about 100 roots (300,000 entries) cost about 300 s per command;
  it now adds under a second.
- Fails closed: a writable root whose walk can't finish (the entry cap, the time cap, or past 16 levels) is not
  writable for that command, the working folder included, and the command's note says so. Before, a `.git` beyond
  the limits was simply not held.
- `node_modules` is walked for `.git` and `*.git` names, within its own depth (64), so a repository inside a
  dependency is held and deep package trees (pnpm) don't drop the project around them.
- A planted item is moved aside through its parent folder opened without following a link, and only when that folder
  is the one the walk saw (device and inode recorded during the walk).
- `expandPatternsChecked` returns `{ found, complete }`; `expandPatterns` is unchanged for callers. A host that
  pre-checks roots must use these limits or smaller ones.

## 0.0.88

### Windows: a path outside a file rule's folder is outside it, not an error

- Fixed (Windows only): a file tool's path outside a rule group's root (another drive, a sibling folder, or the same
  folder spelled with an 8.3 short name) made the matcher throw, and the permission check then denied the call ("its
  fail-closed posture could not be determined"). Such a group now simply doesn't apply to that path.
- A group is matched against both the path as given and its canonical spelling (long names, real case, through the
  nearest existing parent), so a deny on a junction or symlink inside the root still holds, and an 8.3 spelling of a
  denied folder can't slip past it. The parent walk climbs only on ENOENT/ENOTDIR; any other error denies.
- On Windows, `\\?\C:\…` and `\\.\C:\…` are judged in their drive form. Any other network or device path (UNC shares
  such as `\\localhost\C$\…`, `\\?\UNC\…`, `\\?\GLOBALROOT\…`, `\\?\Volume{…}`, pipes, a bare `\\.\C:` volume, and the
  NT prefix `\??\…`), in either slash form, is denied with "network and device paths can't be judged by file rules on
  Windows, so this call is denied". The raw-device check also covers an absolute Glob `pattern` / Grep `glob` and a
  shell command's write targets and redirects. An allow rule can't override it.
- Off Windows nothing changes. Tests run on a real Windows runner (`windows-runtime-start`), including a real junction.

## 0.0.87

### A host's PreToolUse hook may answer a call itself

- New: `hookSpecificOutput.toolResult` (`PreToolUseHookToolResult`: `{ content, isError? }`) on a PreToolUse hook's
  answer. The tool does not run, and the answer is the call's result for the model, the stream and
  PostToolUse/PostToolUseFailure, with a true `is_error`. The call keeps the model's original input, and nothing is
  checkpointed. It is bounded like a PostToolUse replacement: 100,000 characters, text and image blocks.
- Only the host's own hooks may answer (source `sdk`: `Options.hooks` and the host's flag settings). A host that
  points its flag settings at a file a project can write lets that file's command hooks answer calls. An answer from a
  managed, user, project, local or plugin hook denies the call, as does a malformed answer from any hook, whatever
  its fail-closed setting: a `toolResult` key never lets the tool run. An empty `content` array is an empty result.
  Image blocks must be base64 PNG, JPEG, GIF or WebP.
- An answer is the hook's allow. Deny wins: another hook's or a rule's deny refuses the call, and the answer is
  dropped. Another hook's ask still asks, and a yes delivers the answer. A defer with an answer is a denial.
- **A host will see this:** the turn's abort now reaches the `signal` of every running PreToolUse hook, so an
  interrupt stops a hook as it stops a tool.

## 0.0.86

### A host tool named like a built-in gets none of the built-in's approvals

- A host's or an MCP server's tool that takes a built-in's name (`Bash`, `PowerShell`, `Read`, `Glob`, `Grep`, `Edit`,
  `WebFetch`, `TodoWrite` and the rest) no longer gets the approvals the runtime grants its own tool by name: the
  read-only Bash pre-approval, the in-folder Read/Glob/Grep and edit allows, the sandboxed-Bash auto-allow, the task-tool
  allows and the preapproved WebFetch hosts. Its calls reach the host's own approval handler (`canUseTool`) or its rules,
  like any other host tool. **A host will see this:** its own Bash and PowerShell, and its other built-in-named tools,
  now ask in default, acceptEdits and auto modes where they did not before. The checks that make things stricter still
  apply to a host tool of that name.
- New: `isReadOnlyShellCommand(command)` from `@waifucave/clover-agent-runtime`, the same read-only rule the built-in
  Bash pre-approval uses (substitutions, here-documents, chains and redirections judged; anything it cannot parse is not
  read-only). A host can use it in its own rule to let read-only commands through its own contained shell, as the
  runtime does for its own. Advisory: the host must still contain the command itself. There is no PowerShell equivalent.
- The list of subagent types is offered only with the runtime's own `Agent` tool, not with a host's tool of that name.

### The thinking control is sent in the form each row declares

- A catalog row now says which form its thinking control takes (`reasoning.effortRequest`, the new
  `thinkingConfig.thinkingLevel` form with its `levels`). **A host will see this:** on such a row the Google adapter (AI
  Studio and Vertex) sends the effort as a named `thinkingLevel` and never a `thinkingBudget`; every other row keeps the
  token-budget mapping it had. No effort sends no thinking config. On a level row, `disabled` thinking and a token
  budget are refused before the request (Gemini 4 has no documented off level, and Vertex answers a budget with a 400).
- The Gemini 4 rows (Hydrogen, Neon, Argon, Carbon on `google`; Argon and Hydrogen on `vertex`) and the Gemini 3.x rows
  that Google's and Vertex's level tables cover take the level form, with the levels those tables list (2026-11-24).
  `google/gemini-3.7-flash` and `google/gemini-3.5-flash`, absent from AI Studio's table, keep the budget.
- New row: **Gemini 4 Hydrogen on Vertex** (`vertex/gemini-4-hydrogen`), efforts low, medium, high and xhigh, default high.

## 0.0.85

### A host tool with a built-in's name is offered exactly as the host defined it

- The runtime decorates only its own built-in tools per session: the `Agent` tool's `model` enum (the active model slots)
  and its gate-aware schema, the `WebFetch`/`WebSearch` description and schema, the `Bash` sandbox section, and the
  native `tool_search` marker on `ToolSearch`. A host's in-process tool that takes one of those names to replace the
  built-in (`toolNames` + `shadowBuiltins`) is no longer decorated: before, a host `Agent` whose `model` is a free string
  was offered the runtime's slot names as an enum, and with a gate off its default the host's schema was replaced
  entirely. A host that renamed its field to avoid this can name it `model` again.

### Catalog refresh 2026-11-24

- New: **Gemini 4 Carbon, Neon and Hydrogen** (on `google`, `google-openai` and OpenRouter), **Qwen4 Max** on `alibaba`
  and `alibaba-cn` (its reasoning replayed with `preserve_thinking`), **Muse Ember 1.0** and **Muse Wonder 1.0**,
  **Mistral Large 4** (`mistral-large-latest` now points at it; Large 3 is deprecated), **Hy4 and Hy4 Flash** on the
  TokenHub providers, and further OpenRouter rows (GPT-6.2 Sol and Astra, Claude Fable 5.2 and others).
- Fixed: Alibaba Model Studio prices from the page's own USD figures; uncloseai is `blocked` (a key is now required);
  the legacy Tencent Hunyuan platform is `blocked` (shut down 2026-09-30); OpenRouter rows absent from its list are
  `deprecated`; `gpt-6-astra` on Codex defaults to `medium`; xAI's over-200K tiers; grok-build-0.1 is at end of life.
- Families: `claude/haiku` -> `claude-haiku-5.5`, `gemini/flash` -> `gemini-3.8-flash`, `gemini/pro` ->
  `gemini-4-carbon`, the `grok` slot -> 4.7.

## 0.0.84

### The runtime starts on Windows

- The agent runtime starts and runs a turn on Windows. Its temp folder there is no longer a hard-coded `/tmp`: it is the
  user's own temp folder (`TEMP`, then `TMP`, when they lie under the user's profile; otherwise
  `<profile>\AppData\Local\Temp`). A host's explicit `<PREFIX>TMPDIR` is used as given, as on every system. macOS and Linux
  keep `/tmp`.
- The owner checks on the temp chain, the rule and approval stores, the auto-mode caches and the session store compare a
  folder's owner with the process's user on macOS and Linux exactly as before. On Windows, where every file reports owner
  0, that comparison is skipped; the per-user base and the link check keep another user out.
- On Windows the single-name checks of those stores also refuse what Windows reads as a path or as another name: a
  backslash, a colon, a character Windows forbids in a file name, a trailing dot or space, a reserved device name. What
  is valid on macOS and Linux does not change.
- CI starts the runtime and runs one scripted turn on `windows-latest`, on the sources and on the built worker.
- Not yet on Windows: the runtime's own shell tools and command hooks (they run through `/bin/bash` and `/bin/sh`) and
  process groups. A host that brings its own shell tools is not affected.

## 0.0.83

### Reasoning is carried natively or not at all

- On a switch to another model or provider, earlier turns' reasoning is sent only in its native form and only where the
  destination accepts it as it is (the same model on the same provider, or the same continuation domain). Everywhere
  else it is left out of the request. The pasted-in recovered-reasoning text, its tag, the summary pass and the
  per-target decoration records are gone; old records are read and ignored. Visible text, tool calls and results are
  kept as before, and the stored transcript does not change. The fit estimates count exactly what is sent.

### A coding agent's turn that failed or was refused no longer ends silently (ACP adapter)

- A `result` marked `is_error: true` is judged by its `terminal_reason`, whatever its `subtype`: a provider or API
  failure (and any unknown reason) rejects the prompt with the result's text; a refusal ends with the `refusal` stop
  reason and its text shown once; the pause-turn limit and the turn cap end as before.


### Catalog refresh 2026-11-18

- **Claude Fable 5.2** is on `anthropic` and `console` ($8 in, $40 out per million tokens; 1M context; adaptive
  thinking is always on, so forced `tool_choice` is refused). The `fable` slot now points at it. Claude Sonnet 5.5's
  cached-input rate is $0.10, not $0.20.
- **GPT-6.2 Sol and GPT-6.2 Astra** are on `openai` (with the page's over-272K-token price tier) and on
  `codex-oauth` (unpriced). Efforts are low through max, with no `none`. The `sol`, `astra` and `terra` slots move to
  GPT-6.2 Sol, GPT-6.2 Astra and GPT-6.1 Terra. GPT-6 Luna, Sol, GPT-6.1 Sol and GPT-6 Astra gain the same kind of
  over-272K tier.
- `o3-mini`, `o4-mini` and `gpt-4.1-nano` are marked deprecated (their shutdown dates have passed). Other upcoming
  OpenAI and Anthropic retirements are noted on their rows. The `k3` slot follows Kimi K3.1 Pro.
- **OpenCode Go** is added as two subscription providers, `opencode-go` (OpenAI dialect) and `opencode-go-anthropic`
  (Anthropic dialect), with 32 models and no pricing. Each row's note records its retention, training and region
  facts from the docs.
- A provider can name a `conversationIdHeader`. The OpenAI Chat Completions, OpenAI Responses and Anthropic Messages
  adapters send the turn's cache key (the session id, plus the agent id for a subagent) in that header. The OpenCode
  Go providers use it for `x-opencode-session`. A name that could carry a credential (auth, key, token, secret,
  password, cookie, credential) is refused.

## 0.0.77

### The file tools write the file they checked

- **Write, Edit and NotebookEdit** used to check a path and then write it with a plain write that follows links. In
  between, a sandboxed command (a background shell, a monitor) could put a link where the checked file was, or swap
  a folder above it for one, and the write landed wherever the link pointed. Now each path is resolved once to the
  real file it names. The deny checks run on both the name given and that real file, and the write opens exactly
  that real file:
  - with no-follow on its last name. On macOS `O_NOFOLLOW_ANY` refuses a link in any part of the path, so a folder
    swapped for a link can't redirect the open either.
  - an existing file is opened without truncating it. Before the first byte is written, the tool checks that it is a
    regular file, that its folder still resolves where it did, and that the name there is still the open file (same
    device and inode, and on Linux `/proc/self/fd` agrees). Then it is rewritten in place, so its inode, mode and owner
    stay the same.
  - a new file is created exclusively (`O_CREAT|O_EXCL`, mode `0666` less the umask). Missing folders are made one at
    a time, each checked after it is made, never with a recursive mkdir.
  - Edit and NotebookEdit read and write through the same descriptor, so the file read is the file written.
  - a FIFO, socket, device or folder at the path is refused.
- A link the user really has (a dotfile managed elsewhere, say) keeps working: it is followed once, when the path is
  resolved, and the write lands on the file it was checked as.
- **What is left.** On macOS, nothing for file content: a folder swapped while missing folders are being made can
  leave an empty folder outside for a moment, which is removed. On Linux there is no `O_NOFOLLOW_ANY`: a folder
  swapped between the check and the open can make a new file's open create an empty file at the link's target. The
  check after the open sees it and removes it. An existing file elsewhere is never truncated or written. On Windows
  there is no `O_NOFOLLOW`: the last name is checked right before the open instead, which leaves the gap between the
  two. Processes running as the same user outside any sandbox are out of scope, as before.
- The same writer makes the runtime's own new files in the session temp folder, which a sandboxed command can write:
  ReadMcpResource's binary blobs (`mcp-resources`), Bash's overflow output (`bash-output`) and the MCP output spill
  (`mcp-output`). A link planted at one of those folders no longer sends the file elsewhere: the save is refused (the
  MCP result stays an excerpt). It also restores files on a checkpoint rewind.
- **Removals.** A checkpoint rewind that deletes a file the session created, and the Linux sandbox's clean-up of
  something a command made at a protected path, no longer delete through a folder swapped for a link. Node has no
  `unlinkat`, so the file is first renamed to a random name in its own folder, then checked to be the same file in the
  same real folder, and only then unlinked. A swapped folder means the rename is undone, and the rewind counts the
  file as skipped (`skippedLinks`). Only a regular file (or, for the clean-up, the link itself) is ever removed.
- **Background-task output files** (`<session temp>/tasks/<id>.output`, for background Bash, Monitor, a command's
  leftover children, agents and workflows). The session temp folder is a sandboxed command's own to write, so it
  could rename `tasks/` and put a link in its place (measured on macOS under the real sandbox profile). Each output is
  now opened once through the same writer, created exclusively in the `tasks/` folder as it was made, and written
  through that descriptor; an output reopened later is appended to (`O_APPEND`). TaskOutput reads it the same way, so a
  link planted at the file or the folder is never read back.
  - The folder's real path is remembered when the runtime makes it, built from its parent's real path (a folder the
    command can't move) and its own name, never by following the folder itself. A link swapped in there before that
    is refused, and nothing is remembered.
  - Every level of the session temp folder gets its 0700 mode through a descriptor opened no-follow as a folder,
    checked to be the folder that was validated. A plain chmod would follow a link swapped in after the check. On
    Windows (no `O_DIRECTORY`/`O_NOFOLLOW`, and a folder can't be opened that way) it stays the plain chmod it was,
    after the same lstat validation.
- **The checkpoint's copy of a file before a tool changes it** no longer follows links. A symbolic link, or a file with
  more than one hard link, gets no copy. The record says so (`linked`), and a rewind skips it. Before, a command could
  point a name at a file it can't read: the model's write would be refused, but the copy was already in the store, and
  a later rewind wrote it back where the command reads it. Copies are read through one verified descriptor.
- When a check fails after a new file was created, the empty file is removed only where its folder is known: where
  `/proc` says it is on Linux, or the planned place when that place checked out. It is never removed through a folder
  that failed the check, and the error says where the file was left.
- The opens add `O_NOCTTY`. Path comparisons fold case only on a macOS volume that ignores case
  (`pathconf(_PC_CASE_SENSITIVE)`); a case-sensitive APFS volume compares exactly.

### `sandbox.filesystem.enforceWriteRootsInFileTools`: the file tools stay in the write roots

- New, off by default. When on, Write, Edit and NotebookEdit write only inside the session's write roots: the same
  set its sandboxed commands may write (the session temp folder, the working folders, the outputs folder,
  `filesystem.allowWrite`), each resolved to its real path. The one exception is a call the host's `canUseTool`
  allowed, and only when the approved name is the real file, with no link on the way. A link means the target could
  have changed after the answer. A refusal through a link names the real file, so the model can ask for that path
  and the host sees it.
- To carry that exception, these tools' permission records now get `explicitApproval: "prompt"` for a `canUseTool`
  answer only. A PermissionRequest hook's allow doesn't count. WebFetch's records are unchanged.
- While it is on, a file with more than one hard link is refused: a hard link is the one way to forge the roots
  check. `sandbox.filesystem.allowHardLinkWrites: true` allows them. With the setting off, hard links are written as
  before, and path-based deny lists don't see them: a deny on one name doesn't cover another name of the same file.
- A settings file may turn `enforceWriteRootsInFileTools` on, never off, and can't set `allowHardLinkWrites`. Only
  the host's own `sandbox` option can.

## 0.0.76

### The host floor's `**/` globs deny at every depth

- **`buildMandatoryFloorProfile`** wrote a glob's `**/` as `(?:.*/)?`. Seatbelt's regex engine has no `(?...)` groups
  and doesn't say so: the profile loads, and the group only matches when empty. So a floor glob with `**/` denied the
  name at its folder's own level and nowhere below it (cowork's `**/volume.ext4` included). It is `(.*/)?` now, as the
  runtime's own sandbox profile already writes it.
- A host regex with a `(?...)` group (`denyReadRegexes`, `denyWriteRegexes`) is refused (`MandatoryFloorUnavailableError`)
  instead of rendered into a deny that holds nothing. An escaped `\(` followed by `?` is still a literal.
- Test: a real `sandbox-exec` with the generated profile refuses `**/volume.ext4` reads and `**/*.lock` writes at
  every depth; the same profile in the old form lets the deeper reads through.

### Grep: the path check before the size check

- A file that is denied by the time Grep scans it is skipped before it is stat'ed, so it no longer counts in
  `skippedOversized` (and no longer marks the result truncated).

## 0.0.75

### A host-catalog provider whose adapter the host doesn't serve stays on this build's own adapter

- **`hostModelProviders`** (Clover A-M2's model plugins): a provider in the host's catalog whose adapter is neither
  generic nor served by the host now gets this build's own adapter (`createShippedAdapters`, filtered to the
  catalog's adapter ids), so it keeps answering instead of refusing every turn with `no-adapter`. Clover's Bedrock and
  Vertex plugins run on Node, which its plugin host doesn't start yet: their rows stay on the compiled path (Clover
  #302's review, B3). A served adapter still wins; a provider not in the host's catalog is still not the session's.
- Only for a provider **this build ships**, on the adapter this build pairs it with. A row is never given a compiled
  adapter by its `adapterId` alone: a provider this build doesn't ship (a third party's) that names a compiled
  adapter's id gets none and refuses `no-adapter`. If a shipped provider in the same catalog keeps that adapter, the
  adapter refuses every call made for any other provider (`no-adapter`), so a third party never gets this build's
  adapter, endpoint or credential routing for a provider it invented.

## 0.0.74

### Bash, Monitor and background Bash run sandboxed on Linux (bubblewrap)

- **`sandbox/linux-bwrap.ts`**, beside the macOS Seatbelt profile and with the same policy (profile.ts's
  `linuxSandboxListsFor` maps it to paths). It's built after lane C's bubblewrap fence in Clover, which C reviews.
  - Everything is read-only (`--ro-bind / /`) except the working folder and the writable roots.
  - Denied paths are bound read-only again. A missing one holds its nearest folder read-only for new names.
  - The folders between a root and a denied path are mount points, so they can't be renamed out of the way.
  - Read-denied folders are an empty tmpfs, and read-denied files are `/dev/null`.
  - No network (`--unshare-net`) unless the settings allow it.
  - A seccomp filter on every command, network or not: no `socket(AF_UNIX)`, no io_uring, no other architecture.
  - Its own pid, ipc, uts and cgroup namespaces, with no user namespace inside (`--disable-userns`, bwrap 0.8+)
    and every capability dropped.
  - `/run/user`, `/media`, `/run/media` and `/mnt` are hidden, and the session bus variables are unset.
- **Never silent.** With no bubblewrap at a system path (`/usr/bin`, `/bin`, `/usr/local/bin`, never PATH), a probe
  that fails, or an unknown architecture, a sandboxed command is refused (`SandboxUnavailableError`), as on a Mac
  without sandbox-exec.
- **Missing protected paths.** A bind can only cover what exists, so:
  - before a command runs, the missing protected folders are made, empty and link-free: each writable root's project
    folder (`.winter`, so its settings files are held by it), and at the working folder `.vscode`, `.idea`,
    `.claude/commands`, `.claude/agents`, and `.git/hooks` inside an existing `.git`;
  - at the command's end (a background command's at ITS end), whatever it made at a protected path still left
    unheld (`.mcp.json`, `.gitconfig`, the shell rc files, `.git/hooks` of a repo it made) is moved aside into the
    home's `quarantine/` folder, never through a link it planted, and said on stderr and in the tool result
    (`RunCommandResult.quarantined`);
  - a protected folder that can't be made (or a link where one should be) stays unheld: it is reported
    (`RunCommandResult.unheldProtectedPaths`, a `[sandbox: not held …]` line in the Bash result), and while any is, the
    command doesn't count as sandboxed for `autoAllowBashIfSandboxed`. The engine and the host-code broker ask the one
    check (`bashCountsAsSandboxed`);
  - a run that doesn't reach its end is covered too: a SIGTERM or SIGINT to `winter` and an embedded session's abort
    move every live run's plants aside in the same sweep as the process-group kill (`sweepLinuxRuns`), and each run's
    at-risk paths are on disk (`<winter home>/sandbox-runs/`) from before its command starts, so the next sandboxed
    run finishes one whose process crashed (`recoverCrashedLinuxRuns`). That recovery trusts nothing a record says:
    `sandbox-runs/` and `quarantine/` are write-denied in every sandbox and made before the run, a record that is a
    link, not the user's or not 0600 is skipped, the current quarantine folder is used, and only entries that
    recompute as protected paths under the run's own roots are acted on. A skipped record is set aside once into
    `sandbox-runs/rejected/` (or said once). When the quarantine folder can't be used, a recovery leaves the path
    where it is and says so (it may be the user's own, made after the crash). A reused pid is told apart by its start
    time;
  - the quarantine folder must be a real folder (never a link), and a planted path is never deleted recursively: at a
    run's own end a file or a link is unlinked, an empty folder removed, and a folder with something in it stays;
  - the folders made for a run are removed at its end while still empty and no other sandboxed run is live.
- **Residuals**, which the header lists:
  - a pattern-shaped deny (a glob, a name at any depth) covers only what is on disk when the command starts;
  - a protected file made during a run exists until the run ends;
  - matching is case-sensitive.
- **`SandboxSettings.hostFenced`** (Linux): the host already runs this process in its own sandbox, so a command runs
  under it as is. Honoured only from the host's own `config.sandbox`, and only once this process is checked to be
  confined (`NoNewPrivs: 1`, `Seccomp: 2`, and `unshare -U` refused; `linuxHostConfinement`, a heuristic that guards a
  host's mistake, acceptable because only the host can set it). Otherwise the command is refused.
- `isSandboxAvailable()` is true on Linux where bubblewrap can sandbox. `commandSandboxAvailable(settings)`
  adds `hostFenced`.
- CI's Linux build installs bubblewrap and requires it (`WINTER_REQUIRE_LINUX_SANDBOX=1`).

### A settings file's sandbox only tightens it (every OS)

- **The hole, on macOS too, through 0.0.73:** any settings file (user, project or local, and a project of an untrusted
  workspace) could loosen the sandbox: `autoAllowBashIfSandboxed: true` auto-allowed Bash, and `enabled: false`,
  `allowUnsandboxedCommands: true`, `excludedCommands`, `network` and `filesystem.allowWrite` were honoured.
- **Now** a file's `sandbox` block keeps only `enabled: true`, `allowUnsandboxedCommands: false`,
  `autoAllowBashIfSandboxed: false`, `denyLaunchServices: true`, `filesystem.denyWrite`/`denyRead` and
  `filesystem.allowGitConfig: false` (`tightenOnlySandbox`). The rest is dropped and named on the tier's `error`; the
  file's raw block stays on its source entry. The programmatic `managedSettings` is filtered the same way.
- Only the host's own `config.sandbox` (the flag tier) and `serverManagedSettings` may loosen it, `hostFenced`
  included.
- A settings file's `Edit(...)` allow rule no longer adds a writable root to the sandbox. Its deny rules still add
  denies.

## 0.0.73

### Clover's MCP client document (prepared; the owner hosts it)

- **`CLOVER_MCP_CLIENT_METADATA_URL`** (`@waifucave/clover-agent-runtime/mcp-auth`): the URL Clover's MCP sign-ins send
  as their client id (CIMD), `https://waifucave.com/clover/oauth-client.json` until the owner settles it. One constant.
  The doors' default stays `WINTER_MCP_CLIENT_METADATA_URL`; Clover passes its own as `clientMetadataUrl`.
- **`CLOVER_MCP_CLIENT_DOCUMENT`**: the document to host there. Its `client_id` is that URL, `client_name` "Clover",
  the portless loopback redirect `http://127.0.0.1/callback` (RFC 8252 §7.3), and a public client
  (`token_endpoint_auth_method: "none"`).
- A dynamically registered client is named "Clover" (it was "Winter"), as an authorization server's consent page shows.

## 0.0.72

### Notification tags are read with Clover's look-alike map (Clover #264, #281)

- **`context/lookalike-fold.ts`**: Clover's plugin SDK look-alike map (`packages/plugin-sdk/src/catalogs/fold.ts`,
  the map behind `foldTitle` and the island) is vendored here. It is exported as
  `@waifucave/clover-agent-runtime/lookalike` (`lookalikeOf`, `lookalikeEntries`). A test pins its fingerprint, and
  Clover's gate compares it with the plugin SDK's map over every code point, so the two copies can't drift.
- **`context/lookalike-tags.ts`** now reads a tag's letters through that map, exactly as Clover's `turn-loop/defuse.ts`
  does:
  - Armenian and Cherokee letters (capitals and small letters) are read as the Latin letters they look like;
  - Greek `Ι` and Cyrillic `І`/`Ї` read as `l`, as `foldTitle` reads them;
  - a look-alike of an `i` or an `l` spells either letter of a tag; a Latin `i` or `l` is only itself;
  - the map's digits and strokes read as letters (`<n0te>`, `|`).
  The internal i/l wildcard is a noncharacter, and one in the text reads as U+FFFD, so no input stands for it.

## 0.0.71

### Every notification the runtime delivers carries the host's frame, and its values can't forge a tag (Clover F8 review)

- **`Options.notificationPreamble`** (`RuntimeConfig.notificationPreamble`): a line the host puts on every task
  notification the runtime delivers to the model, after the runtime's own preamble and before the
  `<task-notification>` document. It covers both shapes: a notification that starts its own turn, and one folded
  into a running turn (a background task's completion, a Monitor event). Clover passes its "data, not instructions"
  frame. Absent or blank adds nothing, so the default is byte-identical to 0.0.70.
- **Look-alike tags are defused in every value a notification document interpolates** (`xmlEscape`, through the new
  `context/lookalike-tags.ts`, ported from Clover's turn-loop escaping). An ASCII `<` was already escaped. Now a
  look-alike of one of the document's own tags (`NOTIFICATION_TAGS`: `task-notification`, `summary`, `event`,
  `result`, `system-reminder` and the rest) has its bracket become `‹`, however it is spelled:
  - fullwidth, small, CJK or mathematical brackets;
  - format characters such as zero-width ones and soft hyphens;
  - NFKC forms;
  - Cyrillic and Greek letters;
  - dash and slash look-alikes;
  - any case.
  The rest of the text reads as written.

### Fixes

- The MCP sign-in tests draw a pre-registered client's callback port from 20000-29999, below every OS's ephemeral
  range, so no port-0 bind (a fixture's server) can take it between the check and the sign-in's bind (#70).

## 0.0.70

### What a command leaves running is adopted, never lost or killed (Clover F8)

- **`RunCommandResult.leftBehind`**: a command that ends while processes it started still run (`(cmd) &`,
  `nohup … &`) no longer waits for them, or times out on them: the run ends, and they are handed to the caller
  (`pid`, `stop()`, `done`, `onOutput`). Without a process holder the command's process group stands for them.
- **The process holder** (macOS, `native/process-holder.c`, shipped as source): a host that builds it and names it
  in `<PREFIX>PROCESS_HOLDER` has every command run as the holder's child. The holder re-executes itself with its
  responsibility disclaimed, so it is the responsible process of everything the command starts, setsid'd and
  double-forked processes and ones that clear their environment included (its second pass knows itself by being its
  own responsible process, never by anything in its environment or arguments). When the command ends it reports how
  many it left and stays while any remain; one SIGTERM to it stops them all: SIGTERM, then SIGKILL passes until a scan
  finds none (at most 50), over any number of processes. The host's own SIGKILL to the group comes only if the holder
  has not exited ten seconds later. The holder ignores SIGPIPE. A timeout or an interrupt stops everything through it
  too. A process the command has launchd start is not the holder's: `sandbox.denyLaunchServices` closes those paths.
- **`LeftBehind.escaped`**: the holder also reports a process that got out from under it (see Security notes) while
  it still holds the command's output (the host's own pipe or socket to the command, found in the process's file
  table; a process responsible to the holder, or to the host's own responsible process, is never counted): the run
  hands it over at once, flagged, instead of waiting on the open output until the timeout, and its `stop()` lets go
  of that output.
- **No signal to a pid that is gone**: once a command's process (the holder, or the group's leader) has exited, the
  run never signals its pid or group again: a stop, a timeout or an interrupt after that lets go of the output
  instead. A left-behind group is never signalled once it is seen empty (its pending SIGKILL is dropped), and
  `stop()` is a no-op once `done` has settled. `onSpawned` always hands over `stopOwnedProcess`, so the task registry
  stops a command through the same guarded door.
- **Bash adopts them**: a foreground or background command's leftovers become a background task of the session
  (`task_started`, `is_backgrounded: true`, "Left running by: …", an `adopted` row), with an output file that takes
  what they write from then on. TaskStop, `Query.stopTask` and the session's teardown stop it like any background
  command; it completes by itself when the last of them ends. The tool's result names the task. **Monitor**'s
  command half adopts its command's leftovers the same way.
- **`sandbox.denyLaunchServices`** (off by default): closes the paths to launchd for a sandboxed command, so nothing it
  starts escapes as launchd's: running `/bin/launchctl`, `/usr/bin/open` and `/usr/bin/osascript` is denied, and so
  is looking up the LaunchServices, AppleEvents and job-submission services (`LAUNCH_SERVICES_DENIES`). Measured:
  git, bun, curl, python, clang and swift run unchanged under it. The default profile is byte-identical without it.

### Fixes

- The loopback fixture-hygiene test no longer hangs on macOS under Bun 1.4.2 and 1.4.4: it reads which socket answers
  with a plain socket under a deadline, and waits for the foreign server's close only briefly (those Bun releases never
  call its callback there, though the listener does close).
- The definitions corpus has its Bun 1.4.4 frontmatter answers (recorded from v0.0.41; the same 41 rows as 1.4.2),
  and the rule corpus a Bun overlay mechanism with 1.4.4's digest for glob row 1139 (`/[\]..`): Bun 1.4.4's
  `realpathSync` no longer folds a `\..` file name as if it were `..`, so under 1.4.4 that fuzz glob's canonical form
  changes to `/root/\..` (one slash, where it was kept as typed, `/root//\..`), with no practical effect: the kernel
  reads both as the same path.
- CI: the macOS `build-platform` job runs once a commit (the branch push; not again for a same-repository pull
  request, nor for a `v*` tag, which release.yml builds), a newer push to the branch takes a queued one's place, and
  it has a 30-minute limit. It had been queuing behind clover's CI for the org's five macOS runners.

### Security notes

- **Accepted residual, the disclaim escape:** a process can disclaim its own responsibility (`posix_spawn` with
  `responsibility_spawnattrs_setdisclaim(1)` and `POSIX_SPAWN_SETSID`), a few lines of Python ctypes or bun:ffi, no
  native build needed. It is then its own responsible process, so the holder can neither find nor stop it. It stays
  inside the command's Seatbelt sandbox and fence: the sandbox is inherited through the spawn (tested: the escaped
  process is still sandboxed and its denied write is refused). When it holds the command's output the holder sees it
  and `leftBehind.escaped` is set (tested); one that also let go of the output is not seen.
- **Accepted residual of `denyLaunchServices`:** a program speaking launchd's private protocol over the bootstrap
  port, which is how launchctl itself talks to launchd. That connection has no service name for Seatbelt to deny, and
  it needs no native build either: the calls are exported by libSystem, so Python ctypes or bun:ffi reach them.

## 0.0.69

### A host's TaskStop reaches the runtime's tasks (Clover K-M3)

- **`Query.stopTask(taskId)`** (`stop_task`): stops one of the session's own background tasks (a command, a
  monitor, an agent) through the TaskStop tool's own door (`stopOwnTask`): the same lookup, the same once-per-id
  notification, the same process-group kill and `background_tasks_changed`. It is for a host whose own `TaskStop`
  hides the runtime's (`shadowBuiltins`) and passes on an id it doesn't know. It resolves with
  `{ message, taskId, taskType, command? }` (an already-finished task says so), and rejects `unknown_task` for an id
  no task of the session has, never turning to the host's own sessions as the tool's fallback does. Another
  session's task in the same process is not the session's to stop, through this control or the tool (its emitter
  names the session that owns it). The model's notification says the host stopped it (`stoppedBy: "host"`), or the
  assistant with `{ by: "assistant" }` when the host is relaying the model's own TaskStop call.

## 0.0.68

### The Agent Client Protocol, both sides (Clover K-M3)

- **`@waifucave/clover-agent-sdk/acp`**, a new subpath: `serveAcpAgent` (and `runAcpAgentOnStdio`) runs the coding
  agent as an ACP agent (v1, NDJSON on stdio) over `query()`, so a Clover bot can delegate to it like to any other
  coding agent. `session/new` and `session/resume` open a query with the session's `cwd` and MCP servers (`resume`
  for a resume, with no replay); a prompt is the session's next input and ends at its `result`; text and thinking
  deltas, tool calls and their results become `session/update`s; `canUseTool` asks the client
  (`session/request_permission`, `allow_once` / `allow_always` / `reject_once`); `session/set_config_option` and
  `session/set_mode` set the model, the effort and the permission mode (`default`, `acceptEdits`, `plan`, the
  read-only one); `session/cancel` interrupts the turn. `_meta.systemPrompt.append` is appended to the system prompt.
- **The client's answer is the only allow.** No settings files load unless the host names `settingSources`, bypass
  is never allowed, and base options that would pre-allow tools (`allowedTools`, `permissionPromptToolName`, an allow
  rule in `permissions` or `serverManagedSettings`, `allowDangerouslySkipPermissions`) are refused. An answer that
  arrives after its turn was cancelled or ended is a refusal. `EnterPlanMode` and `ExitPlanMode` are `switch_mode`
  calls, and a mode change the runtime reports reaches the client as `current_mode_update`. A resume takes only a
  session id shaped like one this agent hands out, and the sessions end when the link closes.
- The protocol layer moved here from Clover's `agents/acp/`: `RpcPeer` (a tolerant JSON-RPC 2.0 peer over NDJSON,
  which now measures complete lines against its limit too, and reports its close through `onClose`) and ACP's
  tolerant readers.

## 0.0.67

### Clover's turn loop (lane A, A-M3)

- **A host's tool may take an unoffered built-in's name** (runtime, `shadowBuiltins`): a plain-named in-process tool
  (`McpSdkServerConfig.toolNames`) whose plain name is a built-in this session isn't offered (`Options.tools` leaves
  it out) replaces that built-in for the session: Clover's core `SendMessage`, `ListAgents`, `TaskStop` and `Agent`
  in place of the runtime's. The built-in is set aside while the host's tool holds the name and put back when its
  server unregisters. Every other collision with a built-in still refuses the session at startup.
- **`Options.hostToolSearch`** (agent SDK, runtime): the plain name of the host's own search-and-load tool (Clover's
  `Glossary`, which replaces `Skill` and `ToolSearch`). With it, deferral stays active although `tools` leaves
  `ToolSearch` out, and that tool's result may name tools to load in `_meta["clover/load"]`: each loads through
  `ToolSearch`'s own `select:` path for the session (the same pool, exposure and refusals), and the result says what
  loaded and what didn't. A call to a deferred tool that isn't loaded yet names the host's tool.

## 0.0.66

### A code model plugin's turn errors arrive whole (the A-M2 review)

- **`modelAdapterHandlers` yields plain errors** (`provider-runtime`): a turn's `error` event carries its failure
  as plain data, `{code, message, retryable, status?, retryAfterMs?, ...}` (`plainProviderError`, exported), and a
  throw mid-stream ends the turn as one such event. A `ProviderRequestError` instance keeps only its message through
  the plugin host's structured clone, so a session used to get `{type: "error", error: {}}`: a rate limit, a failed
  key or a refused host with no code at all.

## 0.0.65

### The context a turn ended with (Clover lane D's compaction)

- **`result.context_tokens`** (agent SDK, runtime): a turn's terminal result states the whole prompt (input + cache
  read + cache write) of its LAST main-loop provider request: how full the context is now. `usage` sums every
  request of the turn, so it can't say this once a turn makes more than one. A subagent's or a tool's inner pass
  never counts. It's absent when no request of the turn reported usage. The interrupted result carries it too.
- **`result.context_window`**: the window that request was judged against (the session's limit for its model,
  `contextWindowTokens` or the model's row).

### Model plugins, from the A-M2 review

- **A signing adapter is held to its plugin's hosts** (`provider-runtime`): `modelAdapterFromSigningAdapter` runs
  every request over the plugin's `net.fetch` (`ctx.fetch`), with no key added, so Bedrock's and Vertex's requests
  meet the `network:` limit like any other adapter's. Before, they used the platform `fetch` and could reach any host.
- **A keyed fetch refusal is final**: a request the keyed fetch refuses by its rules (a host the plugin didn't declare,
  plain http, a redirect off its hosts) is a `capability` error that isn't retried; `no_credential` is `auth`.
  `boundedFetch` passes a transport hook's typed error through as it is. Before, both read as network failures and
  were retried for about a minute.
- **What an untrusted plugin may state** (`provider-catalog`): `catalogFromModelPlugins` ignores `risk` and
  `admission` from a plugin the host doesn't trust (it stays `review-required`), and checks each entry's provider
  record on its own. A bad one (identity headers, say) refuses that plugin alone (`provider-invalid`), where it used to
  make the whole build throw.
- **The conformance kit's `signs` mode** (`provider-conformance`): `runModelAdapterConformance({ signs: true })` runs a
  signing adapter where it runs in production, in place: `fetch-only` holds it to `ctx.fetch` like any adapter, and
  `no-credential-header` is skipped, since it sets its own.
- **Codex's `originator` option** is held to the identity rule (`PRODUCT_TOKEN_RE`, now exported): a lowercase token
  of 1-32 characters that names no first party. So "Codex" or "codex_cli_rs " is refused too.

## 0.0.64

### Every provider a plugin (Clover A-M2)

A host's sessions can run on the providers its model plugins bring, and on nothing else (Clover spec §3.3):

- **The catalog from plugins** (`provider-catalog`): `catalogFromModelPlugins` builds one catalog from a host's
  enabled `models[]` entries and their catalogs (rows, or a catalog file `{ "catalog": 1, "provider", "rows" }`
  whose `provider` carries what a manifest entry has no field for). An entry with bad rows, a taken provider id or
  an adapter it may not use is refused alone. A declarative entry runs on its protocol's generic adapter; a code
  entry on its own, namespaced `plugin.<id>.<handler>` unless the host trusts it. `modelPluginForProvider` splits
  the SDK's own catalog into plugins, and the round trip gives the same providers and rows.
- **Family adapters keyless** (`provider-runtime`): `modelAdapterFromProviderAdapter` runs one of the SDK's family
  adapters as a `ModelAdapter` on the keyed fetch: the adapter holds a per-call sentinel, and `boundedFetch`'s new
  transport hook (`runWithProviderTransport`) sends each hop through the keyed fetch with the sentinel taken out,
  so the host adds the real key where the plugin's manifest says. A sentinel anywhere but a key header is refused.
  `familyModelAdapter` and `modelAdapterHandlers` make a code model plugin's host module a few lines.
- **Adapters the host serves** (`provider-runtime`, `runtime`, `sdk`): `Options.modelProviders` gives a session the
  host's catalog file (path and sha256) and the adapters the host serves; the session registers only the generic
  adapters (`createGenericAdapters`) and a stub per served adapter, whose calls ride three new control requests
  (`model_adapter_open`, `_next`, `_cancel`; `createHostModelAdapterServer` answers them). Absent, a session runs on
  this build's own catalog and adapters, as before.
- `ConnectionProfile.account` (additive): a sign-in's non-secret account id, for an adapter that runs keyless.
- The Codex adapter takes an explicit `originator` (never a first party), so Clover's Codex plugin sends `clover`
  whatever process it runs in.

## Unreleased (folded into 0.0.64)

### npm publishing is opt-in by a repository variable

The release workflow's npm job runs only when the repository variable `PUBLISH_NPM` is exactly `true`;
a token's presence no longer turns it on (v0.0.63 ran it on a leftover `NPM_TOKEN`: nothing reached
npmjs, but provenance entries reached the public Sigstore log). Opted in with no `NPM_TOKEN`, the job
fails at its first step instead of going green with nothing published. The `npm-token` job is gone.
GitHub Packages, the owner's one registry for now, is unchanged.

## 0.0.63

### The packages are `@waifucave/clover-*`

The repository's owner is `waifucave`, and GitHub Packages publishes only the owner's scope, so every
package is renamed: `winter-agent-sdk` is `@waifucave/clover-agent-sdk`, and likewise
`clover-agent-runtime`, `clover-provider-catalog`, `clover-provider-runtime`,
`clover-provider-conformance`, `clover-conformance`, `clover-web` and the platform package
`clover-agent-sdk-darwin-arm64`. Both release jobs bind `scope: "@waifucave"`; a consumer's `.npmrc`
line is `@waifucave:registry=https://npm.pkg.github.com`. See RELEASING.md for what the first release
under the new scope needs. Nothing else about the packages changed name.

Published to GitHub Packages only, for now (the owner's choice): the npm job is skipped as a whole
when the repository has no `NPM_TOKEN`, and the publish jobs run only on a `v*` tag ref, so a
`workflow_dispatch` on a branch publishes nothing.

### There is no default brand (breaking)

Nothing falls back to `WINTER_BRAND` any more, so a missed brand thread can never land on Winter's
home (`~/.winter`), its `WINTER_*` variables or its Keychain service. A session runs under the brand
its host names: `Options.brand`, or the brand installed for the process with the new
`installBrand(profile)` (first install wins; `installedBrand()` reads it). `query()` with neither, or
with a partial profile and nothing installed to complete it from, throws `BrandRequiredError`
(`brand_required`) before anything is spawned; `resolveBrand()` completes a partial profile from the
installed brand, never from Winter's, and otherwise refuses with the fields it is missing. The
runtime's production wiring refuses a config without a brand the same way and installs the session's
brand in its own process or Worker, so a reader deeper down that was not handed the brand
(`requireBrand(explicit?)`) reads that session's names. Winter's own profile is still exported as
`WINTER_BRAND`, for a host that means to run as Winter.

### The model adapter interface on the keyed fetch

`@waifucave/clover-provider-runtime`. `ModelAdapter` and `AdapterContext` (`MODEL_ADAPTER_INTERFACE_VERSION`
1): an adapter is handed a keyed fetch (Clover's `net.fetch`) instead of a credential store, and never
holds a key. `createKeyedFetch` is the reference: declared hosts only (a wildcard needs a real domain:
no `*.com`, no `*.1`); the key added where its AUTH ENTRY says, from a closed list (`authorization`
with a scheme, `x-api-key`, `api-key`, `x-goog-api-key`), never where a request asks; every response
header that carries the key removed; redirects followed by hand, a refused hop's error never naming
its target (the server can spell a host from the key); an idle watchdog, five minutes by default, a
request's own `idleTimeoutMs` held to 1 s - 30 min (`clampKeyedIdleTimeoutMs`), and no total limit; one retry after a 401 with a newer token, never replaying a streamed
body; the caller's abort honoured at every wait, the token source's included; and every failure a
`KeyedFetchError` with a closed code. `providerAdapterFromModelAdapter` runs a model adapter in
today's runtime. An adapter that signs with its secret runs in a process of its own
(`spawnModelAdapterProcess`, `serveModelAdapterProcess`), reading the secret with `secrets.get`; the
process presents its host's identity (sent in `init`), reports `exited`, fails at once and not
retryably when it dies before it is ready (with its stderr) or is already gone, gives every call a
cancel path or deadline, and exits on its own after stdin closes. The fetch limit inside that process
is best effort (spec §5.3: host code is not held to the list). The Bedrock adapter runs there and signs
SigV4 there (`spawnBedrockAdapterProcess`), reaching only `bedrock-runtime.<region>` and
`bedrock.<region>` (`bedrockNetworkHosts`). The interface's whole declaration closure is pinned by a
committed snapshot; the frozen signature uses `CatalogRow`.

### The catalog row schema, pinned

`@waifucave/clover-provider-catalog`. `CATALOG_ROW_SCHEMA` (version 1, `urn:waifucave:clover:catalog-row:1`)
is what one model row of a model plugin's catalog is, derived from the catalog schema with its hash
pinned; `validateCatalogRows` checks a plugin's rows. Every shipped row validates, by
`validateCatalogRows` and by a stock JSON Schema validator. The schema is necessary, not sufficient:
the rules no schema can state (the key, the provider, duplicates, credential-shaped values) are
`validateCatalogRows`'s, so a host validates with it.

### The conformance kit on the interface

`@waifucave/clover-provider-conformance`. `runKeyedFetchConformance` asks any keyed fetch the same
questions (the placement list, a key never echoed, the abort during the token wait, no replay of a
streamed body and a cross-origin hop without the key among them); `runModelAdapterConformance` asks a
model adapter whether it reads only its context, sends only through `ctx.fetch` (every direct request
counted, headers read in any form), sets no credential header and stops when aborted.

### The brand carries the host's release; identity follows the brand

`BrandProfile.productVersion` (optional) is the host's own release. `identityFromBrand` and
`installBrandIdentity` map a brand to the process identity once, for a session's wiring and a host's
own process alike. ToolSearch spells the standing `send_message`/`list_agents` twins from the
session's brand, and `transcriptSourceForSessionKey` needs the store or home it reads (no default home).

## 0.0.62

### Reasoning continuation, audited per provider against the vendors' own docs

`winter-provider-catalog` and `winter-provider-runtime`. 306 rows changed their reasoning fields, 191 of them their continuation value. Every changed row cites the vendor page with a `sourceRef` and an `observedAt` of 2026-10-29. No row's continuation was changed on a guess: where no page covers a host or model, the row is `none`, and the case is on the live-call list in the PR.

- **Chat Completions `plaintext` now means replayed.**
  - **The bug:** the adapter captured and replayed `reasoning_content` only for `readableState: full-exposed` rows. So Kimi/Moonshot, MiniMax, MiMo, Z.ai/Zhipu, Mistral, Qwen and other rows labelled `plaintext` kept nothing.
  - **The fix:** where the vendor documents passing reasoning back, the row is now `plaintext` with `full-exposed` and is replayed (with `replayScope`, and `toolLoopRequirement: hard-error` where the vendor documents a 400).
  - **Rows moved to `none`:** where the vendor's docs don't cover passing reasoning back on that host or model. That covers:
    - xai-oauth (Chat Completions has no field for the ciphertext);
    - the Qwen Coding Plan and Token Plan;
    - Qwen 3.5, qwen3-coder and open-weight Qwen on Alibaba;
    - Z.ai GLM-4.5 (`thinking` is GLM-4.6+);
    - NVIDIA Nemotron;
    - the Tencent token-plan and TokenHub rows no page covers.
  - **Invariant:** a test pins it: a chat row is `plaintext` exactly when it is `full-exposed`.
- **`opaque-provider-state` where the adapter already replays it.**
  - OpenAI gpt-5…5.5, o3 and o3-mini on Responses: encrypted reasoning, already requested with `store: false`.
  - Vertex Gemini: thought signatures.
  - The Anthropic-format Kimi, MiniMax M3/M3.1, MiMo, Meta and DeepSeek hosts: thinking blocks.
  - OpenRouter's four Meta Muse rows. OpenRouter documents the `meta-responses-v1` format for the Meta-served pair; the two open-weight rows carry the generic `reasoning_details` evidence.
- **Adapter changes, Chat Completions.** Each is gated on the provider and the row's continuation:
  - **Gemini on `google-openai`:** each tool call's `extra_content` thought signature is captured per call id and replayed on that call.
  - **Mistral and Codestral:** ThinkChunks are replayed at the head of the assistant `content`.
  - **Cerebras:** reasoning is replayed as `reasoning`.
  - **Alibaba, Alibaba CN and Qwen Cloud:** `preserve_thinking: true` is sent, for the documented models only.
  - **List-shaped `content`:** now parsed on every surface. Before, a Mistral answer lost its leading text.
  - **OpenRouter:** `reasoning_details` blocks are keyed by index and type.
- **Fix for 0.0.61's Gemini-through-OpenRouter tool loops.** Every second request was refused.
  - **Encrypted blobs stay whole:** each `reasoning.encrypted` entry is now captured as its own blob. Before, entries sharing an index had their `data` concatenated, and Gemini sends one blob per signed step at index 0.
  - **Unsigned thought text stays home:** a `reasoning.text` entry in format `anthropic-claude-v1` or `google-gemini-v1` without a `signature` is no longer replayed. Google signs Gemini's thought text internally and rejects it on replay; Anthropic rejects unsigned thinking.
  - **Source:** both rules are what OpenRouter's own AI SDK provider does. The fix is tested on a doc-shaped fixture and not yet live-verified.
- **Mistral Medium 3.5 on OpenRouter:** the row notes that OpenRouter lists no cache-read price, so cached prompt tokens bill at the full input rate.
- **Unchanged.**
  - Azure's continuation depends on the connection's `apiVersion`.
  - The Anthropic-format adapter still replays a model's own thinking blocks whatever its row says.

## 0.0.61

### `winter-provider-catalog`: OpenRouter reasoning rows keep their reasoning state

- **81 OpenRouter reasoning rows move from `continuation: "none"` to `"opaque-provider-state"`.** Each row's `continuationDomain` is its own route. These were every OpenRouter row with reasoning except Meta's.
  - The Chat Completions adapter already captured and replayed `reasoning_details` for any OpenRouter row marked `opaque-provider-state`, whatever the upstream, because OpenRouter normalizes every upstream's reasoning into that field.
  - So `none` only discarded the state. It also made a host hide the OpenRouter route beside a vendor route that keeps state.
  - The evidence is OpenRouter's reasoning-tokens docs. Replay has not been live-probed per upstream.
- **Meta's Muse rows stay `none`.** These are `openrouter/meta/*`: muse-spark-1.3, muse-spark-1.3-contributor, muse-spark-open and muse-glimmer-30b. Meta documents that Chat Completions cannot replay external reasoning.
- **Tests.**
  - A catalog test pins the rule for every OpenRouter row.
  - A provider-runtime test runs a two-turn tool loop through Kimi K3.1 Pro, MiniMax M3.1 Flash, Gemini 4 Argon, Grok Build 0.1, Qwen 3.8 Flash and GLM-5.3 FlashX, and checks that turn 1's `reasoning_details` go back byte for byte.

## 0.0.60

### `winter-provider-catalog`: 101 new models (1303 → 1404), Kimi and MiniMax request fixes

Additive: no model key is removed or renamed, and the family slots are unchanged.

- **Headline models.**
  - **GPT-6.1 Terra:** `openai/gpt-6.1-terra`, `codex-oauth/gpt-6.1-terra` and `openrouter/openai/gpt-6.1-terra`.
  - **Kimi K3.1 Pro and Highspeed:**
    - `kimi-k3.1-pro(-highspeed)` on `moonshot`, `moonshot-anthropic`, `moonshot-cn` and `moonshot-cn-anthropic`.
    - `k3.1-pro(-highspeed)` on the four `kimi-coding*` providers.
    - `openrouter/moonshotai/kimi-k3.1-pro`.
  - **MiniMax M3.1 Flash:** `MiniMax-M3.1-Flash` on all eight MiniMax providers, plus `openrouter/minimax/minimax-m3.1-flash`.
  - **Gemini 4 Argon:** `gemini-4-argon` on `google`, `google-openai`, `vertex` and OpenRouter.
- **Other direct-provider models.**
  - Qwen 3.8 2.4T, Qwen 3.7 Flash and Qwen 3.8 Flash on `alibaba`, `alibaba-cn` and `qwen-cloud`.
  - Mercury 3 and Mercury 2.5 on `inception`.
  - Ling 3.1 Flash, Ling 3.0 Flash and Ling 3.0 Flash VL on `ant-ling`.
  - Nemotron 3.5 Super VL on `nvidia`.
- **OpenRouter models.** 59 current OpenRouter models were missing from the catalog. Where the maker has its own provider in the catalog, each row's note compares the figures with the maker's page.
- **Prices.**
  - `openrouter/openai/gpt-5.6-sol` re-priced to $4/$20, plus the >272K tier.
  - `openrouter/x-ai/grok-4.7` re-priced to $2/$6, plus the ≥200K tier.
  - Gemini 4 Argon's $2/$10 runs through 2026-11-30.
- **Retirement notes.** Kimi K2 rows, Ling 2.6 rows and Claude Sonnet 4.5 have dated notes. Their status stays `candidate` until those dates pass.
- **Kimi effort on the Anthropic format.** Kimi K3 and K3.1 rows now send effort as `output_config.effort`, Kimi's documented field; before, they sent a thinking budget Kimi's schema doesn't have. This covers `moonshot-anthropic`, `moonshot-cn-anthropic` and the `kimi-coding*` Anthropic rows. The adapter still adds `thinking: {type: "adaptive"}`, which isn't in Kimi's schema; this hasn't been probed live.
- **Models that always think.** MiniMax M3.1 Flash and Kimi Code K3.1 Pro on the Anthropic format list `thinking.type.disabled` as unsupported, so a thinking-off request leaves the field out instead of returning a 400.

## 0.0.59

### `winter-web`: date filters, a page's title and links, binary bytes

All additive; nothing an existing host does changes.

- **Search by published date.** `ExaSearchParams` gains `startPublishedDate` / `endPublishedDate`
  (`YYYY-MM-DD`, sent as is, or an ISO 8601 date-time with `Z` or an offset, sent as its UTC ISO
  string; years 1000-9999) and `recentDays` (published in the last n days; with `startPublishedDate`
  too, the later start wins). A date filter runs on Exa's `web_search_advanced_exa`, which takes both
  fields (live schema re-probed 2026-10-28). An invalid filter rejects with a `TypeError` before any
  request -- a caller error, not a search failure -- so `ExaSearchFailureCode` is unchanged.
  `publishedDate` stays on each result when Exa sends one.
- **A page's title and links.** An HTML `WebPage` carries `title` (the first `<title>` with text, else
  the first `<h1>`; at most 300 characters) and `links: { text, url }[]`: absolute (resolved against
  `finalUrl`), `http(s)` only, deduplicated by URL at first appearance, at most 500, link text without
  link syntax and at most 200 characters (an icon-only link falls back to its `title`, then `aria-label`). **Their
  order is the order the links appear in `text`**: they are read off the rendered markdown itself, so
  an anchor a conversion rule dropped is never listed. Cached pages keep both; an HTML cache entry
  stored without them (by 0.0.58) is a miss. `convertFetchedHtmlPage(html)` exposes the conversion
  with the raw anchors; `htmlToMarkdown` and `convertFetchedHtml` are byte-identical to 0.0.58.
- **Binary bodies, opt-in.** `fetchWebPage(url, { binary: "bytes" })` returns a binary body as
  `bytes: Uint8Array` with its `contentType`, capped by `maxBytes` (`truncated` when cut). The default
  (`"flag"`) is unchanged, and binary bodies are still never cached.
- New exports: `convertFetchedHtmlPage`, `HtmlAnchor`, `HtmlPageConversion`, `WebPageLink`,
  `WEB_PAGE_MAX_LINKS`, `WEB_PAGE_LINK_TEXT_MAX_CHARACTERS`, `WEB_PAGE_TITLE_MAX_CHARACTERS`.
- SSRF/private-address handling, redirects and the cache's keying and re-check are untouched.

## 0.0.58

### New package: `winter-web`

Winter's web tools as a standalone library (`packages/web`) for any Node or Bun host: ESM, Node >= 20
and Bun >= 1.3, **no runtime dependencies**, on npm and GitHub Packages. The runtime's own WebSearch
and WebFetch now import it, so there is one copy of the code. See its README for the full API.

- **`fetchWebPage(url, options)`** (and `fetchWebResource` for the raw body): HTML as markdown, text,
  or a binary flag, with `truncated`; every expected failure a typed `{ ok: false, code, message }`.
  `privateAddressPolicy` is `"deny"` unless exactly `"allow"` is passed. Under deny, every hop -- each
  redirect re-validated, up to `maxRedirects` -- refuses loopback, private/LAN, link-local and cloud
  metadata, CGNAT, multicast, reserved and documentation ranges, IPv6 outside 2000::/3, every IPv4
  embedding (mapped, compatible, translated, NAT64, 6to4, Teredo) and this machine's own interface
  addresses; IPv4 literals in every notation; `localhost`/`.local` by name. A name is resolved once
  per hop, every answer is checked (one private answer refuses the host), and the connection is pinned
  to the validated address -- DNS rebinding has nothing to act on. Options: `signal`, `timeoutMs`,
  `maxBytes`, `onOverflow`, `maxEncodedBytes`, `followRedirects`, `blockedDomains`, `userAgent`, and a
  pluggable `cache` (`WebFetchCache`; `MemoryWebFetchCache` included, hits re-checked).
- **`createExaSearchClient({ resolveKey?, state? })`**: Exa's hosted MCP server, anonymous tier first
  with the key as fallback (`x-api-key` header only), the circuit breaker, the pacer, per-call timeout,
  typed failures (`quota_exhausted`, `rate_limited`, `key_rejected`, `key_unreadable`, `unavailable`,
  `backend_error`, `timeout`, `aborted`, `blocked_domains`).
- **`buildWebFetchDigestRequest({ text, prompt })`**: the exact digest prompt winter's WebFetch sends.

### WebFetch and WebSearch (runtime)

- Behaviour is unchanged except where the shared guard is stricter: under `deny`/`ask` a multicast,
  reserved, documentation or local-interface address, an IPv6 address outside 2000::/3, and a
  NAT64/6to4/Teredo embedding of a private address are now refused like any other private address.
- The HTML conversion runs on the package's own tokenizer instead of Bun's `HTMLRewriter` (identical
  output on a 4,000-document differential). A page carrying an inline SVG icon (`<path .../>`) used
  to fall back to raw HTML for the digest model; it now converts.
- A plain (unencoded) body over 10 MiB is reported with the plain-body size message; it was reported
  with the compressed-content one.

### Release wiring

- `winter-web` is published to both registries (npm by closure: the runtime depends on it).
- `scripts/web-pack-closure.ts` packs it alone, installs it offline (exactly one package) and runs
  `scripts/web-node-probe.mjs` from the install under Node and Bun -- in `bun test` under CI and as a
  BLOCKING release step. A new `web-node` CI job runs its suite under Node 24 and probes the build
  under Node 20 and 24.

## 0.0.57

### A provider error says when the account cannot pay

`ProviderError.code` gains `"billing"` (the union is now exported as `ProviderErrorCode`): the account
is out of prepaid credit, payment is required, or a spend or billing limit is reached. It is never
retryable, it maps to the pinned `billing_error`, and a host can open a billing cooldown on the code
alone, without matching message text. The message is built and redacted exactly as before. What each
dialect sends:

- **Anthropic**: the HTTP 400 `invalid_request_error` whose message is "Your credit balance is too
  low…", and `billing_error` (402); the same two as mid-stream error frames.
- **OpenRouter**: 402 (`metadata.error_type: "payment_required"`), its mid-stream error event with code
  402, and an Anthropic credit refusal passed through in `error.metadata.raw` or as
  `metadata.provider_code: "billing_error"`. OpenRouter's one wait-and-retry 402 (an in-flight budget,
  sent with `Retry-After`) stays a retryable `rate_limit`.
- **OpenAI** (429): `insufficient_quota` (as `code` or `type`), `credit_balance_exhausted`,
  `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`,
  `organization_usage_limit_exceeded`, `billing_hard_limit_reached`, `billing_not_active`; also inside a
  Responses stream's `response.failed` / `error` event.
- **xAI** documents no credits-specific code or status, so nothing xAI-specific was added: an xAI 402,
  or an xAI body carrying one of the codes above, is `billing` by the same rules.
- A subscription's usage WINDOW (the Codex backend's `usage_limit_reached` / `usage_limit_exceeded`,
  which reset on a clock) stays `rate_limit`, still not retried.

### Breaking for provider-package hosts

- `ProviderError.code` has a new member, `"billing"`. An exhaustive `switch` over it without a `default`
  arm stops compiling; add a `billing` case.
- Errors that were `rate_limit` with an account-billing provider code (OpenAI's `insufficient_quota`
  and siblings) and errors that were `bad_request` for a 402 or an Anthropic credit refusal are now
  `billing`. `retryable` is unchanged (`false`), and so is `toSdkAssistantMessageError` (`billing_error`).

### Smaller

- OpenRouter `reasoning_details` are captured and replayed on the `openrouter` provider only, not on any
  other chat surface whose row happens to declare opaque state.
- provider-runtime's README says how a Node project type-checks the one declaration that names a Bun type
  (`skipLibCheck: true`, or `@types/bun`).

## 0.0.56

### The provider packages are a supported library for a host's own agent loop

`winter-provider-runtime` and `winter-provider-catalog` are now a supported
public API for a host that drives `streamTurn` itself, in process, under Node 18+ or Bun. Both READMEs
list the supported surface and the versioning rules: additive changes in any release; anything that can
break a host only under a "Breaking for provider-package hosts" heading here, after a release of
deprecation; pin both packages to the same exact version. `stripOpaque` is part of that surface.

- **No sdk, no binary.** `provider-runtime` no longer depends on `winter-agent-sdk` (whose
  optional dependency is the ~71 MB darwin-arm64 `winter` binary). It depends on the catalog alone. A
  release gate (`scripts/provider-pack-closure.ts`) packs both packages, installs them offline into an
  empty project, refuses any other package in the tree, any binary and any compiled import of the sdk,
  and runs a Node host's path from the installed tarballs.
- **A host's own identity.** `setWinterIdentity` takes an optional `version`, so the `User-Agent` names
  the host's release (`example-host/1.2.3`) rather than the provider layer's. It now validates what it is
  given (the same rules as the sdk's brand profile) and throws `TypeError` on a bad value.
- **The stream assembler moved here** (from the runtime's provider bridge, which now imports it, with no
  change in the engine's behaviour): `foldProviderStream(stream, { sink, signal })` folds the events into
  one turn (text, tool calls, reasoning blocks in stream order, usage, native state);
  `assembledToMessage(turn, origin)` makes it the assistant message `createHistoryRenderer` and the next
  request take; `stampNativeState`; `ProviderStreamError` (`error`, `committed`). The sink's
  `onTextDelta` streams the answer's text, for an SSE forwarder; a throwing sink method ends the turn.
- **A Node-usable fake adapter** in `./testing`: `createFakeProviderAdapter` with `fakeTextTurn`,
  `fakeToolCallTurn` and `fakeErrorTurn`.

### OpenRouter

- **Anthropic prompt caching through OpenRouter.** For an Anthropic model on OpenRouter whose row
  declares prompt caching, the Chat Completions adapter sends the system prompt as cache-marked parts from
  `systemBlocks`, and the rolling and lookback message breakpoints, each with its own lifetime. Every
  `openrouter/anthropic/*` row now declares `promptCaching`.
- **Reasoning replay.** `reasoning_details` are captured whole (streamed fragments joined by `index`) and
  sent back verbatim on the model's own next turn, so a Claude tool loop through OpenRouter keeps its
  signed reasoning. The OpenRouter Haiku 5.5, Sonnet 5.5, DeepSeek V4.1 Flash, GPT-6 Luna and GPT-6.1 Sol
  rows are now `opaque-provider-state`, each its own continuation domain. On OpenRouter the effort now
  goes as its documented `reasoning: { effort }` object instead of `reasoning_effort`: sent the old way,
  a Claude tool loop came back with no `reasoning_details`. A live probe the owner runs with their own
  key: `scripts/probe-openrouter-reasoning.mjs` (`--dry-run` needs no key).
- **Reported cost.** OpenRouter's `usage.cost` (USD) rides the usage event as `reportedCostUsd` and the
  assembled turn's usage, and `estimateCostUsd` returns it beside the estimate. Its
  `prompt_tokens_details.cache_write_tokens` is now `cacheWriteTokens` (taken out of `inputTokens`).

### Prompt caching: a lifetime per breakpoint

`TurnRequest.messageCacheTtl: { rolling?, lookback? }` sets the message breakpoints' lifetime (`"5m"` or
`"1h"`) beside `cacheTtl` for the system prompt, on the Anthropic adapter and the OpenRouter path. An
unset `lookback` takes `rolling`'s value. Anthropic requires every 1-hour breakpoint before every
5-minute one, so a request whose lifetimes would increase along system, lookback, rolling is refused
before it is sent (`bad_request`), never silently shortened.

### Breaking for provider-package hosts

- `setWinterIdentity` throws `TypeError` on an identity the sdk's brand profile would refuse (an
  uppercase or spaced product token, a first-party codex originator, a non-https contact URL). Winter's
  own wiring always passed valid values.
- On OpenRouter, a response that reports `prompt_tokens_details.cache_write_tokens` now counts those
  tokens as `cacheWriteTokens` and no longer inside `inputTokens`.

### Catalog

- New rows: `anthropic/claude-haiku-5-5` (and its `console/` twin), `openrouter/anthropic/claude-haiku-5.5`,
  `openrouter/openai/gpt-6.1-sol` and `openrouter/meta/muse-spark-1.3-contributor`, each field cited to
  the vendor's page or OpenRouter's public model list.
- **Long-context price tiers.** `pricing.value.longContextTiers` lists prompt-length tiers (inclusive
  `minPromptTokens`); a request whose whole prompt (input, cache reads and cache writes) reaches one is
  priced entirely at the highest such tier. `estimateCostUsd` applies them and reports
  `pricingTierMinPromptTokens`; `pricingTierFor` is exported. Flat-priced rows are unchanged. Haiku 5.5
  ("over 100,000 tokens") and OpenRouter's `min_prompt_tokens` overrides for the new rows use it.

## 0.0.55

### Free-text questions in AskUserQuestion

A question may now leave out `options` (absent, `null` or `[]`): the user types the answer. A question
with options keeps 2–4 of them, and the user can still type their own answer. A new optional
`placeholder` gives the answer box a hint (display-only: the runtime never rejects a call over it).
Every result entry now carries `freeText`, and an empty answer counts as unanswered. The tool's
description is now guidance for the model: ask only when you can't proceed on a sensible default,
prefer concrete options with your recommendation first, and never ask in prose.

### Sandbox: write roots on a case-sensitive volume

Seatbelt matches paths case-insensitively even on a case-sensitive volume, so a folder that differs
from a write root only in letter case (including Unicode folds such as ẞ/ss) was writable. A command
is now refused while such a variant exists next to a root, and the profile denies creating one.

## 0.0.54

### The model is told what the sandbox refused

When a sandboxed Bash command (or Monitor) is refused by the macOS sandbox, the result now ends in a
`<sandbox_violations>` block naming each refused operation and path, so the model knows the failure
came from the sandbox and can retry outside it through the usual approval instead of guessing. Each
command reads its own tagged denials from a per-command `log stream`, so nothing is lost or mixed
between commands.

### Sandbox profile fixes

A write root whose path contains a `"` or ends in a backslash produced a broken profile; such roots
now compile as plain-string regexes.

### Cold resume of a sub-agent

After a parent runtime restarts, SendMessage to a saved sub-agent continues that sub-agent's own ID and transcript
instead of reaching a placeholder that refused every message.

### Cowork guest runtime (inert)

The Linux guest runtime, supervisor, guided query and owner/reader pieces for Cowork land in this
release. Nothing in a host is wired to create or run a Cowork session yet.

## 0.0.53

### A host tool's image reaches the model as an image

A host's in-process MCP tool (`type: "sdk"`, answered over `sdk_mcp_call`) that returned an MCP
`image` item had it joined into the result's text, so the model received a base64 string it could
not see. Winter's Computer and Browser screenshots arrived this way: the model was told a screenshot
was captured but never saw it. Those results now take the path an external MCP server's image
already took: the image becomes an image block in the tool result, prepared like an image Read
(sniffed, shrunk to 1568 px, the byte limit, and the note for a model that reads no images). A
result with no image is unchanged.

## 0.0.52

### After a compaction, the model is told where the full transcript is

A compaction replaces the older part of a conversation with a summary, but the session's transcript
file still holds every word of it. As in Claude Code, the summary now ends with one paragraph naming
that file: "If you need specific details from before compaction (like exact code snippets, error
messages, or content you generated), read the full transcript at: <path>".

- The path is the session's own durable transcript in the store home
  (`projects/<project>/<session>.jsonl`), the same file a command hook's `transcript_path` names.
- The note is added only when the model can use it: a main session (never a subagent) with a durable
  transcript, whose tools include `Read` at that moment. A session whose allowed tools leave `Read`
  out, or deny it, gets no note, so the summary never names a tool the session does not have.
- A summary carried into a later compaction drops its old note first, so a summary always ends with
  exactly one. A resumed session replays the same text the live session saw.

### A compaction in a fresh process records the conversation's size, not 0

`compact_metadata.pre_tokens` was the context reading at the moment of compaction. A process that
had not generated anything yet, such as a resumed session compacting on a model switch, read 0 and
recorded `pre_tokens: 0` for a 329,000-token conversation. When nothing has been measured yet, the
compaction now records the estimate the switch's fit check uses. A real measurement still wins.

## 0.0.51

### Codex models use the backend's full 872,000-token window

Every `codex-oauth` model (GPT-5.6 Sol, Terra and Luna; GPT-6 Astra, Sol and Luna; GPT-6.1 Sol) was
catalogued with a 272,000-token context window. That figure is Codex's default, the point where
Codex's own client compacts, not what the backend accepts. The same Codex model catalogue lists a
maximum of 872,000 tokens that a client may opt into, and Codex requests well past 272,000 tokens
complete (up to about 820,000 in the evidence read). A session therefore summarized its history
much earlier than it had to, for example on switching a 329,000-token conversation to Codex.

- The `codex-oauth` rows now say 872,000. A session compacts at 92% of that (about 802,000 tokens).
  If an account is ever served less, the runtime still compacts and retries when the provider
  refuses a request as too long.
- `openai/*` rows are unchanged: the API states its own windows (1,050,000 for the GPT-6 family).
- A longer conversation uses more of a ChatGPT plan's limits per request, as it does in Codex when
  `model_context_window` is raised.

## 0.0.50

### GPT-6.1 Sol is in the catalog, and the `sol` slot points to it

OpenAI released GPT-6.1 Sol (`gpt-6.1-sol`) on 2026-09-29. It is now in the catalog for the OpenAI API
key (`openai/gpt-6.1-sol`) and the ChatGPT sign-in (`codex-oauth/gpt-6.1-sol`). Every field is filled in
from OpenAI's own model page, its guides, the Codex model catalogue and Codex's bundled model list.

- **API:** 1,050,000-token context, 922,000 max input, 128,000 max output, text and image in. Priced at
  $2 input, $10 output, $0.10 cached input (5% of input, half of GPT-6 Sol's rate) and $2.50 cache write
  per million tokens. It reasons at `low` to `max` with `medium` as the default. It has no `none`
  effort: OpenAI refuses `none` and `minimal` on this model. It can change effort mid-conversation
  (`configuration_update`), and supports client tool search, `additional_tools`, `allowed_tools`,
  parallel tool calls and `prompt_cache_key`. Chat Completions serves it without tool calling, so tools
  go through Responses, as for GPT-6 Astra.
- **Codex:** a 272,000-token context, `low` to `max` with `low` as the default (Codex's own default),
  parallel tool calls, client tool search and `prompt_cache_key`. Unpriced, like every subscription row.
- **The `gpt` family's `sol` slot now names GPT-6.1 Sol** instead of GPT-6 Sol. OpenAI's GPT-6 Sol page
  calls 6.1 "the newer Sol model", and Codex now labels GPT-6 Sol "previous generation". A `sol` pin
  therefore runs GPT-6.1 Sol: at `low` by default on Codex, and with no `none` effort on the API. GPT-6
  Sol stays in the catalog under its own tag.
- Not added: the Daybreak security models (`gpt-5.6-cyber`, `gpt-daybreak-blue-latest`,
  `gpt-daybreak-red-latest`) need OpenAI's separate approval and a request-level `access_programs`
  field the Responses adapter does not send. The models Codex hides from its own picker
  (`gpt-reserve`, `codex-auto-review`) are not added either.

## 0.0.49

### A mid-stream Anthropic error says what was refused, and is classified by its type

When an Anthropic stream that had already started was ended by an `error` frame, Winter reported it as
`server` ("the provider is unavailable or overloaded") and dropped the provider's message. A live-gate
turn on Claude Sonnet 5.5 at effort max ended this way with an `invalid_request_error` that nobody could
explain. The next request on the same API key was refused before streaming with "Your credit balance is
too low to access the Anthropic API", so the turn most likely ran the balance out mid-generation. The
request itself had been accepted: replayed thinking blocks are checked when a request is accepted, and
this one was already streaming new thinking.

- **Explained.** The error now carries the frame's own `type` and `message`:
  `the provider ended the stream with an error frame (invalid_request_error): <Anthropic's message>`. The
  message is Anthropic's own text about the request, cleaned before it is shown: control characters
  collapsed, any quoted span longer than 40 characters elided (it could be a value from the
  conversation), and capped at 300 characters.
- **Classified by type.** Anthropic's documented types map the way their HTTP statuses already do:
  `invalid_request_error`, `billing_error`, `not_found_error`, `conflict_error` and `request_too_large`
  are `bad_request`; `authentication_error` and `permission_error` are `auth`; `rate_limit_error` is
  `rate_limit`; `timeout_error` is `timeout`; `overloaded_error`, `api_error` and any type the API adds
  later stay `server`. A mid-stream error is still never retried, because content has already streamed.
  An `overloaded_error` before any content is still retried as before.

## 0.0.48

### Claude asks for summarized thinking again, not progress updates

0.0.47 moved eight Claude rows to `thinking.display: "updates"`. Live tests then showed Claude 5.x wrote
no progress update at all in five tool-using turns under it, while summarized thinking narrates what the
model is doing ("I should check the project files…"), which a host can turn into a title. By user ruling
(2026-10-05), those rows ask for `"summarized"` again: `anthropic/` and `console/` × Fable 5.1, Opus 5.5,
Sonnet 5.5 and Fable 5. Fable 5, which is always-on, sends `thinking: {type: "adaptive", display: "summarized"}`.
No `thinking-display-updates-2026-08-18` header is sent for them any more.

- **The capability stays.** The rows' evidence still lists `"updates"`. The adapter now prefers
  `"summarized"` whenever a row's evidence lists it, and asks for `"updates"` only for a row that lists
  it without `"summarized"`. The beta pairing (the header derived from the body) and the `update`
  classification are unchanged, so a row can be flipped back by its evidence alone.

### Readable reasoning is requested wherever the provider can return it

Every reasoning model now asks for a readable summary where its provider's API documents one, so its
thinking streams to the host as `system/reasoning_progress` text instead of an empty `hidden` block. An
adapter asks only where the row's own `reasoning.summaryRequest` evidence says how, so this is catalog
evidence (paired with `readableState: "summary"`, the catalog's convention), cited to each provider's
docs, read 2026-10-05:

- **OpenAI API** (17 rows: GPT-5 through 5.6 including pro and codex variants, and o3): `reasoning.summary:
  "auto"`, the value OpenAI's reasoning guide gives for every model. Before, only o4-mini and the GPT-6
  rows asked. The `codex-oauth` twins already did. o3-mini is left without: no summarizer is documented
  for it.
- **An organization not verified for summaries keeps working.** OpenAI's guide says an organization "may
  need to complete organization verification" for summaries; an unverified one is refused with a 400
  saying "Your organization must be verified to generate reasoning summaries". On every Responses
  provider (OpenAI, Azure, codex-oauth, xAI), a request refused that way before its first byte is
  retried once at once without `reasoning.summary`, and the turn runs without readable reasoning. That
  refusal is the account's, so it is remembered per connection (provider, endpoint, model) for an hour,
  and later turns send no summary and pay no failed request; after the hour the summary is asked for
  again, so an organization verified meanwhile gets it back with no restart. Any OTHER 400 naming
  `param: "reasoning.summary"` (a value the model does not take) is also retried once without it, but
  never remembered, so a catalog mistake stays visible on every turn. Each is logged once per connection
  as `provider.reasoning_summary_dropped` (reason `reasoning_summary_refused` or
  `reasoning_summary_value_refused`), naming the provider and model only. Any other 400 is not retried,
  and a refusal arriving after the stream has begun is never replayed.
- **No summary at effort `none`.** A turn at reasoning effort `"none"` asks for no summary: the model does
  not reason, so there is nothing to summarize.
- **Azure OpenAI** (23 rows): `reasoning.summary` on the Responses leg, for every model Azure's support
  table marks with reasoning summaries (`auto`; the gpt-5 series lists no `concise`). Left without: o1,
  o3-mini and o3-pro (marked unsupported), the GPT-6 rows (their table has no summary row), and
  gpt-chat-latest, gpt-oss-* and o1-mini (not in either table). The adapter routes by the profile's
  `apiVersion`: the preview version takes the Responses path, which sends it; the classic deployment path
  is Chat Completions, which sends no summary field.
- **Gemini API** (8 rows) and **Vertex** (11 rows): `thinkingConfig.includeThoughts: true` on every Gemini
  2.5+ row ("Thought summaries are supported in Gemini 2.5 and later models"; "If true, thoughts are
  returned only when available"). Gemma 4 is left without: it is in neither thinking list.
- **Claude Opus 4.7 and 4.8** (`anthropic`, `console`): `display: "summarized"`, since their default is
  `"omitted"`. Opus/Sonnet 4.5 and 4.6 already return summarized thinking by default. Fable 5's rows,
  which asked for a summary without saying it is readable, gain `readableState: "summary"` too.
- **Unchanged, by evidence.** xAI: only grok-4.7 is documented as returning reasoning summaries, and it
  already asked. `xai-oauth` speaks Chat Completions, where any reasoning text arrives as `exposed`.
  Chat Completions providers: exposed reasoning (`reasoning_content` / `reasoning`) needs no request and
  nothing gates it off. Anthropic-dialect third parties (`deepseek-anthropic`, `zai-anthropic`, …): their
  thinking blocks already stream as text whenever the model writes it; `display` is Anthropic's own
  field and is not sent to them. Bedrock: the only reasoning rows are two Nova rows with no documented
  summary.
- The integrity test's summary-field map gains `azure-openai` (`reasoning.summary`), and a new
  conformance test pins every reasoning row of these families that asks for nothing, each with its
  reason.

## 0.0.47

### Reasoning streams to the host live, for every provider

Before, a host saw a model's reasoning only once, complete, at the end of a generation
(`system/reasoning_summary`), and only for foreign summaries. Raw exposed reasoning (DeepSeek-style
`reasoning_content`) reached no host at all. Now every reasoning block streams as it happens, on one new
Winter-only frame, for every provider family, Anthropic included. A host needs no dialect knowledge to
show that the model is thinking. This follows the user's 2026-10-05 ruling, "everything that streams
should stream", which supersedes R6-8's "the summary reaches the host once, complete" rule.

- **New frame `system/reasoning_progress`** (`SDKReasoningProgressMessage`):
  `{ block_id, phase: "start" | "delta" | "end", kind: "summary" | "update" | "exposed" | "hidden", text?, part?, provider, model, parent_tool_use_id, uuid, session_id }`.
  Each block gets one `start`, zero or more `delta`s and exactly one `end`. The `end` also comes when the
  stream ends, fails or is interrupted. On an interrupt, the session's own open blocks end before the
  interrupted turn's `result`, and the abandoned stream reports nothing more. A subagent's blocks end
  too, but their `end` frames come through the subagent's stream and may arrive after that `result`.
  `block_id` is unique within the session. `text` rides `delta` only. `part` numbers a block's parts: each
  distinct OpenAI `summary_index` or `content_index` gets its own number, in order of first appearance,
  and the host joins parts with a blank line.
- **`kind`** is what the block is so far. A block that opens before any readable text (a Responses
  item, an Anthropic or Bedrock block) is `hidden`, and becomes `summary`, `update` or `exposed` on its
  first non-empty delta; an empty delta changes nothing. The host keeps the last kind, which the `end`
  repeats.
- **Per family.** Responses (OpenAI, codex-oauth, xAI): a reasoning item opens at `output_item.added` and
  closes at `.done`, with summary deltas carrying their part number. An encrypted-only item stays
  `hidden`. Chat Completions: a run of `reasoning_content` / `reasoning` deltas is one `exposed` block,
  closed when the answer begins (a chunk carrying both the last reasoning and the first answer text
  still makes one block). Gemini: a run of thought parts is one `summary` block, with no part numbers.
  Bedrock: a reasoning block is `summary` where a summary was asked for, else `hidden`. Anthropic: each
  thinking block opens `hidden` under every `display` (an empty block can come back under any of them)
  and streams its `thinking_delta` text; `redacted_thinking` stays `hidden`.
- **Opaque material never rides it.** Signatures, encrypted content and redacted data stay in native
  state. The frame is not gated on `includePartialMessages` (like `thinking_tokens`). A subagent's frames
  carry its `parent_tool_use_id`, and its text crosses only under `forwardSubagentText`: without it, its
  blocks still open, change kind and close, with no `text`.
- **Unchanged.** The complete `system/reasoning_summary` frame is still sent once per generation. The
  persisted thinking blocks and the provider-state sidecar are untouched.
- **Adapters** emit a new observational `ProviderEvent`, `reasoning_progress`, beside their existing
  reasoning events. The runtime's fold maps it to the sink's new `onReasoningProgress` and enforces the
  one-start-one-end rule.

### Claude's progress updates (`display: "updates"`)

On the Claude rows that write progress updates between tool calls (Fable 5.1, Opus 5.5, Sonnet 5.5 and
Fable 5, on both `anthropic` and `console`), an asked-for summary is now requested as
`thinking.display: "updates"` instead of `"summarized"`, with the beta header
`thinking-display-updates-2026-08-18`. Reasoning blocks then come back empty (a `hidden` block), and each
progress note comes back as readable text (an `update` block). The header comes from the request body
itself, so the value and the header always travel together, on token counts too. Opus 5 and Sonnet 5 keep
`"summarized"`. Changing `display` costs one prompt-cache miss on an existing session.

- Catalog: those eight rows' `reasoning.summaryRequest` now lists `"updates"`, cited to
  https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates (read 2026-10-05).
  Fable 5 had no `summaryRequest` at all, so it now sends `thinking: {type: "adaptive", display: "updates"}`
  where it sent no `thinking` field before. The catalog has no Mythos 5.1 row and no Claude 5.x row on
  Bedrock or Vertex, so nothing else changes.

## 0.0.46

0.0.45 was tagged but never published. Its release job runs the tests on Linux after restoring the
darwin-arm64 binary, and a new test ran that binary there. It could not start, so the test read a
process ID of 0 and its cleanup signalled the job's whole process group, taking the runner down. The
test now runs the compiled leg only on darwin-arm64. It never signals a process ID that is not a real
process above 1, and it reaps every tool subprocess it started even when a test fails. 0.0.46 ships
0.0.45's code with that test fix.

## 0.0.45

### A spawned runtime stops when its host dies, even mid-turn

Before, a `winter` runtime in the middle of a turn kept running when its host died. It was re-parented to
launchd or init and went on spending tokens and running tools until the turn ended. Now the runtime
checks its parent every 250 ms. When the host is gone, it kills every process group it started
(background tasks, running Bash commands, stdio MCP servers, hooks), stops the turn, and exits within a
second with code 129.

- **Which runs it watches.** The watch is armed only when a host drives the session, meaning stdin is a
  pipe or a socket. A run fed from a file or a terminal is never watched. That covers detached batch runs
  (`nohup … &`, cron, `setsid`, systemd `Type=forking`). Set `WINTER_DISABLE_PARENT_WATCH=1` to opt out;
  a debugger attaching on macOS re-parents the process and could otherwise trip it.
- **Host identity.** `query()`'s spawn passes `WINTER_HOST_PID`, so a host that dies while the runtime is
  still starting up is noticed too. A runtime launched without it falls back to the parent pid it sees at
  startup.
- **Unchanged.** Stdin closing on its own never counts as the host dying. Print mode, `end_input` and
  piped files behave as before. A `SessionEnd` hook that is still running after the last turn is left to
  finish.
- **New `EngineOptions.abortSignal`.** It hard-stops an engine whose input has already ended: it closes
  input, drops prompts still waiting, interrupts the turn and returns. The embedded host now passes its own
  abort signal here, so an embedded abort drops queued prompts instead of starting a turn it would cut
  short.

## 0.0.44

### A message sent while a turn runs is folded into that turn

A host prompt that arrives while the top-level engine is running a turn no longer waits for the turn to
end. After the next tool round, just before the next request, it is folded into the running turn as a
`queued_command` attachment: "The user sent a new message while you were working: …". The turn absorbs
it and produces one `result`, not two. Subagent engines never fold.

- **Host signal.** When it folds, the runtime writes
  `{ type: "system", subtype: "host_input_folded", count, uuid, session_id }` (`SDKHostInputFoldedMessage`).
  It is written only after the folded attachment is stored. It means: the host's `count` earliest pushed
  prompts that had not yet started a turn were absorbed, and will never produce a `result` of their own.
  **Hosts that count one `result` per pushed prompt must read this frame.**
- **When it does not fold.** A prompt still pending when the turn ends runs as its own next turn, with its
  own `result`. Folding also waits when a budget stop, an interrupt or a hook stop ends the turn before the
  next request; that prompt then runs as its own turn too. Auto-compaction runs first, and the folded
  message lands word for word after the summary.
- **`UserPromptSubmit` runs for each folded prompt**, in order. If it blocks one, the fold ends there: that
  prompt and everything after it run as their own turns, where the hook judges them as usual.
  Context the hook adds rides right after that prompt's attachment.
- **Commands stop the fold.** `/compact`, or a `/name` the command resolver expands, is never folded. It
  and everything after it run as their own turns. Plain text starting with `/` (a path) folds.
- **New control: `Query.clearQueuedInput(): Promise<{ cleared: number }>`** (`clear_queued_input`). It
  drops every pending prompt that has neither started a turn nor been folded, and answers how many it
  dropped. An older runtime rejects it with `WinterRpcError` `unknown_subtype`; hosts must catch that.
  `interrupt` is unchanged: it keeps pending prompts, and they run afterwards.

Deviations from claude, recorded in `engine.ts`: prompts left pending at turn end are not batched into
one turn (one turn and one `result` each); `UserPromptSubmit` runs for folded prompts; the clear drops
every pending prompt rather than one by id; streaming prompts are strings only, so there is no `now`/`later`
priority.

Adopted claude transcripts holding claude's own typed-prompt `queued_command` entries now render them
on resume (a one-time change to the cached prefix). Their image-carrying form still drops, because
attachments here carry text only.

## 0.0.43

0.0.42 was tagged but never published: its release CI failed on Linux, where corpora recorded on macOS
differed for host-dependent inputs (case-insensitive volumes, macOS's `/private` symlinks, the home
directory's parent) and under a newer Bun's YAML parser. 0.0.43 ships the same code. Those rows are now
asserted on darwin only, normalised, or keyed by Bun version. All overlays were recorded from 0.0.41.
Old and new were compared on Linux under Bun 1.3.14 and 1.4.2, with zero differences. CI and the
release workflow now pin Bun 1.4.2.

### Clean-room rewrite of helpers that mirrored claude's internals. No behaviour change.

Some helpers in the permission rule grammar, file rules, path checks, sandbox profile, plugin and
marketplace paths, context assembly, subagents, MCP, store, commands, skills and web tools had been
written by following another implementation's code. Their comments named its internal functions and
even quoted it. 0.0.42 deletes the quoted code and the references, and writes every such helper again
from scratch. The new code was written from tests and plain behaviour specs, without seeing the
old code. Comments now describe behaviour in plain words. Interface strings, the rule grammar and
file formats are unchanged, so saved rules, settings and plugins keep meaning exactly what they did.

- **Zero changed decisions.** Each rewritten area has a committed corpus of inputs and outputs, recorded
  from 0.0.41, and a differential test that fails on any difference. Examples: permission rules
  (parse, validate, match, path checks, symlink chains), the full seatbelt profile text, marketplace
  path containment, plugin loading over on-disk layouts, `$ARGUMENTS`, request layout and frontmatter.
  Old-versus-new fuzzing ran over tens of millions of inputs, with zero differences.
- **New edge-case tests** state the quirks the old comments only described. Two places where the
  rewrite first differed are now pinned: `Bash(a:*b:*)` stays valid, and a uuid listed twice in a
  compact boundary's `preservedMessages` still splices its recovered results after each occurrence.
- The Console OAuth compatibility record and the WebFetch differential now state interface facts
  directly, without reading the pinned binary's bytes.

## 0.0.41

### A host can declare some of its in-process tools concurrency-safe without making them read-only

0.0.40 ran a round's calls at the same time only when that was provably safe: the readers, the web tools,
`Agent`, read-only `Bash`, and an MCP tool its server lists `readOnlyHint: true`. A host tool that starts
its own independent work elsewhere (Winter's `SpawnSession`, which creates a whole new session) is not
read-only, so it was a barrier: three spawns of one round ran one after another, while claude runs several
`Agent` calls of a round at once.

- **`McpSdkServerConfig.concurrentTools?: string[]`** (a Winter extension, beside `toolLanes`): the
  server's own tool names whose calls may run BESIDE the round's other concurrent calls (up to 10 at once,
  `MAX_TOOL_CONCURRENCY`), exactly like a read-only tool's. Several calls of such a tool in one round run at
  the same time. Only an in-process (`sdk`) server may declare it: the host vouches for its own tools.
- **A scheduling statement only.** It lands on the tool's descriptor as `concurrencySafe` (never in
  `annotations`), and `schedulingForCall` is its only reader. The tool is NOT read-only anywhere else: plan
  mode, permission evaluation, the hook input's `winter_mcp_server.read_only_hint` and `canUseTool`'s
  `mcpServer.readOnlyHint` all read the server's own `readOnlyHint`, exactly as before.
- **A lane is stricter.** A tool named in both `toolLanes` and `concurrentTools` is in its lane. An entry
  that is not a string, or names no tool of the server, is ignored; a value that is not an array declares
  nothing.
- Each call still has its own checks first, one at a time in call order (hook stop, permission, any card),
  its own result frame the moment it finishes, and its own cancel (`control_cancel_request`) on an
  interrupt, as for every concurrent call since 0.0.40.

Tests: the scheduler (declared, lane wins, undeclared, malformed, a declared tool listed
`readOnlyHint: false`, no read-only identity), an engine round (two declared calls overlap; an undeclared
call of the same server is a barrier), and both topologies, a spawned `winter` process and an embedded
Worker (two declared calls that each wait for the other to START both finish "together"; the undeclared
call after them waits for both).

## 0.0.40

### Tool calls run at the same time when that is safe, and each result reaches the host as it finishes

Before this release, a tool round ran its calls one after another and wrote all their results to the
host in ONE `user` frame after the last call. Eight web searches and fetches took the sum of their
times, and a host showed every one of them as running until the slowest had finished, then marked
them all done at once.

**Concurrency (claude's scheduler, plus lanes).** Each call is scheduled one of three ways
(`tools/concurrency.ts`, `schedulingForCall`):

- **Concurrent.** Consecutive concurrent calls run at the same time, up to 10 at once
  (`MAX_TOOL_CONCURRENCY`). A call is concurrent when it is safe by claude's own rule:
  - the built-ins `Read`, `Glob`, `Grep`, `LSP`, `WebFetch`, `WebSearch` and `Search`;
  - **`Agent`**: several FOREGROUND subagents of one round run at once (a background spawn already
    returned at once). Each keeps its own transcript, its own `parent_tool_use_id` on its frames, its
    own abort (`TaskStop` on one stops that one alone), and its approvals reach the parent's host
    through the same bridge. Their usage and cost fold into the session's synchronously, so concurrent
    children cannot lose each other's counts;
  - **`Bash`** when its command is read-only by claude's classification (`permissions/bash-read-only.ts`:
    claude's read-only BEHAVIOUR re-derived from its observable rules, reusing its command lists and flag
    tables as data, never its code; stricter in the documented corners listed in that file's header, so a
    few read-only commands run one at a time). A sandbox escape never is;
  - an MCP, in-process SDK or plugin tool whose server lists it `readOnlyHint: true`.
- **In a lane.** A host can put some of its in-process tools in a **concurrency lane**:
  `McpSdkServerConfig.toolLanes: { <tool>: <lane> }`. A lane call runs beside the round's other calls,
  but waits for the previous call of its own lane, so one lane's calls run one at a time. A lane is
  exclusive across the whole SESSION, not just one round: the top-level engine and every subagent
  engine (foreground or background, at any depth) share one set of lanes (`EngineOptions.toolLaneTails`,
  built once per session by the wiring and handed to the child-engine factory). A call takes its lane
  only once its OWN checks are done -- hook stop, permission, any approval card -- so a call parked on a
  card holds no lane. One engine's calls finish their checks one at a time in call order, so they take a
  lane in call order; across engines, in the order their calls became ready. A call keeps its lane until
  its work has really STOPPED: an interrupted in-process tool keeps it until the host answers the cancel
  (below) or `SDK_MCP_CANCEL_GRACE_MS` (5 s) runs out. Use it for a tool that holds one exclusive
  resource: Winter puts `Computer` and `Browser` each in its own lane.
- **Serial (a barrier).** Anything else (writes, edits, a Bash command that is not read-only,
  `ToolSearch`, an MCP tool with no hint and no lane, an unknown name) waits for every call in flight
  to finish, then runs alone, in call order.

Around that:

- **Checks still run one at a time, in call order.** That means the hook stop, the output-limit
  truncation, availability, the permission pipeline with its PreToolUse/PermissionRequest hooks and
  any approval card, and the file checkpoint. Only execution overlaps. A call starts as soon as its own
  checks pass, so an approved search runs while a later call's card waits. Within one engine, cards
  still come one at a time, in call order. Across engines they do not: two subagents running at once
  can each have a card pending in the same session, and a card raised while a tool EXECUTES (one a
  tool asks for itself) can sit beside another engine's or another lane's card.
- **PostToolUse effects are applied in call order.** For a concurrent call, the PostToolUse or
  PostToolUseFailure notices, model context and classifier context are applied when its batch settles,
  so what the model is told does not depend on which call finished first. `updatedToolOutput` is
  applied at once, because it is the call's own result.
- **A hook stop takes effect as soon as it is known.** A FINISHED call's PostToolUse `continue: false`
  is checked before each later call's checks begin, and again just before a checked call starts
  executing. From then on no further call starts and no further card is raised. Calls already
  executing finish and are reported.
- **Interrupts, throws and failures.**
  - An interrupt ends every call in flight. Each call is answered exactly once: finished calls with
    their result, the rest `[interrupted]`.
  - **An interrupt cancels an in-process host tool.** `sdk_mcp_call` now carries the turn's abort
    signal: an interrupt sends `control_cancel_request`, and the host aborts the tool's own signal
    (`WinterMcpServerInstance.callTool(name, args, extra?: { signal })` -- optional, so an instance that
    ignores it behaves as before). The host still ANSWERS a cancelled `sdk_mcp_call` once the tool returns
    (the one runtime-originated subtype answered after a cancel), and the runtime keeps that request
    pending until the answer or the grace, so the tool's lane is held until the tool has stopped
    (`RpcBridge.request`'s new `cancelGraceMs`). The model's side is unchanged: the call is answered
    `[interrupted]` at once.
  - A thrown tool stops further calls from starting, including a call whose checks were still under
    way. Calls already executing finish and keep their results. Each call that threw is answered with
    its own error; the round's error result, and the calls that never started, carry the first one.
  - A failure outside any call (a frame that cannot be written) still pads and records the round, so
    the history never holds an unanswered `tool_use`, before it ends the turn.

**Host frames.**

- **One `user` frame per tool result**, written the moment that call is done. That is after the call's
  PostToolUse hooks and any `updatedToolOutput` replacement, so the frame carries the final block, and
  after every hook the host answered for the call. This is claude's own stream shape. With
  concurrency, frames arrive in **completion order**: fold them by `tool_use_id`.
- **Calls the round decides not to run get their own frame.** A hook stop answers each call left
  unrun with `[not executed: the <hook> hook stopped the turn]`. An output-limit truncation answers
  each call with its truncation notice (`OUTPUT_LIMIT_TRUNCATED_CALL_TEXT`). Each of these, like a
  denial or an unavailable tool, gets its own frame.
- **Only one case shares a closing frame:** the padding for calls left unanswered by an interrupt, a
  thrown tool, a structured-output end or a failure outside any call. Those are sent together, in call
  order. Every result block reaches the host exactly once.
- **No empty frames.** A tool round with no results sends no frame; before, a `tool_use` turn with zero
  calls sent an empty `user` frame.
- **The host copy is unchanged block by block.** It still drops the `loadedTools` bookkeeping, empties
  image bytes and adds `winter_site_icons`.
- **Host compatibility.** The frame type is unchanged, so a host that folds results block by block
  needs no change. A host that assumed exactly one `user` frame per round now sees one per call, and
  must not assume they arrive in call order.
- **Crash window.** A host that persists results as frames arrive can now hold results the runtime's
  transcript never recorded, if the process dies mid-round. The transcript is still written once per
  round, after its last call. This class existed before for the round's one frame (written before its
  record); the window is wider now, from the first call's frame to the end of the round.

**What doesn't change.**

- **The model's side.** The history, the transcript and every provider request still carry the
  round's results as one message, in **call order**. Prompt caching, provider pairing rules and resume
  are unaffected.
- **Both topologies behave the same**, the spawned `winter` process and the embedded Worker. Subagent
  rounds take the same path, and their frames are stamped with `parent_tool_use_id` as before.

**`winter-test/calls`.** A `+CALL` line joins the previous call's round, so a host's end-to-end test
can make several calls in one model turn. Call ids are now `calls-<script digest>-<at>-<round>`, plus
`-<n>` for a joined call, so a parent and the subagents it scripts never mint the same id.

### Shell words are read exactly as bash reads them

- **`dequoteShellWord` now matches bash inside double quotes:** a backslash escapes only `$`, `` ` ``,
  `"`, `\` and a newline there; before any other character it stays (`"\-o"` is the word `\-o`, as bash
  passes it). `shellWords` gains a `"bash" | "broad"` reading (default `"broad"`, unchanged).
- **Which reading each check uses** (nothing that was caught before is missed):
  - deny and ask Bash rules match the raw text and the broad (backslash-dropping) reading, as in
    0.0.39; a wrapper word counts as a wrapper there when EITHER reading names it;
  - allow Bash rules match the raw text, looking through a wrapper only when bash's reading names it;
    a word that names a wrapper only in the broad reading (`"\timeout"`) makes the command match no
    allow rule;
  - redirect targets (`extractRedirectWrites`/`extractRedirectTargets`, which feed the protected write
    floor, path deny rules, `isRecognizedReadOnly`, the auto envelope and the approvals key) and the
    bypass floor's fallback word reader (`shellWordReadings`) use BOTH readings;
  - the operands of `cp`/`mv`/`touch`/`rm`/`rmdir`/`mkdir`/`sed`/`tee`, critical-removal operands and
    `cd` detection keep the broad reading;
  - the `cd` target in a Bash call's approvals key, and the read-only classifier, read bash's way.
- **A deferred approval issued under 0.0.39 can fail closed.** A record stamps its resolved target
  paths; on resume they are recomputed, and a command whose `cd` target or redirect target is spelled
  with a kept backslash (`"\.git"`) now resolves differently, so the record expires and the call is
  answered `Approval expired: normalized target drift: …` -- never run. Ask again.
- **The read-only classifier is stricter in a few corners** (those commands now run one at a time):
  a kept backslash before `-`, `+`, `{` or `}` (or in any word of a command that takes no patterns);
  a `-`-word that is not an exact flag (a Unicode dash, `-.x`, `-nr=x`, a GNU abbreviation); flags
  after `--` for `git stash list|show`, `git reflog`, `git ls-remote`, `tree` and `lsof`; a `date`
  positional other than `+FORMAT`; `xargs -` or `xargs ''`; `base64` with two operands; `jq -nf`;
  `git branch -`; `git reflog` naming expire/delete/exists anywhere.

### Fixed: a redirection glued to a wrapper's argument (present in 0.0.39)

`stripWrappers` let a wrapper's duration, flag or assignment word swallow a glued redirection, so the
protected write floor never saw the write: under `bypassPermissions` with no rules `timeout x>.git/config`,
`timeout 5>.git/config`, `timeout x>|…`, `timeout x&>…`, `nice -n5>.git/config`,
`timeout -k1>.git/config 5 ls` and `time -p>.git/config ls` were ALLOWED (bash writes the file even with
an invalid duration or no `timeout` installed), and with an allow `Bash(*)` so was
`timeout x>.git/config` in plan mode. Every file-writing redirection inside a looked-through wrapper
part is now carried to the stripped command (`timeout -k1>.git/config 5 ls` reads as
`ls 1>.git/config`), for every wrapper, flag and assignment word; the write floors and path checks see
it, deny/ask rules match with and without it, and allow rules never match a carried target.

## 0.0.39

### SendMessage and ListAgents reach a host's other sessions

Before this release, a session's `SendMessage` could only reach what its own process held: its
subagents and the in-process peer directory, which contains just the calling session. A host that runs
each session in its own process or Worker, like the Winter daemon, therefore had no way to let one
session message another. Every such call answered `not_found: no agent or session named "…" is
currently reachable`, including for a session id the host had just given the model.

- **`Options.hostMessaging`** — `{ send, list }`. When it is set, `query()` puts `hostMessaging: true` on
  the wire. It then answers two new runtime → host control requests, `host_message_send` and
  `host_message_list` (`HOST_MESSAGE_SEND_SUBTYPE`, `HOST_MESSAGE_LIST_SUBTYPE`). Both topologies use
  this path: a spawned `winter` process and an embedded Worker run the same engine over the same frame
  stream.
- **`SendMessage`** resolves in-process first. Only an in-process `not_found` is handed to the host, with:
  - the model's raw `to`;
  - the message and its summary;
  - `notifyWhenIdle`;
  - the runtime's own message id;
  - `fromAgentId` when a subagent is the sender (information only; the host knows its caller by
    construction).

  Subagents, self-target, stale and ambiguous names, the size bound and the loop guard all stay
  in-process and never reach the host. The host answers with one of `delivered`, `queued`,
  `resumed_and_delivered`, `refused`, `not_found`, `unavailable` or `delivery_uncertain`. It may add
  `notify` and a one-sentence `note`, which are rendered beside the outcome. The answer is recorded under
  the runtime's message id, so a retry of the same tool call returns the stored outcome without asking
  the host again. A host that throws, times out (180 s, room for the host to resume a finished session)
  or answers garbage gives `delivery_uncertain`, never `not_found`.
- **`ListAgents`** lists the subagents, then the sessions the host returns, as `session` rows. Malformed
  or unaddressable rows are dropped, and the listing is capped at 200 rows. Whatever the host left out
  (`HostMessageListAnswer.omitted`) or the cap dropped is reported as a closing count line, never
  silently cut. A host that fails to list adds nothing.
- **`TaskStop`** on an id that names no task of this session asks the host's optional `stop`
  (`host_session_stop`, `HOST_SESSION_STOP_SUBTYPE`) to stop that session: `stopped` and `not_running`
  are ordinary results (`task_type: "session"`, with the host's optional one-sentence `note` appended to the
  message), `refused` / `not_found` / `unavailable` are errors.
  Without a host, an unknown id is refused exactly as before.
- **Cancellation:** the calling tool's abort signal rides every host request, so an interrupted
  `SendMessage` cancels its pending delivery and the handler's `signal` aborts. The wrapper's handlers
  remove the listeners they add to the session's abort signal once they answer.
- **The `/messaging` subpath:**
  - `MessagingRuntimeDeps.hostMessaging(owningSessionId)` (optional) returns a `HostMessagingPort`, the
    seam the router core consults.
  - The guards `isHostMessageSendAnswer` and `normaliseHostMessageListAnswer` are exported, along with
    `hostAnswerToOutcome` and `hostSessionToListed`.
  - `SendMessageResult.note` is new.

  A host that composes the core itself and sets none of this is unaffected.
- **In the runtime:** a top-level run with `hostMessaging` registers its port per session id in the
  process-level messaging runtime. A subagent shares the port through its parent's session id. The
  registration is withdrawn at teardown.

Without the option, nothing changes.

## 0.0.38

0.0.37 was tagged but never published: its release run failed on a calendar-dated golden test (fixed in
c14d3c70). 0.0.38 is that release.

### A host shapes the tool surface

- **claude's `tools` option.** `Options.tools` takes the built-in tool set as a list of names (or the
  `claude_code` preset, which is the same as leaving it out). It is a visibility list, not a
  pre-approval: a built-in left out is not advertised, is not in `ToolSearch`'s pool, and a call to it
  is answered "No such tool available". MCP servers' tools are never filtered by it. Leaving
  `ToolSearch` out switches deferral off, as in claude. A subagent inherits its resolved pool the same
  way.
- **Plain names for an in-process server's tools.** `McpSdkServerConfig.toolNames` maps a tool of a
  `type: "sdk"` server to a plain name, for example `{ browser: "Browser" }`. The model sees `Browser`,
  never `mcp__<server>__browser`. That one name is used everywhere a name is carried: the provider
  request, the transcript, the host's frames, hook inputs' `tool_name`, `canUseTool` and
  `permission_denials`. Underneath it is still the server's MCP tool:
  - it is deferred like any MCP tool, unless its `_meta["anthropic/alwaysLoad"]` is set;
  - the call still reaches the host as `sdk_mcp_call {server, tool}`, with the server's own tool name;
  - `winter_mcp_server`, `canUseTool`'s `mcpServer` and the hook inputs' `mcp_server_name` /
    `mcp_tool_name` still name the server and the tool.
  The old `mcp__<server>__<tool>` spelling is still honoured. A bare `disallowedTools` entry on it hides
  the tool, and a permission rule (`mcp__<server>__<tool>`, `mcp__<server>__*`) or a hook matcher on it
  governs the call; the strictest one wins, as for an alias. As for an alias, the call is then evaluated
  under the spelling that governs: a hook selected by an old-spelling matcher, or a prompt raised by an
  old-spelling ask rule, carries the old spelling as `tool_name`. A plain name must look like a tool name
  and must not start with `mcp__`. A name that collides with another tool refuses the session at startup.
- **Deferring a built-in.** `Options.deferTools` lists tools that start deferred while Tool Search is
  active, loaded through `ToolSearch` on first use. A built-in otherwise never defers. `ToolSearch`
  itself is never deferred, and an MCP tool's `alwaysLoad` still wins. `ToolSearch` is now offered when
  there is a deferred built-in, even in a session with no MCP server.
- **The model is told which tools are deferred.** Before, a deferred tool's name reached the model
  nowhere, so it could only find one by guessing a keyword for `ToolSearch`. The runtime now writes
  claude's `deferred_tools_delta` attachment ("The following deferred tools are now available via
  ToolSearch: …") into the history, once per change of the pool, as claude does. A change costs one
  appended entry and never moves the cached prefix. `ToolSearch`'s description says where to look.
  The standing server's alias twins of offered tools are not listed.
- **An old spelling still works everywhere a name is read.** A renamed tool's `mcp__<server>__<tool>`
  spelling selects the renamed tool in a model call (for example from a resumed history), in
  `ToolSearch`'s `select:` (a tool named under both spellings is one match), and in an agent
  definition's `tools` list. A plain name may not equal
  another registration's old spelling, nor an old spelling another registration's name: the later
  registration is refused.
- **`Options.legacyToolNames`** — `{ <old name>: <current tool name> }`, for a host whose own tool
  became another one. The old name works as above, and a rule, bare `disallowedTools` entry or hook
  matcher naming it governs the current tool (strictest-of, as for an alias). A key naming a
  registered tool is ignored.
- **`Options.reservedMcpServerNames`** — server names only the host's own in-process (`type: "sdk"`)
  servers may take. A settings, project or plugin server, an explicit non-sdk entry, or one added
  through `mcp_set_servers` under a reserved name is refused (`reserved_name`) and never connected.
  An agent definition's inline server is connected under a renamed `<name>_<n>` that never answers
  to the reserved spelling (no rule, matcher or identity of the host's server reaches it), and an
  inline in-process one is not connected. A subagent inherits both options.
- **The deferred-tools announcement no longer withdraws a tool that is still offered.** A switch to a
  provider that cannot search makes every deferred tool eager; nothing is announced as gone then. Only
  a tool no longer offered at all is withdrawn.
- **A background subagent keeps a plain-named MCP tool.** Its pool now recognises an MCP tool by its
  registration, not by an `mcp__` prefix.
- **`Search`, Exa's answer mode, as a built-in.** One call returns a written answer and the pages it
  came from. It was the Winter daemon's own tool (`mcp__winter__research__Search`) and is ported as it
  was:
  - the same request (`POST https://api.exa.ai/answer`, `{query}` only, the key in `x-api-key`, no
    redirects followed) and the same 45 s timeout;
  - the same rendering: the answer, then a numbered `Sources:` list;
  - the same caps (24,000 characters of answer, 20 sources, 30,000 characters in all), each cut stated;
  - the same unsourced, withheld and no-answer notes, and the same sentence for each failing status;
  - the dangerous-domain floor on the cited urls, now `web.blockedDomains`.
  The key is `web.search.authRef`, the same one `WebSearch`'s keyed tier uses, resolved through the
  session's tool-secret resolver (over the host's `credential_resolve` when the host brokers
  credentials). `Search` is opt-in: it is advertised only when `tools` names it and a key is named. A
  session with no key is never offered it, because `/answer` has no anonymous tier. Error texts name no
  host command. A host keeps its own audit line from its PostToolUse hooks. A host whose floor changes
  mid-session adds its live list to the call's input as `blocked_domains` from a PreToolUse hook (as
  for `WebSearch`). It is not in the advertised schema and can only add to the floor.
- **`winter-test/calls`**, a test double for a host's own end-to-end tests. The calls it makes are
  `CALL <Tool> <json>` lines in the user's message, made in order and one per round, by the name the
  model is shown.

### Web tools report site icons to the host

- **`WebFetch`, `WebSearch` and `Search` report the icon of each site they name.** It goes to the HOST
  only, as `winter_site_icons: [{url, icon_url}]` on the host-facing `tool_result` block. It never
  reaches the model's content, the history, the transcript or a provider request.
  - `WebFetch` reports the page's own declared icon (`apple-touch-icon` first, then `icon`; never a
    mask icon, an SVG or a `data:` url), else the origin's `/favicon.ico`.
  - `WebSearch` and `Search` pass through Exa's `favicon` for each result or citation they show.
  - At most 10 entries, https only, public names only, each url at most 2048 characters.

## 0.0.36

### The model can see images it reads

- **The Read tool now shows the model an image.** Reading a PNG, JPEG, GIF or WebP file used to hand
  the model the file's base64 as text, which it cannot see. It now returns a real image block, and
  every provider adapter delivers it as an image:
  - **Inside the tool result** on the Anthropic Messages API, OpenAI's own Responses API, the Codex
    (ChatGPT sign-in) backend, Gemini 3 and later (nested in the function response), and Bedrock's
    Claude and Nova models.
  - **In a message right after the tool results**, captioned with the call it came from, where the tool
    result cannot hold an image: chat completions (DeepSeek-class providers, OpenRouter, the local
    runners, xAI sign-in), the xAI, Azure and local Responses surfaces, Gemini before 3, and other
    Bedrock models. The tool result says the image follows.
- **Models that cannot read images get a short text instead.** On a model whose catalog row does not
  list image input, Read answers `The selected model doesn't support images: <path>`. The OpenAI-family
  and Bedrock adapters now also refuse an image for such a model before sending, as the Anthropic and
  Google adapters already did.
- **Large images are shrunk before the model sees them.** An image whose long edge is over 1568 px is
  scaled down to 1568 px, keeping its shape. That is the size above which Claude downsizes an image
  anyway, and it keeps a session with several screenshots under the providers' per-request limits. The
  resize uses macOS's `sips` on a copy in the session's temp folder; the user's file is never changed.
  The text of the result says when an image was resized (for example "resized from 3024x1964").
  - PNG stays PNG and JPEG stays JPEG (quality 85). A GIF or WebP that has to be rewritten becomes PNG
    (a GIF's first frame): `sips` cannot write WebP, and Gemini does not read GIF.
  - BMP and TIFF, which no provider accepts, are converted to PNG, and HEIC photos to JPEG.
  - An image still over 3.75 MiB (5 MiB once base64-encoded, the smallest per-image limit among the
    providers) is re-encoded as JPEG at quality 85, 70, 55 and then 40. If it is still too big, it is
    refused with a text saying so; nothing is truncated.
  - Without `sips`, an image already within the limits (3.75 MiB, 8000 px a side) is sent unresized, and
    anything else is refused with a text saying why. Files that are not a readable image are refused.
  - The file's bytes decide its type, not its extension. Every GIF becomes a PNG of its first frame,
    because OpenAI takes no animated GIF and Gemini takes no GIF at all. Without `sips`, a still GIF is
    sent as it is and an animated one is refused. A GIF that reaches Gemini another way becomes a short
    note (and on Gemini 3 it is never nested in the function response).
  - An image that declares more than 100 megapixels is refused from its header before anything decodes
    it, so a tiny file claiming 40000x40000 px cannot make `sips` use gigabytes of memory. A GIF is
    checked on its largest frame, a TIFF or HEIC on the larger of its header and what `sips` reports, and
    one whose size cannot be read is not decoded at all.
  - Interrupting the turn stops a running `sips`. Resizing happens in a new folder under the runtime's
    own `image-prep` directory, which the shell sandbox is not allowed to write, and the result is read
    without following links. Nothing a sandboxed command plants can redirect it. When a session is given
    no winter or store home, images are not resized at all rather than worked on somewhere else.
- **Monitor's sandbox now protects the store home like Bash's does.** Monitor built its sandbox settings
  separately and never passed the store home, so with the store home apart from the winter home (the
  daemon's usual setup) a Monitor command could write to the store's `file-history` and `image-prep`
  folders and rename the store home. Bash and Monitor now share one builder.
- **Mistral gets images inside the tool result.** Mistral refuses a user message right after a tool
  message, so the follow-up message other chat-completions providers get would fail every later request.
  Mistral's tool messages accept image chunks, so the image goes there, and any other text of the same
  turn joins the last tool message. This applies to both providers on Mistral's API, `mistral` and
  `codestral`.
- **A request never carries more images than its provider accepts.** Each provider limits a request by
  size, and some by image count: Claude's own API 32 MB and 100 or 600 images, Gemini 20 MB, Bedrock 20
  images a message, Mistral 8 images, Azure OpenAI 50 images, OpenAI 512 MB and 1,500 images. Providers
  that publish no limit, including other services that speak Claude's API, get 20 images and 20 MB.
  Before a request is sent, the oldest images beyond that budget become a short note. They are dropped a
  few at a time, so most turns keep the cached prompt. An image that was dropped never comes back, and
  the newest image is always kept when it fits on its own.
- **A request refused for its images is retried once with only the newest image.** A refusal that says
  there are too many images, or that one is too large for a request with many images, is retried with
  every earlier image turned into a note, and later requests keep doing that until the model changes. If
  the request had only one image, or the retry is refused too, the provider's own error is shown. A request refused as too large (HTTP 413, when the provider
  says the request is too large) is treated like a context overflow: the conversation is compacted and
  retried once. Only the provider's error message is read for this, never the rest of the response.
  Context overflows are now also recognised in the wording Gemini, Bedrock, Claude, Mistral, Kimi and
  llama.cpp use, and in error bodies shaped as an array, `detail` or `errors`.
- **Tool results split across messages are kept together.** A resumed claude transcript stores each
  result of a parallel batch as its own entry. Every adapter now sends the batch's images after all of
  its results, never between two of them.
- **MCP tools that return images now show them to the model.** An MCP `image` content item used to reach
  the model as base64 text. It is now an image block beside the result's text, prepared exactly like an
  image Read: the same size rules, the same resizing, and on a model without image input the same
  `The selected model doesn't support images` note in its place. The text of such a result is limited
  to 100,000 characters, both what the model sees and what the PostToolUse hook receives.
- **Resumed sessions keep their images.** The transcript stores an image result the way claude's does
  (a base64 image block inside the tool result), so a resumed session sends it again.
- **The host's copy of an image result leaves out the bytes.** The tool-round message a host receives
  keeps the image block and its media type with an empty `data` field. The full image would not fit the
  host's 1 MiB line limit and would end the session. The transcript still holds the real bytes.
- **Images do not count toward the 4 MiB per-message limit.** Image data within 10 MiB is left out of
  that measure. Counted, a single 3.5 MB screenshot would push its message over the limit, and every
  later request in the session would fail.
- **Notebook plots are images too.** A notebook's `image/png` outputs reach the model as images between
  its text cells, prepared like any other image.
- **PDFs return honest metadata.** A PDF read now reports its size and page count and says its content
  is not shown, instead of sending its bytes as base64 text.
- **Read's description says what it does.** It now tells the model that images are shown to it when the
  model supports images, that large ones are shrunk, and that a PDF returns only its metadata. The
  changed description changes the cached prompt prefix once, on upgrade.
- **Other tools are unchanged.** A text tool result is still a plain string on every surface.

### Aborting a query before reading it

- `query()` with an `AbortController` that is already aborted no longer starts a runtime process.
  Reading the returned query throws the same `AbortError` as an abort right after the start.
- An abort that lands after the start but before anything reads the query now stops the runtime
  process at once. Before, it kept running until the query was read, or until the host exited.
- Once a query has finished, a later abort no longer signals the runtime process while it shuts down.
  After an abort, a runtime process that ignores SIGTERM still gets SIGKILL after the grace period,
  even if the query has already finished.
- A custom spawn hook whose process handle fails no longer causes an unhandled promise rejection.

## 0.0.35

- Claude Sonnet 5.5 (`claude-sonnet-5-5`) is in the catalog for the Anthropic API key, the Console
  sign-in and OpenRouter. The `sonnet` alias and slot now point to it instead of Sonnet 5. Like Opus
  5.5, it can change effort, receive system messages and add or remove tools mid-conversation without
  losing the prompt cache.

## 0.0.34

### Provider catalog refresh (cat34)

The catalog grows from 213 providers and 1003 models to 218 providers and 1293 models. Priced rows go
from 309 to 681. Every new or changed field was re-read on 2026-09-27 (review fixes on 2026-09-28) on
the serving provider's own page or public model list. A maker's page counts only as `inferred`
evidence and is never a source for a price. CNY is converted at 0.1490 and EUR at 1.1460, the rates
the catalog already cites. Providers that bill in credits or plans with no published USD rate stay
unpriced.

- **Filled fields on existing rows.** 188 overlay rows gained missing context windows, output caps,
  reasoning, prices, tool calling and input modalities. 213 upstream rows were promoted into the
  overlay to carry those fields. Where the provider's own page contradicted a weak upstream value,
  the provider's value replaced it. The exception is a unit-convention variant (1000 vs 1024, 1M vs
  1048576), which keeps the upstream value.
- **Held back:** reasoning on `anthropic`/`console` Claude Haiku 4.5 and `google` Gemini 2.5
  Flash/Flash-Lite (six rows whose only fill was reasoning). Declaring it would put each row in its
  own continuation domain, and the runtime's fallback fixtures depend on these rows having none.
- **New models on existing providers (213).** They cover DeepInfra's chat lineup (100 rows), the
  missing OpenRouter frontier rows, and gaps on Novita, Chutes, Together, NVIDIA, Alibaba, OpenAI,
  Wafer, Doubao, Fireworks and others. No embedding, image, audio or moderation rows were added.
- **Retirements.** 58 rows whose provider-published shutdown date has passed are now `deprecated`,
  including the four Perplexity Sonar rows (supported until 2026-09-27) and
  `groq/llama-3.3-70b-versatile` (shut down 2026-08-16). Rows with a future or undated retirement keep
  `candidate` and gain a note.
- **`llama` family.** It no longer points at Groq, whose Llama rows are both deprecated:
  `vendorProviders` is `together`, `deepinfra`; the `3.3` slot names `llama-3.3-70b-instruct-turbo`,
  and `scout` is served on DeepInfra.
- **Dead providers blocked.** `yi` (HTTP 410 `model_service_closed`), `pioneer` (HTTP 410
  `host_retired`, moved to api.fastino.ai, not re-admitted), `modal` (parked domain) and `hyperbolic`
  (serverless API retired) are `risk.class: "blocked"` with the probe result on the row, so they have
  no credential slot.
- **New providers.**
  - Fixed base: `ovhcloud` (OVHcloud AI Endpoints), `crusoe` (Crusoe Managed Inference) and `tinfoil`
    (Tinfoil).
  - Per-tenant (`requiresUserEndpoint`): `snowflake-cortex` (unpriced, billed in AI Credits) and
    `cloudflare-workers-ai` (priced).
  - All five are `review-required`, with no live gate.
- **Synthetic priced.** Synthetic's usage-based plan bills every model per token, so the rows its
  public model list names (7) carry that list's price; the 4 rows it does not name stay unpriced.
- **Test updates.**
  - The priced-key pin is regenerated.
  - The per-tenant set pin names the two new rows.
  - The OpenRouter pass-through tests use an id that is still unseeded.
  - The xAI non-reasoning check reads the row's reasoning block.
  - The `codex-oauth` mirror test normalises each row's own model-page URL.

### Tests

- The test suite can no longer reach the real macOS Keychain. A whole-suite run had raised a consent
  dialog for `com.winter.core` (the user's installed Winter), and hung the runtime child behind it. The
  child was spawned by transport-equivalence on a real catalog model and probed `<vendor>:default` in its
  default Keychain store. Three layers now stop this:
  - **Redirect.** `WINTER_TEST_KEYCHAIN=memory` (`TEST_KEYCHAIN_ENV`, exported by the sdk) makes the
    runtime's one default secrets backend a per-process in-memory store, and the process says so once on
    stderr. It is test-only. Any other non-empty value is refused with a typed `io` error, which stops
    the production store stack (an `unsupported` would have fallen through to a silent "no credential").
    Unset behaves exactly as before.
  - **Propagation.** A new preload, `scripts/test-keychain-guard.ts`, runs first in every
    `bunfig.toml`. It sets the variable and carries it, with its own `--preload`, into every child a
    test spawns, and into every Worker (as a Worker `preload`, plus the variable in an explicit `env`).
    `query()` adds it to an explicit `Options.env` when the host process carries it, which covers
    custom spawn hooks and compiled children. The compiled-binary gates (`verify:*`) and `differential`,
    which run outside `bun test`, set it through `scripts/test-keychain-env.ts` and hand it to every
    child they spawn; a test pins that. Run `bun test` from the repo root or a package root -- that is
    what loads the preloads.
  - **Tripwire.** The same preload replaces `Bun.secrets` in the test process and in every `bun` child
    and Worker with a tripwire that fails the test on any access. The only exception is the opt-in size
    gate (`WINTER_TEST_KEYCHAIN_SIZE_GATE=1`) on a `keychain-test-throwaway.*` service, and the service
    it checks is the one it forwards (the caller's options are read once).

  The repo-wide grep tripwire now also catches `import { secrets } from "bun"`. A real-child test
  (`keychain-isolation.test.ts`) proves both the redirect and the child's tripwire.

## 0.0.33

### MCP (WS-27)

#### Fixes

- A turn that starts while an MCP server is reconnecting now waits for the reconnect, so it gets that
  server's tools. This closes the consequence 0.0.32 accepted. The connecting control subtypes
  (`mcp_reconnect`, `mcp_toggle`, `mcp_set_servers`) are recorded, with the server names they touch,
  when the pump dispatches them. At turn start the turn waits for the outstanding ones, then for any
  of those servers still `pending` (`mcp_set_servers` starts its connects without waiting for them).
  The wait has the first-turn wait's scope (only the engine's own MCP lifecycle, never a host-owned
  stack) and its bound (`firstTurnMcpWaitMs()`: 2 s, or `MCP_TIMEOUT` for an explicit host server), so
  a reconnect that never finishes delays the turn only up to that bound. `mcp_status` never holds a
  turn. The wait runs inside the ACTIVE turn -- after the session reports `running` and the interrupt
  is installed -- and never in the input pump:
  - a brokered reconnect's `credential_resolve` is still answered while the turn waits;
  - an interrupt ends the wait at once, and the turn ends interrupted with no generation -- skipping
    command resolution and the UserPromptSubmit hook as well;
  - a built-in command (`/compact`) skips the wait altogether: it never becomes a provider turn;
  - a `compact` arriving meanwhile is answered `busy`;
  - `end_input` right behind the held turn is clean.

  Pinned by `mcp-auth/brokered-reconnect.test.ts`, where the host answers the reconnect's sign-in read
  late, and `engine.test.ts`, where a hung reconnect holds the turn for the 2 s bound, not the 20 s
  `MCP_TIMEOUT`.
- An elicitation that stops mattering is now cancelled all the way to the host. `Options.onElicitation`'s
  `options.signal` now aborts when:
  - the MCP server cancels its `elicitation/create`;
  - the originating call is cancelled, for a 2026-07-28 `input_required` elicitation;
  - the tool call that raised it ends, including on a turn interrupt;
  - the query is aborted.

  The runtime sends a `control_cancel_request` and answers the server `cancel`. A host answer that
  arrives afterwards is dropped and never written. MCP tool calls now carry the tool execution's abort,
  which sends `notifications/cancelled`. A 2025-era server-to-client request does not say which call
  raised it, so the elicitation is cancelled once every tool call that was in flight on that connection
  when it arrived has ended. With one call in flight that is exact; with several, it is never early.
  Before this, the host's prompt stayed up until the host's own timeout.

#### Added

- **The exact MCP server identity on tool calls** (Winter-only, optional; absent on older runtimes):
  - `winter_mcp_server: { name, config_name, read_only_hint? }` on the PreToolUse, PostToolUse and
    PostToolUseFailure hook input. Both input builders carry it: the SDK callback's and a command
    hook's stdin. The type is `WinterMcpServerHookField`.
  - `mcpServer: { name, configName, readOnlyHint? }` on `canUseTool`'s options. The type is
    `McpServerIdentity`.

  The fields mean:
  - `name` is the server as it appears in the called tool's name, after any rename. A subagent
    definition's inline server that collides is connected as `srv_2`, and `name` is then `srv_2`.
  - `config_name`/`configName` is the key before the rename. For a plugin server, it is the raw name
    its `.mcp.json` declares.
  - `read_only_hint`/`readOnlyHint` is the tool's own `annotations.readOnlyHint`, only when the server
    states it.

  The engine computes the identity once per call from the name the model called, and the hook runner
  carries only what the engine computed -- it never derives one from the hook's subject. A renamed
  server's gating hook can run under its declared spelling, which the registry resolves to a different
  server. The identity covers the in-process `sdk` servers too. A server served from the discovery
  cache (`cached`, no live connection yet) states no `readOnlyHint` until it is connected again.

### Workflows

- A workflow worker that exits 77 -- a host's worker refusing to run outside a sandbox that denies
  Keychain access -- now fails the run with "workflow sandbox not in effect — the workflow worker
  refused to run (exit 77)", followed by the worker's last non-empty stderr line when there is one. Any
  other exit keeps the crash text. The real spawner now reads (and so drains) the worker's stderr through
  a streaming UTF-8 decoder, keeping only a bounded tail: an unterminated line holds at most its last
  4096 characters, the reported line is capped at 500, and control and bidi characters (U+202A-202E,
  U+2066-2069, U+200E/200F) are stripped from it.
- The package entry exports `buildWorkflowWorkerSeatbeltProfile` (with its `SandboxBrand` type), so a
  host that spawns the runtime's worker can pin its own profile against it, and
  `WORKFLOW_SANDBOX_REFUSED_EXIT_CODE`.

### Provider catalog (WS-27)

- **Tool-calling evidence, NVIDIA.** 25 rows are now `native` and 16 are `none`.
  - Where the model page's structured capability record (`modelCapability.functionCalling`) states it,
    the row is `declared`.
  - It is `inferred` where the build page is gone or silent and the evidence is the model reference or
    NIM guide instead. That covers kimi-k2.6, the two llama-3.2 vision rows, llama-3.2-3b and
    devstral-2.
  - The two nemotron content-safety classifiers are `none` at `inferred`: their pages' capability
    record says `functionCalling: true`, and the ruling overrides that on the model's purpose.
  - `stockmark-2-100b-instruct` and `llama-4-maverick-17b-128e-instruct` stay `unknown`. Maverick is
    absent from NVIDIA's live model list, so a guide covering the model is not evidence for this
    endpoint.
- **Tool-calling evidence, Anthropic-dialect endpoints.** An official vendor page telling users to point
  Claude Code at the endpoint counts as tool-use evidence, at `inferred`. These rows are now `native`:
  Tencent Token Plan (12), Tencent Coding Plan (2), Qianfan Coding Plan (8), Z.AI (6) and AgentRouter's
  two Claude Opus rows. `wafer/DeepSeek-V4-Pro` is `native` at `declared`: Wafer's unauthenticated public
  model list (`https://pass.wafer.ai/v1/models`) states `capabilities.messages.supported: true` and
  `messages.tools: true` for it, so the provider's Anthropic Messages binding is right. These stay
  `unknown`:
  - Wafer's GLM-5.1, MiniMax-M2.7 and Qwen3.5-397B-A17B: absent from that live list, which the rows'
    citations say.
  - AgentRouter's `gpt-5.6-sol`: the guide routes only the Opus models over Anthropic.
  - `qianfan-anthropic`'s ERNIE rows, the two `hy-role` rows and tabitoken.
- **Space Bunny** (a stealth model with an undisclosed maker; no family is stated, so both rows stamp
  `other`):
  - `opencode/space-bunny-free` and `openrouter/stealth/space-bunny-alpha`.
  - Both are free for a limited time. The zero price is recorded with its observation date,
    2026-09-27.
  - The data-handling terms are on the provider rows' risk reasons. Zen's vendor claims zero retention;
    under OpenRouter's stealth terms, prompts and completions may be collected for training.
  - The OpenRouter row carries OpenRouter's own entry: 1M context, 524,288 output tokens,
    text/image/video input, `native` tools, and mandatory reasoning with efforts `max`…`low` (default
    `max`).
  - The Zen row is `native` at `inferred`, on the same ruling as a vendor's Claude Code guide: OpenCode
    Zen is the model gateway of the OpenCode coding agent, and https://opencode.ai/docs/zen/ lists
    `space-bunny-free` for use in that agent. Otherwise it states only what Zen's docs state: there is
    no context, modality or effort data, because the only other source is a third-party mirror.
- **`opencode/big-pickle`** is `native` at `inferred` on the same coding-agent-gateway ruling, with the
  same citation shape as Space Bunny on Zen -- the ruling applied consistently to Zen's rows.

## 0.0.32

### MCP reconnect (host-brokered sign-ins)

#### Fixes

- `Query.reconnectMcpServer` (the runtime's `mcp_reconnect`) on a host-brokered session no longer
  deadlocks against its own sign-in read. The engine's input pump awaited the MCP control subtypes
  (`mcp_reconnect`, `mcp_toggle`, `mcp_set_servers`) inline, and a reconnect of an OAuth `http`/`sse`
  server reads the sign-in over `credential_resolve` -- whose answer only that same pump routes back.
  So a reconnect after a sign-in (or a sign-out) failed with "the sign-in check exceeded <MCP_TIMEOUT>ms"
  (the slot `failed`, never `connected`/`needs-auth`), and every later control request queued behind it.
  The four MCP control subtypes now run beside the pump on one serial chain (arrival order among
  themselves kept) and answer when they settle, like `compact`. Pinned by
  `mcp-auth/brokered-reconnect.test.ts` (sign-out -> needs-auth, sign-in -> connected, the tool runs again).
  Teardown waits for the chain before the MCP lifecycle is disposed, so a reconnect still in flight never
  commits a client or registers tools after the run ends, and every queued request is answered once.
  Accepted consequence: a turn that starts while a reconnect is still connecting no longer waits for it,
  so that turn does not see the server's tools (the next one does).

## 0.0.31

### Init order (credential before init)

#### Fixes

- A host-brokered session (`Options.onCredentialResolve`, i.e. `hostCredentials: true`) with a signed-in
  OAuth `http`/`sse` MCP server no longer dies at start with `query()`'s `protocol violation: expected
  'init' as the first frame, got 'control_request'`. The runtime launched its MCP connects before writing
  the `type:"init"` handshake, and the connect's token read went out as a `credential_resolve` ahead of
  it. The engine now builds its control bridge HOLDING (`createRpcBridge(output, { holdUntilOpen: true })`)
  and opens it right after the handshake, so no runtime->host request -- `credential_resolve`,
  `mcp_oauth_refresh`, elicitation, the wiring's credential-presence probes, a read parked on the host
  channel -- can precede it; one that settles while held (timeout, abort, cancel) is never written, and no
  `control_cancel_request` is sent for it. Both topologies (a spawned `winter`, an embedded Worker).
- An `alwaysLoad` MCP server (or the whole batch under `MCP_CONNECTION_NONBLOCKING=0`) whose connect needs a
  host answer no longer waits out `MCP_CONNECT_TIMEOUT_MS` and comes up pending: startup awaited it before
  the input pump that routes the answer existed. The lifecycle's new `launch()` starts the connects and
  hands the startup wait back; the engine awaits it after the pump, before `system/init` (which still
  reports the server `connected`). The internal `type:"init"` handshake now reflects such a server as
  launched; `query()` reads only its protocol version.
- `query()` stays strict about the first frame (a request before `init` is a runtime bug); its refusal now
  names a `control_request`'s subtype.
- `verify:mcp-oauth` asserts the handshake is every leg's first frame and adds a brokered `alwaysLoad` leg
  with an expired sign-in.

## 0.0.30

### MCP OAuth (WS-25)

- New public subpath `winter-agent-runtime/mcp-auth` (main-thread safe) for the HOST that
  owns MCP sign-ins: `startMcpOAuthLogin` (discovery incl. RFC 9728 and the legacy metadata-less
  fallback, registration pre-registered > CIMD (when advertised) > DCR, PKCE S256, a loopback listener
  bound and registered as the same `http://127.0.0.1:<port>/callback`, a 32-byte `state` checked before
  the code is redeemed, one flow per server, a 5-minute bound), `refreshMcpOAuthToken` (single-flight per
  account, a generation re-read before posting, `invalid_grant` clears the sign-in, `invalid_client`
  clears the registration), `revokeMcpOAuth` (best-effort RFC 7009, then the local sign-out; the client
  registration is kept unless `forgetClient`), `mcpOAuthAccountId` (the Keychain key: sha256 of the
  canonical server URL), the two record types and their codec (an unknown `v` is refused typed), the
  `McpOAuthStore` seam, `validateMcpOAuthConfig`, and `WINTER_MCP_CLIENT_METADATA_URL`
  (the address in `packages/runtime/src/mcp-auth/constants.ts`).
- Every auth request goes through one policy: HTTPS except a literal loopback address, literal
  private/link-local addresses refused, no cross-origin redirects, size caps (over `boundedFetch`).
- Remote (`http`/`sse`) MCP servers without a static `Authorization` header connect with a READ-ONLY
  bearer provider reading the session's Keychain. At connect a usable token is used as is (never
  refreshed), an expired one with a refresh token is refreshed by asking the host over the new
  `mcp_oauth_refresh` control request (names only; `Options.onMcpOAuthRefresh` answers it; a host with no
  handler leaves the session to refresh in-process), and an expired one without a refresh token is
  `needs-auth` with no request sent. A `needs-auth` server's tools are not registered; a call that finds
  the sign-in gone withdraws them and answers with the door (`winter mcp login <server>`); a `403
  insufficient_scope` fails only that call and the host records the scope for the next sign-in. The
  model is told which servers need sign-in through a persisted `mcp_needs_auth` attachment. Authenticated
  MCP traffic refuses redirects. New `McpConnectErrorCode` `auth_refresh_failed` (a refresh that could not
  run now).
- `validateServerConfig` accepts `oauth` on http/sse servers (`clientId`, `clientSecretRef`, `callbackPort`,
  `authServerMetadataUrl`, `scopes`) and refuses it elsewhere. `clientSecretRef` is `{ kind: "keychain" }`
  only -- a marker that a pre-registered secret exists: its Keychain account is always DERIVED from the
  server URL (`mcp-oauth-client-secret:<id>`, `mcpOAuthClientSecretAccount`); a config naming an account or
  a service is refused.
- The sign-in's code exchange is posted exactly once (never retried) and reports OAuth error codes only;
  concurrent sign-ins for one server leave one listener; a sign-in that ends during its exchange writes
  nothing; `startMcpOAuthLogin` also returns `authorizeOrigin`. Auth requests reach a loopback address
  only when the MCP server itself is on loopback, and the whole exchange (body included) is time-bounded.
- `Query.reconnectMcpServer(serverName)` (over `mcp_reconnect`); `/mcp-client`'s `connectMcpServer` takes an
  optional `oauthStore`.
- `bun run verify:mcp-oauth`: a compiled host signs in against a fixture authorization server, a compiled
  session connects on the stored token, refreshes through a fake host, and is `needs-auth` without a
  refresh token. Sessions read the `WINTER_TEST_MCP_OAUTH_STORE_FILE` test store instead of the Keychain
  only when it is in the ORIGINAL process environment (every settings tier refuses the name) and the
  session names a non-default Keychain service (the gates only).
- Cross-lane fix (daemon origin-only comparison): `StartMcpOAuthLogin`'s result now carries `issuer`, the
  full verified issuer string alongside `issuerOrigin`/`authorizeOrigin` -- a host that compared servers by
  ORIGIN alone could not tell two tenants apart behind one reverse-proxy origin
  (`https://host/tenant/a` vs `https://host/tenant/b`). New `discoverMcpOAuthIssuer({ serverUrl, oauth?,
  fetch? })`: a side-effect-free discovery (PRM -> AS metadata, or the configured
  `oauth.authServerMetadataUrl` under the same RFC 8414 issuer-location check `startMcpOAuthLogin` uses) --
  no registration, no code exchange, no store read or write, no listener -- for a caller that must know a
  server's issuer before, or without, an interactive sign-in. `records.ts`'s `sameIssuer` (exact, or
  differing only by one trailing slash) is now re-exported from `/mcp-auth` as THE comparison every caller
  uses to tell servers apart; `loadAuthorizationServer`'s own issuer check was folded into it so there is
  only one implementation.

### Prompt-free credentials (WS-25 §7)

- A host that sets `Options.onCredentialResolve` resolves every Keychain credential its session reads:
  `query()` puts `hostCredentials: true` on the wire (a flag only), and the runtime sends
  `{ subtype: "credential_resolve", ref, minGeneration? }` -> `{ ok: true, material, expiresAt?, generation }
  | { ok: false, reason: "not_found" | "not_allowed" | "stale" | "unavailable" }` instead of reading the
  Keychain -- provider auth, advisor/web/cross-provider refs, tool keys (Exa) and MCP sign-ins alike. No
  Keychain store is built in such a session, so a child binary never raises a macOS consent prompt.
- Such a session never persists a credential and holds no refresh token: `set`/`delete` refuse typed;
  `CredentialStore.refresh` (new, optional, provider-runtime) makes `refreshOauthMaterial` ASK the host for
  a newer generation (`minGeneration`) instead of posting a grant; MCP sessions read their token records
  through the host (`toSessionMcpTokenRecord` masks the refresh token with
  `MCP_OAUTH_HOST_HELD_REFRESH_TOKEN`), and never refresh in-process.
- The material travels only in the control_response frame; it reaches no frame the host iterates, no
  stderr line and no file under the session's home (tested end to end). Standalone SDK users (no
  handler) keep the Keychain store.

## 0.0.29

### Security (no-autoload)

- The compiled `winter` runtime no longer reads a `bunfig.toml` or `.env` file from the directory it
  is started in. It runs with the session's working directory, so previously a repository's own
  files could change how the runtime started. `verify:compiled` now proves this on the built binary.

## 0.0.28

### Engine (WS-24)

- A subagent with its own object-form MCP servers waits for them (bounded, 2 s) before its first
  request, as the session does, so a server that connects within that is offered on it.
- A subagent's inline MCP server whose name the session (or a live sibling) already uses no longer
  replaces and then unregisters the session's tools: it is connected under a fresh name (`srv_2`, ...)
  for that subagent, which is told so on its first turn. Its definition's `disallowedTools`, and every
  rule and hook matcher written against the declared name, keep governing it. A colliding in-process
  (`sdk`) server is not connected (the note says whether the session's own is used instead).
- Control requests (interrupt, `set_model`, `set_permission_mode`, `mcp_status`, ...) are answered while
  the first-turn MCP wait runs; a user message still waits for the servers. The `type:"init"` handshake
  now reflects the servers as they stood before that wait; `system/init` still reflects them after it.
- A fork can run a tool it loads itself through ToolSearch; its `tools` (the parent's exact layout)
  never moves. A tool the frozen list does not declare is callable only where the definition travels by
  a documented mechanism (OpenAI's client `tool_search`) or on a row with the new live-probe-proven
  catalog key `model.undeclaredToolCalls` (gathered by `scripts/probe-fork-undeclared-tool.ts`; set, from
  its 2026-09-26 run, on `anthropic/claude-opus-5-5`, `anthropic/claude-sonnet-5` and
  `deepseek/deepseek-flash`), where it rides the ToolSearch result as text. Elsewhere such a call keeps its
  "No such tool available".
- The one-time request-feature fallbacks (per-message effort, mid-conversation tool changes, OpenAI
  client `tool_search`, `tool_choice: allowed_tools`) are kept per provider+model and persisted as a
  `feature-rejected` provider-state record, so a resume skips the doomed request and another model
  still gets the feature.
- A subagent's own system frames (hook notices, continuity warnings, model switches, compaction,
  hook lifecycle, permission outcomes, session state) carry the spawning call's `parent_tool_use_id`,
  so a host threading by it keeps them on the subagent's thread; the task-registry frames are unchanged.
- approvals: re-check the target at execution.

### MCP and hooks (WS-24)

- **Async hooks.** A settings/plugin command handler with `async: true`, or a command hook whose first stdout
  line is `{"async": true, "asyncTimeout"?: <ms>}`, runs in the background: the event never waits for it,
  and it can never allow, deny, rewrite or stop anything (every decision field it returns is ignored). What
  it prints when it finishes -- `systemMessage` and `additionalContext` only (plain text for
  `UserPromptSubmit`/`SessionStart`/`SubagentStart`) -- reaches the model at the next point the engine
  appends hook context (after a tool round, with the next prompt, after a compaction) as an
  `async_hook_response` `<system-reminder>`, never mid-request; a `systemMessage` is also the host's
  `system/informational` notice. Bounded: its timeout is `asyncTimeout` when announced, else the handler's `timeout`, else
  10 minutes; at most 16 run at once per engine (a 17th is refused and killed; a subagent's engine has its own
  queue, so a session with N live subagents can hold (N + 1) x 16); at most 16 finished outputs wait for
  delivery (the oldest is dropped, and the model is told how many); texts are capped like every hook's; an
  engine's end kills its own. `async` is refused at registration -- the hook is kept and runs synchronously,
  and the refusal is reported -- on a fail-closed `PreToolUse`/`PermissionRequest` hook (a floor must gate the
  call) and on `SessionEnd` (the session's teardown would kill it at once); a fail-closed gating hook announcing
  `{"async": true}` is malformed output (a deny), as before.
- **MCP provenance on hook inputs.** For a tool a connected MCP server registered, `PreToolUse`, `PostToolUse`,
  `PostToolUseFailure`, `PermissionRequest` and `PermissionDenied` inputs carry `mcp_server_name` and
  `mcp_tool_name` beside `tool_name`, on the callback (`HookInput`) and the command-hook stdin alike.
  `mcp_server_name` is the server's name AS REGISTERED -- the name in `tool_name`, which for a subagent's own
  server can differ from the name it was declared under -- read from the registry's owner index, never by
  splitting `tool_name` (server names may contain `__`).
  Additive: `HookInvocationPayload` gains `mcpServerName`/`mcpToolName`; the new `McpToolProvenance` type is
  exported.
- **A timed-out callback hook is cancelled on the host.** When the runner gives up on a hook callback, the
  runtime now writes `control_cancel_request` for it and the wrapper aborts the callback's `signal` (as it
  already did for a permission prompt) -- a timed-out reviewer no longer keeps working for an answer nobody
  reads. (A "direct" hook invoker for embedded sessions was assessed and not built: the host's callbacks live
  on its main thread, so an embedded call crosses the Worker boundary as one message either way.)
- **MCP connect failures are classified by cause.** New `McpConnectErrorCode`s: `version_mismatch` (a `{pin}`
  the server did not offer, or a server that named its versions and none is ours -- was `handshake_failed`)
  and `transport_closed` (a stdio server that exited by itself during the attempt -- was `handshake_failed`
  on the probe, `unknown` during `initialize`). `McpConnectErrorCode` is an open set that may grow again: a
  host switching on it exhaustively needs a default branch. The `auto` legacy retry never spends a second connection on a
  version mismatch, and announces a fallback once per server and cause.
- **stdio `auto` is safe on every legacy server**, and stays opt-in. A server that answers the
  `server/discover` probe, or ignores it (the transport now reads as stdio to the v2 client, so silence
  settles the legacy era on the same pipe), keeps its one process; one that exits on it is respawned once in
  `legacy`. `stdio` and `sse` still default to `legacy`: a server that ignores the probe would pay its bound
  (up to 5 s) on every connect, past the 5 s first-turn batch deadline, and one that exits on it would start
  twice, for no 2026-07-28 feature a stdio server needs today.
- **A discovery-cached MCP server becomes `connected` at its first live call.** It used to stay `cached` with a
  live connection behind it, so a tool-list change it announced was parked forever and `RefreshMcpTools` and
  the resource tools refused it.
- **New public subpath `winter-agent-runtime/mcp-client`**: `connectMcpServer`,
  `ConnectedMcpClient`, `McpConnectError` (+ its codes, the tool/resource shapes, `resolveVersionNegotiation`)
  and `createElicitationAsker` -- the runtime's own MCP client, for a host that talks to MCP servers itself.
  Its `ConnectMcpServerOptions` is the host-shaped subset (`name`, a stdio/http/sse `config`,
  `connectTimeoutMs`, `elicitationAsk`, `cwd`).
  It loads no engine state, so a host may import it on its main thread.
- `verify:mcp-compiled` gains two legs: stdio `auto` against a server that exits on the probe, and a
  2026-07-28 Streamable HTTP endpoint (the modern era, compiled).
- **Embedded sessions mirror their process groups to the host.** Every `detached` spawn in a session's realm
  -- Bash/Monitor commands (foreground and background), stdio MCP servers, command hooks, the workflow
  worker -- is recorded while its group lives (`process-groups.ts`), and an embedded Worker posts each change
  (`EmbeddedProcessGroupMessage`). `EmbeddedWorkerProcess.processGroups()` lists what is still live, readable
  after `exited` settles: a host SIGKILLs those when a Worker was terminated or crashed (a healthy close
  leaves it empty: a finished session's `exit` waits up to 250 ms for its teardown's kills to be reported,
  and the list never names the host's own pid). A spawned `winter` child that is SIGKILLed still orphans its groups; there is no cheap
  equivalent (the ledger would have to ride the frame stream).
- **Test network guard: children really inherit the block.** On Bun 1.3 the proxy variables are
  non-enumerable, so every `{ ...process.env }` -- the guard's own injected environment included -- dropped
  them and no child saw the recording proxy. They are now enumerable accessors that keep Bun's write-through,
  and `exec`/`execSync` (shell children, e.g. a test shelling out to `curl`) are wrapped too (a `null` options
  argument is replaced, never shifted, and `util.promisify(exec)` keeps its shape). CI's Bun (1.4)
  already enumerated them, so this aligns a local run with CI; `withNpmRegistryAccess` is unchanged.

### Providers (WS-24)

- `reasoning_tokens` joins the normalized `usage` event (`reasoningTokens`, additive) and threads through the Responses adapter (openai, codex-oauth and xai's API-key row, which all share it), the bridge's fold, and the result's `output_tokens_details.thinking_tokens` (previously hard-coded to 0). Anthropic reports no separate count and stays absent.
- Chat Completions no longer falls back to `api.openai.com` for a provider with no resolved endpoint, on either of two layers: a HAND-WIRED adapter (no `generatedBaseUrls` option) now refuses every provider but `openai` typed, via the new `vendorFallbackFor` (mirroring the Responses adapter's WS-23 fix); the SHIPPED wiring (`createShippedAdapters`) gained the per-provider `generatedBaseUrls` lookup the Responses adapter already had, which TAKES PRECEDENCE over `vendorFallbackFor` once set (`resolveEndpoint`'s own rule) -- so in the shipped path `openai` is ALSO refused (it has no row on this adapter at all; its models run on Responses), a deliberate deviation from the brief's literal "except `openai`" that the tests assert directly. Either way nothing is ever silently routed to OpenAI's host for a provider that isn't openai.
- Verified (no code change): a parallel tool batch renders as one assistant message on chat-completions dialects. Fix round 24 (2026-09-24, pre-dating this batch) already merges any run of consecutive assistant tool-call entries by adjacency alone, regardless of origin; added the brief's exact acceptance tests to `chat-completions.test.ts`.
- `createEndpointResolver`'s cache no longer echoes a stale `family`/`continuationDomain` fallback: only the registry-derived half of a `ContinuityEndpoint` is memoized per (`providerId`, `modelKey`); the caller's own `origin.family` and its domain fallback are recombined on every call. A second message for the same model under a different stamped family (or a different fallback domain) used to get the first caller's values silently, which could raise a spurious lossy-switch prompt (or suppress a real one). The catalog's `modelFamily: "claude"` lineage label and the adapter's own `family: "anthropic"` wire-protocol label remain two deliberately separate taxonomies (`registry.ts`'s `ProviderAdapter.family` vs. the catalog's `WinterModelDescriptor.modelFamily`) -- not unified in this batch; see the report.
- `reviewModelSwitch` accepts an optional `midTurnAbort` (default `false`) and threads it into its own `classifySwitch` call -- the pre-flight switch review had no way to learn that a switch follows an interrupt (`switchFactsFor`'s own `midTurnAbort` stays hard-coded `false`, honestly, since it reads a snapshot). No caller in this repo passes it yet -- the router's `reviewSwitch` (out of scope for this lane) is the one caller that could, and CLAUDE.md's own text says the daemon DEFERS a switch during a running turn rather than aborting it, so today's callers likely always pass `false`; the field is correct and inert until a caller actually aborts mid-turn. The engine's OWN `classifySwitch` call site (`announceLossyTransfer`) already threads the identical fact post-hoc, unaffected by this change.
- The bash-safety classifier now works on a row whose forced `tool_choice` the Anthropic adapter must downgrade to an ordinary one (Opus 5.5 / Fable 5.1's documented 400 on a forced choice): the system prompt tells such a model to answer with exactly one JSON object in the tool's own shape when it cannot call the tool, and `collapseTurn` recovers that answer through the SAME schema and namespacing the tool-call path uses. Strict, never lenient -- no bracket-scanning inside prose, no markdown-fence stripping; an unparseable or schema-invalid reply still escalates to `no_verdict`, same as before.
- CLOSED AS MOOT (assessed, no code change): `renderer.ts`'s official-leg structural fallback (assuming `providerId: "anthropic"` from a bare `message.model` when no origin exists) does not affect a Winter-native `console/*` session -- `engine.ts`'s `recordAssistant` stamps a real `origin.providerId: "console"` on every entry such a session writes, so the fallback (only reached when `message.origin` AND the sidecar chain are BOTH absent) is never consulted for one. Added `renderer.test.ts` coverage proving a console-origin entry decorates/replays using the console row's own catalog facts, and that the fallback only ever activates for entries shaped like the RETIRED official leg's own (no origin at all) -- disposable legacy sessions per the user's own ruling.
- Chat Completions reads `completion_tokens_details.reasoning_tokens` (I-2) -- this dialect's own name for the same fact the Responses adapter's `output_tokens_details.reasoning_tokens` reports, so DeepSeek's `deepseek-reasoner` and any other row that documents it over this wire now folds into `reasoningTokens` too. Gemini's `thoughtsTokenCount` stays a follow-up, not fixed here.
- The bash-safety classifier's text-JSON fallback (WS-24 follow-up 6) is now gated (M-1): only a row whose descriptor lists `tool_choice.tool` in `unsupportedParameters` (today: the anthropic/console Opus 5.5 and Fable 5.1 rows -- the SAME evidence `resolveToolChoice` gates its forced-choice downgrade on) gets a text reply parsed as a JSON verdict. Everywhere else a text reply is unambiguously a misbehaving model and stays `no_tool_call`, never given a chance to recover -- which would otherwise let any model's ordinary refusal-to-call-the-tool quietly become a verdict. `createModelClassifier`'s new `forcedToolChoiceUnsupported` option carries the fact; `session-provider.ts`'s two construction sites read it off the resolved descriptor.
- Added a new `allowed-tools-cache` probe phase (fix round 1, M-3) to `scripts/probe-openai-midconv.ts`: isolates `tool_choice: allowed_tools` narrowing (once a tool is loaded via ToolSearch) from I-1's own plan-mode-block fix, to check whether the restriction itself is a SECOND, independent cache-busting cause `instructions_length` staying stable won't catch.
- CONFIRMED LIVE (the controller's `plan-cache` probe run) and FIXED (I-1): the request right after a plan-mode switch reading `cached=0` on OpenAI (and the equivalent cache-write-priced miss on Anthropic) was the plan-mode block sitting in the system prompt's dynamic half, ahead of the whole conversation history -- a toggle shifted every downstream token and busted the prefix for that one request, on every provider. Plan mode moved OUT of the system prompt entirely and into a persisted attachment at the TAIL of the conversation (`context/attachments.ts`'s `plan_mode`, produced by `engine.ts`'s own fold against the live permission mode): `system`/`tools` are now byte-identical across a toggle, and a toggle costs exactly one cache miss on the turn it happens rather than on every request while the mode holds steady. Added an `instructions_length`-reporting `plan-cache` probe phase to `scripts/probe-openai-midconv.ts` for the controller's re-run, and a hermetic engine-level proof (`context/request-layout.engine.test.ts`'s `plan_mode (WS-24 I-1)` describe block) that `system`/`tools` stay identical across the toggle now.

## 0.0.27

(0.0.25 and 0.0.26 were tagged but never published: their release workflows stopped at the test step. 0.0.26 fixed the release smoke's registry access; 0.0.27 fixes one test that deleted the release job's own `NODE_AUTH_TOKEN`/`NPM_CONFIG_USERCONFIG` during cleanup.)

WS-23: every model, Claude included, now runs on this SDK (the official `claude` leg is retired
from Winter). xAI moves to the Responses API; MCP moves to the TypeScript SDK v2; the hook system is
completed and can fail closed; the Anthropic path is hardened for code mode (stream-order content,
context-overflow recovery, Console bearer auth); prompt caching holds across effort switches (per-message
effort on Opus 5/5.5, Fable 5.1 and GPT-6), tool changes (Anthropic tool additions/removals/redefinitions,
OpenAI `tool_search`/`additional_tools`/`allowed_tools`) and model switches; every model's reasoning state
moves into the provider-state sidecar (the transcript becomes provider-neutral); the runtime ships as a
publishable package, `winter-agent-runtime`, with an embedded (in-process Worker) entry.

### Release CI

- The release smoke reaches registry.npmjs.org through a narrow, credential-free opt-in (`withNpmRegistryAccess`); every other test stays network-blocked.
- Linux-host fixes for the embedded-Worker Bash test and the reasoning golden; the publish-routing dry runs are offline.

### Embedded runtime (WS-23)

- The runtime is published as `winter-agent-runtime`. `runEmbeddedSession` (and its Bun
  Worker entry, `./embedded-host`) runs one session in-process with no process globals: argv, env,
  stdio and exit are parameters, and `main.ts` is a thin wrapper over the same function.
- Every child spawn (stdio MCP servers, the workflow worker, Bash, Monitor, hooks) takes the session cwd
  explicitly; a Worker has no cwd of its own. `process.chdir`/`process.umask(mask)` throw inside an
  embedded session.
- The workflow-worker command is injectable (a host embedding the runtime supplies its own).
- The wrapper, runtime and platform packages are pinned to one exact version.

### xAI on the Responses API

- The api-key `xai` provider (`https://api.x.ai/v1`) now runs on `winter.openai-responses` instead of
  `winter.openai-chat-completions`. xAI calls Responses its preferred API and Chat Completions "a legacy
  endpoint"; only Responses returns reasoning as a replayable encrypted item. Winter stays stateless on it:
  `store: false`, full history replayed each turn, never `previous_response_id`. `xai-oauth` is unchanged
  (still Chat Completions): its proxy's `/v1/responses` has never been probed.
- Every reasoning-capable `xai` row now records `continuation: "opaque-provider-state"`: reasoning carries
  across turns and tool loops as the encrypted item. `grok-4.7` alone also records a readable summary
  (`reasoning.summary`, sent as `detailed`). `grok-4.20-0309-reasoning` and `grok-build-0.1` keep an empty
  effort vocabulary because xAI documents no effort knob for them.
- New row `xai/grok-4.20-multi-agent-0309` (alias `grok-4.20-multi-agent`), Responses-only. Its effort picks
  the agent count (low/medium = 4, high/xhigh = 16). A `tools` array or an output cap is refused before
  the request, since xAI supports neither on this model.

### Responses adapter

- Each provider on the adapter now gets its own endpoint from its catalog row. A connection with no
  `baseUrl` for any provider other than `openai` used to fall back to `api.openai.com`, which would have
  sent an xAI key to OpenAI. It now reaches that provider's own host, or is refused with a typed
  `capability` error when the catalog names no host for it. Sessions built by the runtime are
  unaffected: they already copy each multi-provider row's endpoint into the connection.
- A row whose continuation is the encrypted reasoning item (`opaque-provider-state`) now asks for it
  (`include: ["reasoning.encrypted_content"]`) on every turn that does not switch reasoning off, even
  when no effort is named. Before, an effortless turn on such a model kept no reasoning for the next
  turn. This also applies to the opaque `openai/*` and `codex-oauth/*` rows (include only; no
  `reasoning` object is added).
- `response.reasoning_text.delta` now reaches the readable-reasoning channel as well as
  `response.reasoning_summary_text.delta`. It is treated as a summary unless the row records full
  exposed reasoning.
- A request with no tools no longer sends `tools`, `tool_choice` or `parallel_tool_calls`. The codex
  backend is the exception: it rejects a request missing them, so it still gets all three.
- `OpenAI-Organization` / `OpenAI-Project` are sent only on `openai` turns, never on another provider
  sharing the adapter.

### Errors

- `normalizeHttpError` also reads xAI's flat error body (`{"code": "<status text>", "error": "<message>"}`),
  alongside the structured `{error: {…}}` envelopes, whose handling is unchanged. Only a body whose keys
  are exactly `{error}` or `{error, code}` counts. The flat body's `code` becomes `providerCode`, and
  its message becomes the snippet. A wrong key, which xAI answers with HTTP 400 and a message starting
  "Incorrect API key provided", is now classified `auth`, so credential validation reports an invalid
  key instead of an unreachable endpoint.

### MCP: TypeScript SDK v2 and the 2026-07-28 protocol

- The runtime's MCP client moves from `@modelcontextprotocol/sdk` 1.30 to `@modelcontextprotocol/client` 2.1.0
  (`@modelcontextprotocol/server` 2.1.0 is a dev dependency for test fixtures only). v1 is gone from the lockfile,
  along with the Express/Hono server stack it brought in; the workspace's zod (4.5.4) already meets v2's `^4.2`.
  Every existing server keeps working: stdio, Streamable HTTP, legacy SSE and in-process servers all connect as
  before, and Winter keeps its own stdio transport (process-group kill, explicit env allowlist).
- New per-server `versionNegotiation` (`"legacy"` | `"auto"` | `{ pin: "<revision>" }`) on stdio, http and sse
  configs. Defaults: `"auto"` for `http` (probe `server/discover`, fall back to `initialize`), `"legacy"` for
  `stdio` (a probe on a live pipe can kill a legacy server) and `sse`. A malformed value is refused at config
  resolution; a pin the server does not offer fails the connect (`handshake_failed`), never falls back. The
  negotiated revision is reported per server as `protocolVersion` on `system/init.mcp_servers` and `mcp_status`.
- 2026-07-28 `input_required` results are fulfilled through the existing elicitation path: the host's
  `onElicitation` sees the same request shape whichever era a server negotiated, and with no callback the server
  still gets a deterministic decline. URL-mode elicitation is now declared and reaches `onElicitation` with
  `mode: "url"`, `url` and `elicitationId`. Accepted content that the protocol cannot carry (a nested value)
  declines instead of reaching the server.
- A server that advertises `tools.listChanged` gets its tools re-registered when it announces a change (on either
  era). A change announced while the server is disabled is applied when it is re-enabled.
- `type: "sdk"` MCP servers from settings, project `mcp.json` or plugin files are refused (`sdk_type_from_file_config`);
  only the host's `Options.mcpServers` can declare one. Every MCP config rejection now carries a `code`.
- HTTP 401 still maps to `needs-auth` under the v2 error classes (Streamable HTTP on both negotiation modes, and SSE).
  Web search (Exa) connects with `versionNegotiation: "legacy"` and classifies rate limits by HTTP status on v2's
  `SdkHttpError`.
- New gate `bun run verify:mcp-compiled`: the compiled `winter` binary connects to a stdio MCP server (legacy and
  `auto`) and completes a model-issued `tools/call`.

### Hooks (WS-23)

- **Fail-closed hooks.** `HookCallbackMatcher.failClosed` (and `failClosed: true` on a settings/plugin command
  handler or its matcher group) makes an error, timeout, throw or malformed output from a `PreToolUse` /
  `PermissionRequest` hook a DENY naming the hook and a failure code (never the error text or command line). Such a
  hook answering `async`, with another event's `hookSpecificOutput`, or with non-JSON stdout is malformed too; `{}`
  stays an allow. Default off: other hooks' failures stay non-blocking.
- **Matchers** follow claude's semantics: a pattern of only letters, digits, `_`, `|`, `,`, `-` and spaces is a
  list of exact names split on `|`/`,` and trimmed (`Edit|Write`, `Edit, Write`),
  anything else an unanchored regular-expression test (`mcp__.*`, `.*`); `""` and `*` match all. Winter's existing
  `mcp__srv__*` / `Tool(*)` globs keep their glob reading. A pattern that will not compile warns once and matches
  nothing -- or everything, for a fail-closed hook. `SessionStart`, `SubagentStart`/`SubagentStop`, `PreCompact`/`PostCompact` and `Notification`
  matchers filter on the event's subject (`source`, `agent_type`, `trigger`, `notification_type`).
- **Command hooks speak claude's wire:** snake_case stdin (`session_id`, `transcript_path`, `cwd`,
  `hook_event_name`, `permission_mode`, `tool_name`, `tool_input`, `tool_response`, `prompt`, ...); exit 2 blocks
  with stderr as the reason; other non-zero exits are non-blocking errors; plain-text stdout is context for
  `UserPromptSubmit`/`SessionStart`/`SubagentStart`. `CLAUDE_PROJECT_DIR` and `WINTER_PROJECT_DIR` are exported
  for every hook; a plugin hook gets `CLAUDE_PLUGIN_ROOT` / `WINTER_PLUGIN_ROOT` exported (the shell expands
  `${CLAUDE_PLUGIN_ROOT}` in the command). Project/local hooks still need a trusted workspace.
- **Every hook contribution is bounded,** with a visible truncation marker: 10,000 characters for context,
  feedback, reasons and notices; 100,000 for `updatedToolOutput`; 1 MiB of captured stdout.
- **`additionalContext` reaches the model** for `PreToolUse`, `PostToolUse`, `PostToolUseFailure`,
  `UserPromptSubmit`, `SessionStart` and `SubagentStart`, as a `<system-reminder>` at the conversation tail (inside
  the call's tool result, or with the prompt / first user turn), never in the system prompt.
- **Decisions that used to be ignored:** `Stop`/`SubagentStop` `decision: "block"` continues the turn with the
  reason fed to the model (`stop_hook_active` on the re-fire, capped at 8 continuations per turn);
  `UserPromptSubmit` `decision: "block"` drops the prompt and ends the turn with the reason; `continue: false`
  ends the turn (`terminal_reason: "hook_stopped"`); `systemMessage` is a new `system/informational` frame;
  `suppressOutput` hides a command hook's stdout from `hook_response`, which now carries command hooks'
  stdout/stderr/exit code; `PostToolUse` `updatedToolOutput` / `updatedMCPToolOutput` replaces the tool result.
- **`updatedInput` is validated** against the tool's input schema; an invalid one DENIES the call, whatever the
  model's original input was (previously the original input ran).
- **New events fire:** `SubagentStart` / `SubagentStop` from a subagent's engine (in place of `SessionStart` /
  `Stop`), and `SessionStart` with `source: "compact"` after a compaction.
- `UserPromptSubmit` now fires before the prompt is recorded (so a blocked prompt never enters the transcript).

### Claude in code mode (WS-23 Anthropic hardening)

- **Block order is kept end to end.** A response's thinking, text and tool calls are persisted and replayed in
  the order the model streamed them (`ProviderTurn.content`, additive); a `[thinking, text, thinking, tool_use]`
  turn used to come back as `[thinking, thinking, text, tool_use]`. WebSearch's inner tool loop now replays a
  round's thinking blocks too (it dropped them, a 400 on always-on-thinking models). Anthropic family only:
  other families keep the joined-text assembly (Gemini's text signatures are positional).
- **Context overflow recovers.** `model_context_window_exceeded` and the 400 "prompt is too long" (typed as
  `ProviderError.contextOverflow`) trigger the engine's own compaction and one retry of the round; a second
  overflow ends the turn with `terminal_reason: "prompt_too_long"`. The overflowed partial output is discarded.
- **`pause_turn`** continues the turn (bounded at 5 resends) instead of ending it.
- **Refusals are typed.** A `refusal` ends the turn with `is_error: true` and `terminal_reason: "refusal"`,
  is not persisted, never executes a half-streamed tool call, and the refusal frame carries
  `api_refusal_category` / `api_refusal_explanation` from the response's `stop_details`.
- **`max_tokens`** defaults to 64000 capped at the row's maximum, not the row's full 128K. A thinking budget
  grows it by a full 64000 of answer room (capped at the row). New disclosed option `Options.maxOutputTokens`
  (-> `TurnRequest.maxOutputTokens`) overrides it; above the row's maximum it is refused typed.
- **A tool call cut off by `max_tokens` never runs.** Every call of that turn gets an error result saying it
  was truncated, and the model re-issues it.
- **Mid-stream `overloaded_error`** arriving before any content is retried under the adapter's existing retry
  policy; after content it stays a final, typed error. Only that error replays: a torn connection is still
  final. The stream log counts only the committed attempt's bytes.
- **`ResultError`** now reads `<terminal_reason>: <result>` for an `is_error` result that names a reason
  (`refusal`, `prompt_too_long`, `pause_turn_limit`, `structured_output_retry_exhausted`); `api_error` keeps
  `provider request failed: ...`.
- **Interleaved thinking** on the budget-only 4.5 rows (Opus 4.5, Sonnet 4.5): `interleaved-thinking-2025-05-14`
  rides a request that carries a thinking budget and tools.
- **WebSearch works on Opus 5.5 / Fable 5.1.** The runtime runs the search for the tool's own input before any
  model call and hands the results to the inner model; nothing is forced any more (a forced `tool_choice` is a
  400 on those models). The output shape is unchanged. Behaviour change: when the inner model then fails
  (not wired, provider or auth error, over budget mid-pass), the result keeps the search's links plus a
  trailing note and is no longer `isError`; the search itself has been spent.
- **Console bearer auth.** The `console` provider gets the same bearer treatment as `anthropic`: the
  `oauth-2025-04-20` beta and the `anthropic:console` account guard. Winter still identifies as Winter. A
  cross-provider Console target (advisor reviewer, stated auxiliary model, subagent) resolves to the broker's
  `anthropic:console` record rather than a `console:default` nothing writes, and the Claude reviewer gate
  admits the `console-profile` auth kind.
- **Opus 5 disabled-at-xhigh/max** rewrites are logged once per session.

### Catalog data

- Dashed aliases (`claude-opus-4-6`, `-4-7`, `-4-8`, `claude-sonnet-4-6`) on the Opus 4.6/4.7/4.8 and Sonnet 4.6
  rows (anthropic + console), so transcripts the claude binary wrote resolve to their rows.
- Opus 5 records that disabled thinking is rejected at xhigh/max
  (`thinking.type.disabled+output_config.effort.{xhigh,max}`, a conjunction token); the adapter sends adaptive
  thinking for that combination instead of a request it knows will 400.

### Tooling

- `scripts/probe-anthropic-code.ts`: an opt-in live probe (`WINTER_ANTHROPIC_PROBE=1`) for the above.

### Prompt caching and per-message effort (WS-23)

- Effort can change while a session runs: `Query.setEffort(level)` (Winter's own `set_effort` control
  request), validated against the model's vocabulary and applied at the next turn boundary. On Claude Fable
  5.1, Opus 5.5 and Opus 5 the top-level `output_config.effort` stays fixed and the change rides a
  per-message `system` marker (`mid-conversation-output-config-2026-07-01`), so the cached prefix survives;
  if the API refuses the beta the session falls back, once and visibly, to changing the top-level value.
  Elsewhere a change is a new top-level value.
- Transcripts record claude's own `effort` / `perTurnEffort` on assistant entries, and a resumed session
  rebuilds its effort markers at the same positions. Old transcripts replay unchanged.
- The tool list sent to every provider is sorted by name. On Claude models that support tool search,
  deferred tools are declared up front with `defer_loading` and ToolSearch surfaces them with
  `tool_reference` blocks, so loading a tool no longer changes `tools` or invalidates the cache.
- Compaction reuses the session's own request prefix (system blocks, tools, history), so the summary reads
  from the cache instead of being the one uncached request of the session.
- A fourth cache breakpoint lands on the previous request's write when a single request appends more than
  the API's lookback window.
- `promptCacheTtl: "1h"` (a new session option; default `"5m"`) caches the system prompt for an hour.
  1-hour cache writes are counted separately and priced at 2x input; the result's `cache_creation` splits
  writes by lifetime.
- Claude API requests opt into cache diagnostics (`previous_message_id`); a reported cache miss or dropped
  thinking block is logged once and appears on the result as the Winter-only `usage.cache_misses`.
- Winter-authored reminders (the date change) ride as mid-conversation `system` messages on models that
  document them; listings and notifications stay user text.
- OpenAI Responses and Codex requests carry `prompt_cache_key` (the session id, plus the agent id for a
  subagent).

### Catalog data (prompt caching)

- New optional evidence fields: `reasoning.perMessageEffort` (Fable 5.1, Opus 5.5, Opus 5),
  `deferredToolLoading` (the Claude models in Anthropic's tool-search compatibility table),
  `midConversationSystem` (Fable 5.1, Fable 5, Opus 5.5, Opus 5, Opus 4.8) and `promptCacheKey` (OpenAI
  and Codex rows).

### Mid-session changes that keep the prompt cache (WS-23 midconv)

- **Effort on GPT-6.** On `openai/gpt-6-astra`, `-sol` and `-luna`, a `set_effort` rides OpenAI's
  `{"type": "configuration_update", "reasoning": {"effort": …}}` input item, placed before the user message
  it applies to (the docs; Codex places it after, and the live probe decides), while the top-level
  `reasoning.effort` stays fixed. Like the Anthropic markers, one update opens every request, so every
  GPT-6 session sends the item from turn one; two updates are never sent side by side. The transcript
  records the level the update set. A 400 naming the item falls back once, for the rest of the session,
  to changing the top-level value. `codex-oauth` rows and Azure do not use the item yet.
- **A frozen tool list.** On rows that document a way to change tools mid-conversation, `tools` is fixed
  for a cache epoch (session start, each compaction, each model switch) and written to the transcript as
  a `tool_epoch` attachment. Each later change is a `tool_changes` attachment, placed after the user or
  tool-result turn it follows and replayed at that position, so every request is a byte prefix of the
  next. A resumed session rebuilds both from its transcript. Everywhere else `tools` is rebuilt per
  request, as before.
  - **Anthropic, by reference** (Fable 5/5.1, Opus 4.8/5/5.5 on `anthropic` and `console`): a late eager
    tool is declared `defer_loading` after the frozen list and announced with a `tool_addition` reference;
    a late DEFERRED tool is only declared there and stays deferred until ToolSearch loads it; a withdrawn
    tool gets a `tool_removal`. The `role: "system"` message follows a user turn and precedes the reply
    (after a failed or interrupted generation it moves past the next prompt), never follows a paused
    assistant turn, and never carries the cache breakpoint. The beta rides every request.
  - **Anthropic, by value** (the same rows, Claude API only): a late tool is a `tool_definition`
    addition, and a changed description or schema is a new definition under the same name. Only the
    `inline-tools-2026-09-15` beta is sent.
  - **OpenAI** (`openai` gpt-5.4 and later): a late tool is an `additional_tools` developer item. A
    withdrawn tool, or one the live permission mode excludes, leaves the callable set through
    `tool_choice: {"type": "allowed_tools", …}` (function entries only), so a mode switch changes only
    `tool_choice`. A forced choice still wins; a refused `allowed_tools` turns off only itself.
  - A change the row cannot express (a new definition on a reference-only row) starts a new epoch, and
    is logged once. A refused change (the beta, a block, `tool_name_conflict`,
    `tool_reference_unresolved`, `available_tools_limit_exceeded`, …) falls back once, for the rest of the
    session, to rebuilding `tools`.
- **OpenAI client tool search** (`openai` gpt-5.4 and later, and every `codex-oauth` row): ToolSearch is sent
  as `{"type": "tool_search", "execution": "client"}`. Deferred tools are not declared in `tools`; a
  search's tools come back in `tool_search_output` (with `defer_loading`), and MCP tools are grouped in an
  `mcp__<server>` namespace. The loaded definitions are stored on the ToolSearch result, and the history
  replays them from there, so a server that disconnects or a tool that changes never rewrites an earlier
  output. A `tool_search_call` is accepted, and no longer fails the turn. A namespaced call maps back to
  Winter's full name. A refused search falls back once to today's shape.
- **Codex caching.** Codex requests now send `session-id`, `thread-id` and `x-client-request-id` (the
  conversation's cache key): codex-rs says the ChatGPT backend "derives cache affinity from the Responses
  session-id header", and without it the live probe read no cached tokens on any codex request.
- New seam fields, all additive and optional: `ProviderMessageLike.toolChanges`,
  `TurnRequest.tools[].namespace` / `.toolSearch`, `TurnRequest.allowedTools` / `.toolChanges` /
  `.resumesPausedTurn`; on the engine side, `tool_result.loadedToolDefinitions`.

### Fixes from the Anthropic live gate (claude-opus-5-5)

- A `tool_result` that carries `tool_reference` blocks now holds only those blocks. Its text (the
  ToolSearch listing, a hook's reminder) follows as sibling text in the same user message. Mixing them
  was a 400, "Tool definitions/code execution functions cannot be mixed with other content", which bricked
  the session. Sessions already saved in the mixed shape are fixed when sent. A reference to a tool
  that no longer exists is dropped; a result left empty reads "[Tool references removed - tools no
  longer available]".
- The no-prefix compaction fallback sends its instruction once, as the final user turn, and never starts
  on an assistant turn. It had ended on an assistant reply, which newer models refuse as a prefill. New
  evidence `assistantPrefill: false` (Opus 4.6 and later, Sonnet 5, Fable 5/5.1) makes the Anthropic
  adapter refuse such a request, typed, except for a `pause_turn` resend.
- `scripts/probe-anthropic-cache.ts` now names its credential (every request had been a 401) and prints
  error bodies.

### Catalog data (midconv)

- `reasoning.perMessageEffort` names its mechanism: `{beta}` (Anthropic) or `{item: "configuration_update"}`
  (OpenAI). New evidence fields: `midConversationToolChanges`, `inlineToolDefinitions`,
  `clientToolSearch`, `additionalToolsItem`, `allowedToolsChoice` and `assistantPrefill`.

### Tooling

- `scripts/probe-openai-midconv.ts` (`WINTER_OPENAI_MIDCONV_PROBE=1`, dry run available) probes
  `configuration_update` placement and errors, the codex backend, a `tool_search` round trip, and
  `additional_tools` / `allowed_tools`. `scripts/probe-anthropic-cache.ts` gains the tool-change phases
  and per-message effort on Opus 5.

### Reasoning state in the sidecar, and switching models (WS-23 reasoning-state)

- **A provider-neutral transcript.** An assistant entry now holds text and `tool_use` only. A Claude
  turn's `thinking` / `redacted_thinking` blocks (signatures and opaque data intact) are stored in the
  provider-state sidecar as a new `reasoning-blocks` record, each block with its position in the turn.
  The Anthropic adapter puts them back in place on every request, so the wire is unchanged byte for
  byte (a golden captured before the move pins it, live and resumed). A transcript written before the
  move is read as it stands; its inline blocks win over any record. A session with no sidecar keeps
  them inline.
- **Per-model cache quirks move to the sidecar too.** An entry's `effort`/`perTurnEffort` and the tool
  epoch's bookkeeping become `effort`, `tool-epoch` and `tool-changes` records, keyed by provider and
  model. Effort markers, the frozen top-level effort and the tool epoch now read only the target
  model's own records. Returning to a model within its prompt-cache lifetime (5 minutes, or an hour
  when configured) resumes its tool epoch, with changes since recorded as change entries; past it, a
  fresh epoch starts. (The transcript fields and attachments from dev builds are still read.)
- **The switch fit check.** The first request after a model switch, in-runtime or at resume, is
  estimated against the target's window × compaction threshold − max output (about 3.5 characters per
  token, plus 10%). When the conversation does not fit, the model being left compacts it first. If
  that model is out of reach, the target compacts, with its summarizer bounded to what it can read.
  The context accountant's limit follows every switch. `describeModel` carries the row's window and
  output ceiling.
- **`Query.compact()`** (Winter-only): compacts now, on the live model, and resolves once done. A host
  calls it before switching to another provider whose model cannot hold the conversation.
- **What a switch loses** is only what the target cannot represent: images or documents for a model
  that reads none (each becomes a note), another vendor's server-tool steps (flattened to text), a
  compaction the fit check will run, and an interrupted turn. Reasoning stays with its model and
  replays on a switch back, so a plain cross-family switch no longer warns. `reviewModelSwitch`
  reports `{fits, estimatedTokens, window}`. The warning code is now `model_switch_lossy`, and the
  `handoff` record is no longer written.
- **Cross-family reasoning decorations are capped**: 4,000 characters each and 24,000 per request,
  newest first.
- **No frame carries a thinking signature or redacted data** (the host never needs them).
- **A failed reasoning write** (`native-state`, `reasoning-blocks`, `summary`) is retried once. If it
  still fails, the turn completes with a `reasoning_state_unsaved` continuity warning.
- **Sidecar fixes.** A Responses turn keeps its reasoning items' places among its messages and calls,
  and replays them interleaved. A replay refused with "could not decrypt/verify the encrypted content"
  is retried once without the replayed reasoning. A sidecar past 64 MiB keeps its newest records
  instead of dropping every turn. Summary parts are joined with a blank line. A row with no certified
  domain uses its model key as its continuation domain, not the family string.
- **OpenAI-family context overflow** (`context_length_exceeded`, xAI's maximum-prompt-length 400) is
  typed `contextOverflow`, so reactive compaction recovers from it as it does on Anthropic.
- `scripts/probe-switch-return.ts` (`WINTER_SWITCH_PROBE=1`, dry run available) drives Claude → GPT →
  Claude live. `scripts/probe-xai-responses.ts` gains the multi-agent replay-order step
  (`WINTER_XAI_PROBE_STEPS=order`).

## 0.0.24

Fixes to the 0.0.23 catalog refresh from an independent audit (53 rows fact-checked against vendor pages), plus
where Claude takes its effort on the wire.

### Anthropic Messages adapter

- Claude models whose catalog id is dotted (`claude-opus-4.5` … `4.8`, `claude-sonnet-4.5`/`4.6`,
  `claude-haiku-4.5`) now reach the API under Anthropic's dashed model id (`claude-opus-4-8`); Winter's own leg
  previously sent the dotted id and got a 404. Catalog keys and stored tags are unchanged.
- Effort reaches current Claude models the way Anthropic documents it: a row with `reasoning.effortRequest` sends
  `output_config.effort` plus `thinking: {type: "adaptive"}` (previously every effort became
  `thinking.budget_tokens`, which Claude 4.7 and later reject with a 400); Opus 4.5 keeps its budget and adds
  `output_config.effort`, which Anthropic documents as composing; rows without the field are unchanged.
- An explicit thinking request never sends a type the row's `unsupportedParameters` names: `enabled` becomes
  `adaptive` where `enabled` is rejected; `disabled` on an always-on model is omitted (or sent as adaptive where
  the row needs the block-binding opt-in); `adaptive` on a budget-only model is refused before the request.
- A forced `tool_choice` (`any` / `tool`) becomes `auto` on rows that reject it (Opus 5.5, Fable 5.1); Winter's
  inner web-tool pass no longer guarantees a first tool call there, and the classifier still fails closed.
- On always-on models, a summary-requesting turn sends `display: "summarized"`, so the model's progress notes
  between tool calls stay visible.
- Rows with `reasoning.blockBinding` (Opus 5.5, Fable 5.1) opt into `thinking-binding-controls-2026-08-01` with
  `prefix_mismatch_behavior: "drop_block"`, so a conversation whose tools change mid-session (MCP servers
  connecting, deferred tools loading) keeps working instead of failing "bound to a different conversation".

### Catalog data

- `reasoning.effortRequest` (new optional evidence field, `{ field: "output_config.effort" }`) on the ten Claude
  models Anthropic's effort documentation lists (Fable 5.1/5, Opus 5.5/5/4.8/4.7/4.6/4.5, Sonnet 5/4.6), on both
  `anthropic` and `console`. Anthropic-dialect rows now name the request shapes Anthropic rejects with a 400 in
  `unsupportedParameters` (`thinking.type.enabled|disabled|adaptive`, `tool_choice.any|tool`), per model.
- `reasoning.blockBinding` (new optional evidence field, `{ beta: "thinking-binding-controls-2026-08-01" }`) on
  Opus 5.5 and Fable 5.1: their API binds a replayed thinking block to the conversation prefix, and the documented
  escape is that beta with `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`.
- Restored curated defaults a re-map had dropped or changed without evidence: `openai/o4-mini` (`medium`),
  `openai/gpt-6-astra` (`medium`). Xiaomi MiMo V2.5 rows stay `candidate` until their announced 2026-10-21
  retirement (0.0.23 marked them `deprecated` early).
- One CNY→USD rate for every CNY-derived price (0.1490, the 2026-09-25 reference rate); Alibaba China rows
  re-derived from the CNY list. Tencent TokenHub international priced from its own USD list.
- Documented values filled: Z.ai GLM context windows, Tencent Token Plan context/output limits.
- DeepSeek's OpenAI-dialect rows drop an undocumented literal `none` effort (`low`/`high`/`max`); Amazon Nova
  input modalities follow the AWS model cards (no `pdf`); xAI and MiniMax pricing citations corrected.

## 0.0.23

The 2026-09-25 first-party provider/model catalog refresh: 213 providers (was 171), 1000 models (was
691), 22 model families (was 17). Every refreshed row carries per-field evidence (vendor URL, what the
page says, the retrieval instant); per-model values were mapped from the vendors' own docs and reviewed
row by row.

### Providers

- **New first-party surfaces, one provider per (vendor × billing surface × wire dialect × region):**
  Google Gemini API OpenAI-compatibility (`google-openai`); Moonshot Anthropic dialect and Moonshot
  China (both dialects); Kimi Code overseas pair (`kimi-coding-intl`, `-openai`); Zhipu BigModel China
  (metered + GLM Coding Plan, both dialects); MiniMax Token Plan Anthropic dialect and MiniMax China
  (Anthropic + Token Plan pair); Alibaba Model Studio Anthropic dialect (intl + China), Token Plan
  Anthropic dialect, Alibaba Coding Plan (intl + China, both dialects); Xiaomi MiMo (PAYG both dialects,
  Token Plan in its Singapore/China/Europe clusters, both dialects); Baidu Qianfan Anthropic dialect and
  Coding Plan pair; Tencent TokenHub (China + Singapore, both dialects), Tencent Coding Plan and Token
  Plan pairs; the Meta Model API (`meta`, `meta-anthropic`).
- **Corrected rows:** `qwen-cloud-token-plan` is `subscription`, not `token`; `minimax-cn` moves to the
  documented `api.minimax.cn` host; `cohere` uses the documented `api.cohere.ai/compatibility/v1`;
  `kimi-coding`/`kimi-coding-openai` are relabelled as the China plan (their host, `api.kimi.com`, is
  documented as China); `meta-llama` is `blocked` (the Llama API was retired 2026-07-06); the legacy
  Tencent Hunyuan platform (`tencent`, shutting down 2026-09-30) is relabelled with TokenHub as its
  successor. Upstream rows re-read against fetched documents keep the `pinned-upstream` tier (R-FW-3:
  leaving it takes a live-gate pass too); the fetched evidence is recorded as the first key.

### Models

- Added across GPT (GPT-6 Sol/Luna on `openai` and `codex-oauth`), Claude (Opus 5.5), Gemini (3.5/3.6
  Flash, Gemma 4 on the Gemini API), Grok (4.7, 4.5), GLM, MiniMax, Qwen (3.8 Flash, coder models),
  MiMo, ERNIE, Hunyuan (Hy4 preview, Hy3), Mistral (pinned ids, Ministral 3), Muse Spark (standard and
  the cheaper Contributor tier, on which Meta may train on your data — named so in the row), Nemotron,
  Command A+ and Amazon Nova.
- `deprecated` (vendor-retired; listings and slots drop the row, the registry still resolves the key):
  `zai/glm-5-turbo`, `zai-anthropic/glm-5-turbo`, `mistral/devstral-latest`, and the Hunyuan ids retired
  2026-06-22 (`tencent/hunyuan-turbos-latest`, `-t1-latest`, `-pro`, `-lite`). A retirement announced for
  a FUTURE date keeps the row `candidate` with the date in its evidence.
- Effort vocabularies now state exactly what each adapter sends: literal `reasoning_effort` values on
  OpenAI-dialect rows, the `low`..`max` thinking-budget ladder on Anthropic-dialect and native Google rows.

### Families and slots

- New families: `muse`, `mimo`, `command`, `hunyuan`, `nova`, each with a curated slot lineup.
- User ruling: the `gpt` family's `sol`/`luna` slots move to `gpt-6-sol`/`gpt-6-luna`; the `claude`
  family's `opus` slot (and the pinned `opus` alias) move to Opus 5.5. The retired `devstral` slot is
  removed from `mistral`.

## 0.0.22

0.0.21 was tagged but never published either: its release job's `publish` job failed in the
`bun test` step on `ubuntu-latest`, so nothing reached npm. Four causes, one sentence each:
`canonicalizeTrustedSymlinkPath`'s three macOS-alias test cases assumed the `/private/tmp`↔`/tmp`
and `/private/var`↔`/var` real-symlink pairs that only exist on macOS, and the same root cause broke
an evaluator deny-rule control that resolves through the same alias; the packaging test's raw-text
`.ts`-specifier scan flagged the provider catalog's own bundled `generated/*.json` diagnostic strings
(shaped like `from "./x.ts"` but pure data) as if they were unresolved module specifiers; and
`winter-provider-catalog` turned out to be a genuine, previously undetected carrier of the
`xai-org/grok-build` Apache-2.0 derivation (`generated/catalog.json` cites the same pinned commit the
root `NOTICE` already attributes, for a set of xAI model-catalogue rows) but shipped a differently-
purposed `NOTICE` of its own instead of the root one. 0.0.22 is 0.0.21 plus those four fixes.

## 0.0.21

WS-21: permission and sandbox parity ported from the pinned claude 2.1.250 dump, the shared
`~/.winter/sdk` store home, plugins in claude's own on-disk format, and several MCP/tool-call
correctness fixes. Includes the 2026-09-19 provider-catalog refresh.

### BREAKING

- **Permission and sandbox parity ported from the pinned claude 2.1.250 build**: the file-rule
  grammar now matches claude's gitignore-style matcher; claude's default write-protected entries
  (shell/git/mcp config files, editor/agent dot-dirs, `.git/hooks` and `.git/config`) are added to
  every write-deny set with no opt-out, anchored at cwd — `allowGitConfig` (wired from settings)
  narrows that floor to `.git/config` alone; a trailing-whitespace or otherwise suspicious path now
  fails the same safety check claude runs before a protected-file write; a symlinked candidate is
  checked through claude's full readlink chain (closing a dangling-symlink bypass of that check) and
  against claude's six real-directory/trusted-alias pairs (`/private/tmp`↔`/tmp`, `/private/var`↔
  `/var`, `/private/etc`↔`/etc`, `/usr/bin`↔`/bin`, `/usr/lib`↔`/lib`, `/usr/sbin`↔`/sbin`) for the
  allow-rule retry. The SDK's own home write-floor now covers both `winterHome` and `storeHome`, and
  the ancestor-rename-bypass fence (renaming a protected directory's ancestor to write through it) is
  anchored on the same paths.
- **`.winter/skills`, `.winter/rules` and `.winter/output-styles` are write-protected by default**
  (claude's default-protection block, ported verbatim), alongside the existing control-plane and
  agent-definition floors.
- **A tool call naming a tool the model was not offered is refused, never executed** (claude parity);
  Winter's own pinned refusal channels are kept.
- **The `deepseek/deepseek-reasoner` and `deepseek-anthropic/deepseek-reasoner` catalog rows are
  gone** (2026-09-19 refresh) and are not renamed to anything: a stored tag now resolves to a typed
  `unknown-model` refusal instead of a silently-stale row. `deepseek-v4-flash`'s deepseek-owned key
  also moved to `deepseek/deepseek-flash`.

### Other changes

- **Default home is now `~/.winter/sdk`**, with `WINTER_STORE_HOME` overriding it independently of
  `WINTER_HOME`; every durable path, floor and sandbox rule (checkpoints, provider state, plugin
  cache) is anchored on the store home rather than the per-run folder.
- **Plugins follow claude's own on-disk format**: `hooks/hooks.json` (wrapped, additive with manifest
  hooks), directory marketplaces, and `resolvesWithinPluginRoot` closes a symlink escape a plugin's
  own component path could previously take outside its root.
- **MCP**: the tool list is rebuilt per request rather than once at startup; the first turn waits up
  to claude's 2 s deadline (or `MCP_TIMEOUT`) for a pending server before building `system/init`; a
  subagent's own MCP server scope recurses to every descendant, and ToolSearch's pool honours it.
- **Parallel tool-call batches are rebuilt claude-style**: every call in the batch is paired with its
  result and merged before replay, fixing store/resume and the lossy-switch warning count for a
  claude-shaped parallel batch.
- **chat-completions providers**: consecutive assistant messages are folded into one outgoing message
  instead of being sent as separate turns.

## 0.0.20

0.0.19 was tagged but never published either: its release job stopped at the differential gate,
whose goldens held `result` token counts that the fixture providers compute from this machine's
temp-dir paths (Linux runner vs a macOS developer). The gate now masks those counts, keeping the keys.
0.0.20 is 0.0.19 plus that gate fix; every change under 0.0.18 ships first in 0.0.20.

## 0.0.19

0.0.18 was tagged but never published: its release job stopped on a test that needs the macOS
sandbox, which the Linux release runner does not have. 0.0.19 is 0.0.18 plus that test's darwin gate;
every change below under 0.0.18 ships first in 0.0.19.

## 0.0.18

Parity fixes from the Winter dist-session investigation. `dangerouslyDisableSandbox` now follows the
pinned `claude` 0.3.250 Bash rule instead of always prompting, behind claude's own write-target
checks; every result carries claude's per-turn `usage`; a model's own reasoning is replayed natively
instead of being quoted back to it; and model descriptors are always looked up under the request's
own provider.

### BREAKING

- **`dangerouslyDisableSandbox` is no longer mandatory interaction** (RULING P3-J is superseded by
  the pinned claude 0.3.250 Bash `checkPermissions`): deny/ask rules, hooks and the path floors
  decide as for any Bash call; a matching allow rule runs the escape; `bypassPermissions` runs it;
  `dontAsk` denies it; an escape nothing sanctioned is asked with "Run outside of the sandbox"
  through the PermissionRequest hook and the host's `canUseTool` in every other mode — auto and plan
  included, never the classifier. Under auto, the broad-allow suspension still applies, so a bare
  `Bash(*)` asks where claude would allow. A PreToolUse hook's own ask reason is no longer
  overwritten. An escape that is also a protected write or a critical removal goes to the host,
  never the classifier.
- **Shell write targets are checked the way claude's `checkPathConstraints` checks them**, before
  any allow rule or mode allow (after the sandbox auto-allow): a target with `$`, `%`, a backtick or
  a leading `=`, a `~user` form or a glob, a process substitution, an unparseable command, and
  `cp`/`mv` with any flag are asked (claude's reasons; not bypass-immune). `~`/`~/` targets are the
  home directory for the protected floor, deny rules and the working-directory check alike. New
  write forms: `>|`, `>&file`, `&>>`, `<>`, fd-prefixed; backslash-newline is joined; `tee` operands
  and `cp`/`mv --target-directory`/`-t` are write targets. Protected targets in these forms are
  asked under bypass.
- **Every command a string runs is checked** — subshells, brace groups, `$(…)`, backticks,
  `<(…)`/`>(…)`, if/for bodies, function bodies, unquoted here-documents — by the critical-removal
  breaker, the write floor, read-only recognition and Bash rule matching (an allow rule must cover
  the substituted command; a deny rule sees it). `$(cat <<'EOF' … EOF)` adds no command.
- **Every path and command name read from a shell word is read after bash's quote removal**
  (single/double quotes, backslashes, ANSI-C `$'…'` decoded, `$"…"`): `'.git'/config`,
  `.g"i"t/config` and `.\git/…` are `.git`; `'rm'`/`r\m` is `rm` for the critical-removal breaker
  and for deny/ask rules; quoted flags count for read-only recognition. `$'…'`/`$"…"` targets still
  ask as an expansion. A quoted `"~/x"` is no longer the home directory (bash does not expand it).
- **A shell write to a protected path is asked even under `bypassPermissions`** (it was allowed).
  The resolved winter home is protected wholesale for all tools (the memory, workflow-script and
  outputs carve-outs stay writable); the three control-plane filenames are protected for shell
  writes at any depth; protected paths match case-insensitively, and `.gitconfig`, `.gitmodules`
  and `.ripgreprc` are protected. A rule-allowed shell write outside the working directories, or in
  a command that changes directory first, asks. A host's Edit/Write/Read deny rule denies a shell
  write target, and a deny/ask Bash rule binds an unparseable command through its naively split
  pieces.
- **Read-only recognition refuses** `find -exec/-execdir/-ok/-okdir/-fprint*/-fls`, `rg --pre`,
  `git diff/log --output`, and a command whose substituted command is not itself read-only.
- **`sandbox.allowUnsandboxedCommands: false` ignores the override**: the command runs sandboxed
  and the result records the request; the Bash text says the parameter is disabled by policy.
- **Every `result` carries `usage`** — claude's full shape (`WireResultUsage`) with THIS turn's
  main-loop token counts; never diff it across results. `modelUsage` (session-cumulative) includes
  unpriced generations at `costUSD: 0` with no `costBasis`; `total_cost_usd` still appears only once
  something was priced, so an unpriced session's results carry `modelUsage` without it.
- **New runtime→host frame `control_cancel_request {requestId}`** (`ControlCancelRequestFrame`),
  sent when a turn is interrupted while a permission prompt is open; `query()` aborts that
  `canUseTool`'s `signal` and sends no response. `ControlRequestHandler` takes an optional
  `{ signal }`.
- **Descriptor lookups take a REQUIRED `providerId`** (`descriptorLookupForAdapter`'s lookup and
  the OpenAI-family and Bedrock `DescriptorLookup` types). A one-argument implementation still
  type-checks; a one-argument call does not.
- **The Skill tool's result begins `Base directory for this skill: <dir>`** and a blank line
  (claude's header), `<dir>` being the directory the SKILL.md was loaded from.
- **`recognizeEditOperation`**: an unparseable command naming a write target returns kind "other".
- **A memory key's git root must own the cwd**: a forged `.git` file no longer borrows another
  project's; a submodule's key is its own checkout (was `<outer>/.git/modules`).

### Fixed

- A model's own previous turn is replayed natively — in-dialect thinking blocks with the signature
  the endpoint sent, and native state — and never quoted back as `<recovered_reasoning>` text, even
  when the catalog gives its row no continuation domain (587 rows). On the wire the 6
  Anthropic-dialect reasoning rows (deepseek-anthropic 3, kimi-coding 3) now send their own thinking
  back; no row gains a `reasoning_content` replay; every row stops receiving a tag about its own
  reasoning. A different model is still labelled prior-model data.
- A bare wire model id is validated against the request's own provider's catalog row, not whichever
  provider sorts first (139 rows on `winter.openai-chat-completions`; e.g. `deepseek-v4-flash` was
  refused against `alibaba-cn`'s row). The `# Environment` model line is named the same way.
- The Bash tool tells a sandboxed session what claude's does: no network
  (`Network: {"allowedHosts":[]}`), when to request `dangerouslyDisableSandbox`, and `$TMPDIR`.
- `autoAllowBashIfSandboxed` no longer clears an allowed `excludedCommands` entry (it runs
  unsandboxed).
- An interrupt cancels an open permission prompt at its source; a policy-change retry of an
  abandoned evaluation stays bound to its own turn; a cancelled request's handler entry is released
  at once.
- A later generation no longer rewrites an earlier result's `modelUsage` rows for an in-process host.
- `Options.outputsDir` inside the winter home is writable for the Bash sandbox and outside the
  protected floor's winter-home part (the floors below it still hold).

### Docs

- `AdvisorConfig.model`: a provider-qualified tag is the advisor's provider identity; with
  `authRef` the advisor runs on another provider than the session's. No new field.

## 0.0.17

Two new built-in tools, `WebFetch` and `WebSearch`, copied from the pinned `claude` 0.3.250 — its
descriptions, its input schemas, its inner-call prompts, its output assembly and its refusal texts,
measured byte-for-byte against the binary where a loopback can drive it. Both are **on by default**.
Session cost now covers the whole agent tree, and an interrupt really stops a running foreground Bash.

### BREAKING

- **`modelUsage` rows are keyed by the qualified `provider/model` catalog key**, not by the raw model
  string the host passed. A host that matched its own `options.model` against a row key now misses on
  every session: match on `system/init`'s `winter_provider.modelKey` (it always equals the row key),
  fall back to the row whose key ends with `/${init.model}`, and never sum the rows.
- **The root session's `total_cost_usd` and `modelUsage` now cover the whole agent tree** — every
  subagent at every depth, plus the web tools' own inner model passes. Each level folds once and
  reports upward once, so a host must NOT add `task_notification.usage` on top. `error_max_budget_usd`
  therefore fires earlier, descendants stop on the root's ceiling too (and now say so in their own
  failure text), and a parent on an unpriced (subscription) row can carry cost fields for the first
  time. Exa key-tier spend is **not** in `total_cost_usd`: the search backend is billed outside the
  model ledger and the runtime has no price for it.
- **An interrupt now kills a running foreground Bash command** rather than abandoning it. The
  executor wrapper forwards its abort signal, so the process dies; expect a
  `task_notification{status:"stopped"}` **after** the interrupted `result` (the previous shape
  delivered a late "completed" notification instead, so hosts already tolerate a trailing frame).
- **`WebFetch` and `WebSearch` are in every default `init.tools`.** `WebSearch` reaches its backend
  (Exa) anonymously with no credential; opt out with `disallowedTools` or `web.search.enabled: false`
  (any defined value other than boolean `true` reads as off).
- **`Options.allowedTools`/`disallowedTools` containing `WebSearch(<anything but *>)` throws at
  startup**: the tool has no specifier grammar, so a scoped rule could only ever be a silent no-op.
  A settings file drops such a rule and warns instead of failing the session.
- **`WebFetch(domain:…)` rules now match real calls.** The grammar was live before the tool was, so a
  rule that had been inert starts taking effect. An allow rule naming an EXACT host is standing
  consent for that host **wherever it resolves**: the DNS-rebinding / private-address check is off for
  that fetch, deliberately, because the user named the address. A glob (`domain:*`, `domain:*.corp`)
  never qualifies.

### Added

- `WebFetch`: fetches from this machine (http upgraded to https, its own redirect walk, 10 MiB body
  cap, 60 s per hop), converts HTML to markdown, and answers the caller's `prompt` over it with a
  small fast model; a 15-minute per-session cache, claude's 92 preapproved documentation hosts (auto
  allow after deny and ask rules, permissive guidelines, verbatim markdown passthrough), and claude's
  REDIRECT DETECTED / non-2xx / `Invalid URL` texts. Never relays a server-supplied status phrase.
- `WebSearch`: one inner pass on the session's model over a search backend, assembled into claude's
  own `tool_result` string (titles and urls only — no snippet, no page age, no encrypted content), a
  200-call-per-session budget shared with every descendant, and per-call bounds.
- `Options.web` (`RuntimeConfig.web`): `search.enabled` / `search.authRef` / `search.maxSearchesPerCall`
  / `search.anonymousMaxSearchesPerCall`, `fetch.digestModel` / `fetch.authRef` /
  `fetch.privateAddressPolicy`, and one `blockedDomains` floor both tools honour (suffix match on a
  label boundary). `resolveWebToolsConfig` + `WEB_TOOLS_DEFAULTS` are exported for a host that needs
  to read the resolved shape. **An unattended host should set `fetch.privateAddressPolicy: "deny"`**:
  the default `"ask"` raises a real permission prompt for a private or loopback target, and a session
  that cannot prompt refuses.
- `Options.autoMemory` (`RuntimeConfig.autoMemory`): `enabled` and `directory` for the auto-memory
  section, for a host that turns settings files off. A relocated directory under the home's
  `projects/` tree stays write-denied.
- Subagents inherit `web` and `autoMemory`.
- On Anthropic's own API (an API key **or** a Console profile), `claude-opus-4-8` and `claude-opus-5`
  are advertised the lean Agent-listing and web-tool texts, and both web tools carry claude's own
  schema bytes (`$schema`, `additionalProperties: false`, `format: "uri"`); every other provider gets
  the portable schema and the full texts.

### Fixed

- A `console/*` (Anthropic Console) session was treated as third-party: it got the full tool texts,
  the portable schemas, no Explore model cap and no `apiProvider` in its usage rows.
- Two fail-open edges in the `blockedDomains` floor: a search hit whose URL named no host passed the
  local filter, and a cache hit re-checked only the input host, not the URL actually fetched.
- The web tools' per-session state (search budget, fetch cache, saved-binary budget, search client) is
  released when the root run ends, so an in-process `query()` host no longer accumulates it and a
  resumed session starts with a fresh budget and a cold cache.
- A wrong-typed `allowed_domains`/`blocked_domains` searched **unfiltered**; it is refused now, as is
  a list past 1,000 entries. A megabyte-long query can no longer defeat the 100,000-character result
  cap.

### New environment variables

`WINTER_MAX_WEB_SEARCHES_PER_SESSION` (default `200`) — the per-session `WebSearch` call budget, the
analogue of `CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION`.

### Known differences from claude

- This runtime has **no schema-validation step in front of its executors**, so an input claude's
  schema refuses (a 1-character or empty `query`, an unparseable `url`) reaches the tool and is
  refused by its own text (`Error: Missing query`, `Error: Invalid URL "…". …`) rather than by an
  `InputValidationError`. A query is never trimmed on either side: a whitespace-only one that clears
  the 2-character minimum is accepted and searched raw, as in claude.
- An empty digest answer returns `No response from model`, where claude returns the empty string and
  lets its main loop render a placeholder.
- `WebSearch` is backed by Exa rather than Anthropic's server-side search: hit titles and urls are
  identical in shape, and the anonymous-vs-keyed per-call bounds have no claude analogue. A search
  backend failure adds one actionable sentence (e.g. "add an Exa API key") claude never needs.
- `WebFetch`'s domain floor is the host's own `blockedDomains`; Winter never calls Anthropic's
  `domain_info` preflight.
- The private-address policy is Winter's own; claude has no equivalent. Under the default `"ask"` a
  lexically private or loopback `WebFetch` target prompts even in `bypassPermissions`, under a broad
  allow rule, and after a PreToolUse hook's pre-approval; only an allow rule naming that exact host, or
  `privateAddressPolicy: "allow"`, is consent.
- A `WebFetch` url the executor is certain to refuse as written (a single-label host such as
  `localhost`, an IPv6 literal) is never prompted for: a hook's `ask`/`defer` and a user's ask rule are
  skipped for it, deny rules and a hook's deny still apply, and the call answers `Invalid URL` without
  touching the network.
- The 1,000-entry bound on `allowed_domains` / `blocked_domains` is Winter's own.
- `modelUsage.webSearchRequests` is always `0`: Winter's searches are the tool's own, and the count is
  not available where a generation is priced.

## 0.0.16

Request/response parity with the pinned `claude` 0.3.250 for everything that is on by default in a headless
session: the request layout, the agent listing, background completions reaching the model, byte-exact forks,
and per-agent-type permission rules.

### BREAKING

- **Subagents now run in the background by default.** `Agent` without `run_in_background` launches
  asynchronously and returns a task id; the child's completion reaches the model later as a
  `<task-notification>` document — folded into the next tool round, or as its own turn. Pass
  `run_in_background: false` for the previous behaviour, `Options.backgroundByDefault: false` (or
  `WINTER_BACKGROUND_BY_DEFAULT=0`) to keep the foreground default for a whole session, or
  `WINTER_DISABLE_BACKGROUND_TASKS=1` to disable background tasks entirely (this also withholds
  `run_in_background` from the advertised schema).
- **A session can start a turn nobody asked for.** When a background task completes while the session is
  idle, the runtime opens an *unsolicited turn*: a second `system/init`, the assistant stream, and its own
  `result`. There is **no `user` frame** — that second `init` is the only signal a turn started. Hosts that
  count turns, arm idle timers, or treat `init` as session identity must be updated before upgrading.
- **The Anthropic-dialect adapter sends `system` as an array of cache-marked text blocks** (plus a
  prompt-cache breakpoint on the last message block) for providers that declare prompt caching. A request
  without the 0.0.16 layout, or a provider that does not declare caching, keeps the plain string `system`.
- **Instruction files are read once per session** (and again after compaction), as in the pinned runtime,
  instead of on every turn.

### Added

- Request layout parity: the system prompt as cache-scoped blocks with the git status appended last; the
  per-session context (instruction files, memory index, current date) as one `isMeta` user message at index 0
  of every request, byte-stable across turns.
- Persisted `attachment` transcript entries, replayed on resume: the agent-type listing (announced once,
  deltas on change, re-announced after compaction), the skill listing, a date-change notice, and task
  notifications. The agent and skill listings are no longer part of the system prompt.
- Background completions reach the model: a per-session notification queue, `<task-notification>` documents
  per task kind inside an anti-injection preamble, and, for `-p`-style hosts, the input-closed hold (held
  `result`, wait loop with a ceiling, grace period, sweep).
- `system/session_state_changed`, emitted only under `WINTER_EMIT_SESSION_STATE_EVENTS`.
- Byte-exact forks: a fork replays the parent's system blocks, tool specs and context verbatim; its history is
  the parent's minus unanswered `tool_use`, plus a clone carrying only its own `tool_use`, a placeholder
  `tool_result` and the fork directive. `permissionMode: "bubble"`, forced background, `maxTurns: 200`, and a
  worktree note when isolated.
- `Agent(<type>)` permission rules (deny is enforced at the spawn with the pinned refusal wording),
  `Options.allowedAgentTypes` — also derived from a definition's `Agent(a, b)` tool entries — agent-listing
  filters, the Explore first-party model cap (`WINTER_DISABLE_EXPLORE_INHERIT_CAP` opts out), and
  `RuntimeAgentDefinition.whenToUseLean`.
- `Settings.includeGitInstructions` (default `true`) and `WINTER_DISABLE_GIT_INSTRUCTIONS`.

### Fixed

- The OpenAI Chat Completions adapter dropped any text that followed tool results in one user turn; it now
  becomes a follow-on `user` message.
- An interrupt no longer disables the input-closed wait for the rest of the session.
- A fork's own listing/skill/date attachments could fold into the inherited placeholder tool result and
  corrupt it.
- `/compact` could leave a turn claim held, which would stall a closed-input wind-down indefinitely; an
  interrupt arriving during that wind-down was a silent no-op.

### New environment variables

`WINTER_BACKGROUND_BY_DEFAULT`, `WINTER_PRINT_BG_WAIT_CEILING_MS` (default 600000; `0` waits indefinitely),
`WINTER_EMIT_SESSION_STATE_EVENTS`, `WINTER_DISABLE_GIT_INSTRUCTIONS`, `WINTER_DISABLE_EXPLORE_INHERIT_CAP`.
`WINTER_DISABLE_BACKGROUND_TASKS` also restores the foreground spawn default. All of them, and the new
options and settings, are documented in `packages/sdk/README.md`.

## 0.0.15

- `runtime`: background-task frames now match the pinned Claude Agent SDK runtime for Bash, Agent, Monitor,
  Workflow and TaskStop. `task_updated` is emitted on every task state change (before the terminal
  `task_notification`); foreground agents and foreground Bash commands that run longer than 2 s emit
  `task_started` (`is_backgrounded: false`) and `task_notification`; agents emit `task_progress` after each
  tool call, with the tool's activity text (e.g. `Running …`, `Reading …`) and token/tool-use counts;
  `task_type` is now `local_bash` / `local_agent` / `monitor_ws` / `local_workflow`; notification summaries
  use the same wording (e.g. `Background command "…" failed with exit code 3`); foreground tasks are never
  listed in `background_tasks_changed`; `task_started` and `task_notification` always carry `tool_use_id`.
- `runtime`: built-in subagent types `general-purpose`, `Explore`, `Plan` and `claude`; `web-fetch` and
  `fork` are opt-in (`WINTER_WEB_FETCH_AGENT`, `WINTER_FORK_SUBAGENT` / `Options.forkSubagent`). Kill
  switches: `WINTER_AGENT_SDK_DISABLE_BUILTIN_AGENTS`, `WINTER_DISABLE_EXPLORE_PLAN_AGENTS`,
  `WINTER_DISABLE_AGENT_VIEW`. **The fork subagent is experimental in this release: keep it off.**
- `runtime`: the available agent types are listed to the model, and exposed as `system/init.agents` and the
  new `Query.supportedAgents()`. **Custom implementations of `Query` must add `supportedAgents`.**
- `runtime`: `subagent_type` handling — omitting it selects `general-purpose`; names match case- and
  separator-insensitively; an unknown or ambiguous name returns an error listing the available agents;
  `isolation: "remote"` falls back to a worktree (inside a git repository) or a local run instead of failing;
  worktree, nesting-depth and concurrency errors tell the model what to do next.
- `runtime`: subagent tool pools follow the Claude runtime — plan-mode, question, scheduling, notification and
  workflow tools are removed from subagents, `Agent` is only available below the nesting limit, and
  background subagents are limited to an allowlist (MCP tools always pass). `tools: ["*"]` in an agent
  definition now means all tools.
- **BREAKING** `runtime`: filesystem and plugin agent files now require `name:` and `description:`
  frontmatter (the agent's name no longer comes from the file name). Files without them are skipped with one
  stderr line each. Migration: add both fields.
- `runtime`: tool errors carry `is_error: true` on the wire (Anthropic and Bedrock map it natively; other
  providers keep the error text), and a failed tool result fires `PostToolUseFailure` instead of
  `PostToolUse`.
- `runtime`: background Bash and Monitor commands survive a turn interrupt; they stop when they exit, when
  TaskStop stops them, or when the session (for a subagent: that subagent) ends — including on SIGTERM/SIGINT.
  Hosts that retire idle runtime processes will stop their background commands at that point.
- **BEHAVIOUR CHANGE** `provider-runtime`: `usage.inputTokens` is the non-cached prompt for every provider
  family (OpenAI Responses/Chat, DeepSeek and Google were normalised), with cache reads/writes reported
  separately. Token and cost totals for those families no longer double-count cached tokens.
- `runtime`: context accounting includes cache tokens, so sessions using prompt caching compact at their real
  context size.

## 0.0.14

- `provider-runtime`: a ChatGPT Codex `usage_limit_reached` (and `usage_limit_exceeded`) HTTP 429 is now
  TERMINAL -- a billing-class exhaustion like `insufficient_quota`, not a transient rate limit. It used to be
  retried ten times with backoff (~90 s of silence before the error surfaced). The typed error now reads
  `HTTP 429 -- usage limit reached (plan: plus) -- resets in N min`, and `resets_in_seconds` from the body
  feeds `retryAfterMs` when no `Retry-After` header is present (the header still wins). Measured on the live
  backend 2026-09-16.

## 0.0.13

- `provider-catalog`: added the `console` provider (WS-20 Task L1.1) -- the Anthropic Console
  login arm as its own provider row, `authKinds: ["console-profile"]`, mirroring `anthropic`'s
  adapter, endpoints, risk class and pricing basis. `console-profile` is a new `authKinds` schema
  enum member.
- `provider-catalog`: every `anthropic/<id>` Claude row now has a structural `console/<id>` twin
  (WS-20 Task L1.2), so a model served on the Console profile is a distinct catalog tag from its
  API-key twin. `claude` family `vendorProviders` gains `console` (informational only).
- `provider-catalog`: the seven `gpt-5.6` rows (`openai/gpt-5.6`, `-sol`, `-terra`, `-luna` and
  their `codex-oauth/*` siblings) now carry the five-tier effort vocabulary
  `["low","medium","high","xhigh","max"]` with `medium` as default (WS-20 Task L1.3). The
  `codex-oauth` rows were already measured live 2026-07-30; the `openai/*` rows were promoted to
  `declared` from a live WS-20 probe against `api.openai.com /v1/responses` on 2026-09-16, which
  accepted every tier on every model.

## 0.0.12

- Fixed `winter-agent-runtime`: `resume.ts`'s `toDialectEntries` discarded `message.model` from every
  loaded transcript entry -- the ONLY provenance an official-leg-written (real `claude` binary)
  assistant turn carries, since it has no Winter-written sidecar record at all. The renderer's own
  fallback for exactly this case (W18-17/G1) was built and tested against a hand-constructed message,
  but the reader that was supposed to attach `message.model` off a real transcript never did, so an
  official-leg Claude turn's `thinking` never carried to a different-family destination after a
  same-session model switch. `DialectEntry.message` now carries an optional `model`;
  `rebuildProviderMessages` spreads it, structurally, onto the rebuilt assistant message.
  `ProviderMessage` stays closed (no new field of its own). New end-to-end reader-to-renderer test
  (`resume-renderer.test.ts`) proves the whole path, through the real catalog, using
  `openai/gpt-5.6-sol` (the model from the reported symptom).
- Fixed `provider-runtime`'s history renderer: a message whose origin could not be resolved at all
  used to pass through completely untouched -- safe for the histories that branch was built for
  (none of which ever carried opaque provider state), but not a safe general default. It now fails
  CLOSED: opaque provider state (`nativeState`, in-dialect `thinking`/`redacted_thinking` blocks) is
  always stripped before reaching an adapter, exactly like a genuine cross-domain message. Visible
  thinking text is dropped rather than carried unlabeled or under a fabricated `provider`/`model`
  attribution; a handoff note on a non-assistant message is still preserved; object identity is kept
  for every message that had nothing opaque to strip, so no pre-existing behavior changes. New test
  proves an unresolved-origin message carrying a real-shaped `thinking` + signature +
  `redacted_thinking` renders, for an Anthropic-dialect destination, into a wire body (via
  `toWireMessages`, the one adapter that would otherwise pass such blocks through verbatim)
  containing neither.
- Review micro-round on the fail-closed fix above:
  - The fail-closed branch now sets `report.truncated = true` whenever it actually destroys real
    reasoning content (a `thinking` block's own text, a `redacted_thinking` block, or `nativeState`)
    -- previously it dropped the material but never flipped the ONE flag the engine's switch point
    reads to escalate a transfer to warned-lossy (§9.6). Left `false` for the identity case and for a
    stale-decoration-only removal. `RenderReport`'s own `truncated` doc updated to name this source.
  - `winter-agent-runtime`'s much simpler `createIdentityHistoryRenderer` (`bridge.ts`) had the exact
    same hole its own header used to name and accept: a no-origin message's `thinking`/
    `redacted_thinking` blocks rode through untouched. It now delegates to `provider-runtime`'s own
    `stripOpaque` (newly exported for this) rather than reimplementing the two-carrier rule, layered
    on top of its existing nativeState domain check rather than replacing it. Object identity
    preserved when nothing changes; all pre-existing tests on this function pass unmodified.
  - Added a test pinning the origin-resolution precedence (`message.origin` > sidecar chain origin >
    structural `message.model`) with all three sources present and naming different, contradicting
    catalog rows.
- No fixture family for "Winter resumes/renders an official-transcript" exists in `winter-conformance`
  today (the existing `resume-conformance.test.ts` family runs the opposite direction: a
  Winter-written transcript resumed by the real pinned binary) -- noted for a future, separately
  scoped addition rather than added here.

## 0.0.11

- Fixed `provider-catalog`: every `zai/*` GLM row (4.7, 4.7-flash, 5, 5-turbo, 5.1, 5.2, 5.3) shipped
  with `reasoning: null`, so the continuity layer treated GLM as a hidden-reasoning source and
  classified a GLM -> GPT switch `warned-lossy`/`prompt: true` -- violating R-10b-8 (open models
  that expose raw reasoning, like DeepSeek, move without a prompt). Added official-doc evidence
  (`supported`/`readableState: full-exposed`, `continuation: plaintext`, `replayScope: all-turns`,
  `toolLoopRequirement: silent-degradation`) sourced from docs.z.ai's Deep Thinking, Preserved
  Thinking and Interleaved Thinking documentation, for the OpenAI-dialect rows only --
  `zai-anthropic/*` is left untouched (no official Z.ai documentation of an Anthropic-dialect
  thinking contract exists). This also fixes same-domain carriage: the OpenAI chat-completions
  adapter's `captureExposedReasoning` flag is gated on catalog `readableState`, so GLM's own
  tool-loop reasoning replay was being silently dropped.
- Added `provider-runtime` tests resolving `reviewModelSwitch`/`classifySwitch` through a REAL
  catalog registry (mirroring `winter-runtime-sdk`'s `defaultEndpointResolver` construction) rather
  than hand-built fixtures, covering GLM's reasoning classification and cross-family carriage
  (`<recovered_reasoning kind="exposed">` for a GPT destination via the live renderer, and via
  `toClaudeReady`'s step (e) for a Claude destination). Documents a finding for follow-up: `zai`,
  `deepseek` and `openai` all share catalog `provider.family: "openai"` (a wire-dialect grouping,
  not a vendor one), so `reviewModelSwitch`'s own same-family skip fires for any pair among them
  before the loss matrix ever runs -- independent of reasoning evidence, and not addressed by this
  release.

## 0.0.10

Cross-family same-session parity (Phase 10b, S1-S9): `message.id` on every assistant entry;
Claude-native compaction (`compact_boundary`/`compactMetadata.preservedMessages`) written and read
on both legs; the `recovered_reasoning` tag with a `kind` attribute (summary vs. exposed) replacing
the old `recovered_reasoning_summary` name; `toClaudeReady`'s pure transform; `switchFactsFor`/
`reviewModelSwitch`; `releaseSessionLease`.

## 0.0.9

Console bearer moved off the `anthropic:default` account.

## 0.0.8

Console-broker `ant`-only rework.

## 0.0.7

Console bearer beta header, `expires_at` normalisation.

## 0.0.6

Host-brokered Anthropic Console login (`console-broker`), bearer `expiresAt`, live-gate driver
fixes.

## 0.0.2 - 0.0.5

Early workspace scaffolding and versioning; no changelog detail recorded prior to 0.0.6.
