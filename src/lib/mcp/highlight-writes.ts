import { prisma } from "@/lib/prisma";
import { ApiError, invalid } from "@/lib/api/errors";
import { readableAnnotationsWhere } from "@/lib/annotation-authz";
import { hasQuote } from "@/lib/quote-resolve";
import { ydocRangeAnchorColumns } from "@/lib/anchors/capture";
import { resolveAnchorInDoc } from "@/lib/anchors";
import {
  assertMayHighlightNote,
  clearHighlights,
  createHighlights,
  highlightColorOf,
  highlightNoteOf,
  highlightScopeWhere,
  removeHighlights,
  type HighlightScope,
} from "@/lib/highlight-write";
import type { McpContext, ToolResult } from "./tool";
import { parseDocRef, readableDoc, readableDocByParam, type ResolvedDoc } from "./resolve";
import { annotationByFragment } from "./read/threads";
import { anchorInDoc, anchorInNote, DocAnchorStates, noteAnchorState, type QuoteInput } from "./annotation-writes";
import { clip, LISTED_QUOTE_CHARS } from "./shape";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — highlight and unhighlight, over
// src/lib/highlight-write.ts. A highlight's passage is named as a note's is:
// a quote in a doc at the version read, or in a note's body as it is now. Every passage is captured before
// anything is written, and one that isn't there refuses the call, naming it.
// What is written is the person's: a bot's highlights are its person's
// (`highlightOwnerOf`), for them to see on the doc and mark Done. A passage
// already highlighted is answered with `existing: true` rather than written
// again (`createHighlights`), at the version named or, when the doc has changed
// since, one measured earlier that resolves to the same range now (what a read
// shows it at), so a repeat changes nothing and needs no
// `onceWithin` (MCP.md §4). A color given is set on it, though, which is how
// a highlight is recolored over MCP: setting a color twice is still one change.
//
// **The gate is `readableDoc`**, which resolves the doc only for an actor who
// may read it: the same rule `assertMayHighlightDoc` states for the reading
// view's door, asked once rather than twice. A note's is that door's own,
// `assertMayHighlightNote`.

export type HighlightInput = QuoteInput & { note?: string; color?: string };

type Target = { doc: ResolvedDoc; noteId: string | null };

/**
 * What `on` names: a doc, or one of its notes by id or by its card's URL. A
 * fragment that is no card's, a heading's say, leaves the URL naming the doc.
 */
async function highlightTarget(ctx: McpContext, on: string): Promise<Target> {
  const parsed = await parseDocRef(on, ctx.actor);
  let noteId: string | null = null;
  if (parsed.kind === "id") {
    // One the actor can't read is looked for as a doc, and so answered as an
    // id naming nothing is.
    const readable = readableAnnotationsWhere(ctx.actor.userId, ctx.actor.role);
    noteId = readable
      ? ((await prisma.annotation.findFirst({ where: { AND: [readable, { id: parsed.id }] }, select: { id: true } }))?.id ?? null)
      : null;
  } else if (parsed.kind === "doc" && parsed.fragment) {
    const doc = await readableDocByParam(ctx.actor, parsed.param);
    noteId = await annotationByFragment({ docId: doc.id }, parsed.fragment);
    if (noteId === null) return { doc, noteId };
  }
  if (noteId === null) return { doc: await readableDoc(ctx.actor, on), noteId };
  const { docId } = await assertMayHighlightNote(ctx.actor, noteId);
  return { doc: await readableDocByParam(ctx.actor, docId), noteId };
}

function scopeOf({ doc, noteId }: Target): HighlightScope {
  return noteId === null ? { docId: doc.id } : { noteId };
}

/** Where the answer says it acted: the doc's path, and the note when it was one. */
function placeOf({ doc, noteId }: Target): { on: string; in?: string } {
  return { on: `/doc/${doc.slug}`, ...(noteId === null ? {} : { in: noteId }) };
}

async function ownedCount(ownerId: string, scope: HighlightScope): Promise<number> {
  return prisma.highlight.count({ where: { ownerId, anchor: highlightScopeWhere(scope, "listed") } });
}

export async function highlightFor(ctx: McpContext, input: { on: string; highlights: HighlightInput[] }): Promise<ToolResult> {
  const target = await highlightTarget(ctx, input.on);
  // One rebuild of the doc per version the quotes name, or of the note, however many there are.
  const states = new DocAnchorStates();
  const noteState = target.noteId === null ? null : await noteAnchorState(target.noteId);
  const anchored = target.noteId === null ? { kind: "doc" as const, id: target.doc.id } : { kind: "annotation" as const, id: target.noteId };
  const items: Parameters<typeof createHighlights>[1] = [];
  const shown: string[] = [];
  for (const [i, h] of input.highlights.entries()) {
    try {
      if (!hasQuote(h)) throw invalid("A highlight names its passage: a quote, or start and end.");
      // Checked before the passage is looked for, so a bad color costs no replay.
      const color = highlightColorOf(h.color);
      const note = highlightNoteOf(h.note);
      const at = noteState ? await anchorInNote(noteState, h) : await anchorInDoc(target.doc.id, h, states);
      // What the passage was measured in: the doc at its stamp (already built
      // for the quote, so no second replay), or the note's settled body.
      const body = noteState ? noteState.node : (await states.at(target.doc.id, at.stamp)).state.node;
      items.push({
        anchor: ydocRangeAnchorColumns(anchored, at, at.stamp),
        note,
        color,
        recolorExisting: h.color !== undefined,
        samePassage: (existing) => {
          const chips = existing.selector?.kind === "DOC_RANGE" ? existing.selector.selector.chips : undefined;
          const now = resolveAnchorInDoc(body, existing.from, existing.to, existing.quotedText, undefined, chips);
          return now?.from === at.from && now?.to === at.to;
        },
      });
      shown.push(at.shown);
    } catch (err) {
      if (!(err instanceof ApiError) || input.highlights.length === 1) throw err;
      throw new ApiError(err.code, `Highlight ${i + 1}: ${err.message}`, { highlight: i + 1, ...err.details });
    }
  }
  const created = await createHighlights(ctx.actor, items);
  return {
    ...placeOf(target),
    highlights: created.ids.map((id, i) => ({
      id,
      quote: clip(shown[i], LISTED_QUOTE_CHARS),
      ...(created.colors[i] ? { color: created.colors[i] } : {}),
      ...(created.existing[i] ? { existing: true } : items[i].note ? { note: items[i].note } : {}),
    })),
    total: await ownedCount(created.ownerId, scopeOf(target)),
  };
}

export async function removeHighlightsFor(ctx: McpContext, input: { on: string; ids?: string[]; all?: boolean }): Promise<ToolResult> {
  const target = await highlightTarget(ctx, input.on);
  const scope = scopeOf(target);
  if (input.all && input.ids?.length) throw invalid("Pass ids or all:true, not both.");
  if (!input.all && !input.ids?.length) throw invalid('Say which: ids from a read with include:["highlights"], or all:true.');
  // Only ids in the doc or note named: one from another doc is not removed by naming this one.
  const { ownerId, removed } = input.all
    ? await clearHighlights(ctx.actor, scope)
    : await removeHighlights(ctx.actor, input.ids!, scope);
  return { ...placeOf(target), removed, left: await ownedCount(ownerId, scope) };
}
