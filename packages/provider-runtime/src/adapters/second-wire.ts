// One model, two ways to ask for it: the one that keeps the cached beginning of a conversation when a tool, the effort or an
// instruction changes, and the plain one, which takes its place where the first isn't served. Claude on Amazon Bedrock
// (InvokeModel, else Converse) and on OpenRouter (Messages, else Chat Completions).
import type { ContentBlockLike, ProviderError, ProviderEvent, ProviderMessageLike, TurnRequest } from "../types.ts";

/** How long a fallback is remembered. A gateway is updated, an account's providers change: the first way is asked again after it. */
export const PLAIN_WIRE_REMEMBERED_MS = 60 * 60_000;

/** Where the first way turned out not to be served. Kept in this process, and for a while only. */
export class PlainPlaces {
  private readonly until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  has(place: string): boolean {
    const until = this.until.get(place);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.until.delete(place);
    return false;
  }
  add(place: string): void {
    this.until.set(place, this.now() + PLAIN_WIRE_REMEMBERED_MS);
  }
}

export interface SecondWire {
  first(): AsyncIterable<ProviderEvent>;
  plain(): AsyncIterable<ProviderEvent>;
  /** Why a refusal means that this place doesn't take the first way, in a word for the log; `undefined` for any other refusal. */
  reason(error: ProviderError): string | undefined;
  /** The plain way takes the turn over: for the log. */
  onFallback(error: ProviderError, reason: string): void;
  /** The plain way was taken where the first was refused, so the next turns needn't ask again. Where it is refused as well, nothing is learnt. */
  onServed(): void;
}

/** The turn by the first way; by the plain one when the first answer, before anything of it was read, says that this place doesn't take the first. */
export async function* elsePlainWire(way: SecondWire): AsyncGenerator<ProviderEvent> {
  let began = false;
  for await (const event of way.first()) {
    const reason = event.type === "error" && !began ? way.reason(event.error) : undefined;
    if (event.type === "error" && reason !== undefined) {
      way.onFallback(event.error, reason);
      let served = false;
      for await (const answer of way.plain()) {
        if (!served && answer.type !== "retry" && answer.type !== "error") {
          served = true;
          way.onServed();
        }
        yield answer;
      }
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
