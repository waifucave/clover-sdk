// The WORKER half of an `exec` script: compiles the script and turns its helpers into bridge frames. It runs in the
// sandboxed workflow worker process (workflows/subprocess-entry.ts hands it the init line), never on the engine's loop.
// Nothing here decides anything with consequences: every tool call, `store`, picture and sound is the engine's to do.
//
// The script's scope shadows the host runtime's ambient objects (`require`, `process`, `Bun`, `fetch`, ...). That is
// defence in depth only: the sandbox around the worker process is what keeps a script from files, sockets and
// processes, so the script can do exactly what `tools` does.

import type { ExecBridgeRequest, ExecBridgeResponse, ExecWorkerInit } from "./bridge.ts";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

const DYNAMIC_IMPORT_RE = /\bimport\s*[(.]/;

/** The names the script sees, in parameter order. */
const SCOPE = [
  "tools",
  "ALL_TOOLS",
  "text",
  "image",
  "audio",
  "notify",
  "store",
  "load",
  "exit",
  "setTimeout",
  "clearTimeout",
  "texts",
  "describe_tool",
  "yield_control",
  "generatedImage",
  "console",
  // Shadowed host objects: present as `undefined` inside the script.
  "require",
  "process",
  "Bun",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "module",
  "exports",
  "globalThis",
  "global",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "queueMicrotask",
] as const;

class ExitSignal {}

export interface ExecWorkerIo {
  nextLine(): Promise<string | undefined>;
  post(message: ExecBridgeRequest): void;
}

/**
 * Builds the script body. D2: a script that is one expression returns its value; otherwise, when its last line is an
 * expression and the rest compiles without it, that line's value is returned. The engine prints a returned value only
 * when the script printed nothing.
 */
export function compileExecScript(source: string): (...a: unknown[]) => Promise<unknown> {
  if (DYNAMIC_IMPORT_RE.test(source)) throw new Error("`import` is not available in a script: what a script can do is `tools`");
  const params = [...SCOPE];
  const attempt = (body: string): ((...a: unknown[]) => Promise<unknown>) | undefined => {
    try {
      return new AsyncFunction(...params, body);
    } catch {
      return undefined;
    }
  };
  const trimmed = source.trim().replace(/;\s*$/, "");
  if (trimmed !== "" && !/^(const|let|var|if|for|while|do|switch|try|throw|return|function|class|async\s+function)\b/.test(trimmed)) {
    const asExpression = attempt(`return (\n${trimmed}\n);`);
    if (asExpression !== undefined) return asExpression;
  }
  const lines = source.replace(/\s+$/, "").split("\n");
  const last = (lines.pop() ?? "").trim().replace(/;\s*$/, "");
  if (last !== "" && !/^(const|let|var|if|for|while|do|switch|try|throw|return|function|class|async\s+function|\}|\/\/)/.test(last)) {
    const head = lines.join("\n");
    if (attempt(head) !== undefined) {
      const withValue = attempt(`${head}\nreturn (\n${last}\n);`);
      if (withValue !== undefined) return withValue;
    }
  }
  return new AsyncFunction(...params, source); // throws the script's own SyntaxError
}

/** How a value prints: a string as it is, anything else as indented JSON. */
export function renderValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  try {
    const json = JSON.stringify(value, null, 2);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** A tool call's answer that knows whether the script ever waited for it (`await`, `.then`, `.catch`, `Promise.all`, ...: each calls `then`). */
class CallAnswer extends Promise<unknown> {
  onWaited: (() => void) | undefined;
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }
  override then<A = unknown, B = never>(onOk?: ((value: unknown) => A | PromiseLike<A>) | null, onError?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<A | B> {
    this.onWaited?.();
    return super.then(onOk, onError);
  }
}

export async function runExecWorker(init: ExecWorkerInit, io: ExecWorkerIo): Promise<void> {
  let nextCallId = 1;
  const pending = new Map<number, (response: ExecBridgeResponse) => void>();
  /** The tool calls whose answer the script never waited for. */
  const notAwaited = new Set<number>();
  let closed = false;
  const request = (build: (callId: number) => ExecBridgeRequest): Promise<unknown> => {
    if (closed) return Promise.reject(new Error("the script has ended"));
    const callId = nextCallId++;
    const promise = new CallAnswer((resolve, reject) => {
      pending.set(callId, (response) => (response.ok ? resolve(response.value) : reject(new Error(response.error))));
      io.post(build(callId));
    });
    // Marked handled here: a call the script never awaits must not end the worker. An awaited one still throws.
    promise.catch(() => {});
    // From here on, whoever waits for it is the script.
    notAwaited.add(callId);
    promise.onWaited = () => void notAwaited.delete(callId);
    return promise;
  };

  const pump = (async () => {
    for (;;) {
      const line = await io.nextLine();
      if (line === undefined) break;
      let response: ExecBridgeResponse;
      try {
        response = JSON.parse(line) as ExecBridgeResponse;
      } catch {
        continue;
      }
      const settle = pending.get(response.callId);
      if (settle === undefined) continue;
      pending.delete(response.callId);
      settle(response);
    }
    closed = true;
    for (const [callId, settle] of pending) {
      pending.delete(callId);
      settle({ callId, ok: false, error: "the engine ended the script" });
    }
  })();
  void pump;

  const toolNames = new Set(init.tools.map((t) => t.name));
  const tools = new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "then") return undefined; // `await tools` is not a thenable
      return (input: unknown = {}) => request((callId) => ({ op: "call", callId, name: prop, input }));
    },
    has(_target, prop) {
      return typeof prop === "string" && toolNames.has(prop);
    },
    ownKeys() {
      return [...toolNames];
    },
    getOwnPropertyDescriptor(_target, prop) {
      return typeof prop === "string" && toolNames.has(prop) ? { configurable: true, enumerable: true, writable: false, value: undefined } : undefined;
    },
  });
  const ALL_TOOLS = Object.freeze(init.tools.map((t) => Object.freeze({ name: t.name, description: t.description })));
  const texts = Object.freeze({ ...init.texts });

  const text = (...values: unknown[]): void => io.post({ op: "text", text: values.map(renderValue).join(" ") });
  const notify = (value: unknown): void => io.post({ op: "notify", text: renderValue(value) });
  const image = (ref: unknown): Promise<unknown> => {
    if (typeof ref === "string") return request((callId) => ({ op: "image", callId, ref: { path: ref } }));
    const handle = typeof ref === "object" && ref !== null ? (ref as { image?: unknown }).image : undefined;
    if (typeof handle === "string") return request((callId) => ({ op: "image", callId, ref: { handle } }));
    return Promise.reject(new Error("image(): pass the result of tools.view_image(...) or a file path"));
  };
  const audio = (path: unknown): Promise<unknown> =>
    typeof path === "string" ? request((callId) => ({ op: "audio", callId, path })) : Promise.reject(new Error("audio(): pass a file path"));
  const store = (key: unknown, value: unknown): Promise<unknown> => {
    if (typeof key !== "string" || key === "") throw new Error("store(key, value): the key is a non-empty string");
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      json = undefined;
    }
    if (json === undefined) throw new Error(`store("${key}"): the value is not serialisable as JSON`);
    return request((callId) => ({ op: "store", callId, key, json: json! }));
  };
  const load = async (key: unknown): Promise<unknown> => {
    if (typeof key !== "string") throw new Error("load(key): the key is a string");
    const json = await request((callId) => ({ op: "load", callId, key }));
    return typeof json === "string" ? JSON.parse(json) : undefined;
  };
  const describe_tool = (name: unknown): Promise<unknown> =>
    typeof name === "string" ? request((callId) => ({ op: "describe", callId, name })) : Promise.reject(new Error("describe_tool(name): the name is a string"));
  const exit = (): never => {
    throw new ExitSignal();
  };
  const yield_control = (): never => {
    throw new Error("MOSS scripts run to the end; put long work in a background command");
  };
  const generatedImage = (): never => {
    throw new Error("generatedImage is not available in MOSS");
  };
  const consoleShim = { log: text, info: text, warn: text, error: text, debug: text };

  let body: (...a: unknown[]) => Promise<unknown>;
  try {
    body = compileExecScript(init.source);
  } catch (err) {
    io.post({ op: "error", message: errorText(err) });
    return;
  }
  const args: unknown[] = [
    tools,
    ALL_TOOLS,
    text,
    image,
    audio,
    notify,
    store,
    load,
    exit,
    setTimeout,
    clearTimeout,
    texts,
    describe_tool,
    yield_control,
    generatedImage,
    consoleShim,
  ];
  const open = (): { open?: number[]; notAwaited?: number[] } => ({
    ...(pending.size > 0 ? { open: [...pending.keys()] } : {}),
    ...(notAwaited.size > 0 ? { notAwaited: [...notAwaited] } : {}),
  });
  try {
    const value = await body(...args);
    io.post({ op: "done", ...(value === undefined ? {} : { value: renderValue(value) }), ...open() });
  } catch (err) {
    if (err instanceof ExitSignal) io.post({ op: "done", ...open() });
    else io.post({ op: "error", message: errorText(err) });
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : renderValue(err);
}
