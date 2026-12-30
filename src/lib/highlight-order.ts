// docs/HIGHLIGHTS.md, "Positions" — where each of the viewer's highlights
// sits, from what the page's bodies have reported, and the order the byline's
// list shows them in. Pure, so the rules are pinned by a unit test rather
// than by a browser.

/**
 * Each body's highlights' positions as last reported, by note id, and "" for
 * the doc's own text. In one body's map, a highlight at null has lost its
 * passage. One the map leaves out wasn't given to that body when it reported
 * (one made while the doc is scrubbed), and a body that hasn't reported (its
 * card is collapsed) says nothing about its highlights: both are not yet
 * placed.
 */
export type HighlightPositions = ReadonlyMap<string, ReadonlyMap<string, number | null>>;

type Placeable = { id: string; noteId: string | null };

/** Where one highlight sits in its body, "lost", or null while its body hasn't said. */
export function highlightPlace(positions: HighlightPositions, highlight: Placeable): number | "lost" | null {
  const body = positions.get(highlight.noteId ?? "");
  if (!body?.has(highlight.id)) return null;
  return body.get(highlight.id) ?? "lost";
}

/**
 * The list's order: the doc's own first, in the text's order once the reading
 * body has placed them, and then each note's in that note's, the notes in
 * `noteIds`' order (a note not in it after the rest). One not yet placed comes
 * after its body's placed ones, in the order given, which is the order they
 * were made. Any whose passage is lost come last, in the order given.
 */
export function orderHighlights<H extends Placeable>(
  highlights: readonly H[],
  noteIds: readonly string[],
  placeOf: (highlight: H) => number | "lost" | null,
): { placed: H[]; lost: H[] } {
  const noteOrder = new Map(noteIds.map((id, i) => [id, i]));
  const placed: H[] = [];
  const lost: H[] = [];
  for (const h of highlights) (placeOf(h) === "lost" ? lost : placed).push(h);
  const bodyOf = (h: H) => (h.noteId === null ? -1 : (noteOrder.get(h.noteId) ?? noteOrder.size));
  const posOf = (h: H) => {
    const place = placeOf(h);
    return typeof place === "number" ? place : Number.MAX_SAFE_INTEGER;
  };
  // Array.prototype.sort is stable, so equal keys keep the order given.
  placed.sort((a, b) => bodyOf(a) - bodyOf(b) || posOf(a) - posOf(b));
  return { placed, lost };
}
