// The model in MLX's own form, for the second engine (native/local-engine-mlx): downloaded into a folder, each file checked.
//
//   bun scripts/local-model/mlx-weights.ts <folder>
//
// The same model as the pin `lfm3-vl-2b`, from its maker's own repository. The repository's Python files are left where they are: nothing here runs them.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fetchPinnedFile, type PinnedFile } from "@waifucave/clover-provider-runtime";

const FROM = "https://huggingface.co/LiquidAI/LFM3-VL-2B-MLX-4bit/resolve/d0d7edaf1b462161720898e46687c6fdaae6caee";
const file = (name: string, bytes: number, sha256: string): PinnedFile => ({ name, url: `${FROM}/${name}`, bytes, sha256 });

export const LFM3_VL_MLX: readonly PinnedFile[] = [
  file("model.safetensors", 1_590_959_088, "58268dfdf441ae4020d2a52fc97a814645e8a9624946e2d490403d4dcd71a255"),
  file("tokenizer.json", 17_908_258, "a39eed58008cbcbc09e5b629b81338a654269c64cd13348aaa6090f4db75c7e7"),
  file("model.safetensors.index.json", 61_256, "38b756dbde167ab7c60756af7d5652414c31afdf4e77700b8d3c99395515d639"),
  file("config.json", 4_419, "0efb7708e0771e3e104ac628954cdc71070dd436e0b7974615bd1b9eb836f9d9"),
  file("generation_config.json", 355, "08622a2580962f8ca4b15acaf85c9ddf6a3d8de1be132e5572f40c433b53dbf9"),
  file("processor_config.json", 1_254, "f183f5a5e5b3a32e666fce05033e6cb7ca496d26e709a2cee611a13eb7d6b610"),
  file("tokenizer_config.json", 1_759, "d63d1ce2f332047e398764b4170352b96629a5194643105bfd6d70c90b750396"),
  file("chat_template.jinja", 12_143, "306497f109439afcfa248f4ef5800601de24942e2981d632ae63fc5c070ceb12"),
  file("LICENSE", 10_574, "30adf9d6478191fb87f2424f63ba0728598335aaf99cd2848ef17e8e545fe94b"),
];

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error("usage: mlx-weights.ts <folder>");
  mkdirSync(dir, { recursive: true });
  for (const f of LFM3_VL_MLX) await fetchPinnedFile(f, join(dir, f.name), (l) => console.log(l));
}
