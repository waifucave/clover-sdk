// `winter.local-engine`: a model this SDK runs itself (provider `local`). The TURN is `openai-chat-completions@1`'s,
// reused whole; what is this file's own is where the turn goes:
//
//   * the host named a door (`connection.baseUrl`, marked `local`): the turn goes there. That host owns the one engine
//     its sessions share (`local-engine/door.ts`);
//   * no address: this process finds, or opens, the engine this computer's sessions share (`local-engine/shared.ts`),
//     from the folder the host configured.
//
// A model the engine hasn't is refused before anything starts, and what stops the engine (too little memory, nothing
// installed) comes back in plain words, never retried. A small model on a slow processor reads a long prompt for
// minutes, so the waits here are longer than a provider's.
import { withHistoryRecovery } from "../history-recovery.ts";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { LocalEngineError } from "../../local-engine/engine.ts";
import { sharedLocalEngineUrl } from "../../local-engine/shared.ts";
import { LOCAL_ENGINE_ADAPTER_ID } from "../../local-engine/pins.ts";
import type { ConnectionProfile, CredentialRef, CredentialStatus, DiscoveryContext, ModelCatalogResult, ProviderAdapter, ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { chatTurn, type ChatTurnOptions } from "./chat-completions.ts";
import { capabilitiesFrom } from "./shared.ts";
import { createLocalOpenAIAdapter } from "./local.ts";

/** How long a turn may wait for its first byte, and between two: loading, turns ahead of it, a long prompt. */
export const LOCAL_ENGINE_WAIT_MS = 15 * 60_000;

/** The door's own refusals (`door.ts`), which already say what is wrong in words for a person. */
const ENGINE_CODES = /^local_engine_/;

function wordsOf(message: string): string {
  const at = message.indexOf("{");
  if (at < 0) return message;
  try {
    const said = (JSON.parse(message.slice(at)) as { error?: { message?: unknown } }).error?.message;
    return typeof said === "string" ? said : message;
  } catch {
    return /"message":\s*"([^"]+)/.exec(message)?.[1] ?? message;
  }
}

export function createLocalEngineAdapter(options: ChatTurnOptions): ProviderAdapter {
  const waits: ChatTurnOptions = { ...options, headerTimeoutMs: options.headerTimeoutMs ?? LOCAL_ENGINE_WAIT_MS };
  const listing = createLocalOpenAIAdapter({ ...options, id: LOCAL_ENGINE_ADAPTER_ID });

  /** The connection a turn takes: the host's door, or the address this computer's sessions share. The catalog's own
   *  address for this provider names no server, so one that was only copied from it counts as none. */
  const connected = async (connection: ConnectionProfile): Promise<ConnectionProfile> => {
    if (connection.baseUrl !== undefined && connection.baseUrl !== "" && connection.endpointOrigin !== "reviewed") return { ...connection, local: true };
    const shared = await sharedLocalEngineUrl();
    return { providerId: connection.providerId, baseUrl: shared.baseUrl, local: true, endpointOrigin: "user" };
  };

  return {
    id: LOCAL_ENGINE_ADAPTER_ID,
    version: "1",
    family: "local-openai",
    protocol: "openai-chat-completions",

    async validateCredential(_ref: CredentialRef, ctx: ProviderContext): Promise<CredentialStatus> {
      try {
        await connected(ctx.connection);
        return { ok: true };
      } catch (err) {
        return { ok: false, code: "unsupported", message: err instanceof Error ? err.message : String(err) };
      }
    },

    async listModels(ctx: DiscoveryContext): Promise<ModelCatalogResult> {
      return listing.listModels({ ...ctx, connection: await connected(ctx.connection) });
    },

    streamTurn: withHistoryRecovery("openai", async function* (req, ctx) {
      let connection: ConnectionProfile;
      try {
        connection = await connected(ctx.connection);
      } catch (err) {
        if (!(err instanceof LocalEngineError)) throw err;
        yield { type: "error", error: { code: "capability", message: err.message, providerCode: `local_engine_${err.code.replaceAll("-", "_")}`, retryable: false } };
        return;
      }
      const local: ProviderContext = { ...ctx, connection, stallTimeoutMs: Math.max(ctx.stallTimeoutMs, LOCAL_ENGINE_WAIT_MS) };
      for await (const event of chatTurn(req, local, waits, undefined, (endpoint) => `${endpoint.baseUrl}/chat/completions`)) {
        if (event.type === "error" && event.error.providerCode !== undefined && ENGINE_CODES.test(event.error.providerCode)) {
          yield { type: "error", error: { ...event.error, code: "capability", message: wordsOf(event.error.message), retryable: false } };
        } else yield event;
      }
    }),

    // The rows state no effort (the engine answers without thinking first), so one is refused as for every such row.
    mapEffort: (effort: TurnRequest["effort"], model: WinterModelDescriptor) => listing.mapEffort(effort, model),
    capabilities: capabilitiesFrom,
  };
}
