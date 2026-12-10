"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { addHighlight, editHighlightColor, editHighlightNote, removeHighlightsInDoc } from "@/app/actions/highlights";
import { parseHighlightColor } from "@/lib/highlight-color";
import type { HighlightView } from "@/lib/highlight-data";

// docs/HIGHLIGHTS.md — the viewer's highlights on the doc being read, shared
// by the three things that show them: the reading body (paint, click, the
// selection's Highlight button), the popover a click opens, and the byline's
// list. A context rather than a module store (open-link-store.ts) because
// all three sit under one provider in doc-reading-view.tsx; seeded from the
// server's read, and from then on the actions' answers are the whole
// delivery — nothing revalidates.

export type HighlightPart = { from: number; to: number; quotedText: string };

type HighlightsValue = {
  docId: string;
  highlights: HighlightView[];
  /** Whether highlights are drawn in the text; the reader's, for this visit. */
  shown: boolean;
  setShown: (shown: boolean) => void;
  /**
   * Where each highlight sits in the live text (its `from`), for the list's
   * order; one absent from it has lost its passage. Null until the reading
   * body has resolved them once.
   */
  positions: ReadonlyMap<string, number> | null;
  reportPositions: (positions: ReadonlyMap<string, number>) => void;
  /** The highlight whose popover is open, or null. */
  openId: string | null;
  setOpenId: (id: string | null) => void;
  /**
   * Resolves to an error message, or null once the highlight is in the list.
   * `scrubUpdateId` is the version a scrubbed view was showing, which its
   * offsets are in; null at the live end.
   */
  add: (part: HighlightPart, atVersion: string | null, scrubUpdateId: string | null) => Promise<string | null>;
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

function samePositions(a: ReadonlyMap<string, number> | null, b: ReadonlyMap<string, number>): boolean {
  if (!a || a.size !== b.size) return false;
  for (const [id, pos] of b) if (a.get(id) !== pos) return false;
  return true;
}

export function HighlightsProvider({ docId, initial, children }: { docId: string; initial: HighlightView[]; children: ReactNode }) {
  const [highlights, setHighlights] = useState(initial);
  const [shown, setShown] = useState(true);
  const [positions, setPositions] = useState<ReadonlyMap<string, number> | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  // Reported on every content push; a new map only when something moved, so
  // a remote keystroke elsewhere in the doc re-renders nothing here.
  const reportPositions = useCallback((next: ReadonlyMap<string, number>) => {
    setPositions((current) => (samePositions(current, next) ? current : next));
  }, []);

  const add = useCallback(
    async (part: HighlightPart, atVersion: string | null, scrubUpdateId: string | null) => {
      let result: Awaited<ReturnType<typeof addHighlight>>;
      try {
        result = await addHighlight(docId, part, atVersion ?? undefined, scrubUpdateId ?? undefined, lastColor() ?? undefined);
      } catch {
        return UNREACHABLE;
      }
      if (result.error || !result.highlight) return result.error ?? "That passage couldn't be highlighted.";
      const added = result.highlight;
      // A passage already highlighted comes back as that highlight (`createHighlights`).
      setHighlights((current) => (current.some((h) => h.id === added.id) ? current : [...current, added]));
      setShown(true);
      return null;
    },
    [docId],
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
    () => ({ docId, highlights, shown, setShown, positions, reportPositions, openId, setOpenId, add, remove, clear, editNote, setColor }),
    [docId, highlights, shown, positions, reportPositions, openId, add, remove, clear, editNote, setColor],
  );
  return <HighlightsContext.Provider value={value}>{children}</HighlightsContext.Provider>;
}
