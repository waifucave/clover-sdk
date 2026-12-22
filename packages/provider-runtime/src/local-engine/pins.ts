// The local model engine's pin, and what a host says of the model it brings.
//
// THE ENGINE is llama.cpp's own `llama-server` (MIT), the maker's prebuilt build of its stable release v1.2.0 (tag
// b13368, https://github.com/ggml-org/llama.cpp/releases/tag/v1.2.0 names it in `nightly-tag.txt`). A build per
// target, each an archive holding the server and its backend libraries: Metal on a Mac; Vulkan AND every processor
// variant on Windows and Linux, loaded at run time, so one build uses the graphics chip where there is one and the
// processor where there is none.
//
// THE MODEL is the host's: this package ships and names none. A host hands over the files of one it chose (`LocalModelPin`), each by address
// and SHA-256, with that model's own facts: its licence, how it is sampled, the context to run it with and the memory it asks for.
//
// Nothing here downloads anything: `files.ts` does, for a build script that asks it to.

/** The systems the engine is pinned for. */
export type LocalEngineTarget = "darwin-arm64" | "windows-x64" | "linux-x64" | "linux-arm64";

export interface PinnedFile {
  /** The file's name as it is staged. */
  name: string;
  url: string;
  sha256: string;
  bytes: number;
}

const ENGINE_TAG = "b13368";
const engineAsset = (name: string, bytes: number, sha256: string): PinnedFile => ({
  name: `llama-${ENGINE_TAG}-bin-${name}`,
  url: `https://github.com/ggml-org/llama.cpp/releases/download/${ENGINE_TAG}/llama-${ENGINE_TAG}-bin-${name}`,
  bytes,
  sha256,
});

export const LOCAL_ENGINE = {
  name: "llama.cpp",
  version: "1.2.0",
  tag: ENGINE_TAG,
  commit: "7b923e60af99239b876f33c192b736623ab573cf",
  license: "MIT",
  /** The server's executable inside the staged engine folder (`.exe` on Windows). */
  executable: "llama-server",
  archives: {
    "darwin-arm64": engineAsset("macos-arm64.tar.gz", 17_629_551, "615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c"),
    "windows-x64": engineAsset("win-vulkan-x64.zip", 30_696_248, "77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07"),
    "linux-x64": engineAsset("ubuntu-vulkan-x64.tar.gz", 29_003_767, "cf3808175fe69d93f2b5283a9585638603cb61a7b4e6bb7e03fc2f8994ebddd5"),
    "linux-arm64": engineAsset("ubuntu-vulkan-arm64.tar.gz", 24_392_530, "fc115b1915440b027e787cbeb323afca71c79f461ac3e264f0df744b0c4f31be"),
  } satisfies Record<LocalEngineTarget, PinnedFile>,
} as const;

/** How a model is sampled: its maker's own recommendation for chat and tool use. */
export interface LocalSampling {
  temperature: number;
  topK: number;
  topP: number;
  minP: number;
  repeatPenalty: number;
  presencePenalty?: number;
}

/** A model a host brings: its files and its own facts. */
export interface LocalModelPin {
  /** The model id under the `local` provider (`local/<id>`). */
  id: string;
  displayName: string;
  /** The maker's repository and the commit every address below is of. */
  repository: string;
  revision: string;
  license: { name: string; url: string; file: PinnedFile };
  /** The language weights and, for a model that reads pictures, the vision file. */
  weights: PinnedFile;
  vision?: PinnedFile;
  /** The context it is RUN with (`--ctx-size`): its catalog row (`localModelCatalog`) says the same number, so compaction and overflow agree with the engine. */
  contextTokens: number;
  sampling: LocalSampling;
  /** The least memory a computer has, in all, for this model to be started on it. */
  minTotalMemoryBytes: number;
  /** The least that is free where the system says so (Linux, Windows): what the model takes when loaded. */
  minFreeMemoryBytes: number;
}

/** The catalog's provider id for a model the SDK runs itself, and its adapter. */
export const LOCAL_PROVIDER_ID = "local";
export const LOCAL_ENGINE_ADAPTER_ID = "winter.local-engine";
