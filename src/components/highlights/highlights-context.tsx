"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { addHighlight, addNoteHighlight, editHighlightColor, editHighlightNote, removeHighlightsInDoc } from "@/app/actions/highlights";
import { parseHighlightColor } from "@/lib/highlight-color";
import type { HighlightView } from "@/lib/highlight-data";
import { highlightPlace, type HighlightPositions } from "@/lib/highlight-order";
import { UNREACHABLE_MESSAGE } from "@/lib/unreachable-message";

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
  /** Opens one's popover, or closes the open one; does nothing while `holdOpen` holds it. */
  setOpenId: (id: string | null) => void;
  /** Keeps the open popover open, against `setOpenId`, while it has a note that isn't saved. */
  holdOpen: (held: boolean) => void;
  /**
   * Resolves to an error message, or null once the highlight is in the list.
   * `scrubUpdateId` is the version a scrubbed view was showing, which its
   * offsets are in; null at the live end.
   */
  add: (part: HighlightPart, atVersion: string | null, scrubUpdateId: string | null) => Promise<string | null>;
  /** `add` for a passage of a note's body, which has no version to name (`addNoteHighlight`). */
  addInNote: (noteId: string, part: HighlightPart) => Promise<string | null>;
  /** Resolves to null once it is gone. Rejects when the action threw (no connection, an expired session); the list is unchanged then. */
  remove: (id: string) => Promise<null>;
  /**
   * Removes exactly the highlights listed now; one made since the page loaded,
   * never shown, stays. Resolves and rejects as `remove` does, with whatever
   * went before a rejection already off the list.
   */
  clear: () => Promise<null>;
  /** Resolves to an error message, or null once the note is saved. */
  editNote: (id: string, note: string) => Promise<string | null>;
  /**
   * Resolves to an error message, or null once the color is saved; the color
   * is then the one this tab's next highlight takes.
   */
  setColor: (id: string, color: string | null) => Promise<string | null>;
};

const HighlightsContext = createContext<HighlightsValue | null>(null);

// Each body's highlights' positions as last reported (highlight-order.ts). A
// context of its own, read by the byline's list alone: every note reports as
// it mounts, and in the value above each report would re-render every other
// note.
const NO_POSITIONS: HighlightPositions = new Map();
const PositionsContext = createContext<HighlightPositions>(NO_POSITIONS);

/** Where one highlight sits in its body, "lost", or null while its body hasn't said. */
export function useHighlightPlace(): (highlight: HighlightView) => number | "lost" | null {
  const positions = useContext(PositionsContext);
  return useCallback((highlight) => highlightPlace(positions, highlight), [positions]);
}

// `add`, `editNote` and `setColor` answer UNREACHABLE_MESSAGE when the action
// threw rather than refused, so a note being written isn't lost to an error
// boundary replacing the reading view. `remove` and `clear` reject instead,
// for the button's runner to catch (`useSelectionAction`), which says the same.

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
  const [openId, setOpen] = useState<string | null>(null);

  // A note being written in the open popover holds it open: a press outside,
  // Escape, a click on another highlight and a new selection all ask through
  // `setOpenId`, and none of them is the person giving up what they typed.
  // Save and Cancel end the hold, and removing the highlight goes past it.
  const noteHeld = useRef(false);
  const holdOpen = useCallback((held: boolean) => {
    noteHeld.current = held;
  }, []);
  const setOpenId = useCallback((id: string | null) => {
    if (!noteHeld.current) setOpen(id);
  }, []);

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
      return UNREACHABLE_MESSAGE;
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
      setOpen((current) => (current === id ? null : current));
      return null;
    },
    [docId],
  );

  const clear = useCallback(async () => {
    // One call takes a bounded number of ids and says how many, so a long
    // list goes in several, and each batch leaves the list as it lands.
    let rest = highlights.map((h) => h.id);
    while (rest.length > 0) {
      const { taken } = await removeHighlightsInDoc(docId, rest);
      if (taken <= 0) throw new Error("No highlight was removed.");
      const gone = new Set(rest.slice(0, taken));
      setHighlights((current) => current.filter((h) => !gone.has(h.id)));
      rest = rest.slice(taken);
    }
    setOpen(null);
    return null;
  }, [docId, highlights]);

  const editNote = useCallback(async (id: string, note: string) => {
    let result: Awaited<ReturnType<typeof editHighlightNote>>;
    try {
      result = await editHighlightNote(id, note);
    } catch {
      return UNREACHABLE_MESSAGE;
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
      return UNREACHABLE_MESSAGE;
    }
    if (result.error || result.color === undefined) return result.error ?? "That color couldn't be saved.";
    const saved = result.color;
    setHighlights((current) => current.map((h) => (h.id === id ? { ...h, color: saved } : h)));
    rememberColor(saved);
    return null;
  }, []);

  const value = useMemo(
    () => ({ docId, highlights, notes, shown, setShown, reportPositions, openId, setOpenId, holdOpen, add, addInNote, remove, clear, editNote, setColor }),
    [docId, highlights, notes, shown, reportPositions, openId, setOpenId, holdOpen, add, addInNote, remove, clear, editNote, setColor],
  );
  return (
    <HighlightsContext.Provider value={value}>
      <PositionsContext.Provider value={positions}>{children}</PositionsContext.Provider>
    </HighlightsContext.Provider>
  );
}
