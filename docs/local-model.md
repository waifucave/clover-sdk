# The local model

The runtime can run a language model itself, on the computer it runs on: provider `local`, no account, no key, no other app and no network.
A caller names it like any other model (`local/<id>`).

- **The model is the host's.** This package pins the engine, llama.cpp's own `llama-server` with a build per system (`packages/provider-runtime/src/local-engine/pins.ts`),
  and names no model. A host brings one that llama.cpp runs, with its own facts (`LocalModelPin`): its files by address and SHA-256, its licence text, its sampling,
  the context to run it with and the memory it asks for. `localModelCatalog(model)` describes it as a session's catalog
  (`Options.modelProviders.catalog`, a file the host writes).
- **Staging.** A build calls `stageLocalEngine({ dir, target, model })`. It downloads the files, checks each, and lays out `engine/`, `model/`
  and `local-model.json`, the licence texts with them. Nothing is downloaded while a session runs.
- **Running.** The host says where the folder is (`configureLocalEngine`). The engine starts at the first request, on this computer's loopback with a
  key of its own, and is let go after five idle minutes. Every session shares one; requests wait in line. With too little memory it
  isn't started, and the refusal says so (`minTotalMemoryBytes`, `minFreeMemoryBytes`). It uses the graphics chip where there is one. Should it die
  on it by itself, it is started on the processor from then on.
- **Pictures.** A session's input is text. A host puts a mark in it (`localPictureMark`) and gives the door the picture behind it
  (`openLocalEngineDoor(engine, { picture })`): the model gets the picture itself. Pictures a tool returns reach it as with any provider.
- **Coming back to a chat.** With the engine goes what it had read, and a chat of 15,000 tokens takes 9 s to read again on an M4 Pro and 29 s on an M1. A host
  that names a folder (`LocalEngineOptions.reading`) and gives each chat its own address (`door.addressOf(chat)`) has it kept (`reading.ts`): written when the engine
  is let go, or when another chat takes its one slot, and brought back at the chat's next message in a fraction of a second. The files are made from what the person wrote:
  this account's alone, at most 12 and 1 GB, about 13 KB a token, removed with `engine.forget(chat)` and `engine.forgetAll()`, and removed unread when another
  engine, model or context wrote them. Without that folder nothing is ever written.
- **A small model's tools.** `Options.toolDescriptions` gives a session's tools shorter words. The schemas and the checks stay the same.
- **Privacy.** The engine is started offline, and logs errors only: nothing a person writes leaves the computer or reaches a log.
- **Trying it.** `scripts/local-model/run.ts` runs the engine for real with a small model of its own, on GitHub's runners (the workflow `local-model`), and measures
  coming back to a long chat with its file and without.

## Why llama.cpp on a Mac too

Apple's MLX was built behind the same calls and measured beside llama.cpp on two Macs, with the same model and prompts. It writes faster and is slower
to answer, above all in a long chat: it kept nothing of what it had read, so it read the whole chat again at each message. It would also have put a Mac
installer over GitHub's 2 GiB a file. So one engine ships everywhere.

| | tokens/s | first token: cold | new prompt | next message | tasks |
|---|---|---|---|---|---|
| M4 Pro, 24 GB, llama.cpp | 170.5 | 1.9 s | 0.27 s | 0.03 s | 32/34 |
| M4 Pro, 24 GB, MLX | 203.9 | 6.3 s | 0.37 s | 0.44 s | 30/34 |
| M1, 8 GB, llama.cpp | 43.1 | 4.0 s | 0.98 s | 0.11 s | 33/34 |
| M1, 8 GB, MLX | 56.7 | 9.4 s | 1.7 s | 1.9 s | 31/34 |

In one growing chat llama.cpp's next message stays under 0.2 s up to 15,000 tokens on the M1, and under 0.1 s up to 31,000 on the M4 Pro. MLX took 10.8 s
at 17,900 tokens on the M4 Pro.
