"use client";

import { useState, useTransition } from "react";
import { createPortal } from "react-dom";
import type { NoteSelection } from "./use-note-selection";
import styles from "./AnnotationPopover.module.css";
import composerStyles from "./AnnotationComposer.module.css";
import { UNREACHABLE_MESSAGE } from "@/lib/unreachable-message";

/**
 * docs/ANNOTATIONS.md, "Replies anchor into their parent" — what a selection
 * in a note's body offers, in the doc popover's own box and button row
 * (AnnotationPopover). Nothing is created until a button is pressed; Reply
 * then opens its composer under the card, not in here.
 *
 * Rendered into <body>: a long body sits in a box that masks whatever it
 * holds, a fixed child included (ClampedBody). It is still inside the body's
 * React tree, which is what "outside" is measured by (outside-mousedown.ts).
 */
export default function NoteSelectionPopover({
  pending,
  requoted,
  popoverRef,
  onReply,
  onHighlight,
  onDismiss,
}: {
  pending: NonNullable<NoteSelection["pending"]>;
  onDismiss: NoteSelection["dismiss"];
} & Pick<NoteSelection, "requoted" | "popoverRef" | "onReply" | "onHighlight">) {
  const [working, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  // A throw is caught into the same slot as a refusal, for the reason
  // AnnotationPopover's runSelectionAction gives.
  function highlight() {
    if (!onHighlight) return;
    setError(null);
    startTransition(async () => {
      let message: string | null;
      try {
        message = await onHighlight();
      } catch {
        message = UNREACHABLE_MESSAGE;
      }
      if (message) setError(message);
    });
  }

  const quote = pending.shown.length > 80 ? `${pending.shown.slice(0, 80)}…` : pending.shown;
  return createPortal(
    <div ref={popoverRef} data-testid="note-selection-popup" className={styles.popover}>
      <p className={styles.quotedText}>
        {requoted ? "Your reply now quotes" : "Selected"}: “{quote}”
      </p>
      <div className={composerStyles.buttonRow}>
        {onReply && (
          <button type="button" onClick={onReply} disabled={working} className={composerStyles.submit}>
            Reply
          </button>
        )}
        {onHighlight && (
          <button type="button" onClick={highlight} disabled={working} className={composerStyles.moveToBottom}>
            {requoted ? "Highlight instead" : "Highlight"}
          </button>
        )}
        <button type="button" onClick={onDismiss} className={composerStyles.cancel}>
          {requoted ? "Close" : "Cancel"}
        </button>
      </div>
      {error && <p className={composerStyles.error}>{error}</p>}
    </div>,
    document.body,
  );
}
