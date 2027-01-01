import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { canUserLinkTarget } from "@/lib/anchored-link-write";
import { readableAnnotationsWhere } from "@/lib/annotation-authz";
import { forbidden, invalid, notFound } from "@/lib/api/errors";
import { HIGHLIGHT_NOTE_MAX_LENGTH, normalizeHighlightNote } from "@/lib/highlight-note";
import { parseHighlightColor } from "@/lib/highlight-color";
import type { Actor } from "@/lib/actor";
import type { Node as PMNode } from "@tiptap/pm/model";
import { parseSelector, resolveAnchorInDoc, type AnchorSelector } from "@/lib/anchors";

// docs/HIGHLIGHTS.md — the writes on highlights that take an explicit actor,
// so the reading view's actions (src/app/actions/highlights.ts) and the MCP
// server's highlight tools share one body for each: whose a highlight is, the
// gate, adding, removing and the note. An anchor's row is the shared
// `ydocRangeAnchorColumns` (src/lib/anchors/capture.ts), whether its passage
// is in a doc or in a note on one.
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
  const note = await findHighlightableNote(actor, noteId);
  if (!note) throw notFound("That annotation");
  return note;
}

/**
 * `assertMayHighlightNote`, answering null where that says the note isn't
 * found, and refusing alike otherwise: for a caller whose id may name
 * something else instead (MCP's `on`, a doc).
 */
export async function findHighlightableNote(actor: Actor, noteId: string): Promise<{ docId: string } | null> {
  const readable = readableAnnotationsWhere(actor.userId, actor.role);
  const note = readable
    ? await prisma.annotation.findFirst({
        where: { AND: [readable, { id: noteId }] },
        select: { docId: true, deletedByUserId: true },
      })
    : null;
  if (!note) return null;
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
 * removed as its note was deleted doesn't come back if the note does.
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

/** An anchor of the owner's already on a target, for `createHighlights`' items to be matched against. */
type ExistingHighlightAnchor = { from: number; to: number; quotedText: string; selector: AnchorSelector | null };

/**
 * Whether an anchor measured at another version is the passage at `from`–`to`
 * of `body`: it resolves there, from its own offsets, to exactly that range.
 * `resolveAnchorInDoc` is what places a highlight wherever it is shown, so a
 * match is one the reader would see lying on the new one.
 */
function isPassageIn(body: PMNode, from: number, to: number, existing: ExistingHighlightAnchor): boolean {
  const chips = existing.selector?.kind === "DOC_RANGE" ? existing.selector.selector.chips : undefined;
  const now = resolveAnchorInDoc(body, existing.from, existing.to, existing.quotedText, undefined, chips);
  return now?.from === from && now?.to === to;
}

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
 * click on Highlight, makes no duplicate, and a passage removed can be highlighted
 * again at once. One with the same words measured at another version is
 * answered too, when it resolves in the item's `body` to exactly the item's
 * range (`isPassageIn`): the doc changing between two clicks, or between a
 * call and its retry, is not a second highlight. `body` is required, so both
 * front doors match alike. Per owner and target the check and the insert sit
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
    /** What the anchor was measured in: the doc at its stamp, or the note's settled body. */
    body: PMNode;
  }[],
): Promise<{ ownerId: string; ids: string[]; existing: boolean[]; colors: (string | null)[] }> {
  const ownerId = await highlightOwnerOf(actor);
  const targetOf = (a: { docId?: string | null; targetAnnotationId?: string | null }) => a.docId ?? a.targetAnnotationId ?? null;
  const result = await prisma.$transaction(async (tx) => {
    const targetIds = [...new Set(items.map((i) => targetOf(i.anchor)).filter((id): id is string => !!id))].sort();
    for (const targetId of targetIds) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${HIGHLIGHT_LOCK_SPACE}::int4, hashtext(${ownerId} || '/' || ${targetId}))`;
    }
    // Every anchor of the owner's that an item could match, in one query: a
    // match has the item's words, so only those are asked for.
    const matchable = (a: HighlightAnchorRow) =>
      !!targetOf(a) && a.selectorKind === "DOC_RANGE" && a.anchorFrom != null && a.anchorTo != null && a.ydocUpdateId != null;
    const texts = [...new Set(items.flatMap((i) => (matchable(i.anchor) ? [i.anchor.quotedText ?? ""] : [])))];
    const rows =
      texts.length === 0
        ? []
        : await tx.highlight.findMany({
            where: {
              ownerId,
              anchor: {
                selectorKind: "DOC_RANGE",
                quotedText: { in: texts },
                OR: [{ docId: { in: targetIds } }, { targetAnnotationId: { in: targetIds } }],
              },
            },
            select: {
              id: true,
              color: true,
              anchor: {
                select: { docId: true, targetAnnotationId: true, anchorFrom: true, anchorTo: true, ydocUpdateId: true, quotedText: true, selectorKind: true, selector: true },
              },
            },
            orderBy: { createdAt: "asc" },
          });
    // `pending` is a row this call makes, not yet inserted: a match on it
    // changes what goes in rather than updating a row that isn't there.
    type Candidate = {
      id: string;
      color: string | null;
      target: string;
      stamp: bigint;
      existing: ExistingHighlightAnchor;
      pending?: Prisma.HighlightCreateManyInput;
    };
    const candidates: Candidate[] = rows.flatMap((row) => {
      const a = row.anchor;
      const target = a && targetOf(a);
      if (!a || !target || a.anchorFrom === null || a.anchorTo === null || a.ydocUpdateId === null) return [];
      const existing = { from: a.anchorFrom, to: a.anchorTo, quotedText: a.quotedText, selector: parseSelector(a.selectorKind, a.selector) };
      return [{ id: row.id, color: row.color, target, stamp: a.ydocUpdateId, existing }];
    });

    const ids: string[] = [];
    const existing: boolean[] = [];
    // Each id's color once every item has had its say, so two items for one
    // passage both answer the color it ends with.
    const colorOf = new Map<string, string | null>();
    const fresh: Prisma.HighlightCreateManyInput[] = [];
    const freshAnchors: Prisma.HighlightAnchorCreateManyInput[] = [];
    for (const item of items) {
      const a = item.anchor;
      const color = item.color ?? null;
      let same: Candidate | undefined;
      if (matchable(a)) {
        const target = targetOf(a);
        const stamp = BigInt(a.ydocUpdateId!);
        const mine = candidates.filter((c) => c.target === target && c.existing.quotedText === (a.quotedText ?? ""));
        same =
          mine.find((c) => c.stamp === stamp && c.existing.from === a.anchorFrom && c.existing.to === a.anchorTo) ??
          mine.find((c) => c.stamp !== stamp && isPassageIn(item.body, a.anchorFrom!, a.anchorTo!, c.existing));
      }
      if (same) {
        if (item.recolorExisting && same.color !== color) {
          if (same.pending) same.pending.color = color;
          else await tx.highlight.update({ where: { id: same.id }, data: { color } });
          same.color = color;
        }
        ids.push(same.id);
        existing.push(true);
        colorOf.set(same.id, same.color);
        continue;
      }
      // Its id made here, as a comment's quote anchor's is, so every new
      // highlight and its anchor go in as two inserts, however many there are.
      // Nothing stored says which of a call's passages came first: they are
      // made at one moment and a random id has no order. A list that shows
      // an order takes it from the text (`orderHighlights`).
      const id = randomUUID();
      const row = { id, ownerId, createdById: actor.userId, note: item.note, color };
      fresh.push(row);
      freshAnchors.push({ ...a, highlightId: id });
      ids.push(id);
      existing.push(false);
      colorOf.set(id, color);
      // So a second item for the same passage in this call is answered by this one.
      if (matchable(a)) {
        candidates.push({
          id,
          color,
          target: targetOf(a)!,
          stamp: BigInt(a.ydocUpdateId!),
          existing: { from: a.anchorFrom!, to: a.anchorTo!, quotedText: a.quotedText ?? "", selector: parseSelector("DOC_RANGE", a.selector ?? null) },
          pending: row,
        });
      }
    }
    if (fresh.length > 0) {
      await tx.highlight.createMany({ data: fresh });
      await tx.highlightAnchor.createMany({ data: freshAnchors });
    }
    return { ids, existing, colors: ids.map((id) => colorOf.get(id) ?? null) };
  });
  return { ownerId, ...result };
}

/**
 * Removes the owner's highlights among `ids` (hard delete: removing is the end of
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
