"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { addHighlight, addNoteHighlight, editHighlightColor, editHighlightNote, removeHighlightsInDoc } from "@/app/actions/highlights";
import { parseHighlightColor } from "@/lib/highlight-color";
import type { HighlightView } from "@/lib/highlight-data";

// docs/HIGHLIGHTS.md — the viewer's highlights on the doc being read and in
// the notes on it, shared by what shows them: the reading body and each note's
// (paint, click, the selection's Highlight button), the popover a click opens,
// and the byline's list. A context rather than a module store (open-link-store.ts) because
// all of them sit under one provider in doc-reading-view.tsx; seeded from the
// server's read, and from then on the actions' answers are the whole
// delivery — nothing revalidates.

export type HighlightPart = { from: number; to: number; quotedText: string };

/**
 * One note on the page, for a highlight in it to be named, ordered and jumped
 * to. A deleted one is here for its replies' sake: its card can be collapsed
 * over them.
 */
export type HighlightNote = { id: string; parentId: string | null; name: string; deleted: boolean };

type HighlightsValue = {
  docId: string;
  /** The doc's own and its notes', less those in a note the page doesn't show. */
  highlights: HighlightView[];
  /** The page's notes, thread by thread in the order they were posted. */
  notes: readonly HighlightNote[];
  /** Whether highlights are drawn in the text; the reader's, for this visit. */
  shown: boolean;
  setShown: (shown: boolean) => void;
  /**
   * Where a body's highlights sit in it: the doc's for null, or a note's. Every
   * highlight the body was given, by its `from`, or null when its passage isn't there.
   */
  reportPositions: (noteId: string | null, positions: ReadonlyMap<string, number | null>) => void;
  /** The highlight whose popover is open, or null. */
  openId: string | null;
  setOpenId: (id: string | null) => void;
  /**
   * Resolves to an error message, or null once the highlight is in the list.
   * `scrubUpdateId` is the version a scrubbed view was showing, which its
   * offsets are in; null at the live end.
   */
  add: (part: HighlightPart, atVersion: string | null, scrubUpdateId: string | null) => Promise<string | null>;
  /** `add` for a passage of a note's body, which has no version to name (`addNoteHighlight`). */
  addInNote: (noteId: string, part: HighlightPart) => Promise<string | null>;
  /** Rejects when the server couldn't be reached or refused; the list is unchanged then. */
  remove: (id: string) => Promise<void>;
  /** Removes exactly the highlights listed now; one made since the page loaded, never shown, stays. */
  clear: () => Promise<void>;
  /** Resolves to an error message, or null once the note is saved. */
  editNote: (id: string, note: string) => Promise<string | null>;
  /**
   * Resolves to an error message, or null once the color is saved; the color
   * is then the one this tab's next highlight takes.
   */
  setColor: (id: string, color: string | null) => Promise<string | null>;
};

const HighlightsContext = createContext<HighlightsValue | null>(null);

/**
 * Each body's highlights' positions as last reported, by note id, and "" for
 * the doc's own text. A context of its own, read by the byline's list alone:
 * every note reports as it mounts, and in the value above each report would
 * re-render every other note.
 *
 * A highlight its body's report places at null has lost its passage. One the
 * report leaves out wasn't given to that body when it reported (one made while
 * the doc is scrubbed), and a body that hasn't reported (its card is
 * collapsed) says nothing about its highlights: both are not yet placed.
 */
type PositionsByBody = ReadonlyMap<string, ReadonlyMap<string, number | null>>;
const NO_POSITIONS: PositionsByBody = new Map();
const PositionsContext = createContext<PositionsByBody>(NO_POSITIONS);

/** Where one highlight sits in its body, "lost", or null while its body hasn't said. */
export function useHighlightPlace(): (highlight: HighlightView) => number | "lost" | null {
  const positions = useContext(PositionsContext);
  return useCallback(
    (highlight) => {
      const body = positions.get(highlight.noteId ?? "");
      if (!body?.has(highlight.id)) return null;
      return body.get(highlight.id) ?? "lost";
    },
    [positions],
  );
}

/**
 * What `add` and `editNote` answer when the action threw rather than refused:
 * a lost connection, or a session that has expired. Caught here because an
 * error thrown inside an async transition goes to the nearest error boundary,
 * which would replace the reading view and lose a note being written.
 */
const UNREACHABLE = "That didn't reach the server; check that you're still signed in, and try again.";

/**
 * Where a tab keeps the color it last picked, which its next highlight takes
 * (docs/HIGHLIGHTS.md, "Color"). Session storage: the tab's, across its
 * reloads and docs, and gone with it. A convenience, so a storage that throws
 * or is empty is the yellow.
 */
const LAST_COLOR_KEY = "multiblog:highlight-color";

function lastColor(): string | null {
  try {
    return parseHighlightColor(window.sessionStorage.getItem(LAST_COLOR_KEY)) ?? null;
  } catch {
    return null;
  }
}

function rememberColor(color: string | null): void {
  try {
    if (color === null) window.sessionStorage.removeItem(LAST_COLOR_KEY);
    else window.sessionStorage.setItem(LAST_COLOR_KEY, color);
  } catch {
    // Storage refused (a private window, blocked site data): the next highlight is yellow.
  }
}

/** The viewer's highlights here, or null on a surface that has none (no provider). */
export function useHighlights(): HighlightsValue | null {
  return useContext(HighlightsContext);
}

function samePositions(a: ReadonlyMap<string, number | null> | undefined, b: ReadonlyMap<string, number | null>): boolean {
  if (!a || a.size !== b.size) return false;
  for (const [id, pos] of b) if (!a.has(id) || a.get(id) !== pos) return false;
  return true;
}

export function HighlightsProvider({
  docId,
  initial,
  notes,
  children,
}: {
  docId: string;
  initial: HighlightView[];
  notes: HighlightNote[];
  children: ReactNode;
}) {
  const [held, setHighlights] = useState(initial);
  const [shown, setShown] = useState(true);
  const [positions, setPositions] = useState(NO_POSITIONS);
  const [openId, setOpenId] = useState<string | null>(null);

  // `notes` is the page's, so it follows a refresh where `held` doesn't: a note
  // deleted since the load takes its highlights out of the list with it.
  const highlights = useMemo(() => {
    const live = new Set(notes.flatMap((note) => (note.deleted ? [] : [note.id])));
    return held.filter((h) => h.noteId === null || live.has(h.noteId));
  }, [held, notes]);

  // Reported on every content push; a new map only when something moved, so
  // a remote keystroke elsewhere in the doc re-renders nothing here.
  const reportPositions = useCallback((noteId: string | null, next: ReadonlyMap<string, number | null>) => {
    const body = noteId ?? "";
    setPositions((current) => (samePositions(current.get(body), next) ? current : new Map(current).set(body, next)));
  }, []);

  /** Puts an action's answer in the list, or gives its message. */
  const accept = useCallback(async (action: () => ReturnType<typeof addHighlight>): Promise<string | null> => {
    let result: Awaited<ReturnType<typeof addHighlight>>;
    try {
      result = await action();
    } catch {
      return UNREACHABLE;
    }
    if (result.error || !result.highlight) return result.error ?? "That passage couldn't be highlighted.";
    const added = result.highlight;
    // A passage already highlighted comes back as that highlight (`createHighlights`).
    setHighlights((current) => (current.some((h) => h.id === added.id) ? current : [...current, added]));
    setShown(true);
    return null;
  }, []);

  const add = useCallback(
    (part: HighlightPart, atVersion: string | null, scrubUpdateId: string | null) =>
      accept(() => addHighlight(docId, part, atVersion ?? undefined, scrubUpdateId ?? undefined, lastColor() ?? undefined)),
    [accept, docId],
  );

  const addInNote = useCallback(
    (noteId: string, part: HighlightPart) => accept(() => addNoteHighlight(noteId, part, lastColor() ?? undefined)),
    [accept],
  );

  const remove = useCallback(
    async (id: string) => {
      await removeHighlightsInDoc(docId, [id]);
      setHighlights((current) => current.filter((h) => h.id !== id));
      setOpenId((current) => (current === id ? null : current));
    },
    [docId],
  );

  const clear = useCallback(async () => {
    const listed = highlights.map((h) => h.id);
    await removeHighlightsInDoc(docId, listed);
    const gone = new Set(listed);
    setHighlights((current) => current.filter((h) => !gone.has(h.id)));
    setOpenId(null);
  }, [docId, highlights]);

  const editNote = useCallback(async (id: string, note: string) => {
    let result: Awaited<ReturnType<typeof editHighlightNote>>;
    try {
      result = await editHighlightNote(id, note);
    } catch {
      return UNREACHABLE;
    }
    if (result.error) return result.error;
    const trimmed = note.trim();
    setHighlights((current) => current.map((h) => (h.id === id ? { ...h, note: trimmed === "" ? null : trimmed } : h)));
    return null;
  }, []);

  const setColor = useCallback(async (id: string, color: string | null) => {
    let result: Awaited<ReturnType<typeof editHighlightColor>>;
    try {
      result = await editHighlightColor(id, color);
    } catch {
      return UNREACHABLE;
    }
    if (result.error || result.color === undefined) return result.error ?? "That color couldn't be saved.";
    const saved = result.color;
    setHighlights((current) => current.map((h) => (h.id === id ? { ...h, color: saved } : h)));
    rememberColor(saved);
    return null;
  }, []);

  const value = useMemo(
    () => ({ docId, highlights, notes, shown, setShown, reportPositions, openId, setOpenId, add, addInNote, remove, clear, editNote, setColor }),
    [docId, highlights, notes, shown, reportPositions, openId, add, addInNote, remove, clear, editNote, setColor],
  );
  return (
    <HighlightsContext.Provider value={value}>
      <PositionsContext.Provider value={positions}>{children}</PositionsContext.Provider>
    </HighlightsContext.Provider>
  );
}
