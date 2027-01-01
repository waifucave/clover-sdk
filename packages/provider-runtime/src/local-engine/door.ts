// THE DOOR: one address on this computer that is there whether or not the engine runs. A host opens one and hands its
// address to every session (`ProviderConnectionConfig.baseUrl`), so sessions in many processes share ONE copy of the
// model: a turn that comes in starts the engine if it has to, holds it while it streams, and lets go at its end. A
// session that stops mid-answer closes its request, which closes the engine's, which stops the generation.
//
// It listens on 127.0.0.1 alone, under a path made for this run; a request that carries an `Origin` (a web page's) or
// another path is refused.
//
// A session's input is text. A picture a person attached to it is a MARK in that text (`localPictureMark`), put there by the host; the door
// asks the host for the mark's picture and gives the model the picture itself, in the same message. Only a name the host made is ever
// looked up, and only in the user's messages.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { LocalEngineError, type LocalEngine } from "./engine.ts";
import { CHAT_NAME } from "./reading.ts";

export interface LocalEngineDoor {
  /** What a session's connection names: `http://127.0.0.1:<port>/<key>/v1`. */
  readonly baseUrl: string;
  /** The same for one chat, so what the model has read of it can be kept (`LocalEngineOptions.reading`). A name that is no `CHAT_NAME` gives `baseUrl`. */
  addressOf(chat: string): string;
  close(): Promise<void>;
}

/** A picture as the model is given it. */
export interface LocalPicture { mediaType: string; data: string }
export interface LocalEngineDoorOptions {
  /** The picture a mark names, base64; undefined: there is none, or it can't be read. */
  picture?(name: string): Promise<LocalPicture | undefined>;
  /** The model is loaded and has a request of this chat (`addressOf`), which it reads now: its answer's first word can be a minute away. Any
   *  request of the chat, so a host that means one of them has to know which are its own. */
  sent?(chat: string | undefined): void;
}

/** What stands in a message's text for a picture: `name` is the host's own, and hard to guess (letters, digits, `-` and `_`, 16 to 64). */
export const localPictureMark = (name: string): string => `[[picture:${name}]]`;
const MARK = /\[\[picture:([A-Za-z0-9_-]{16,64})\]\]/g;

type Part = { type: string; text?: string; image_url?: { url: string } };

/** The request with each mark's picture in its message. A model without eyes, or a picture that can't be had, is told so in its place. */
async function withPictures(body: Buffer, sees: boolean, picture: NonNullable<LocalEngineDoorOptions["picture"]>): Promise<Buffer> {
  if (!body.includes("[[picture:")) return body;
  let ask: { messages?: { role?: string; content?: string | Part[] | null }[] };
  try { ask = JSON.parse(body.toString("utf8")) as typeof ask; } catch { return body; }
  for (const message of ask.messages ?? []) {
    if (message.role !== "user" || message.content === undefined || message.content === null) continue;
    const parts: Part[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const pictures: Part[] = [];
    for (const part of parts) {
      if (part.type !== "text" || part.text === undefined) continue;
      const found = new Map<string, LocalPicture | undefined>();
      for (const [, name] of part.text.matchAll(MARK)) if (!found.has(name!)) found.set(name!, sees ? await picture(name!).catch(() => undefined) : undefined);
      if (found.size === 0) continue;
      part.text = part.text.replace(MARK, (_, name: string) => (found.get(name) === undefined ? "(a picture you can't see)" : "(the picture is below)"));
      for (const p of found.values()) if (p !== undefined) pictures.push({ type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.data}` } });
    }
    if (pictures.length > 0 || typeof message.content !== "string") message.content = [...parts, ...pictures];
    else message.content = parts[0]!.text!;
  }
  return Buffer.from(JSON.stringify(ask));
}

/** The tokens the engine holds after an answer, by the count at the stream's end; undefined: it was cut short. */
const tokensIn = (end: string): number | undefined => {
  const count = (name: string): number => Number(new RegExp(`"${name}":\\s*(\\d+)`).exec(end)?.[1]);
  const all = count("prompt_tokens") + count("completion_tokens");
  return Number.isFinite(all) ? all : undefined;
};

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function answer(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const refused = (res: ServerResponse, status: number, message: string, code: string): void =>
  answer(res, status, { error: { message, type: code, code } });

export async function openLocalEngineDoor(engine: LocalEngine, o: LocalEngineDoorOptions = {}): Promise<LocalEngineDoor> {
  const key = randomBytes(24).toString("base64url");
  const allowed = (segment: string): boolean => {
    const a = Buffer.from(segment);
    const b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const forward = async (req: IncomingMessage, res: ServerResponse, chat: string | undefined): Promise<void> => {
    const left = new AbortController();
    res.once("close", () => { if (!res.writableEnded) left.abort(); });
    const asked: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) return refused(res, 413, "That is too much for the local model.", "request_too_large");
      asked.push(chunk);
    }
    const whole = Buffer.concat(asked);
    const body = o.picture === undefined ? whole : await withPictures(whole, engine.model.vision !== undefined, o.picture);
    const lease = await engine.acquire(left.signal, chat);
    await new Promise<void>((resolve) => {
      let over = false;
      let end = "";
      const done = (): void => {
        if (over) return;
        over = true;
        lease.release(tokensIn(end));
        resolve();
      };
      const up = request(`${lease.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: req.headers.accept ?? "*/*", authorization: `Bearer ${lease.apiKey}`, "content-length": String(body.length) },
      }, (from) => {
        res.writeHead(from.statusCode ?? 502, { "content-type": from.headers["content-type"] ?? "application/json", "cache-control": "no-store" });
        res.flushHeaders();
        from.on("data", (piece: Buffer) => { end = (end + piece.toString("latin1")).slice(-2_000); });
        from.pipe(res);
        from.once("close", () => { if (!from.complete) res.destroy(); done(); });
      });
      up.once("error", () => {
        // Before its answer began: said as an error the session can read. After: the stream is cut, never ended as if whole.
        if (res.headersSent) res.destroy();
        else refused(res, 502, "The local model stopped while it was answering.", "local_engine_stopped");
        done();
      });
      left.signal.addEventListener("abort", () => { up.destroy(); done(); }, { once: true });
      up.once("finish", () => {
        if (over) return;
        try { o.sent?.(chat); } catch { /* the host's own */ }
      });
      up.end(body);
    });
  };

  const server = createServer((req, res) => {
    const [, first = "", ...after] = (req.url ?? "").split("?")[0]!.split("/");
    const chat = after[0] === "chat" && CHAT_NAME.test(after[1] ?? "") ? after[1] : undefined;
    const rest = chat === undefined ? after : after.slice(2);
    if (req.headers.origin !== undefined || !allowed(first)) return refused(res, 404, "Not found", "not_found");
    const path = rest.join("/");
    if (req.method === "GET" && path === "v1/models") {
      return answer(res, 200, { object: "list", data: [{ id: engine.model.id, object: "model", display_name: engine.model.displayName, context_window: engine.model.contextTokens }] });
    }
    if (req.method === "POST" && path === "v1/chat/completions") {
      void forward(req, res, chat).catch((err: unknown) => {
        if (err instanceof LocalEngineError) return refused(res, 422, err.message, `local_engine_${err.code.replaceAll("-", "_")}`);
        refused(res, 502, "The local model couldn't answer.", "local_engine_failed");
      });
      return;
    }
    refused(res, 404, "Not found", "not_found");
  });
  // A turn may wait for others ahead of it, and for a long prompt to be read: no limit of the server's own ends it.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.timeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  server.unref();
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("the local model's door has no address");
  const origin = `http://127.0.0.1:${address.port}/${key}`;
  return {
    baseUrl: `${origin}/v1`,
    addressOf: (chat) => (CHAT_NAME.test(chat) ? `${origin}/chat/${chat}/v1` : `${origin}/v1`),
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
