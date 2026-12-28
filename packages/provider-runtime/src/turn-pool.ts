import os from "node:os";

// Keep addresses in memory only. Link-local addresses can outlive a change of
// Wi-Fi and say nothing about the path to a remote model.
export function networkAddresses(): string[] | undefined {
  try {
    return Object.values(os.networkInterfaces()).flatMap(list => (list ?? [])
      .filter(a => !a.internal && !/^(?:169\.254\.|fe[89ab][0-9a-f]:)/i.test(a.address))
      .map(a => a.address));
  } catch {
    return undefined;
  }
}

export function lostNetwork(original: string[] | undefined, now: string[] | undefined): boolean {
  return !!original?.length && now !== undefined && !original.some(address => now.includes(address));
}

// The pinned Bun has FetchSession; the package's older bun-types does not.
// session is passed to the usual fetch, never around a host's transport.
interface Session { close(): void }
type SessionConstructor = new () => Session;
type Pool = { session: Session; addresses: string[] | undefined; heard: number };
const MAX_ORIGINS = 64;
const MAX_IDLE_MS = 30_000;

/** Internal to boundedFetch and the keyed bridge. Never a wire header. */
export const freshTurn = Symbol("freshTurn");

// Use the two existing body readers to observe activity, without buffering a
// second copy of the stream or changing how fast either reader pulls.
const activity = new WeakMap<Session, () => void>();
export function turnActivity(init: RequestInit): (() => void) | undefined {
  return "session" in init ? activity.get(init.session as Session) : undefined;
}

/** Replacing the session isolates *all* old sockets, including ones still
 * serving other turns. A single keepalive:false would leave the rest of
 * Bun's idle pool available for about five minutes. */
export class TurnPools {
  private readonly pools = new Map<string, Pool>();

  private retire(origin: string): void {
    const old = this.pools.get(origin);
    this.pools.delete(origin);
    old?.session.close();
  }

  async send(
    origin: string, addresses: string[] | undefined, retry: boolean,
    send: (options: { session: Session } | { keepalive: false }) => Promise<Response>,
  ): Promise<Response> {
    const Session = (globalThis as { Bun?: { FetchSession?: SessionConstructor } }).Bun?.FetchSession;
    // Older runtimes without session isolation retain the safe single-use path.
    if (!Session) return send({ keepalive: false });
    const now = Date.now();
    let pool = this.pools.get(origin);
    if (pool && (retry || now - pool.heard >= MAX_IDLE_MS || now < pool.heard || lostNetwork(pool.addresses, addresses))) {
      this.retire(origin);
      pool = undefined;
    }
    if (!pool) {
      if (this.pools.size >= MAX_ORIGINS) this.retire(this.pools.keys().next().value!);
      pool = { session: new Session(), addresses, heard: now };
      const current = pool;
      activity.set(current.session, () => { current.heard = Date.now(); });
    }
    this.pools.delete(origin);
    this.pools.set(origin, pool);
    try {
      const response = await send({ session: pool.session });
      pool.heard = Date.now();
      return response;
    } catch (err) {
      // An older request finishing late cannot retire its replacement.
      if (this.pools.get(origin) === pool) this.retire(origin);
      throw err;
    }
  }
}
