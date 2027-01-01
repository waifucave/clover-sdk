// One model, two ways to ask for it: the one that keeps the cached beginning of a conversation when a tool, the effort or an
// instruction changes, and the plain one, which takes its place where the first isn't served. Claude on Amazon Bedrock
// (InvokeModel, else Converse) and on OpenRouter (Messages, else Chat Completions).
import type { ContentBlockLike, ProviderError, ProviderEvent, ProviderMessageLike, TurnRequest } from "../types.ts";

/**
 * The turn by the first way; by the plain one when the first answer, before anything of it was read, says that this place
 * doesn't take the first. `onRefused` is told, so that the next turns needn't ask again.
 */
export async function* elsePlainWire(first: AsyncIterable<ProviderEvent>, plain: () => AsyncIterable<ProviderEvent>, notServed: (error: ProviderError) => boolean, onRefused: (error: ProviderError) => void): AsyncGenerator<ProviderEvent> {
  let began = false;
  for await (const event of first) {
    if (event.type === "error" && !began && notServed(event.error)) {
      onRefused(event.error);
      yield* plain();
      return;
    }
    if (event.type !== "retry") began = true;
    yield event;
  }
}

/**
 * A request composed for the first way, in what the plain one can express: the tools the model may call right now and no
 * others, a later instruction as the user text it is for a model without them, the effort in force at the top. The cached
 * beginning is lost; nothing the model was told is. A request with none of it is returned as it is.
 */
export function forPlainWire(req: TurnRequest): TurnRequest {
  if (!req.tools?.some((t) => t.deferLoading === true) && !req.messages.some((m) => m.role === "system")) return req;
  type Tool = NonNullable<TurnRequest["tools"]>[number];
  const declared = new Map<string, Tool>((req.tools ?? []).map((t) => [t.name, t]));
  const callable = new Map<string, Tool>((req.tools ?? []).filter((t) => t.deferLoading !== true).map((t) => [t.name, t]));
  const load = (names: unknown): void => {
    if (Array.isArray(names)) for (const name of names) if (typeof name === "string" && declared.has(name)) callable.set(name, declared.get(name)!);
  };
  let effort = req.effort;
  const plain = (content: ContentBlockLike[]): ContentBlockLike[] =>
    content.flatMap((block): ContentBlockLike[] => {
      if (block.type === "tool_reference") {
        load(block.tool_names);
        load([(block as { tool_name?: unknown }).tool_name]);
        return [];
      }
      if (block.type !== "tool_result") return [block];
      load(block["loadedTools"]);
      return [Array.isArray(block.content) ? { ...block, content: plain(block.content) } : block];
    });
  const messages: ProviderMessageLike[] = [];
  for (const message of req.messages) {
    if (message.role !== "system") {
      messages.push(typeof message.content === "string" ? message : { ...message, content: plain(message.content) });
      continue;
    }
    if (message.outputConfig !== undefined) effort = message.outputConfig.effort as TurnRequest["effort"];
    for (const name of message.toolChanges?.remove ?? []) callable.delete(name);
    for (const added of message.toolChanges?.add ?? []) {
      if (added.type === "reference") load([added.name]);
      else callable.set(added.name, { name: added.name, description: added.description, inputSchema: added.inputSchema });
    }
    if (message.content.length > 0) messages.push({ role: "user", content: message.content });
  }
  const { tools: _tools, effort: _effort, ...rest } = req;
  return { ...rest, messages, ...(callable.size > 0 ? { tools: [...callable.values()] } : {}), ...(effort !== undefined ? { effort } : {}) };
}
