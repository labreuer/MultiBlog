"use client";

import { useRef, useState, useTransition } from "react";
import { useCloseOnOutsideClick } from "@/components/use-close-on-outside-click";
import type { HighlightView } from "@/lib/highlight-data";
import { highlightLayer } from "@/lib/highlight-color";
import { jumpToHighlight } from "./highlight-dom";
import { useHighlightPlace, useHighlights, type HighlightNote } from "./highlights-context";
import styles from "./Highlights.module.css";

const QUOTE_CHARS = 140;

function clipped(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS)}…` : flat;
}

/** The cards a note is under, outermost first, itself last. */
function cardsOf(noteId: string | null, notes: ReadonlyMap<string, HighlightNote>): string[] {
  const cards: string[] = [];
  for (let id = noteId; id !== null && !cards.includes(id); id = notes.get(id)?.parentId ?? null) cards.unshift(id);
  return cards;
}

/**
 * docs/HIGHLIGHTS.md — the byline's list of the viewer's highlights on this
 * doc: each by its quote, in the order they sit in the text, then those in the
 * notes on it, each naming whose note, thread by thread; and then any whose passage is gone, which nothing else on the page can show. A quote
 * jumps to its passage and opens its popover; Remove removes it; the head
 * hides them all from the text, or clears them. Renders nothing with none.
 * A <details>, as the Actions menu beside it is.
 */
export default function HighlightsMenu() {
  const ctx = useHighlights();
  const placeOf = useHighlightPlace();
  const menuRef = useRef<HTMLDetailsElement>(null);
  useCloseOnOutsideClick(menuRef);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!ctx || ctx.highlights.length === 0) return null;
  const { highlights } = ctx;
  const notes = new Map(ctx.notes.map((note) => [note.id, note]));
  const noteOrder = new Map(ctx.notes.map((note, i) => [note.id, i]));

  // The doc's own first, in the text's order once the reading body has placed
  // them, and then each note's in that note's. One not yet placed comes after
  // its body's placed ones, in the order it was made, which the sort keeps.
  const placed: HighlightView[] = [];
  const lost: HighlightView[] = [];
  for (const h of highlights) (placeOf(h) === "lost" ? lost : placed).push(h);
  const bodyOf = (h: HighlightView) => (h.noteId === null ? -1 : (noteOrder.get(h.noteId) ?? noteOrder.size));
  const posOf = (h: HighlightView) => {
    const place = placeOf(h);
    return typeof place === "number" ? place : Number.MAX_SAFE_INTEGER;
  };
  placed.sort((a, b) => bodyOf(a) - bodyOf(b) || posOf(a) - posOf(b));

  function jump(h: HighlightView) {
    if (menuRef.current) menuRef.current.open = false;
    if (!ctx) return;
    if (!ctx.shown) ctx.setShown(true);
    // After the menu closes and any re-shown highlight is painted.
    window.requestAnimationFrame(() => {
      void jumpToHighlight(h.id, cardsOf(h.noteId, notes)).then((there) => {
        if (there) ctx.setOpenId(h.id);
      });
    });
  }

  function run(action: () => Promise<void>, failure: string) {
    setError(null);
    startTransition(async () => {
      try {
        await action();
      } catch {
        setError(failure);
      }
    });
  }

  const item = (h: HighlightView, isLost: boolean) => (
    <li key={h.id} className={styles.item}>
      <div className={styles.itemText}>
        {isLost ? (
          <span className={styles.lostQuote} title={`This passage is no longer in the ${h.noteId === null ? "doc" : "note"}`}>
            <span className={styles.quoteWash} style={{ backgroundImage: highlightLayer(h.color) }}>
              “{clipped(h.shown)}”
            </span>
          </span>
        ) : (
          <button type="button" className={styles.quoteButton} onClick={() => jump(h)}>
            <span className={styles.quoteWash} style={{ backgroundImage: highlightLayer(h.color) }}>
              “{clipped(h.shown)}”
            </span>
          </button>
        )}
        {h.note && <span className={styles.itemNote}>{h.note}</span>}
        {(h.noteId !== null || h.by || isLost) && (
          <span className={styles.itemMeta}>
            {[
              h.noteId !== null && `in ${notes.get(h.noteId)?.name}’s note`,
              isLost && "Passage not found",
              h.by && `by ${h.by}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
      </div>
      <button
        type="button"
        className={styles.itemRemove}
        disabled={pending}
        onClick={() => run(() => ctx.remove(h.id), "That highlight couldn't be removed; try again.")}
      >
        Remove
      </button>
    </li>
  );

  return (
    <span className={styles.menuWrap}>
      <details ref={menuRef} onToggle={() => setConfirmingClear(false)}>
        <summary className={styles.summary} data-testid="highlights-menu">
          Highlights ({highlights.length}) <span aria-hidden="true">▾</span>
        </summary>
        <div className={styles.panel}>
          <div className={styles.panelHead}>
            <label className={styles.showToggle}>
              <input type="checkbox" checked={ctx.shown} onChange={(event) => ctx.setShown(event.target.checked)} /> Show in text
            </label>
            {confirmingClear ? (
              <span className={styles.clearConfirm}>
                Clear all {highlights.length}?{" "}
                <button
                  type="button"
                  className={styles.linkButton}
                  disabled={pending}
                  onClick={() => run(() => ctx.clear(), "The highlights couldn't be cleared; try again.")}
                >
                  Clear
                </button>{" "}
                <button type="button" className={styles.linkButton} onClick={() => setConfirmingClear(false)}>
                  Keep
                </button>
              </span>
            ) : (
              <button type="button" className={styles.linkButton} onClick={() => setConfirmingClear(true)}>
                Clear all
              </button>
            )}
          </div>
          <ul className={styles.list}>
            {placed.map((h) => item(h, false))}
            {lost.map((h) => item(h, true))}
          </ul>
          {error && <p className={styles.error}>{error}</p>}
        </div>
      </details>
    </span>
  );
}
