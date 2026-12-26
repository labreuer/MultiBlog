import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { prisma } from "@/lib/prisma";
import { resolveAnchorInDoc } from "@/lib/anchors";
import { highlightsOf, type HighlightView } from "@/lib/highlight-data";
import { highlightOwnerOf } from "@/lib/highlight-write";
import type { DocState } from "@/lib/doc-state";
import { pmAnnotationContentSchema } from "@/lib/tiptap-schema";
import type { McpContext, ToolResult } from "../tool";
import { clip, LISTED_QUOTE_CHARS } from "../shape";
import { placeDocPart } from "./links";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — include:["highlights"] on a doc read:
// the person's own highlights in it and in its notes (a bot's person's), each by id for
// unhighlight, with its quote, its note, its color (absent for the yellow:
// src/lib/highlight-color.ts), and where it sits in the doc as
// read — its blocks and heading, or `lost` with the stored quote kept. One in
// a note says which, as `in`, and has no blocks: it is `lost` or it is there.
// Whole, not paged: one person's marks on one doc are a short list.

/** The settled bodies of the notes these highlights are in, which is what their readers see. */
async function noteBodies(list: readonly HighlightView[]): Promise<Map<string, PMNode>> {
  const ids = [...new Set(list.flatMap((h) => h.noteId ?? []))];
  if (ids.length === 0) return new Map();
  const notes = await prisma.annotation.findMany({ where: { id: { in: ids } }, select: { id: true, proseJson: true } });
  return new Map(
    notes.flatMap((n): [string, PMNode][] => (n.proseJson ? [[n.id, pmAnnotationContentSchema.nodeFromJSON(n.proseJson as JSONContent)]] : [])),
  );
}

function placeInNote(body: PMNode | undefined, h: HighlightView): { lost?: true } {
  // The chip records too, or a mention of one person is found where another's is.
  const chips = h.selector?.kind === "DOC_RANGE" ? h.selector.selector.chips : undefined;
  return body && resolveAnchorInDoc(body, h.from, h.to, h.quotedText, undefined, chips) ? {} : { lost: true };
}

export async function highlightsIn(ctx: McpContext, doc: { id: string; state: DocState }): Promise<ToolResult> {
  const list = await highlightsOf(await highlightOwnerOf(ctx.actor), { docId: doc.id });
  const bodies = await noteBodies(list);
  return {
    total: list.length,
    items: list.map((h) => ({
      id: h.id,
      quote: clip(h.shown, LISTED_QUOTE_CHARS),
      ...(h.note ? { note: h.note } : {}),
      ...(h.color ? { color: h.color } : {}),
      ...(h.by ? { by: h.by } : {}),
      ...(h.noteId === null ? placeDocPart(doc.state, h) : { in: h.noteId, ...placeInNote(bodies.get(h.noteId), h) }),
    })),
  };
}
