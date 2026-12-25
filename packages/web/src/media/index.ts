// @waifucave/clover-web/media -- WebFetch's media half: an image, video, audio or HLS address saved to a file; a page's
// declared media found and saved; a video site's video through yt-dlp (at the path the host passes), WeChat Channels
// through its own resolver, a direct video link as a background download job of Range requests. Public API: everything
// exported here is covered by semver (see README.md).
//
// The host hands in everything outside this package: the fetch (which must keep its own network guard), the temp folder,
// the blocked-domain list, the size caps, the sign-in seam and the helper programs' paths. Nothing here carries, downloads
// or looks for a program, and the root entry (`@waifucave/clover-web`) does not import this one.
export * from "./contract.ts";
export * from "./media.ts";
export * from "./video.ts";
export * from "./jobs.ts";
export * from "./direct.ts";
export * from "./extract/programs.ts";
export * from "./extract/seam.ts";
export * from "./extract/types.ts";
export * from "./extract/resolve/index.ts";
export * from "./extract/resolve/ytdlp.ts";
export {
  businessFailure,
  chooseVariant,
  extractVariants,
  type MediaVariant,
  checkSession,
  classifyBusinessError,
  parseShareLink,
  type ParsedShareLink,
  type WeChatState,
} from "./extract/resolve/wechat.ts";
export * from "./extract/util/download.ts";
export * from "./extract/util/partials.ts";
export * from "./extract/util/run.ts";
export * from "./extract/media/ffmpeg.ts";
export * from "./document.ts";
export * from "./posts/index.ts";
export * from "./captions.ts";
export * from "./video-document.ts";
