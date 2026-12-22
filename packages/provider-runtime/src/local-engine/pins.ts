// The local model engine's pins: which engine, which model, and how the two are run. ONE place.
//
// THE ENGINE is llama.cpp's own `llama-server` (MIT), the maker's prebuilt build of its stable release v1.2.0 (tag
// b13368, https://github.com/ggml-org/llama.cpp/releases/tag/v1.2.0 names it in `nightly-tag.txt`). A build per
// target, each an archive holding the server and its backend libraries: Metal on a Mac; Vulkan AND every processor
// variant on Windows and Linux, loaded at run time, so one build uses the graphics chip where there is one and the
// processor where there is none.
//
// THE MODEL is a pin too (`LOCAL_MODEL`): changing which model is bundled is changing that one name. Every candidate
// carries its files by address (a repository COMMIT, never a branch) and SHA-256, its licence, how it is sampled and
// how much memory it asks for.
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

export interface LocalModelPin {
  /** The catalog's model id under the `local` provider (`local/<id>`). */
  id: string;
  displayName: string;
  /** The maker's repository and the commit every address below is of. */
  repository: string;
  revision: string;
  license: { name: string; url: string; file: PinnedFile };
  /** The language weights and, for a model that reads pictures, the vision file. */
  weights: PinnedFile;
  vision?: PinnedFile;
  /** The context it is RUN with: the catalog row says the same number, so compaction and overflow agree with the engine. */
  contextTokens: number;
  sampling: LocalSampling;
  /** The least memory a computer has, in all, for this model to be started on it. */
  minTotalMemoryBytes: number;
  /** The least that is free where the system says so (Linux, Windows): what the model takes when loaded. */
  minFreeMemoryBytes: number;
}

const GIB = 1024 * 1024 * 1024;
const hf = (repository: string, revision: string, name: string, bytes: number, sha256: string): PinnedFile => ({ name, url: `https://huggingface.co/${repository}/resolve/${revision}/${name}`, bytes, sha256 });

const LFM3_VL = { repository: "LiquidAI/LFM3-VL-2B-GGUF", revision: "1add221a5ea6c047fcf1eaaf2d247939d7cf8849" } as const;
const LFM3_TEXT = { repository: "LiquidAI/LFM3-1.7B-GGUF", revision: "cd0c74c575b5c416f3011b5b4c298077f26ca8c2" } as const;
/** Qwen publishes no GGUF of its own. The 4B is the engine's maker's conversion (ggml-org); the 2B has none there, so it is
 *  converted from Qwen's own weights by `scripts/local-model/convert.sh` and has no address yet: it can be measured, and
 *  bundled only once its file is published somewhere. */
const QWEN_4B = { repository: "ggml-org/Qwen3.5-4B-GGUF", revision: "8d43d974efc48399cb58957ad49c8b26bf5a109c" } as const;
const QWEN_LICENSE = {
  name: "Apache License 2.0",
  url: "https://huggingface.co/Qwen/Qwen3.5-4B/blob/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/LICENSE",
  file: hf("Qwen/Qwen3.5-4B", "851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a", "LICENSE", 11_544, "bbedc3fda3305820b977265f01b8619d87570a6739de3a5582c3464840f1e57a"),
};
// The card's "Instruct (or non-thinking) mode for general tasks".
const QWEN_SAMPLING: LocalSampling = { temperature: 0.7, topK: 20, topP: 0.8, minP: 0, repeatPenalty: 1, presencePenalty: 1.5 };
const LFM_SAMPLING: LocalSampling = { temperature: 0.1, topK: 50, topP: 1, minP: 0, repeatPenalty: 1.1 };

/** The models the engine is pinned for, by catalog id. */
export const LOCAL_MODELS = {
  "lfm3-vl-2b": {
    id: "lfm3-vl-2b",
    displayName: "LFM3-VL 2B",
    ...LFM3_VL,
    license: { name: "LFM Open License v1.0", url: `https://huggingface.co/${LFM3_VL.repository}/blob/${LFM3_VL.revision}/LICENSE`, file: hf(LFM3_VL.repository, LFM3_VL.revision, "LICENSE", 10_574, "30adf9d6478191fb87f2424f63ba0728598335aaf99cd2848ef17e8e545fe94b") },
    weights: hf(LFM3_VL.repository, LFM3_VL.revision, "LFM3-VL-2B-QAD-Q4_0.gguf", 1_049_615_648, "621c455376cb96a20891697deb9975c6fb47dd5ea98ed3ad1f3b7e8f24f0b1e6"),
    vision: hf(LFM3_VL.repository, LFM3_VL.revision, "mmproj-LFM3-VL-2B-Q8_0.gguf", 203_031_872, "c5c5b58d544a18da919172d2d0368090ea1a4a351b6feb7f8a326a264a5918ab"),
    contextTokens: 16_384,
    sampling: LFM_SAMPLING,
    minTotalMemoryBytes: 6 * GIB,
    minFreeMemoryBytes: 2 * GIB,
  },
  "lfm3-1.7b": {
    id: "lfm3-1.7b",
    displayName: "LFM3 1.7B",
    ...LFM3_TEXT,
    license: { name: "LFM Open License v1.0", url: `https://huggingface.co/${LFM3_TEXT.repository}/blob/${LFM3_TEXT.revision}/LICENSE`, file: hf(LFM3_TEXT.repository, LFM3_TEXT.revision, "LICENSE", 10_574, "4d28ca14dedc0b3d0fcc2b3339f0e79931faa33874f3d24f522183a8fc70068c") },
    weights: hf(LFM3_TEXT.repository, LFM3_TEXT.revision, "LFM3-1.7B-QAD-Q4_0.gguf", 1_049_615_680, "43a7d09a0e9cba91b63eb7052488b9564569bddfd65754d2e426465e572a7452"),
    contextTokens: 16_384,
    sampling: LFM_SAMPLING,
    minTotalMemoryBytes: 6 * GIB,
    minFreeMemoryBytes: 2 * GIB,
  },
  "qwen3.5-4b": {
    id: "qwen3.5-4b",
    displayName: "Qwen3.5 4B",
    ...QWEN_4B,
    license: QWEN_LICENSE,
    weights: hf(QWEN_4B.repository, QWEN_4B.revision, "Qwen3.5-4B-Q4_K_M.gguf", 3_032_091_584, "217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14"),
    vision: hf(QWEN_4B.repository, QWEN_4B.revision, "mmproj-Qwen3.5-4B-Q8_0.gguf", 366_894_560, "5a5ba634d46f9888599963bfc52194eadf099e1efdbee46d71957d911cf62654"),
    contextTokens: 16_384,
    sampling: QWEN_SAMPLING,
    minTotalMemoryBytes: 10 * GIB,
    minFreeMemoryBytes: 5 * GIB,
  },
} as const satisfies Record<string, LocalModelPin>;

export type LocalModelId = keyof typeof LOCAL_MODELS;

/** THE PIN: the model that is bundled. One name; the staging, the engine's flags and the catalog row follow it. */
export const LOCAL_MODEL: LocalModelPin = LOCAL_MODELS["lfm3-vl-2b"];

/** The catalog's provider id for a model the SDK runs itself, and its adapter. */
export const LOCAL_PROVIDER_ID = "local";
export const LOCAL_ENGINE_ADAPTER_ID = "winter.local-engine";
