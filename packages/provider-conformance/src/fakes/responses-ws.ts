// A LOOPBACK FAKE OF THE RESPONSES API'S WEBSOCKET MODE, for the keyed socket's conformance cases and any adapter
// test that needs a socket to talk to. It speaks the documented frames (developers.openai.com "WebSocket Mode"):
// a `response.create` frame is answered with `response.created`, one `response.output_text.delta` and
// `response.completed`; each connection keeps its last response, and a `previous_response_id` that is not it is
// answered `previous_response_not_found`. Knobs make it refuse or misbehave the ways a real server can.
//
// Every handshake is recorded: its path and query, and its headers with each credential header's material replaced
// by `***` (its scheme kept), as `server.ts` records a request. Loopback only (`127.0.0.1`).

/** How the fake answers an upgrade request. */
export type ResponsesWsHandshake = "upgrade" | "401-once" | "401" | "302" | "403" | "426" | "hang";

export interface ResponsesWsFakeOptions {
  /** The path the socket lives on. Default `/v1/responses`. */
  path?: string;
  /** How each upgrade is answered (by its 1-based number). Default `upgrade`. */
  handshake?: ResponsesWsHandshake | ((n: number) => ResponsesWsHandshake);
  /** When set, a handshake whose `OpenAI-Beta` header is not this value is refused with 400. */
  requiredBeta?: string;
  /** After the socket opens: say nothing at all (the client's idle limit decides). */
  silentAfterOpen?: boolean;
  /** Every `previous_response_id` is answered `previous_response_not_found`. */
  notFoundAlways?: boolean;
  /** The first `response.create` of each connection is answered with `websocket_connection_limit_reached`, then the socket closes. */
  connectionLimit?: boolean;
  /** Right after the socket opens: send one binary message. */
  binaryAfterOpen?: boolean;
  /** Right after the socket opens: send one text message of this many bytes. */
  bigMessageBytes?: number;
  /** Right after the socket opens: send `count` messages `everyMs` apart. */
  drip?: { count: number; everyMs: number };
  /** A header the 101 answer carries (to check a socket hands no answer header over). */
  upgradeHeader?: [string, string];
}

export interface ResponsesWsHandshakeRecord {
  /** Path and query, as the request line had it. */
  target: string;
  /** Lowercase names; credential headers carry `***` in place of their material. */
  headers: Record<string, string>;
}

export interface ResponsesWsFake {
  /** `ws://127.0.0.1:<port><path>` */
  url: string;
  /** `127.0.0.1:<port>`, as a plugin's `network:` entry. */
  host: string;
  handshakes: ResponsesWsHandshakeRecord[];
  /** Every text message received, in order. */
  received: string[];
  /** Sockets that reached `open`. */
  opened: number;
  close(): void;
}

const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key", "proxy-authorization"]);

function redact(name: string, value: string): string {
  if (!CREDENTIAL_HEADERS.has(name)) return value;
  const space = value.indexOf(" ");
  return space > 0 ? `${value.slice(0, space)} ***` : "***";
}

interface Conn {
  last: string | undefined;
  creates: number;
}

export function startResponsesWsFake(options: ResponsesWsFakeOptions = {}): ResponsesWsFake {
  const path = options.path ?? "/v1/responses";
  const handshakes: ResponsesWsHandshakeRecord[] = [];
  const received: string[] = [];
  let opened = 0;
  let responses = 0;
  const answerFor = (n: number): ResponsesWsHandshake => (typeof options.handshake === "function" ? options.handshake(n) : (options.handshake ?? "upgrade"));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== path || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("not found", { status: 404 });
      const headers: Record<string, string> = {};
      req.headers.forEach((value, name) => {
        headers[name] = redact(name, value);
      });
      handshakes.push({ target: `${url.pathname}${url.search}`, headers });
      switch (answerFor(handshakes.length)) {
        case "hang":
          return new Promise<Response>(() => {});
        case "302":
          return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:1/redirect-target-${handshakes.length}` } });
        case "403":
          return new Response("forbidden: fake refusal body", { status: 403 });
        case "426":
          return new Response("upgrade required", { status: 426 });
        case "401":
          return new Response("unauthorized", { status: 401 });
        case "401-once":
          if (handshakes.length === 1) return new Response("unauthorized", { status: 401 });
          break;
        case "upgrade":
          break;
      }
      if (options.requiredBeta !== undefined && req.headers.get("openai-beta") !== options.requiredBeta) return new Response("missing beta header", { status: 400 });
      const conn: Conn = { last: undefined, creates: 0 };
      if (srv.upgrade(req, { data: conn as never, ...(options.upgradeHeader !== undefined ? { headers: { [options.upgradeHeader[0]]: options.upgradeHeader[1] } } : {}) })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        opened++;
        if (options.binaryAfterOpen === true) ws.send(new Uint8Array([1, 2, 3]));
        if (options.bigMessageBytes !== undefined) ws.send("b".repeat(options.bigMessageBytes));
        if (options.drip !== undefined) {
          let n = 0;
          const timer = setInterval(() => {
            if (n >= options.drip!.count) return clearInterval(timer);
            n++;
            ws.send(JSON.stringify({ type: "fake.tick", n }));
          }, options.drip.everyMs);
        }
      },
      message(ws, raw) {
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        received.push(text);
        if (options.silentAfterOpen === true) return;
        const conn = ws.data as unknown as Conn;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (frame["type"] !== "response.create") return;
        conn.creates++;
        if (options.connectionLimit === true && conn.creates === 1) {
          ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "websocket_connection_limit_reached", message: "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue." } }));
          ws.close();
          return;
        }
        const previous = frame["previous_response_id"];
        if (typeof previous === "string" && (options.notFoundAlways === true || previous !== conn.last)) {
          ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "previous_response_not_found", message: `Previous response with id '${previous}' not found.`, param: "previous_response_id" } }));
          return;
        }
        const id = `resp_fake_${++responses}`;
        ws.send(JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } }));
        ws.send(JSON.stringify({ type: "response.output_text.delta", item_id: "msg_0", output_index: 0, content_index: 0, delta: "ok" }));
        ws.send(JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }));
        conn.last = id;
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}${path}`,
    host: `127.0.0.1:${server.port}`,
    handshakes,
    received,
    get opened() {
      return opened;
    },
    close() {
      server.stop(true);
    },
  } as ResponsesWsFake;
}
