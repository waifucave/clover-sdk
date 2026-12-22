#!/usr/bin/env bash
# Converts Qwen's own weights (which it publishes as safetensors only) into the engine's form, with the pinned engine's own
# converter and quantizer: Q4_K_M for the language model, Q8_0 for the vision file. For GitHub's runners. Prints the SHA-256
# of what it made. usage: convert.sh <work folder> <out folder>
set -euo pipefail
work="$1"; out="$2"
tag=b13368
commit=7b923e60af99239b876f33c192b736623ab573cf
repo=Qwen/Qwen3.5-2B
revision=15852e8c16360a2fea060d615a32b45270f8a8fc
mkdir -p "$work/hf" "$out"
git clone --quiet --depth 1 --branch "$tag" https://github.com/ggml-org/llama.cpp "$work/llama.cpp"
[ "$(git -C "$work/llama.cpp" rev-parse HEAD)" = "$commit" ] || { echo "the tag moved"; exit 1; }
for f in config.json tokenizer.json tokenizer_config.json merges.txt vocab.json chat_template.jinja preprocessor_config.json video_preprocessor_config.json model.safetensors.index.json model.safetensors-00001-of-00001.safetensors; do
  curl -fsSL --retry 3 -o "$work/hf/$f" "https://huggingface.co/$repo/resolve/$revision/$f"
done
echo "aa33250c4fc64891ddfaba3a314fd9542ea371843c387178b425fbcc5ed680b1  $work/hf/model.safetensors-00001-of-00001.safetensors" | sha256sum -c -
python3 -m venv "$work/venv"
"$work/venv/bin/pip" install --quiet --extra-index-url https://download.pytorch.org/whl/cpu -r "$work/llama.cpp/requirements/requirements-convert_hf_to_gguf.txt"
cd "$work/llama.cpp"
"$work/venv/bin/python" convert_hf_to_gguf.py "$work/hf" --outtype bf16 --outfile "$work/full.gguf"
"$work/venv/bin/python" convert_hf_to_gguf.py "$work/hf" --mmproj --outtype q8_0 --outfile "$out/mmproj-Qwen3.5-2B-Q8_0.gguf"
mkdir -p "$work/bin"
curl -fsSL --retry 3 -o "$work/engine.tar.gz" "https://github.com/ggml-org/llama.cpp/releases/download/$tag/llama-$tag-bin-ubuntu-x64.tar.gz"
tar -xf "$work/engine.tar.gz" -C "$work/bin"
quantize="$(find "$work/bin" -name llama-quantize -type f | head -1)"
[ -n "$quantize" ] || quantize="$(find "$work/bin" -name llama -type f | head -1)"
"$quantize" "$work/full.gguf" "$out/Qwen3.5-2B-Q4_K_M.gguf" Q4_K_M
sha256sum "$out"/*.gguf; ls -l "$out"
