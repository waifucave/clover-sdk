import type { WinterModelDescriptor } from "./types.ts";

/**
 * Whether a model on OpenRouter is asked through its Messages API instead of Chat Completions. The row's own evidence says so:
 * a tool declared but withheld and named by a `tool_reference` exists on that API alone
 * (https://openrouter.ai/docs/guides/features/server-tools/tool-search, "Client-Side Tool Search", read 2027-01-01). One
 * reading for the engine, which composes a request from that evidence, and the adapter, which sends it.
 */
export function openRouterUsesMessages(row: WinterModelDescriptor): boolean {
  return row.providerId === "openrouter" && row.deferredToolLoading?.value === true;
}
