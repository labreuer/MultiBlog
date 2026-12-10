import { highlightsInDoc } from "@/lib/highlight-data";
import { highlightOwnerOf } from "@/lib/highlight-write";
import type { DocState } from "@/lib/doc-state";
import type { McpContext, ToolResult } from "../tool";
import { clip, LISTED_QUOTE_CHARS } from "../shape";
import { placeDocPart } from "./links";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — include:["highlights"] on a doc read:
// the person's own highlights in it (a bot's person's), each by id for
// unhighlight, with its quote, its note, its color (absent for the yellow:
// src/lib/highlight-color.ts), and where it sits in the doc as
// read — its blocks and heading, or `lost` with the stored quote kept. Whole,
// not paged: one person's marks on one doc are a short list.

export async function highlightsIn(ctx: McpContext, doc: { id: string; state: DocState }): Promise<ToolResult> {
  const list = await highlightsInDoc(await highlightOwnerOf(ctx.actor), doc.id);
  return {
    total: list.length,
    items: list.map((h) => ({
      id: h.id,
      quote: clip(h.shown, LISTED_QUOTE_CHARS),
      ...(h.note ? { note: h.note } : {}),
      ...(h.color ? { color: h.color } : {}),
      ...(h.by ? { by: h.by } : {}),
      ...placeDocPart(doc.state, h),
    })),
  };
}
