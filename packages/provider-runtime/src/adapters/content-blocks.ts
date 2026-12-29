// Phase 6 Task 6 (Lane B): content-block traversal that does not stop at the top level.
//
// WHY THIS EXISTS. `ContentBlockLike.tool_result.content` is `string | ContentBlockLike[]` (R6-3),
// and P3-M's multimodal `Read` is the shape that fills it: derived-shapes item (f) records the pin's
// own prose that extracted page images are delivered SOLELY as image blocks in the model-facing
// `tool_result` content. So the interesting images in a real history are NESTED, and a capability
// gate written as `message.content.some(b => b.type === "image")` sees none of them — it passes a
// non-vision model a request the endpoint will reject, which is precisely the upstream failure the
// pre-request gate exists to prevent.
//
// Both families' serializers already recurse when they BUILD the wire block; only the gates did not.
// One traversal, used by both, so the two can never disagree about what a message contains.
import type { ContentBlockLike, TurnRequest } from "../types.ts";

/**
 * How deep the walk goes.
 *
 * `tool_result.content` can nest a `tool_result` at the type level, and a cyclic or absurdly deep
 * structure would otherwise be a stack overflow reachable from history. Real content is one level
 * deep; the bound is a backstop, not a limit anyone should meet.
 */
const MAX_BLOCK_DEPTH = 8;

function blocksOf(content: string | ContentBlockLike[]): ContentBlockLike[] {
  return typeof content === "string" ? [] : content;
}

/** Every `image` block in `content`, including those nested inside a `tool_result`, in wire order. */
export function collectImages(content: string | ContentBlockLike[], depth = 0): Array<Extract<ContentBlockLike, { type: "image" }>> {
  if (depth >= MAX_BLOCK_DEPTH) return [];
  const out: Array<Extract<ContentBlockLike, { type: "image" }>> = [];
  for (const block of blocksOf(content)) {
    if (block.type === "image") out.push(block);
    else if (block.type === "tool_result") out.push(...collectImages(block.content, depth + 1));
  }
  return out;
}

/** True when `content` carries an image ANYWHERE — the capability gate's real question. */
export function containsImage(content: string | ContentBlockLike[]): boolean {
  return collectImages(content).length > 0;
}

/**
 * The picture types a provider reads, where it doesn't read every one Winter delivers (PNG, JPEG, GIF, WebP).
 * xAI: "JPEG, PNG, WebP, and ICO" (https://docs.grok.com/developers/model-capabilities/images/understanding).
 */
const PICTURES_READ: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  ["xai", "xai-oauth"].map((id) => [id, new Set(["image/png", "image/jpeg", "image/webp", "image/x-icon"])]),
);

/**
 * `req` with each picture `providerId` doesn't read put as a note, tool results included. The picture stays in the
 * history, so sending it would have this turn and every later one refused.
 */
export function withReadablePictures(req: TurnRequest, providerId: string): TurnRequest {
  const read = PICTURES_READ.get(providerId);
  // A host's own spelling (`image/jpg`, capitals) is the same type, and goes to the provider under its standard name.
  const standard = (type: string): string => type.toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
  const changed = (type: string): boolean => read !== undefined && (standard(type) !== type || !read.has(type));
  if (read === undefined || !req.messages.some((m) => collectImages(m.content).some((i) => changed(i.source.media_type)))) return req;
  const walk = (blocks: ContentBlockLike[], depth: number): ContentBlockLike[] =>
    blocks.map((block) => {
      if (block.type === "image" && changed(block.source.media_type)) {
        const type = standard(block.source.media_type);
        if (read.has(type)) return { ...block, source: { ...block.source, media_type: type } };
        return { type: "text", text: `[an ${type} picture was here; this provider doesn't read that type, so convert it to PNG and read it again to see it]` };
      }
      if (block.type === "tool_result" && Array.isArray(block.content) && depth < MAX_BLOCK_DEPTH) return { ...block, content: walk(block.content, depth + 1) };
      return block;
    });
  return { ...req, messages: req.messages.map((m) => (typeof m.content === "string" ? m : { ...m, content: walk(m.content, 0) })) };
}
