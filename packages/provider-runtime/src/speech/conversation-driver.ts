// What one provider's protocol does for `openConversation` (conversation.ts has the call and what every conversation shares: the sound's clock, the time, the
// price, the end). A driver reads the provider's messages and tells `Told`; the call hands it the person's sound and the host's answers.
import type { ConversationModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ConversationAsk, ConversationAnswer, ConversationAnswered, ConversationRequest, ConversationWords } from "./conversation.ts";
import type { Frame, LineEnd } from "./line.ts";

export interface Told {
  send(f: Frame): void;
  /** Sent at once, also before it is ready: for a provider that wants to speak first. */
  now(f: Frame): void;
  ready(info?: { rules?: string }): void;
  /** Sound to play. */
  sound(samples: Uint8Array): void;
  /** What waits to be played is thrown away. */
  stopSound(): void;
  words(w: ConversationWords): void;
  ask(a: ConversationAsk): void;
  answered(a: ConversationAnswered): void;
  ending(seconds: number): void;
  /** The provider's own count of the seconds open, so far. */
  counted(seconds: number): void;
  /** More was billed that isn't by the time. */
  paid(usd: number): void;
  /** Something was refused. `code`: the provider's word for it, never its message. `fatal`: its connection closes next, and that is why. */
  trouble(code: string, fatal?: boolean): void;
  /** The provider said it is over. `code`: why, when it isn't by our own wish or its time. */
  over(why: "finished" | "time" | "cut", code?: string): void;
}

export interface Driver {
  url: string;
  headers: Record<string, string>;
  /** Its connection carries bytes. */
  bytes: boolean;
  /** What it is sent once its connection is open. Absent: the driver waits for the provider's first word and sends it then (`Told.now`). */
  first?: Frame;
  /** The person's sound: whole samples at `CONVERSATION_RATE`, 20 to 100 ms of it. */
  sound(samples: Uint8Array): Frame;
  frame(f: Frame): void;
  answer(ask: string | undefined): ConversationAnswer;
  /** Absent: this model says only what it is given. */
  note?(text: string, ask: string | undefined): void;
  hush(): void;
  /** What tells the provider to end; absent, the connection is closed. */
  bye?: Frame;
  /** What a closed connection's code means, where it means something. */
  closed(end: LineEnd): { why: "time" } | { why: "cut"; code: string; billing?: true } | undefined;
  /** The conversation ended: answers still open are told, timers go. */
  end(): void;
}

export type DriverMaker = (m: ConversationModelDescriptor, base: string, req: ConversationRequest, told: Told) => Driver;

/** Sound both ways, whatever the microphone's rate. */
export const CONVERSATION_RATE = 24_000;
export const isText = (v: unknown): v is string => typeof v === "string";
/** A provider's word for what went wrong, short and printable: never its message, which could hold anything. */
export const word = (v: unknown): string => (isText(v) || typeof v === "number" ? String(v).replace(/[^\w .-]/g, "").slice(0, 60) : "") || "error";
export const bearer = (k: string | undefined): Record<string, string> => (k === undefined ? {} : { authorization: `Bearer ${k}` });
export const ws = (base: string): string => base.replace(/^http/, "ws");

/** The first part of a text that `fits`, cut after a sentence, else at a space, else between two characters; and what is left. `fits` must hold for shorter texts too. */
export function cutWhere(text: string, fits: (part: string) => boolean): [string, string] {
  if (fits(text)) return [text, ""];
  const chars = [...text];
  let low = 1, high = chars.length;
  while (low < high) { const mid = (low + high + 1) >> 1; if (fits(chars.slice(0, mid).join(""))) low = mid; else high = mid - 1; }
  const most = chars.slice(0, low).join("");
  const stop = Math.max(...[...most.matchAll(/[.!?…]["'”’)]*\s|[。！？]|\n/g)].map((m) => m.index + m[0].length), 0);
  const space = most.search(/\s\S*$/) + 1;
  const at = stop > most.length / 3 ? stop : space > most.length / 3 ? space : most.length;
  return [text.slice(0, at), text.slice(at)];
}

/** A provider's message that makes no sense. */
export class Unreadable extends Error {}
