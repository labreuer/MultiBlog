import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { parseSelector, shownQuote, type AnchorSelector } from "@/lib/anchors";
import { displayNameOf } from "@/lib/display-name";
import { highlightScopeWhere, type HighlightScope } from "@/lib/highlight-write";

// docs/HIGHLIGHTS.md — the one read of a person's highlights in a doc or a note, for
// the reading view and the MCP server's read alike. It takes an owner, never
// a viewer: the caller has already run the doc's gate and decided whose
// highlights these are (the session's person, or a bot's), so there is
// nothing here to re-check — the `TagChips` stance.

/**
 * One highlight as a client sees it. BigInt-free, like `loadMyOpenLink`'s
 * parts: this crosses into client props, and `ydocUpdateId` would throw in
 * serialization long after this function looked done.
 */
export type HighlightView = {
  id: string;
  /** The annotation whose body it is in, or null for one in the doc's own text. */
  noteId: string | null;
  /** Offsets at the stamp, which the reading view's plugin re-finds in the doc or note as it is now. */
  from: number;
  to: number;
  /** The stored quote: U+FFFC where a chip is, as every stored quote holds it. */
  quotedText: string;
  /** The quote as a reader is shown it, each chip's label put back. */
  shown: string;
  selector: AnchorSelector | null;
  note: string | null;
  /** Its color as stored: null for the yellow (src/lib/highlight-color.ts). */
  color: string | null;
  /** Who made it, when that was not its owner (one of their bots); null otherwise. */
  by: string | null;
  createdAt: string;
};

const HIGHLIGHT_SELECT = {
  id: true,
  note: true,
  color: true,
  createdAt: true,
  createdById: true,
  createdBy: { select: { name: true } },
  anchor: { select: { targetAnnotationId: true, anchorFrom: true, anchorTo: true, quotedText: true, selectorKind: true, selector: true } },
} as const;

type HighlightRow = Prisma.HighlightGetPayload<{ select: typeof HIGHLIGHT_SELECT }>;

function viewOf(row: HighlightRow, ownerId: string): HighlightView | null {
  const anchor = row.anchor;
  if (!anchor || anchor.anchorFrom === null || anchor.anchorTo === null) return null;
  // Never a cast: a blob this server wrote is parsed on the way back out.
  const selector = parseSelector(anchor.selectorKind, anchor.selector);
  return {
    id: row.id,
    noteId: anchor.targetAnnotationId,
    from: anchor.anchorFrom,
    to: anchor.anchorTo,
    quotedText: anchor.quotedText,
    shown: shownQuote({ quotedText: anchor.quotedText, selector }),
    selector,
    note: row.note,
    color: row.color,
    by: row.createdById !== null && row.createdById !== ownerId && row.createdBy ? displayNameOf(row.createdBy) : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The owner's highlights in a doc, the notes on it included, or in one note; oldest first. */
export async function highlightsOf(ownerId: string, scope: HighlightScope): Promise<HighlightView[]> {
  const rows = await prisma.highlight.findMany({
    where: { ownerId, anchor: highlightScopeWhere(scope, "listed") },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: HIGHLIGHT_SELECT,
  });
  return rows.flatMap((row) => viewOf(row, ownerId) ?? []);
}

/** The owner's highlights among `ids`, in the reading view's shape. */
export async function highlightsByIds(ownerId: string, ids: readonly string[]): Promise<HighlightView[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.highlight.findMany({
    where: { id: { in: [...ids] }, ownerId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: HIGHLIGHT_SELECT,
  });
  return rows.flatMap((row) => viewOf(row, ownerId) ?? []);
}
