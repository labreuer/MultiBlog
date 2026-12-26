import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { canUserLinkTarget } from "@/lib/anchored-link-write";
import { readableAnnotationsWhere } from "@/lib/annotation-authz";
import { forbidden, invalid, notFound } from "@/lib/api/errors";
import { HIGHLIGHT_NOTE_MAX_LENGTH, normalizeHighlightNote } from "@/lib/highlight-note";
import { parseHighlightColor } from "@/lib/highlight-color";
import type { Actor } from "@/lib/actor";

// docs/HIGHLIGHTS.md — the writes on highlights that take an explicit actor,
// so the reading view's actions (src/app/actions/highlights.ts) and the MCP
// server's highlight tools share one body for each: whose a highlight is, the
// gate, adding, removing and the note. An anchor's row is the shared
// `docRangeAnchorColumns` (src/lib/anchors/capture.ts).
//
// **A highlight is its owner's, and no one else's.** The owner is the person:
// the actor, or for a bot the person it works for, so what Claude marks on a
// person's say-so is on that person's page. Every write below is scoped to
// that owner by its `where`; no role reaches past it, ADMIN included, because
// a highlight claims nothing about the doc and nobody but its owner sees it.

/** One highlight's anchor row, before it belongs to a highlight. */
export type HighlightAnchorRow = Omit<Prisma.HighlightAnchorCreateManyInput, "highlightId">;

/** Whose highlights an actor writes and reads: its person's, when it is a bot. */
export async function highlightOwnerOf(actor: Actor): Promise<string> {
  const row = await prisma.user.findUnique({ where: { id: actor.userId }, select: { worksForUserId: true } });
  return row?.worksForUserId ?? actor.userId;
}

/**
 * The gate for marking a doc: a link part's, `canUserLinkTarget` — the actor
 * may read the doc, since pointing at a passage claims nothing about it (the
 * annotate precedent). An id naming nothing fails the same way, revealing
 * nothing about what exists. Run before any capture, so a refusal can't be
 * told apart by whether a quote was found.
 */
export async function assertMayHighlightDoc(actor: Actor, docId: string): Promise<void> {
  if (!(await canUserLinkTarget(actor, { kind: "doc", id: docId }))) throw forbidden("You can't highlight in that doc.");
}

/**
 * The gate for marking a passage of a note on a doc: the note is one the
 * actor may read (`readableAnnotationsWhere`: posted, and on a doc or PDF they
 * may read that isn't deleted). One that isn't, a DRAFT and an id naming
 * nothing all fail alike. For its reader, a PDF's note and a deleted one are
 * refused in words. Answers the note's doc.
 */
export async function assertMayHighlightNote(actor: Actor, noteId: string): Promise<{ docId: string }> {
  const readable = readableAnnotationsWhere(actor.userId, actor.role);
  const note = readable
    ? await prisma.annotation.findFirst({
        where: { AND: [readable, { id: noteId }] },
        select: { docId: true, deletedByUserId: true },
      })
    : null;
  if (!note) throw notFound("That annotation");
  if (note.docId === null) throw invalid("Highlights are on docs and the notes on them; a PDF and its notes have none.");
  if (note.deletedByUserId !== null) throw invalid("That annotation has been deleted.");
  return { docId: note.docId };
}

/**
 * Where a set of highlights is: a doc, which takes in the notes on it, or one
 * note alone.
 */
export type HighlightScope = { docId: string } | { noteId: string };

/**
 * A scope as a `where` on the anchor. `listed` leaves out a deleted note's
 * highlights, which no reader is shown. A removal takes them too, so one
 * marked Done as its note was deleted doesn't come back if the note does.
 */
export function highlightScopeWhere(scope: HighlightScope, which: "listed" | "all"): Prisma.HighlightAnchorWhereInput {
  if ("noteId" in scope) return { targetAnnotationId: scope.noteId };
  return {
    OR: [
      { docId: scope.docId },
      { targetAnnotation: { docId: scope.docId, ...(which === "listed" ? { deletedByUserId: null } : {}) } },
    ],
  };
}

/** A note as given, or the refusal: over the cap is refused, never cut. */
export function highlightNoteOf(raw: string | null | undefined): string | null {
  const note = normalizeHighlightNote(raw);
  if (note !== null && note.length > HIGHLIGHT_NOTE_MAX_LENGTH) {
    throw invalid(`A highlight's note is at most ${HIGHLIGHT_NOTE_MAX_LENGTH} characters.`);
  }
  return note;
}

/** Advisory-lock space for "one owner's highlights in one doc or note" (`createHighlights`). */
const HIGHLIGHT_LOCK_SPACE = 0x686c6974;

/**
 * Highlights, each with its anchor, in one transaction, for the actor's
 * owner. Callers have run the gate and captured every anchor first, so one
 * passage that isn't there refuses the lot before anything is written.
 * Answers whose they are beside their ids, for the read back.
 *
 * **A passage the owner has already highlighted is answered, not repeated**:
 * the same doc or note, offsets and version stamp return that highlight's id with
 * `existing` set, and its note left as it is; its color too, unless the item
 * asks to `recolorExisting` (MCP, given a color). So a retry, or a second
 * click on Highlight, makes no duplicate, and a passage marked Done can be marked
 * again at once. The match is exact: the same words measured at another
 * version are a new highlight. Per owner and target the check and the insert sit
 * under one advisory lock, so two concurrent calls can't both miss.
 */
export async function createHighlights(
  actor: Actor,
  items: {
    anchor: HighlightAnchorRow;
    note: string | null;
    color?: string | null;
    /** Set the color on a passage already highlighted too: MCP's, when a color is given. */
    recolorExisting?: boolean;
  }[],
): Promise<{ ownerId: string; ids: string[]; existing: boolean[]; colors: (string | null)[] }> {
  const ownerId = await highlightOwnerOf(actor);
  const result = await prisma.$transaction(async (tx) => {
    const targetIds = [...new Set(items.map((i) => i.anchor.docId ?? i.anchor.targetAnnotationId).filter((id): id is string => !!id))].sort();
    for (const targetId of targetIds) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${HIGHLIGHT_LOCK_SPACE}::int4, hashtext(${ownerId} || '/' || ${targetId}))`;
    }
    const ids: string[] = [];
    const existing: boolean[] = [];
    const colors: (string | null)[] = [];
    for (const item of items) {
      const a = item.anchor;
      const color = item.color ?? null;
      const same =
        (a.docId || a.targetAnnotationId) && a.selectorKind === "DOC_RANGE" && a.anchorFrom != null && a.anchorTo != null && a.ydocUpdateId != null
          ? await tx.highlight.findFirst({
              where: {
                ownerId,
                anchor: {
                  docId: a.docId ?? null,
                  targetAnnotationId: a.targetAnnotationId ?? null,
                  selectorKind: "DOC_RANGE",
                  anchorFrom: a.anchorFrom,
                  anchorTo: a.anchorTo,
                  ydocUpdateId: BigInt(a.ydocUpdateId),
                },
              },
              select: { id: true, color: true },
            })
          : null;
      if (same) {
        if (item.recolorExisting && same.color !== color) {
          await tx.highlight.update({ where: { id: same.id }, data: { color } });
        }
        ids.push(same.id);
        existing.push(true);
        colors.push(item.recolorExisting ? color : same.color);
        continue;
      }
      const row = await tx.highlight.create({
        data: { ownerId, createdById: actor.userId, note: item.note, color, anchor: { create: a } },
        select: { id: true },
      });
      ids.push(row.id);
      existing.push(false);
      colors.push(color);
    }
    return { ids, existing, colors };
  });
  return { ownerId, ...result };
}

/**
 * Removes the owner's highlights among `ids` (hard delete: Done is the end of
 * one), and only those in `scope`. Answers whose they were
 * and how many went. An id that isn't the owner's is passed over as one that
 * doesn't exist, so nothing here says whose it is.
 *
 * The ids are the ones the person was shown: "Clear all" sends its list, so a
 * highlight made since the page loaded, which they never saw, stays.
 */
export async function removeHighlights(
  actor: Actor,
  ids: readonly string[],
  scope: HighlightScope,
): Promise<{ ownerId: string; removed: number }> {
  const ownerId = await highlightOwnerOf(actor);
  if (ids.length === 0) return { ownerId, removed: 0 };
  const { count } = await prisma.highlight.deleteMany({
    where: { id: { in: [...ids] }, ownerId, anchor: highlightScopeWhere(scope, "all") },
  });
  return { ownerId, removed: count };
}

/** Removes every one of the owner's highlights in a doc or a note: MCP's `all`, said by the person in words. */
export async function clearHighlights(actor: Actor, scope: HighlightScope): Promise<{ ownerId: string; removed: number }> {
  const ownerId = await highlightOwnerOf(actor);
  const { count } = await prisma.highlight.deleteMany({ where: { ownerId, anchor: highlightScopeWhere(scope, "all") } });
  return { ownerId, removed: count };
}

/** Sets or clears one of the owner's highlights' note. */
export async function setHighlightNote(actor: Actor, id: string, raw: string | null): Promise<void> {
  const note = highlightNoteOf(raw);
  const ownerId = await highlightOwnerOf(actor);
  const { count } = await prisma.highlight.updateMany({ where: { id, ownerId }, data: { note } });
  if (count === 0) throw notFound("That highlight");
}

/** A color as given, or the refusal (src/lib/highlight-color.ts). */
export function highlightColorOf(raw: unknown): string | null {
  const color = parseHighlightColor(raw);
  if (color === undefined) throw invalid("A highlight's color is yellow, green, blue, pink, or #rrggbb.");
  return color;
}

/** Sets one of the owner's highlights' color; null is the yellow. */
export async function setHighlightColor(actor: Actor, id: string, raw: unknown): Promise<string | null> {
  const color = highlightColorOf(raw);
  const ownerId = await highlightOwnerOf(actor);
  const { count } = await prisma.highlight.updateMany({ where: { id, ownerId }, data: { color } });
  if (count === 0) throw notFound("That highlight");
  return color;
}
