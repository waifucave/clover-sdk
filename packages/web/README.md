# `@waifucave/clover-web`

Web search and web fetching for agents, with the SSRF guard built in: Winter's own `WebSearch` and
`WebFetch` internals as a standalone library. It is what Winter's runtime itself uses, so there is one
copy of the code.

- **`fetchWebPage(url, options)`** fetches a page and hands back markdown (HTML, with the page's title
  and links), text, or a binary flag (or, opted in, the bytes). With `privateAddressPolicy: "deny"` -- the default -- no request can reach loopback, the LAN,
  link-local, CGNAT, multicast, cloud metadata or this machine's own addresses, on any hop, whatever
  the URL looks like or the name resolves to.
- **`createExaSearchClient(options)`** searches through Exa's hosted MCP server: anonymous tier first,
  your API key as fallback, with a circuit breaker and a pacer.
- **`buildWebFetchDigestRequest({ text, prompt })`** builds the exact digest prompt Winter's WebFetch
  sends its model; you make the model call.
- **`@waifucave/clover-web/media`**, a second entry: WebFetch's media half. An image, video, audio or HLS
  address saved to a file; a page's declared media found and saved; a video site's video through yt-dlp
  at the path you pass; a direct video link as a background download job. See [The media entry](#the-media-entry).

ESM only. Runs under **Node >= 20** and **Bun >= 1.3**. **No runtime dependencies** -- only `node:*`
built-ins (`http`, `https`, `dns`, `zlib`, `stream`, `os`).

## Install

### From public npm (anyone)

```sh
npm install @waifucave/clover-web
```

Nothing else is needed: the `@waifucave` scope is public on npm.

### From GitHub Packages (the `waifucave` org)

GitHub Packages needs the scope pointed at it and an authenticated read, even for a public package.
In your project's `.npmrc`:

```
@waifucave:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

…with `GITHUB_TOKEN` in the environment — a personal access token carrying `read:packages`, never a
literal in the file. Then `npm install @waifucave/clover-web` as usual.

**The published package contains COMPILED OUTPUT ONLY.** The tarball ships `dist/` — the bundled
JavaScript and the `.d.ts` declarations — plus `README.md` and `LICENSE`. The TypeScript sources live
at <https://github.com/waifucave/clover-sdk> (`packages/web`).

## Fetching a page

```ts
import { fetchWebPage, MemoryWebFetchCache } from "@waifucave/clover-web";

const cache = new MemoryWebFetchCache(); // optional; one per tenant
const page = await fetchWebPage(urlFromAUser, { signal, timeoutMs: 20_000, maxBytes: 2 * 1024 * 1024, cache });
if (!page.ok) {
  // page.code: "private_address" | "invalid_url" | "blocked_domain" | "timeout" | ... ; page.message is safe to show
} else {
  page.kind; // "html" | "text" | "binary"
  page.text; // HTML converted to markdown; "" for binary
  page.title; // HTML: the <title>, else the first <h1>
  page.links; // HTML: [{ text, url }] in the order the links appear in page.text
  page.truncated; // the body hit maxBytes (or the HTML hit the converter's 1,048,576-character cap)
}
```

**Title and links (HTML only).** `title` is the first `<title>` with text, else the first `<h1>` with
text, whitespace collapsed, at most 300 characters (`WEB_PAGE_TITLE_MAX_CHARACTERS`). `links` is always
present on an HTML page (possibly empty): one `{ text, url }` per distinct URL, **in the order its
`[text](href)` appears in `text`** -- so "link 3" is the third distinct link a reader of `text` meets.
Each `url` is absolute (resolved against `finalUrl`; `<base href>` is not applied), `http:`/`https:`
only, at most 2,000 characters; a URL repeated in the page is listed once, at its first appearance,
with that appearance's text (link and image syntax and `**` removed; trimmed, at most 200 characters; an icon-only
link falls back to its `title`, then its `aria-label`). At most 500 links (`WEB_PAGE_MAX_LINKS`). Anchors inside `script`,
`svg`, `template` and the other discarded subtrees are not links. A page served from `cache` keeps both
(an HTML entry stored without links -- by 0.0.58, or by a cache that drops unknown fields -- is
treated as a miss and fetched again). A cut entry without `cutAt` is one too, unless its text shows that
the call would get no more.
`convertFetchedHtmlPage(html)` is the conversion alone: `convertFetchedHtml`'s text, the title and the
raw `anchors` (unresolved, repeats included).

**Binary bodies.** By default a binary body is `kind: "binary"` with `text: ""`. Pass
`binary: "bytes"` to also get it as `bytes: Uint8Array`, with its `contentType` -- capped by `maxBytes`
like any body (`truncated: true` when cut under `onOverflow: "truncate"`). Binary bodies are never cached.

Nothing here throws for an expected failure: every refusal and every network outcome is a typed
`{ ok: false, code, message, ... }`. Only a programming error (a bug) can throw.

### Options (`fetchWebPage` and `fetchWebResource`)

| Option | Default | |
| --- | --- | --- |
| `privateAddressPolicy` | `"deny"` | `"deny"` unless EXACTLY `"allow"` is passed: any other value, `undefined` included, is deny. |
| `signal` | none | Aborts the whole fetch (`code: "aborted"`). |
| `timeoutMs` | 60 000 | Per hop: DNS, connect, headers and body together (`code: "timeout"`). |
| `maxBytes` | 10 MiB | Cap on the decoded body. |
| `maxEncodedBytes` | 2 MiB | Cap on the compressed bytes of a `Content-Encoding` body (gzip, deflate, br). |
| `onOverflow` | `"truncate"` | `"truncate"` keeps the first `maxBytes` (`truncated: true`); `"fail"` returns `too_large`. |
| `followRedirects` | `"any"` | `"any"`, `"same-host"` (same scheme, port and host, a `www.` prefix ignored), or `(from: URL, to: URL) => boolean`. Every followed hop is re-validated in full. A redirect not followed is `redirect_not_followed` with the target (userinfo removed) in `location`. |
| `maxRedirects` | 10 | Then `too_many_redirects`. A non-negative integer; values above `WEB_FETCH_MAX_REDIRECTS_CEILING` (20, exported) are clamped to it, and a non-integer, negative or non-finite value uses the default. |
| `blockedDomains` | `[]` | Hosts never fetched on any hop (suffix match on a label boundary: `example.com` blocks `docs.example.com`, not `notexample.com`). |
| `userAgent` | `winter-web (+https://github.com/waifucave/clover-sdk)` | |
| `cache` (`fetchWebPage` only) | none | Any `WebFetchCache` (`get`/`set`, sync or async). `MemoryWebFetchCache` is a TTL (15 min) + byte-weighted LRU (50 MiB). A cache that throws, or does not answer within `timeoutMs` or before the `signal`, is a miss. A page stored whole is served whatever the limits; one that was cut short (`truncated`) is fetched again when the call allows more than it was cut at (the entry's `cutAt`). |
| `binary` (`fetchWebPage` only) | `"flag"` | `"bytes"` returns a binary body as `bytes`. |
| `resolveHost`, `transport`, `connectBudgetMs` | system resolver, `node:http(s)`, 10 s | Advanced; tests use them. A custom `transport` is only ever handed validated addresses. |

`fetchWebResource(url, options)` is the same fetch returning the raw decoded `body: Uint8Array`
instead of page text. `checkHostAllowed(host, options)` applies the hop rules to a host without
fetching it.

### Failure codes

`invalid_url` (with `reason`: `unparseable`, `too-long`, `embedded-credentials`,
`single-label-hostname`, `unsupported-scheme`), `blocked_domain`, `private_address` (with `reason`),
`unresolvable`, `redirect_not_followed`, `too_many_redirects`, `http_error` (with `status`, the fixed
reason phrase as `statusText`, and `retryAfter`, the `Retry-After` seconds as a string of digits, when
the server sent a number), `too_large` (`limit`: `decoded` | `encoded`), `unsupported_encoding`,
`timeout`, `aborted`, `network_error` (with `detail`: an error CODE such as `ECONNREFUSED` or
`ERR_TLS_CERT_ALTNAME_INVALID`, never an error message).

No message or field ever carries URL userinfo, a proxy URL or credential, or server-controlled status
text.

## The SSRF guard

Under `"deny"`, for EVERY hop -- the first request and each redirect -- before a byte is sent:

1. **The URL.** `http` is upgraded to `https` (every hop). Refused: anything but http(s), URLs over
   2000 characters, URLs with userinfo, hostnames with fewer than two labels (so `localhost` and every
   IPv6 literal are unfetchable at all).
2. **`blockedDomains`.**
3. **The host, lexically.** An IPv4 literal in ANY notation (`2130706433`, `0177.0.0.1`, `0x7f.1`,
   `127.1`, a trailing dot) is parsed to its bytes and judged like `127.0.0.1`; a numeric-looking host
   that is not a valid literal is refused; `localhost`, `*.localhost`, `local`, `*.local` are refused
   by name, without a lookup; a zone id is refused.
4. **The resolution -- once.** Every address the name resolves to is classified. ANY non-public answer
   refuses the hop: a mixed answer (a public A record and a private AAAA, or two A records) is refused
   as a whole. No answer, or a resolver error, is `unresolvable`.
5. **The connection is pinned.** The socket is opened to the validated address itself, never to the
   name, so nothing resolves the name a second time: a DNS-rebinding answer after the check has nothing
   to act on. The name travels only as the `Host` header and the TLS server name -- certificates are
   validated against the HOSTNAME, as usual (`rejectUnauthorized` is never turned off). Each resolved
   address is tried in order with a 10 s connect budget; one is abandoned only before any response.

**What counts as non-public.** IPv4: 0/8, 10/8, 100.64/10 (CGNAT), 127/8, 169.254/16 (link-local,
169.254.169.254 metadata), 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15,
198.51.100/24, 203.0.113/24, 224/4 (multicast), 240/4 and the broadcast address. IPv6: everything
outside 2000::/3, plus fc00::/7 (unique-local, fd00:ec2::254 metadata), fe80::/10, fec0::/10,
ff00::/8, 100::/64, 2001:db8::/32, 3fff::/20, the ORCHID blocks and 64:ff9b:1::/48. IPv4 EMBEDDED in
IPv6 is judged by the IPv4 address it carries: IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`),
IPv4-compatible, IPv4-translated, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`) and Teredo (both the
server and the client address). And any address on one of this machine's own network interfaces.

**How the pinning is enforced, per runtime.** The default transport is `node:http`/`node:https`, the
same code under both runtimes:

- **Node.** The request's `host` is the validated IP literal, so Node's `net` performs no resolution;
  the `lookup` option is pinned to that address as well; and the socket's `remoteAddress` is checked
  against it when the TCP connection comes up -- before the TLS handshake and before any request
  byte -- destroying the request on a mismatch. `agent: false`: no socket is pooled or reused across
  hops. Node's `http`/`https` never consult `HTTP(S)_PROXY` for such a request (also with
  `NODE_USE_ENV_PROXY=1`, tested).
- **Bun.** The same request: an IP-literal `host` (Bun's client does not resolve a literal) and the
  pinned `lookup`. Bun's client exposes no `remoteAddress`, so the post-connect comparison is not
  available there; the first two hold. **Bun's `node:http` honours `HTTPS_PROXY`/`HTTP_PROXY`.** The
  proxy is then handed the pinned literal (`CONNECT 93.184.216.34:443`), never the hostname, so it has
  no name to re-resolve and can reach only the address that was validated, with TLS end to end to the
  origin. Proxy credentials stay inside the runtime: this package never reads the proxy URL, and every
  failure reports an error code, never a message. A proxy that allowlists by hostname may refuse an
  IP-literal `CONNECT`; that surfaces as `http_error` or `network_error`.

Under `"allow"`, private addresses are fetched like any other (still only over https, still pinned).

A cache hit is re-checked before it is served: the blocked domains and, under `"deny"`, the input host
and the cached final host (lexically and by resolution).

## The digest request

```ts
import { buildWebFetchDigestRequest } from "@waifucave/clover-web";

const { system, messages } = buildWebFetchDigestRequest({ text: page.text, prompt: "What does this page say about pricing?" });
// system is undefined (the digest pass has no system prompt); messages is one user message.
```

The page text is capped at 100,000 characters (`[Content truncated due to length...]` appended).
`guidelines: "permissive"` selects the documentation-host guidelines instead of the default strict
ones (quote limits, no lyrics). `url` is accepted but not part of the prompt -- Winter's prompt does not
include it.

## Searching (Exa)

```ts
import { createExaSearchClient, createExaBackendState } from "@waifucave/clover-web";

const search = createExaSearchClient({
  resolveKey: async () => process.env.EXA_API_KEY, // asked only when the free tier is exhausted
});
const result = await search.search({ query: "bun 1.4 release notes", numResults: 5, includeDomains: ["bun.com"], recentDays: 30 }, { signal });
if (result.ok) {
  for (const r of result.results) r.url, r.title, r.publishedDate, r.text, r.highlights;
} else {
  result.code; // "quota_exhausted" | "rate_limited" | "key_rejected" | "key_unreadable" | "unavailable" | "backend_error" | "timeout" | "aborted" | "blocked_domains"
}
await search.close();
```

- **Anonymous first.** The free tier is tried first; `resolveKey` is called only after it answers
  rate-limited (or refuses anonymous access), and a found key is kept for the client's lifetime. It may
  return a string, `undefined`/`null` (no key), or `{ status: "found", key } | { status: "missing" } |
  { status: "unreadable", message }`; a throwing resolver reads as `key_unreadable`.
- **The key travels only in the `x-api-key` header** -- never in the URL, never in a result or a
  message (backend text that echoes it is scrubbed) -- and the keyed connection never follows a
  redirect.
- **The circuit breaker.** After a rate-limited answer the anonymous tier is skipped for 10 minutes,
  then re-probed; with no key and the breaker open the answer is `quota_exhausted` (with
  `retryAfterMs`) without touching the network. **The pacer** spaces anonymous call starts 500 ms
  apart. Both live in an `ExaBackendState` (no credential in it): every client shares
  `sharedExaBackendState` unless you pass `state: createExaBackendState()` to scope it.
- **Published-date filters.** `startPublishedDate` / `endPublishedDate` take `YYYY-MM-DD` (sent as
  is) or an ISO 8601 date-time **with `Z` or an offset** (sent as its UTC ISO string; one without an
  offset is refused, since it would be read in the host's time zone), years 1000-9999; `recentDays: n`
  means "published in the last n days" (with `startPublishedDate` as well, the later start wins). A date
  filter, like a domain filter, runs on Exa's advanced search tool. An invalid filter -- an unparseable
  or impossible date, a `recentDays` that is not a positive number, a start after the end -- **rejects
  with a `TypeError`** before any request: it is the caller's error, not a search failure.
  `publishedDate` is on each result when Exa sends one.
- `text` is the best excerpt (the highlights joined, else the summary, else the page text), at most
  1,200 characters; `numResults` is clamped to 1..20 (default 8). `blockedDomains` on the client is
  excluded from every search and filtered out of every result.
- The default transport is a minimal MCP Streamable HTTP client on the platform `fetch` (JSON and SSE
  responses, size-capped). A host with its own MCP client passes `transport` (`ExaTransport`).

## The media entry

`@waifucave/clover-web/media` is what MOSS's `WebFetch` saves media with, moved here so any host gets it. The
root entry does not import it. It ships **no programs**: it never carries, downloads or looks for yt-dlp,
deno, ffmpeg or ffprobe. You pass their paths, and without them a video site's address answers
`{ kind: "unavailable" }`. Nothing GPL is in this package; the programs are separate programs a host supplies
(their licences: [THIRD-PARTY.md](./THIRD-PARTY.md); the ported engine's: [NOTICE](./NOTICE)).

```ts
import { findMedia, planPageMedia, saveResponse, savePageMedia, statFree, videoCapBytes, viaDirect, viaYtDlp, type MediaCtx } from "@waifucave/clover-web/media";

const ctx: MediaCtx = {
  fetch: hostFetch,                 // (url, init?, { download?: true }) => Response; it keeps your own network guard
  signal, cancelled: () => userCancelled,
  blocked: () => myBlockedDomains,  // checked, with the shipped list, before ANY request for a media address
  tmpDir, freeBytes: statFree,      // files are written there; a save stops under 2 GB free
  videoCap: videoCapBytes(maxVideoMB), written: new Set(),
  words: { app: "MyApp", limitPlace: "MyApp's settings" }, // optional: your name in the answers
};
const plan = planPageMedia(findMedia(html, false), pageUrl, "auto", ctx.blocked(), ctx.words);
const { saved, notes } = await savePageMedia(ctx, plan, "auto"); // 1 video + 4 images ("all": 3 + 10)
const video = await viaYtDlp(ctx, videoPageUrl, {}, { programs: () => myPrograms /* or undefined */, signIn: mySeam });
```

- **What the host passes.** The fetch (it must refuse private addresses on every hop: `fetchWebResource`'s
  rules, or your own); the temp folder and `freeBytes`; the blocked-domain list; the size caps (`videoCap`,
  `videoLimit`, `VideoOptions.maxRequestBytes`, default 2 GiB, and `requestMaxMs`, default nine minutes);
  the sign-in seam (`SignInSeam`; asked once a call, after a site refused the video, its page or its captions:
  a sign-in wall, a 403, a 429; left out, a site that wants the person's sign-in is said to need it, and
  nothing is tried); the helper programs (`programs: () => Programs | undefined`); its own words (`words`).
- **What it keeps, unchanged from MOSS.** Every address is upgraded to https and checked against the
  unfetchable list and the blocked domains before any request, a playlist's every part and a page's every
  media address included. A save is refused or stopped when the temp folder's disk would have under 2 GB:
  looked at before it starts (against its size, when that is known) and as it is written. For a yt-dlp or WeChat video
  that is every second, with the room yt-dlp's merge will take counted; a step of its own that yt-dlp has handed to
  ffmpeg runs to its end.
  Download jobs remove only the paths they recorded, each after an `lstat` and never through a link.
  A run kills only the child it started.
- **Results.** A saved file is `{ link: { type: "resource_link", uri, name, mimeType }, kind, type, bytes,
  durationSec?, detail?, url }`; `describeSaved(saved)` is the one line MOSS shows. A refusal is a
  `MediaError` (or a `{ kind: "stopped", text }`) whose text goes to the model as it stands.
- **Node.** Runs under Node >= 20 as well as Bun.

### Documents: one address as one markdown file

A host that writes what it fetched to a file uses the documents: whole, uncut markdown with facts beside it
(`{ markdown, facts: { kind, site, title, images, comments, transcript, video, notes, cut } }`). Nothing is saved by a
document; an image in it is an address the agent can pass back to be saved.

- `pageDocument(html, url)`: the page with links and images absolute, an image's lazily loaded address (`data-src`,
  `srcset`, ...) found.
- `readPost(ctx, url)` / `isPostAddress(url)`: a post from the site's own public answer, no account and no key:
  Bluesky (everything: parent, quote, full-size images, video playlist, replies), X (oEmbed: author, day, text, short
  links expanded, public picture addresses from X’s embed or metadata when available, a note when withheld, no replies), Reddit (oEmbed: title, author, community;
  body, score and comments need a sign-in and are said to). `undefined` when no reader takes the address.
  X's short links are expanded from t.co's redirect: the host's fetch must honour `redirect: "manual"` or give the
  final address as `Response.url`, or they stay short. `isWeChatArticle(url)` tells a WeChat article (a page) from a
  WeChat Channels video, since `isWeChatHost` takes both.
- `videoDocument(ctx, url, { programs })`: a video's page through one yt-dlp info run, nothing downloaded: description,
  counts, chapters, comments (YouTube: the first 100 top-level with one level of replies), transcript from the captions.
- **The transcript.** `captionTracks(info)` puts the language spoken before any translation (a person's captions before
  the site's own; the site's language by its family, so `en-US` finds `en-orig`). A track that answers 429 or a 5xx, or
  that the network loses, gets one second try after two seconds, then the next track; three tracks at most. Refused (401,
  403, 429), it is read once more with the person's sign-in when `signIn` is passed: yt-dlp writes that one track with
  the site's cookies (proven on recorded answers and, without cookies, against YouTube; not yet with a real sign-in
  against a real 429). Then one translation, said to be one. With none, a note names what was tried. `viaYtDlp` asks for
  the captions as soon as the video is known, while it downloads.
- `viaYtDlp(ctx, url, want, { ..., document: {} })`: the file and the document from ONE yt-dlp read (the download's info
  run gathers the comments; the result carries `document`).
- `viaWeChat` includes the available description, author and date as a document. Both `viaWeChat` and `viaDirect` save a file. `audioOnly` copies its sound track out with the host's ffmpeg
  (`programs().ffmpegDir`; stream copy, never a re-encode) and removes the video file. `maxHeight` and `fps` apply only
  where the site offers several versions (the WeChat resolver's `extractVariants`/`chooseVariant` seam; today the site
  route returns one). Whatever could not be applied is named in `settingsNotApplied`, and the full file is kept.
- Several addresses at once: documents keep no state between calls; what they share is the download-job manager (one
  job per address and settings, by design) and yt-dlp's cache folder under the temp folder. Saved files get unique
  names. `buildWebFetchMultiDigestRequest({ documents: [{ url, title?, text }], prompt })` asks one question over several
  documents: each numbered with its title and address, the 100,000-character budget shared fairly, a note where one
  was cut; one document gives exactly `buildWebFetchDigestRequest`'s request.

## The sign-in entry

`@waifucave/clover-web/signin` uses the person's own sign-in for a site, after the site refused without it (never
before). It runs as the person, so it is its own entry: the root and media entries never import it, and nothing in the
package calls it. A host wires it into the media entry's seam:

```ts
import { signInSeam, tempFiles, WeChatSession, runLocally } from "@waifucave/clover-web/signin";

const machine = { platform: process.platform, outside: runLocally, files: tempFiles(myTempDir), nowSec: () => Math.floor(Date.now() / 1000), ytDlp: "/path/to/yt-dlp", words: { app: "MyApp", tool: "WebFetch" } };
const announce = async (text: string) => showThePerson(text); // runs before any browser is read
const seam = signInSeam({ ...machine, announce, cookieFetch: myCookieFetch, wechat: new WeChatSession({ ...machine, announce, fetch: myCookieFetch }) });
await viaYtDlp(ctx, url, want, { programs, signIn: seam });
```

- `outside` runs a program as the person (MOSS passes its plugin API's `outside.run`; `runLocally` runs it directly).
  The browser's store is read by yt-dlp (`--cookies-from-browser`), so the entry reads no database and decrypts
  nothing, under Node and Bun alike. Safari is never read; at most one read may ask for the Keychain.
- `announce` is told before any read (on a Mac the browser's store may ask for the Keychain). Without it, or when it
  fails, nothing is read and the answer says so.
- Asked for a video's captions alone (`cookies(url, "captions")`), it opens no sign-in page when the browser has none
  for the site: the answer says so.
- Only the refused site's cookies leave a read (`siteCookies`); the one temp jar is removed before it answers, and no
  cookie value reaches a line, a note or an error.
- `WeChatSession` gives WeChat Channels its yuanbao.tencent.com session: a configured one, the one this process last
  got, then the person's browser (when yuanbao refused those, or there are none: then on the first call, after
  `announce`); with none there, yuanbao opens in that browser and the
  answer says to call again. Every yuanbao call that carries the session goes through its `fetch`; the video's own
  download goes through the public fetch with no cookie.
- `cookieFetch`: a post reader's retry with the person's cookies. Reddit retries its post JSON once with them after a
  refusal (401 or 403; not proven against Reddit yet: it needs a signed-in check). With `cookieFetch` passed, a Reddit
  post a signed-out reader is refused runs `announce` and a browser read; leave it out to turn that off. X never asks.

## Supported public API and versioning

**What is supported.** Every name exported from `@waifucave/clover-web` and `@waifucave/clover-web/media`,
with the types it declares.
The core is `fetchWebPage`, `fetchWebResource`, the `WebFetchFailure` codes, `WebFetchCache` /
`MemoryWebFetchCache`, `buildWebFetchDigestRequest`, `createExaSearchClient` with its result and
failure codes, and `createExaBackendState` / `sharedExaBackendState`. The rule helpers
(`classifyAddress`, `classifyHostnameLexically`, `isDomainBlocked`, `upgradeToHttps`, ...), the
transports (`createNodeWebFetchTransport`, `createExaMcpHttpTransport`) and their interfaces are
exported for hosts that need them, under the same rules. Anything reached by a deep path (`dist/...`)
is not supported.

**How versions move.** This package is released in lockstep with the rest of the repository, from one
`VERSION`, and every release has a `CHANGELOG.md` entry. While versions are `0.0.x`:

- a release may ADD exports, options, result fields, failure codes and refusal reasons at any time --
  a host that handles an unknown `code` as a generic failure is never broken by one;
- the guard may become STRICTER in any release (a newly refused range, notation or redirect shape)
  -- that is a security fix, not a break;
- a change that can break a host using the supported surface -- a removed or renamed export, a changed
  signature, a narrowed union, a changed default -- ships only under a **"Breaking for winter-web
  hosts"** heading in that release's CHANGELOG entry, naming what to do instead;
- a supported export is deprecated for at least one release before it is removed, unless the removal
  closes a security problem.

Pin an exact version and read the CHANGELOG entry before moving it.

## License

MIT. See [LICENSE](./LICENSE). The media entry's video engine is ported from waifucave's own `video-extract-mcp`
(MIT); its notice is in [NOTICE](./NOTICE), and the programs a host may run through it are described in
[THIRD-PARTY.md](./THIRD-PARTY.md).
