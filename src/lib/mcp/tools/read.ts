import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { tagBySlug } from "@/lib/tag-data";
import { ApiError, invalid, notFound } from "@/lib/api/errors";
import { displayNameOf } from "@/lib/display-name";
import type { DocState } from "@/lib/doc-state";
import type { BlockSpan } from "@/lib/doc-text";
import { defineTool, listedName, type McpContext, type ToolResult } from "../tool";
import { parseDocRef, readableDocByParam, readableFileBySlug, refuseRef } from "../resolve";
import { isViewerFragment } from "../url";
import { DEFAULT_READ_CHARS, MAX_READ_CHARS, readBoundFor, readInput, type ReadArgs } from "../read/args";
import type { ApiTokenClient } from "@/generated/prisma/enums";
import { readDoc } from "../read/doc";
import { readPdf } from "../read/pdf";
import { allThreads, annotationByFragment, containerThreads, oneThread } from "../read/threads";
import { linksInto, readLink } from "../read/links";
import { highlightsIn } from "../read/highlights";
import { readPost } from "../read/posts";
import { runSearch } from "./search";
import { userByOldSlug } from "@/lib/user-slug";

// docs/MCP.md §15, "What `read` takes" — any MultiBlog URL on this instance,
// absolute or as a path, past slugs followed as each reading route follows
// them; and an id, for what has no URL of its own (an annotation).

/** What `include` adds to a doc or PDF read, each list paged on its own (§9, §10). */
async function containerExtras(
  ctx: McpContext,
  container: { kind: "doc"; id: string; state: DocState } | { kind: "file"; id: string; versionId: string; versionAddressed: boolean },
  args: ReadArgs,
  span: BlockSpan | null,
): Promise<ToolResult> {
  const include = args.include ?? [];
  if (include.includes("comments")) throw invalid("comments hang off a post; a doc or PDF includes annotations and links, and a doc highlights.");
  if (args.threads && !include.includes("annotations")) throw invalid('threads filters what include:["annotations"] lists.');
  if (args.links && !include.includes("links")) throw invalid('links pages what include:["links"] lists.');
  const out: ToolResult = {};
  if (include.includes("annotations")) {
    out.threads = await containerThreads(
      ctx,
      container.kind === "doc"
        ? { kind: "doc", docId: container.id, state: container.state }
        : { kind: "file", fileId: container.id, versionId: container.versionId, versionAddressed: container.versionAddressed },
      args,
      span,
    );
  }
  if (include.includes("links")) out.links = await linksInto(ctx, container, args);
  if (include.includes("highlights")) {
    if (container.kind !== "doc") throw invalid("Highlights are on docs and the notes on them; a PDF has none.");
    out.highlights = await highlightsIn(ctx, container);
  }
  return out;
}

async function readTag(ctx: McpContext, slug: string): Promise<ToolResult> {
  let tag = await tagBySlug(slug);
  if (!tag) {
    const moved = await prisma.tagSlugHistory.findUnique({ where: { slug }, select: { tag: { select: { slug: true, deletedAt: true } } } });
    if (moved && moved.tag.deletedAt === null) tag = await tagBySlug(moved.tag.slug);
  }
  if (!tag) throw notFound("That tag");
  const listing = await runSearch(ctx, { tags: [tag.slug] });
  return {
    kind: "tag",
    url: `/tag/${tag.slug}`,
    name: tag.name,
    ...(tag.description ? { description: tag.description } : {}),
    ...listing,
  };
}

/**
 * /authors/<slug>: the person's name and slug, and what search lists for
 * them. A nameless account is never read here: its slug is made from its
 * email (user-slug.ts), and the author page names nobody without a name.
 */
async function readAuthor(ctx: McpContext, slug: string): Promise<ToolResult> {
  let user = await prisma.user.findUnique({ where: { slug }, select: { name: true, slug: true } });
  if (!user) user = await userByOldSlug(slug);
  if (!user || !user.name?.trim()) throw notFound("That author");
  let listing: ToolResult;
  try {
    listing = await runSearch(ctx, { authors: [user.slug] });
  } catch (err) {
    // Not on this viewer's author picker: nothing they can read names them.
    if (err instanceof ApiError && err.code === "unknown_author") listing = { sections: [] };
    else throw err;
  }
  return { kind: "author", url: `/authors/${user.slug}`, name: displayNameOf(user), slug: user.slug, ...listing };
}

/** A bare id: an annotation's thread, a link, a doc, a file or a post — whichever kind holds it. */
async function readById(ctx: McpContext, id: string, args: ReadArgs): Promise<ToolResult> {
  const [annotation, link, doc, file, post] = await Promise.all([
    prisma.annotation.findUnique({ where: { id }, select: { id: true } }),
    prisma.anchoredLink.findUnique({ where: { id }, select: { id: true } }),
    prisma.doc.findUnique({ where: { id }, select: { id: true } }),
    prisma.storedFile.findUnique({ where: { id }, select: { id: true } }),
    prisma.post.findUnique({ where: { id }, select: { id: true } }),
  ]);
  if (annotation) return oneThread(ctx, id, args);
  if (link) return readLink(ctx, id);
  if (doc) return readDocRef(ctx, id, "", args);
  if (file) return readFileRef(ctx, id, "", args, undefined);
  if (post) return readPost(ctx, { id }, "", args);
  throw notFound("Anything with that id");
}

async function readDocRef(ctx: McpContext, param: string, fragment: string, args: ReadArgs): Promise<ToolResult> {
  const doc = await readableDocByParam(ctx.actor, param);
  if (fragment) {
    const id = await annotationByFragment({ docId: doc.id }, fragment);
    if (!id) throw notFound("An annotation with that card fragment");
    return oneThread(ctx, id, args);
  }
  return readDoc(ctx, doc, args, (state, span) => containerExtras(ctx, { kind: "doc", id: doc.id, state }, args, span));
}

/** A file at its bare address, or one version of it at the version's own (docs/PDF.md §13, "Addresses"). */
async function readFileRef(ctx: McpContext, slug: string, fragment: string, args: ReadArgs, version: number | undefined): Promise<ToolResult> {
  const file = await readableFileBySlug(ctx.actor, slug, version);
  if (fragment && !isViewerFragment(fragment)) {
    const id = await annotationByFragment({ fileId: file.id }, fragment);
    if (!id) throw notFound("An annotation with that card fragment");
    return oneThread(ctx, id, args);
  }
  return readPdf(ctx, file, args, fragment, () =>
    containerExtras(ctx, { kind: "file", id: file.id, versionId: file.versionId, versionAddressed: file.versionAddressed }, args, null),
  );
}

/**
 * How far whole:true lifts a read, for `client`: nothing to say where its
 * bound is the default's, as a `chatgpt` token's is (§21, "Which clients").
 */
function wholeClause(client: ApiTokenClient): string {
  const bound = readBoundFor(client);
  return bound > DEFAULT_READ_CHARS ? `, or pass whole:true for up to ${bound.toLocaleString("en-US")}` : "";
}

export const readTool = defineTool({
  name: "read",
  scope: "READ",
  // The bound whole:true lifts a read to is the token's client's (§21).
  description: (_who, client) =>
    `Read or open anything in MultiBlog by its URL — a doc, a PDF page or passage, a file, an annotation thread, a link, a post and its comments, a tag, an author — or an annotation by its id. Cite what you use by its URL. Dates are UTC, to the day or the minute, so an evening's edit can show as the next day. A doc comes whole up to 40,000 characters; a longer one answers with its outline (headings, block numbers, section sizes), and you then read the sections you need, by heading or a run of blocks${wholeClause(client)}. Each read carries \`version\`: send it back with a quote you anchor, or, on a doc you can edit, ask what changed \`since\` it. format:"text" gives text a quote can be copied from exactly. around:<quote> answers whether and where a quote really is, with the passage around it. include adds a doc's or PDF's annotation threads (filtered under threads, e.g. awaiting:true for the notes waiting on you) or the links into it, a doc's highlights and its notes' (the person's own marks, by id for ${listedName("unhighlight")}), or a post's comments. Reads in one turn run in parallel, so ask for several at once.`,
  input: readInput,
  output: z.looseObject({ kind: z.string().optional() }),
  readOnly: true,
  destructive: false,
  alwaysLoad: true,
  maxResultSizeChars: MAX_READ_CHARS,
  searchHint: "open url doc pdf page outline section blocks quote around thread annotation link post comment tag",
  async run(args, ctx) {
    const parsed = await parseDocRef(args.url, ctx.actor);
    switch (parsed.kind) {
      case "doc":
        return readDocRef(ctx, parsed.param, parsed.fragment, args);
      case "pdf":
        return readFileRef(ctx, parsed.slug, parsed.fragment, args, parsed.version);
      case "file":
        return readFileRef(ctx, parsed.slug, "", args, parsed.version);
      case "annotations":
        return allThreads(ctx, args);
      case "link":
        return readLink(ctx, parsed.id);
      case "post":
        return readPost(ctx, { slug: parsed.slug }, parsed.fragment, args);
      case "post-id":
        return readPost(ctx, { id: parsed.id }, parsed.fragment, args);
      case "tag":
        return readTag(ctx, parsed.slug);
      case "author":
        return readAuthor(ctx, parsed.slug);
      case "id":
        return readById(ctx, parsed.id, args);
      default:
        return refuseRef(parsed, args.url);
    }
  },
});
