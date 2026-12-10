// docs/HIGHLIGHTS.md — a highlight's optional note. Pure, no Prisma, so the
// server writes and the browser's note field share one rule.

/** Long enough to say why a passage is marked; a note, not an annotation. */
export const HIGHLIGHT_NOTE_MAX_LENGTH = 1000;

/**
 * What the writer stores for a note as given: trimmed, and **null for
 * nothing**, never an empty string (`highlight_note_not_blank_check`). Line
 * breaks are kept. Over the cap is the caller's refusal, not a silent cut:
 * a note that loses its end says something else.
 */
export function normalizeHighlightNote(raw: string | null | undefined): string | null {
  const note = (raw ?? "").trim();
  return note === "" ? null : note;
}
