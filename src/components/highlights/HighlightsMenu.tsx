"use client";

import { useRef, useState, useTransition } from "react";
import { useCloseOnOutsideClick } from "@/components/use-close-on-outside-click";
import type { HighlightView } from "@/lib/highlight-data";
import { highlightLayer } from "@/lib/highlight-color";
import { scrollToHighlight } from "./highlight-dom";
import { useHighlights } from "./highlights-context";
import styles from "./Highlights.module.css";

const QUOTE_CHARS = 140;

function clipped(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS)}…` : flat;
}

/**
 * docs/HIGHLIGHTS.md — the byline's list of the viewer's highlights on this
 * doc: each by its quote, in the order they sit in the text, and then any
 * whose passage is gone, which nothing else on the page can show. A quote
 * jumps to its passage and opens its popover; Done removes it; the head
 * hides them all from the text, or clears them. Renders nothing with none.
 * A <details>, as the Actions menu beside it is.
 */
export default function HighlightsMenu() {
  const ctx = useHighlights();
  const menuRef = useRef<HTMLDetailsElement>(null);
  useCloseOnOutsideClick(menuRef);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!ctx || ctx.highlights.length === 0) return null;
  const { highlights, positions } = ctx;

  // In the text's order once the reading body has placed them; before that,
  // the order they were made in.
  const placed: HighlightView[] = [];
  const lost: HighlightView[] = [];
  for (const h of highlights) {
    if (positions === null || positions.has(h.id)) placed.push(h);
    else lost.push(h);
  }
  if (positions !== null) placed.sort((a, b) => positions.get(a.id)! - positions.get(b.id)!);

  function jump(id: string) {
    if (menuRef.current) menuRef.current.open = false;
    if (!ctx) return;
    if (!ctx.shown) ctx.setShown(true);
    // After the menu closes and any re-shown highlight is painted.
    window.requestAnimationFrame(() => {
      if (scrollToHighlight(id)) ctx.setOpenId(id);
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
          <span className={styles.lostQuote} title="This passage is no longer in the doc">
            <span className={styles.quoteWash} style={{ backgroundImage: highlightLayer(h.color) }}>
              “{clipped(h.shown)}”
            </span>
          </span>
        ) : (
          <button type="button" className={styles.quoteButton} onClick={() => jump(h.id)}>
            <span className={styles.quoteWash} style={{ backgroundImage: highlightLayer(h.color) }}>
              “{clipped(h.shown)}”
            </span>
          </button>
        )}
        {h.note && <span className={styles.itemNote}>{h.note}</span>}
        {(h.by || isLost) && (
          <span className={styles.itemMeta}>
            {isLost && "Passage not found"}
            {isLost && h.by && " · "}
            {h.by && `by ${h.by}`}
          </span>
        )}
      </div>
      <button
        type="button"
        className={styles.doneButton}
        disabled={pending}
        onClick={() => run(() => ctx.remove(h.id), "That highlight couldn't be removed; try again.")}
      >
        Done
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
                Remove all {highlights.length}?{" "}
                <button
                  type="button"
                  className={styles.linkButton}
                  disabled={pending}
                  onClick={() => run(() => ctx.clear(), "The highlights couldn't be cleared; try again.")}
                >
                  Remove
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
