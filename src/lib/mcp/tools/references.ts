import { z } from "zod";
import { onceWithin } from "@/lib/api/idempotency";
import { prisma } from "@/lib/prisma";
import { findReferences, referenceByKey } from "@/lib/reference-data";
import { readableFiles } from "@/lib/reference-files";
import { ApiError, invalid, notFound } from "@/lib/api/errors";
import { createReference, referencePath, replaceReference, resolveReferenceKey, updateReference } from "@/lib/reference-write";
import { entryText } from "@/lib/references/entry";
import { readableFile } from "../resolve";
import { defineTool, listedName, type McpContext } from "../tool";

// docs/CITATIONS.md, "MCP" — the reference library from a machine client:
// look a work up, add one with its PDF, and correct the record of one or the
// PDF it is tied to. Renaming a key and setting an abbreviation stay in the
// UI. A work's PDF is under the files' read rule, so `find_refs` and
// `update_ref` name one only to an agent whose account may read it.

const MAX_RESULTS = 20;

export const findReferencesTool = defineTool({
  name: "find_refs",
  scope: "READ",
  description:
    "Look up works in the reference library — books, articles and chapters that can be cited — by key, title, author, year, or an exact DOI or ISBN. Answers each one's key, its bibliography entry, its page, and its PDF where you may read it. Look here before adding a work: the library holds each one once.",
  input: z.strictObject({ query: z.string().min(1).max(200).describe("Words of a key, title or author's name; or a DOI or ISBN.") }),
  output: z.object({
    references: z.array(
      z.object({ key: z.string(), entry: z.string(), url: z.string(), short: z.string().optional(), pdf: z.string().optional() }),
    ),
  }),
  readOnly: true,
  destructive: false,
  searchHint: "reference citation bibliography book article work DOI ISBN library",
  async run(args, ctx) {
    const found = await findReferences(args.query, MAX_RESULTS);
    const files = await readableFiles(
      ctx.actor,
      found.flatMap((reference) => (reference.fileId ? [reference.fileId] : [])),
    );
    return {
      references: found.map((reference) => {
        const file = reference.fileId ? files.get(reference.fileId) : undefined;
        return {
          key: reference.key,
          entry: entryText(reference.item),
          url: referencePath(reference.key),
          ...(reference.short ? { short: reference.short } : {}),
          ...(file ? { pdf: `/pdf/${file.slug}` } : {}),
        };
      }),
    };
  },
});

const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Only to repeat a write on purpose: any string not used before. A repeat without one is refused as already_done.");

export const createReferenceTool = defineTool({
  name: "create_ref",
  scope: "WRITE",
  description: `Add a work to the reference library, from its CSL-JSON record. Search with ${listedName("find_refs")} first: a work already there is refused as duplicate, by its DOI or ISBN, with the key to use instead. A DOI or ISBN that fails its check is refused as invalid. Answers the key the work was given.`,
  input: z.strictObject({
    csl: z
      .looseObject({ type: z.string().optional(), title: z.string() })
      .describe(
        'A CSL-JSON item: type (book, chapter, article-journal, …), title, author and editor as [{family, given}], issued as {"date-parts": [[year]]}, container-title, publisher, publisher-place, volume, issue, page, DOI, ISBN, URL.',
      ),
    key: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe(
        "The citation key, such as radner2012 or Frank_1970: letters, digits and _, with :, . or - between them. Taken as given or refused, never altered. Made from the first author and the year when absent.",
      ),
    short: z.string().min(1).max(40).optional().describe("An abbreviation a short citation shows, such as BU."),
    file: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe("The work's PDF in MultiBlog, by its /pdf/<slug> URL or id, so a citation at a page opens it there. You must be able to read it."),
    idempotencyKey,
  }),
  output: z.object({ key: z.string(), url: z.string(), entry: z.string() }),
  readOnly: false,
  destructive: false,
  searchHint: "add reference citation bibliography book article work library",
  async run(args, ctx) {
    const { idempotencyKey: key, ...rest } = args;
    return onceWithin(ctx.token.id, "create_ref", rest, key, async () => {
      const fileId = rest.file ? (await readableFile(ctx.actor, rest.file)).id : undefined;
      const created = await createReference(ctx.actor, { csl: rest.csl, key: rest.key, short: rest.short, fileId });
      const reference = await referenceByKey(created.key);
      return { key: created.key, url: referencePath(created.key), entry: reference ? entryText(reference.item) : "" };
    }) as Promise<never>;
  },
});

/** What an answer says of a PDF: its address where the agent may read it, and that it can't otherwise. */
async function pdfNamed(ctx: McpContext, fileId: string): Promise<string> {
  const file = (await readableFiles(ctx.actor, [fileId])).get(fileId);
  return file ? `/pdf/${file.slug}` : "a PDF you can't open";
}

export const updateReferenceTool = defineTool({
  name: "update_ref",
  scope: "WRITE",
  description: `Correct a work in the reference library, by its key: its CSL-JSON record, the PDF it is tied to, or both. A record replaces the old one whole: a field the new record lacks is removed. Its key, abbreviation and citations stay, and the citations are relabelled. Read the record first with ${listedName("find_refs")}. A PDF is one you can read, by its /pdf/<slug> URL or id, and replaces any PDF the work had, which the answer names; null unties the work from its PDF. Refused as duplicate when another work holds the new record's DOI or ISBN, as invalid for one that fails its check or for a file that isn't a PDF, and as conflict for a deleted work, which a person deleted.`,
  input: z.strictObject({
    key: z.string().min(1).max(200).describe("The work's key, as find_refs gives it; a key it used to have finds it too."),
    csl: z
      .looseObject({ type: z.string().optional(), title: z.string() })
      .optional()
      .describe("The whole CSL-JSON record, as create_ref takes one."),
    file: z
      .string()
      .min(1)
      .max(2000)
      .nullable()
      .optional()
      .describe("The work's PDF in MultiBlog, by its /pdf/<slug> URL or id, so a citation at a page opens it there; null to untie it. You must be able to read it."),
    idempotencyKey,
  }),
  output: z.object({
    key: z.string(),
    url: z.string(),
    entry: z.string(),
    pdf: z.string().optional(),
    replacedPdf: z.string().optional(),
  }),
  readOnly: false,
  destructive: false,
  searchHint: "correct edit fix reference citation bibliography record library attach tie PDF file",
  async run(args, ctx) {
    const { idempotencyKey: key, ...rest } = args;
    if (rest.csl === undefined && rest.file === undefined) throw invalid("Send csl, file, or both.");
    return onceWithin(ctx.token.id, "update_ref", rest, key, async () => {
      const found = await resolveReferenceKey(rest.key);
      if (!found) throw notFound("That reference");
      if (rest.file === undefined) {
        const replaced = await replaceReference(ctx.actor, found.id, rest.csl, { restore: false });
        return answer(ctx, replaced.key);
      }
      if (found.deleted) {
        throw new ApiError("conflict", "That reference is deleted; a person deleted it, and only a person restores it.", { key: found.key });
      }
      const fileId = rest.file === null ? null : (await readableFile(ctx.actor, rest.file)).id;
      const before = await prisma.reference.findUnique({ where: { id: found.id }, select: { fileId: true } });
      // One write for the record and the PDF, so neither lands without the other.
      const updated = await updateReference(ctx.actor, found.id, { fileId, ...(rest.csl !== undefined ? { csl: rest.csl } : {}) });
      const replacedPdf = before?.fileId && before.fileId !== fileId ? await pdfNamed(ctx, before.fileId) : undefined;
      return { ...(await answer(ctx, updated.key)), ...(replacedPdf ? { replacedPdf } : {}) };
    }) as Promise<never>;
  },
});

/** A work as `update_ref` answers it: its key, page, entry, and its PDF where the agent may read it. */
async function answer(ctx: McpContext, key: string): Promise<{ key: string; url: string; entry: string; pdf?: string }> {
  const reference = await referenceByKey(key);
  const file = reference?.fileId ? (await readableFiles(ctx.actor, [reference.fileId])).get(reference.fileId) : undefined;
  return { key, url: referencePath(key), entry: reference ? entryText(reference.item) : "", ...(file ? { pdf: `/pdf/${file.slug}` } : {}) };
}
