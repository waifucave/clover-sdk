# The local model

The runtime can run a language model itself, on the computer it runs on: provider `local`, no account, no key, no other app and no network.
A caller names it like any other model (`local/<id>`).

- **The pin.** `packages/provider-runtime/src/local-engine/pins.ts` names the engine (llama.cpp's own `llama-server`, a build per system) and the
  models that were measured, each by address, commit and SHA-256. `LOCAL_MODEL` is the one line that says which model ships.
- **Staging.** A build calls `stageLocalEngine({ dir, target })`. It downloads the pinned files, checks each, and lays out `engine/`, `model/`
  and `local-model.json`, the licence texts with them. Nothing is downloaded while a session runs.
- **Running.** The host says where the folder is (`configureLocalEngine`). The engine starts at the first request, on this computer's loopback with a
  key of its own, and is let go after five idle minutes. Every session shares one; requests wait in line. With too little memory it
  isn't started, and the refusal says so (`minTotalMemoryBytes`, `minFreeMemoryBytes`). It uses the graphics chip where there is one. Should it die
  on it by itself, it is started on the processor from then on.
- **Pictures.** A session's input is text. A host puts a mark in it (`localPictureMark`) and gives the door the picture behind it
  (`openLocalEngineDoor(engine, { picture })`): the model gets the picture itself. Pictures a tool returns reach it as with any provider.
- **A small model's tools.** `Options.toolDescriptions` gives a session's tools shorter words. The schemas and the checks stay the same.
- **Privacy.** The engine is started offline, and logs errors only: nothing a person writes leaves the computer or reaches a log.
- **Measuring.** `scripts/local-model/measure.ts` asks a model the tasks in `tasks.ts` through the same door, adapter and flags. The workflow
  `local-model` does it on GitHub's runners for every candidate.

## A second engine for Apple silicon

`native/local-engine-mlx` is a small server over Apple's MLX that answers the same calls, so `measure.ts --server` can ask it the same tasks.
It is not shipped and nothing chooses it. Tools, pictures, stopping and the context limit work on it; it reads the whole conversation again at
each message, where the first engine keeps what it read. `scripts/local-model/compare-on-a-mac.sh` runs both engines on a real Mac and prints speed, time to the
first word and memory side by side. An installer would carry one engine's weights, never both.
