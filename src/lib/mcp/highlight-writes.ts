import { prisma } from "@/lib/prisma";
import { ApiError, invalid } from "@/lib/api/errors";
import { hasQuote } from "@/lib/quote-resolve";
import { docRangeAnchorColumns } from "@/lib/anchors/capture";
import { clearHighlightsInDoc, createHighlights, highlightColorOf, highlightNoteOf, removeHighlights, type HighlightAnchorRow } from "@/lib/highlight-write";
import type { McpContext, ToolResult } from "./tool";
import { readableDoc } from "./resolve";
import { anchorInDoc, DocAnchorStates, type QuoteInput } from "./annotation-writes";
import { clip, LISTED_QUOTE_CHARS } from "./shape";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — highlight and unhighlight, over
// src/lib/highlight-write.ts. A highlight's passage is named as a note's is:
// a quote in a doc at the version read. Every passage is captured before
// anything is written, and one that isn't there refuses the call, naming it.
// What is written is the person's: a bot's highlights are its person's
// (`highlightOwnerOf`), for them to see on the doc and mark Done. A passage
// already highlighted is answered with `existing: true` rather than written
// again (`createHighlights`), so a repeat changes nothing and needs no
// `onceWithin` (MCP.md §4). A color given is set on it, though, which is how
// a highlight is recolored over MCP: setting a color twice is still one change.
//
// **The gate is `readableDoc`**, which resolves the doc only for an actor who
// may read it: the same rule `assertMayHighlightDoc` states for the reading
// view's door, asked once rather than twice.

export type HighlightInput = QuoteInput & { note?: string; color?: string };

async function ownedCount(ownerId: string, docId: string): Promise<number> {
  return prisma.highlight.count({ where: { ownerId, anchor: { docId } } });
}

export async function highlightFor(ctx: McpContext, input: { on: string; highlights: HighlightInput[] }): Promise<ToolResult> {
  const doc = await readableDoc(ctx.actor, input.on);
  // One rebuild of the doc per version the quotes name, however many there are.
  const states = new DocAnchorStates();
  const items: { anchor: HighlightAnchorRow; note: string | null; color: string | null; recolorExisting: boolean }[] = [];
  const shown: string[] = [];
  for (const [i, h] of input.highlights.entries()) {
    try {
      if (!hasQuote(h)) throw invalid("A highlight names its passage: a quote, or start and end.");
      // Checked before the passage is looked for, so a bad color costs no replay.
      const color = highlightColorOf(h.color);
      const note = highlightNoteOf(h.note);
      const at = await anchorInDoc(doc.id, h, states);
      items.push({ anchor: docRangeAnchorColumns(doc.id, at, at.stamp), note, color, recolorExisting: h.color !== undefined });
      shown.push(at.shown);
    } catch (err) {
      if (!(err instanceof ApiError) || input.highlights.length === 1) throw err;
      throw new ApiError(err.code, `Highlight ${i + 1}: ${err.message}`, { highlight: i + 1, ...err.details });
    }
  }
  const created = await createHighlights(ctx.actor, items);
  return {
    on: `/doc/${doc.slug}`,
    highlights: created.ids.map((id, i) => ({
      id,
      quote: clip(shown[i], LISTED_QUOTE_CHARS),
      ...(created.colors[i] ? { color: created.colors[i] } : {}),
      ...(created.existing[i] ? { existing: true } : items[i].note ? { note: items[i].note } : {}),
    })),
    total: await ownedCount(created.ownerId, doc.id),
  };
}

export async function removeHighlightsFor(ctx: McpContext, input: { on: string; ids?: string[]; all?: boolean }): Promise<ToolResult> {
  const doc = await readableDoc(ctx.actor, input.on);
  if (input.all && input.ids?.length) throw invalid("Pass ids or all:true, not both.");
  if (!input.all && !input.ids?.length) throw invalid('Say which: ids from a read with include:["highlights"], or all:true.');
  // Only ids in the doc named: one from another doc is not removed by naming this one.
  const { ownerId, removed } = input.all
    ? await clearHighlightsInDoc(ctx.actor, doc.id)
    : await removeHighlights(ctx.actor, input.ids!, doc.id);
  return { on: `/doc/${doc.slug}`, removed, left: await ownedCount(ownerId, doc.id) };
}
