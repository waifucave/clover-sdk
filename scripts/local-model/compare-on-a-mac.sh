#!/bin/bash
# One short, self-contained measurement for a real Mac on Apple silicon: the same model, the same prompts, both engines (llama.cpp with
# Metal, and MLX), and three lines at the end: words a second, time to the first word and memory of each.
#
#   scripts/local-model/compare-on-a-mac.sh <a folder of its own> <the MLX engine's folder>
#
# IT DOWNLOADS ABOUT 2.9 GB, once: the engine and the model for llama.cpp (1.3 GB) and the same model in MLX's form (1.6 GB), each file
# checked against its SHA-256, from their makers' own repositories. It writes only into the folder given, starts each engine on this computer
# alone, opens no window, and leaves nothing running. `rm -r` the folder afterwards.
#
# The MLX engine's folder is what the workflow `local-model` builds on a runner (artifact `local-engine-mlx`): the program and its Metal
# library, built from native/local-engine-mlx:
#   gh run download <a run of local-model-mlx> -R waifucave/clover-sdk -n local-engine-mlx -D <folder>
# It needs macOS 14, Bun, and this checkout's packages installed. Ten minutes or so with the downloads. Set ROUNDS=1 for a shorter one.
set -euo pipefail
[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] || { echo "a Mac on Apple silicon only"; exit 2; }
[ $# = 2 ] || { echo "usage: $0 <a folder of its own> <the MLX engine's folder>"; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$1"
dir="$(cd "$1" && pwd)"
mlx="$(cd "$2" && pwd)"
bun="${BUN:-bun}"
rounds="${ROUNDS:-2}"
cd "$root"
"$bun" scripts/local-model/mlx-weights.ts "$dir/mlx-model"
echo "== llama.cpp, Metal"
"$bun" scripts/local-model/measure.ts --model lfm3-vl-2b --dir "$dir/llama" --rounds "$rounds" --out "$dir/llama.json"
echo "== MLX"
chmod +x "$mlx/local-engine-mlx"
"$bun" scripts/local-model/measure.ts --model lfm3-vl-2b --dir "$dir/mlx" --server "$mlx/local-engine-mlx" --weights "$dir/mlx-model" --rounds "$rounds" --out "$dir/mlx.json"
"$bun" -e '
  const [a, b] = await Promise.all([Bun.file(process.argv[1]).json(), Bun.file(process.argv[2]).json()]);
  const row = (r) => `${r.engine.padEnd(18)} ${String(r.tokensPerSecond).padStart(7)} tokens/s   first word: started ${r.coldFirstMs} ms, new prompt ${r.newPromptFirstMs} ms, next message ${r.nextFirstMs} ms   resident ${r.memoryMb} MB, footprint with graphics ${r.footprintMb ?? "?"} MB   tasks ${r.success}`;
  console.log(`\n${a.processor}, ${a.totalGb} GB\n${row(a)}\n${row(b)}`);
' "$dir/llama.json" "$dir/mlx.json"
