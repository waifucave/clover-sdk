// THE DOOR: one address on this computer that is there whether or not the engine runs. A host opens one and hands its
// address to every session (`ProviderConnectionConfig.baseUrl`), so sessions in many processes share ONE copy of the
// model: a turn that comes in starts the engine if it has to, holds it while it streams, and lets go at its end. A
// session that stops mid-answer closes its request, which closes the engine's, which stops the generation.
//
// It listens on 127.0.0.1 alone, under a path made for this run; a request that carries an `Origin` (a web page's) or
// another path is refused.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { LocalEngineError, type LocalEngine } from "./engine.ts";

export interface LocalEngineDoor {
  /** What a session's connection names: `http://127.0.0.1:<port>/<key>/v1`. */
  readonly baseUrl: string;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function answer(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const refused = (res: ServerResponse, status: number, message: string, code: string): void =>
  answer(res, status, { error: { message, type: code, code } });

export async function openLocalEngineDoor(engine: LocalEngine): Promise<LocalEngineDoor> {
  const key = randomBytes(24).toString("base64url");
  const allowed = (segment: string): boolean => {
    const a = Buffer.from(segment);
    const b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const forward = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const left = new AbortController();
    res.once("close", () => { if (!res.writableEnded) left.abort(); });
    const lease = await engine.acquire(left.signal);
    await new Promise<void>((resolve) => {
      let over = false;
      const done = (): void => {
        if (over) return;
        over = true;
        lease.release();
        resolve();
      };
      const up = request(`${lease.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: req.headers.accept ?? "*/*", authorization: `Bearer ${lease.apiKey}`, ...(req.headers["content-length"] === undefined ? {} : { "content-length": req.headers["content-length"] }) },
      }, (from) => {
        res.writeHead(from.statusCode ?? 502, { "content-type": from.headers["content-type"] ?? "application/json", "cache-control": "no-store" });
        res.flushHeaders();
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
      let bytes = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) { up.destroy(); refused(res, 413, "That is too much for the local model.", "request_too_large"); done(); }
      });
      req.pipe(up);
    });
  };

  const server = createServer((req, res) => {
    const [, first = "", ...rest] = (req.url ?? "").split("?")[0]!.split("/");
    if (req.headers.origin !== undefined || !allowed(first)) return refused(res, 404, "Not found", "not_found");
    const path = rest.join("/");
    if (req.method === "GET" && path === "v1/models") {
      return answer(res, 200, { object: "list", data: [{ id: engine.model.id, object: "model", display_name: engine.model.displayName, context_window: engine.model.contextTokens }] });
    }
    if (req.method === "POST" && path === "v1/chat/completions") {
      void forward(req, res).catch((err: unknown) => {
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
  return {
    baseUrl: `http://127.0.0.1:${address.port}/${key}/v1`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
