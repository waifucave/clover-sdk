// The on/off switch for thinking on the Asian makers' chat surfaces. `reasoning_effort` says how hard; whether the model
// thinks at all is a field of its own there, and most of these think unless told not to, so a turn with thinking off
// that sent nothing was answered with thinking, and billed for it. Each model list is what the maker's page names
// (read 2026-12-29); a model the page doesn't name is sent nothing.
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { TurnRequest } from "../../types.ts";

interface SwitchRule {
  /** `thinking: {type}`, or a boolean under the maker's own name. */
  /** `reasoning_effort`: the maker's off is an explicit null, and there is no separate "on". */
  field: "thinking" | "enable_thinking" | "thinking_mode" | "reasoning_effort";
  /** The upstream ids whose thinking can be switched both ways. */
  models: RegExp;
  /** What "on" is called where it is not `enabled`; `omit` where saying nothing is on and saying it costs something. */
  on?: "adaptive" | "omit";
  /** What a `reasoning_effort` switch says for off; an explicit null where the maker names no word. */
  off?: "none";
}

// https://api-docs.deepseek.com/guides/thinking_mode/
const DEEPSEEK: SwitchRule = { field: "thinking", models: /^deepseek-/ };
// https://docs.z.ai/guides/capabilities/thinking-mode (from 4.5): GLM-5.3 and 5.4 always think, so they are not here.
const GLM: SwitchRule = { field: "thinking", models: /^glm-(4\.[567]|5($|-turbo|\.[12]))/ };
// https://platform.kimi.ai/docs/api/chat: K2.6 alone; K2.7 Code refuses `disabled`, the K3 series takes no `thinking`.
const KIMI: SwitchRule = { field: "thinking", models: /^kimi-k2\.[56]($|-)/ };
// https://mimo.mi.com/docs/en-US/quick-start/usage-guide/text-generation/deep-thinking
const MIMO: SwitchRule = { field: "thinking", models: /^mimo-v2\.6/ };
// https://platform.minimax.io/docs/guides/text-models-matrix.md: M3 alone, "adaptive / disabled"; M3.1 and M4 can't be
// switched off.
const MINIMAX: SwitchRule = { field: "thinking", models: /^MiniMax-M3$/, on: "adaptive" };
// https://docs.volcengine.com/docs/6492/2192000 (Ark), and BytePlus ModelArk's Chat API.
const ARK: SwitchRule = { field: "thinking", models: /^(doubao-(seed|1-5-thinking)|seed-|deepseek-|glm-4\.7)/ };
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking, the hybrid rows of "Supported models" and no other:
// qwen3.8-2.4t-a95b and qwen3.7-max-2026-05-17 only think, and the Coder models aren't listed.
const QWEN: SwitchRule = {
  field: "enable_thinking",
  models: /^(?!qwen3\.7-max-2026-05-17)(qwen4-(max|35b-a3b)|qwen3\.8-(max|flash|27b|omni-flash)|qwen3\.[67]-(max|plus|flash)|qwen3\.5-(plus|flash)|qwen-(plus|flash)|deepseek-v4(\.1)?-(pro|flash))(-\d[\d-]*)?$/,
};
// https://cloud.tencent.com/document/product/1823/135872: `thinking.type`, with Hunyuan's forced tool choice only when off.
// Hy3 and Hy4 think unless told not to (.../1823/131208), and `enabled` with no budget is given one of 8,192 tokens, so
// "on" is said by saying nothing.
const HUNYUAN: SwitchRule = { field: "thinking", models: /^hy[34]($|-flash)/, on: "omit" };

// https://internlm.intern-ai.org.cn/doc/docs/Chat/: `thinking_mode`, on the Intern-S series.
const INTERN: SwitchRule = { field: "thinking_mode", models: /^intern-s/ };

// https://longcat.chat/platform/docs/api/chat
const LONGCAT: SwitchRule = { field: "thinking", models: /^LongCat-/ };

// https://developer.ant-ling.com/zh-CN/docs/api-reference/chat/openai/: the 3.0, 3.1 and 3.2 series.
const LING: SwitchRule = { field: "thinking", models: /^Ling-3\.[0-2]/ };

// https://docs.siliconflow.com/en/api-reference/chat-completions/chat-completions: the Qwen3, Hunyuan, GLM-V and
// DeepSeek V3.1 / V3.2 models it lists.
const SILICONFLOW: SwitchRule = { field: "enable_thinking", models: /^(Qwen\/Qwen3-|deepseek-ai\/DeepSeek-V3\.[12]|tencent\/Hunyuan|zai-org\/GLM-[\d.]+V)/ };

// https://docs.sarvam.ai/api-reference-docs/chat/chat-completions: reasoning is on by default, off is a null effort.
const SARVAM: SwitchRule = { field: "reasoning_effort", models: /^sarvam-105b$|^sarvam-30b$/ };

// https://hyperbolic.ai/docs/inference/text-apis.md, "Reasoning models": the seven marked "Yes" under turning it off with
// `"reasoning_effort": "none"`. The page names no level, and on needs no word.
const HYPERBOLIC: SwitchRule = { field: "reasoning_effort", off: "none", models: /^(kimi-k3|minimax-m3|deepseek-v4\.1-flash|deepseek-v4-flash-0731|nemotron-3-ultra-550b-a55b|mimo-v2\.6-flash|hy4-preview)$/ };

const RULES: ReadonlyMap<string, SwitchRule> = new Map([
  ["deepseek", DEEPSEEK],
  ["internlm", INTERN],
  ["sarvam", SARVAM],
  ["hyperbolic", HYPERBOLIC],
  ["siliconflow", SILICONFLOW],
  ["ant-ling", LING],
  ["longcat", LONGCAT],
  ...["zai", "zai-coding", "zhipu", "zhipu-coding"].map((id) => [id, GLM] as const),
  ...["moonshot", "moonshot-cn"].map((id) => [id, KIMI] as const),
  ...["xiaomi", "xiaomi-token-plan", "xiaomi-token-plan-cn", "xiaomi-token-plan-eu"].map((id) => [id, MIMO] as const),
  ...["minimax", "minimax-cn", "minimax-token-plan", "minimax-cn-token-plan"].map((id) => [id, MINIMAX] as const),
  ...["doubao", "byteplus", "volcengine", "volcengine-coding-plan", "volcengine-agent-plan"].map((id) => [id, ARK] as const),
  ...["alibaba", "alibaba-cn", "qwen-cloud"].map((id) => [id, QWEN] as const),
  ...["tencent-tokenhub", "tencent-tokenhub-intl", "tencent-tokenhub-intlsite"].map((id) => [id, HUNYUAN] as const),
]);

/** Models of these providers that think whatever the request says: "thinking on" is what they already do. */
const ALWAYS_THINKS: ReadonlyArray<[providers: RegExp, models: RegExp]> = [
  [/^moonshot/, /^kimi-k2\.7/],
  [/^minimax/, /^MiniMax-M(2|4|3\.1)/],
  [/^(alibaba|qwen-cloud)/, /^qwen3\.8-2\.4t/],
  // No page says whether it takes a switch: "on" is accepted and nothing is sent.
  [/^ant-ling$/, /^Ling-3\.3/],
  // "No, returns `400`" or "the model still thinks" (the page above).
  [/^hyperbolic$/, /^(glm-5\.3(-flash)?|step-5-preview)$/],
];

function ruleFor(providerId: string, descriptor: WinterModelDescriptor | undefined): SwitchRule | undefined {
  const rule = RULES.get(providerId);
  if (rule === undefined || descriptor?.reasoning?.supported.value !== true || !rule.models.test(descriptor.upstreamId)) return undefined;
  return rule;
}

/** Whether `thinking: enabled` with no effort level can be honoured here: there is a switch to send, or it is on anyway. */
export function chatThinkingNeedsNoEffort(providerId: string, descriptor: WinterModelDescriptor | undefined): boolean {
  if (ruleFor(providerId, descriptor) !== undefined) return true;
  return descriptor !== undefined && ALWAYS_THINKS.some(([providers, models]) => providers.test(providerId) && models.test(descriptor.upstreamId));
}

/** A maker's Messages endpoint carries the switch its chat one does: `xiaomi-anthropic`, `minimax-cn-anthropic`. */
const chatProviderOf = (providerId: string): string => providerId.replace(/-anthropic(?=-|$)/, "");

/**
 * A level saved from another model, on a model that is only on or off and lists none: the level is "on" and `none` is
 * "off". No level is sent and no turn is refused for it. A model that lists levels keeps its own answer for one outside
 * them. `sayOn` is for the chat surfaces, whose switch is asked for by name; a Messages endpoint is left at its default.
 */
export function withoutLevelOnSwitch(req: TurnRequest, providerId: string, descriptor: WinterModelDescriptor | undefined, sayOn: boolean): TurnRequest {
  const chat = chatProviderOf(providerId);
  if (req.effort === undefined || (descriptor?.reasoning?.efforts.length ?? 0) > 0 || !chatThinkingNeedsNoEffort(chat, descriptor)) return req;
  const { effort, ...rest } = req;
  // Off is said only where there is a switch to say it with: a model that always thinks is asked for nothing.
  if (req.thinking?.type === "disabled" || (effort as unknown) === "none") return ruleFor(chat, descriptor) === undefined ? rest : { ...rest, thinking: { type: "disabled" } };
  return sayOn && req.thinking === undefined ? { ...rest, thinking: { type: "adaptive" } } : rest;
}

/**
 * The body fields that say whether to think. Nothing when the host said nothing (the maker's default stands), except on
 * Z.ai's and Zhipu's standard API, where GLM before 5.4 drops the replayed reasoning unless `clear_thinking` is false.
 */
export function chatThinkingFields(
  providerId: string,
  descriptor: WinterModelDescriptor | undefined,
  thinking: TurnRequest["thinking"],
  replaying: boolean,
): { thinking?: { type: "enabled" | "disabled" | "adaptive"; clear_thinking?: false }; enable_thinking?: boolean; thinking_mode?: boolean; reasoning_effort?: null | "none" } {
  const rule = ruleFor(providerId, descriptor);
  if (rule === undefined) return {};
  if (rule.field === "reasoning_effort") return thinking?.type === "disabled" ? { reasoning_effort: rule.off ?? null } : {};
  if (thinking?.type === "disabled") return rule.field === "thinking" ? { thinking: { type: "disabled" } } : { [rule.field]: false };
  // https://docs.z.ai/guides/capabilities/thinking-mode, "Preserved thinking": on by default from GLM-5.4 and on the Coding Plan.
  const preserve = replaying && (providerId === "zai" || providerId === "zhipu") && /^glm-(4\.7|5($|-turbo|\.[12]))/.test(descriptor!.upstreamId);
  if (preserve) return { thinking: { type: "enabled", clear_thinking: false } };
  if (thinking === undefined || rule.on === "omit") return {};
  return rule.field === "thinking" ? { thinking: { type: rule.on ?? "enabled" } } : { [rule.field]: true };
}
