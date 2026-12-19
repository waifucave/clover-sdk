// One fetched address as ONE markdown document: a page's text with every image as a markdown image at its absolute
// address and every link absolute; a post's author, date, body, quoted or parent post, its images as addresses, its
// comments; a video's description, comments and transcript. Nothing is cut here: the host writes `markdown` to a file
// and the agent reads that file. The facts beside it are what a host needs for its short answer.
//
// Nothing is saved by a document: an image in it is an address the agent can pass back to the host, which then saves
// that file (`saveResponse`). A video's page saves its video through `viaYtDlp`, which the host calls beside it.
import { convertFetchedHtml, convertHtmlDocument, HtmlBudgetExceededError } from "../html.ts";

/** What kind of address the document was made from. */
export type DocumentKind = "page" | "post" | "video";

export interface DocumentFacts {
  kind: DocumentKind;
  /** The site's name as the reader knows it ("Bluesky", "X", "Reddit", or yt-dlp's extractor name). */
  site?: string;
  title?: string;
  /** How many image addresses `markdown` holds. */
  images: number;
  /** Comments in `markdown`: how many top-level ones are in it, with their replies, and how many the site says exist. */
  comments?: { included: number; replies: number; total?: number };
  /** Whether `markdown` holds a transcript (captions text). */
  transcript: boolean;
  /** When the post or page holds a video: the address to give `viaYtDlp` to save it (the post's or video's page, never
   *  a stream file; the stream's own address, where the site gives one, is in `markdown`). */
  video?: string;
  /** Plain lines for the host to pass on: what needs the person's sign-in, what the site does not serve, what was left out. */
  notes: string[];
  /** Set when the document is not the whole of what was fetched: what happened instead. */
  cut?: string;
}

export interface WebDocument {
  markdown: string;
  facts: DocumentFacts;
}

/** The first page of comments a reader takes: at most this many top-level comments, each with one level of replies. */
export const COMMENTS_MAX = 100;

/** One comment as a reader passes it to `renderComments`. */
export interface DocComment {
  author: string;
  /** ISO time or a day, as the site gives it. */
  date?: string;
  score?: number;
  text: string;
  replies?: DocComment[];
}

const count = (n: number): string => n.toLocaleString("en-US");

/** A block of text as a markdown quote, every line prefixed. */
export function quoteBlock(text: string): string {
  return text.split("\n").map((l) => (l === "" ? ">" : `> ${l}`)).join("\n");
}

function commentHead(c: DocComment): string {
  const bits = [c.date, c.score === undefined ? undefined : `${count(c.score)} likes`].filter((b): b is string => b !== undefined && b !== "");
  return `**${c.author}**${bits.length > 0 ? ` (${bits.join(", ")})` : ""}`;
}

/** The comments section: "## Comments (100 of 12,431)" when `total` is the site's own count, "## Comments (the first 100)"
 *  without one, and each comment with its replies indented one level. */
export function renderComments(comments: readonly DocComment[], total?: number): { markdown: string; included: number; replies: number } {
  const shown = comments.slice(0, COMMENTS_MAX);
  let replies = 0;
  const lines: string[] = [];
  for (const c of shown) {
    lines.push(`- ${commentHead(c)}: ${c.text.replace(/\n+/g, "\n  ")}`);
    for (const r of c.replies ?? []) {
      replies++;
      lines.push(`  - ${commentHead(r)}: ${r.text.replace(/\n+/g, "\n    ")}`);
    }
  }
  // With the site's own count: "100 of 12,431". Without one, only what is here is said: "the first 100".
  const of = total !== undefined ? (total !== shown.length ? `${count(shown.length)} of ${count(total)}` : count(shown.length)) : `the first ${count(shown.length)}`;
  return { markdown: `## Comments (${of})\n\n${shown.length > 0 ? lines.join("\n") : "None."}`, included: shown.length, replies };
}

/**
 * A plain page as a document: its whole text in markdown, images at their absolute (and, where the page loads them
 * lazily, real) addresses, links absolute. Nothing is fetched or saved.
 */
export async function pageDocument(html: string, url: string): Promise<WebDocument> {
  let markdown: string;
  let title: string | undefined;
  let images: string[] = [];
  let cut: string | undefined;
  try {
    const d = convertHtmlDocument(html, new URL(url));
    markdown = d.markdown;
    title = d.title;
    images = d.images;
    cut = d.cut;
  } catch (err) {
    if (!(err instanceof HtmlBudgetExceededError)) throw err;
    markdown = await convertFetchedHtml(html);
    cut = "the page's HTML was too deeply nested to convert; its raw HTML is given instead";
  }
  return {
    markdown,
    facts: { kind: "page", ...(title === undefined ? {} : { title }), images: images.length, transcript: false, notes: [], ...(cut === undefined ? {} : { cut }) },
  };
}
