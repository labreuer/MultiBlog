import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { prisma } from "@/lib/prisma";
import { resolveAnchorInDoc } from "@/lib/anchors";
import { highlightsOf, type HighlightView } from "@/lib/highlight-data";
import { orderHighlights } from "@/lib/highlight-order";
import { highlightOwnerOf } from "@/lib/highlight-write";
import type { DocState } from "@/lib/doc-state";
import { pmAnnotationContentSchema } from "@/lib/tiptap-schema";
import type { McpContext, ToolResult } from "../tool";
import { clip, LISTED_QUOTE_CHARS } from "../shape";
import { docPartRange, placeDocRange } from "./links";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — include:["highlights"] on a doc read:
// the person's own highlights in it and in its notes (a bot's person's), each by id for
// unhighlight, with its quote, its note, its color (absent for the yellow:
// src/lib/highlight-color.ts), and where it sits in the doc as
// read — its blocks and heading, or `lost` with the stored quote kept. One in
// a note says which, as `in`, and has no blocks: it is `lost` or it is there.
// Whole, not paged: one person's marks on one doc are a short list. In the
// text's order, as the byline's list is (`orderHighlights`): the doc's own,
// then each note's, the notes oldest first, and the lost ones last.

/** The notes these highlights are in, oldest first, and the settled body of each, which is what its readers see. */
async function notesOf(list: readonly HighlightView[]): Promise<{ order: string[]; bodies: Map<string, PMNode> }> {
  const ids = [...new Set(list.flatMap((h) => h.noteId ?? []))];
  if (ids.length === 0) return { order: [], bodies: new Map() };
  const notes = await prisma.annotation.findMany({
    where: { id: { in: ids } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, proseJson: true },
  });
  return {
    order: notes.map((n) => n.id),
    bodies: new Map(
      notes.flatMap((n): [string, PMNode][] => (n.proseJson ? [[n.id, pmAnnotationContentSchema.nodeFromJSON(n.proseJson as JSONContent)]] : [])),
    ),
  };
}

function rangeInNote(body: PMNode | undefined, h: HighlightView): { from: number; to: number } | null {
  // The chip records too, or a mention of one person is found where another's is.
  const chips = h.selector?.kind === "DOC_RANGE" ? h.selector.selector.chips : undefined;
  return body ? resolveAnchorInDoc(body, h.from, h.to, h.quotedText, undefined, chips) : null;
}

type Found = { at: number | "lost"; where: Record<string, unknown> };

export async function highlightsIn(ctx: McpContext, doc: { id: string; state: DocState }): Promise<ToolResult> {
  const list = await highlightsOf(await highlightOwnerOf(ctx.actor), { docId: doc.id });
  const notes = await notesOf(list);
  // Each one's passage is looked for once: for its place in the list, and for what its item says.
  const found = new Map(
    list.map((h): [string, Found] => {
      if (h.noteId === null) {
        const range = docPartRange(doc.state, h);
        const where = placeDocRange(doc.state, range);
        return [h.id, { at: range && !where.lost ? range.from : "lost", where }];
      }
      const range = rangeInNote(notes.bodies.get(h.noteId), h);
      return [h.id, { at: range ? range.from : "lost", where: { in: h.noteId, ...(range ? {} : { lost: true }) } }];
    }),
  );
  const { placed, lost } = orderHighlights(list, notes.order, (h) => found.get(h.id)!.at);
  return {
    total: list.length,
    items: [...placed, ...lost].map((h) => ({
      id: h.id,
      quote: clip(h.shown, LISTED_QUOTE_CHARS),
      ...(h.note ? { note: h.note } : {}),
      ...(h.color ? { color: h.color } : {}),
      ...(h.by ? { by: h.by } : {}),
      ...found.get(h.id)!.where,
    })),
  };
}
