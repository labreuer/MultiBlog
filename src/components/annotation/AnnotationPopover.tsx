"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createDraftAnnotation, updateDraftAnchor } from "@/app/actions/annotations";
import LiveAnnotationComposer from "./LiveAnnotationComposer";
import type { AnnotationConnectionBundle } from "@/lib/annotation-connection";
import { useAnnotationMove } from "./annotation-move-context";
import styles from "./AnnotationPopover.module.css";
import composerStyles from "./AnnotationComposer.module.css";
import { UNREACHABLE_MESSAGE } from "@/lib/unreachable-message";

type Props = {
  docId: string;
  // The caller positions this popover through it — floating-ui writes
  // left/top straight onto the element (useSelectionPopover /
  // useEditorAnnotationWidget), and only the caller knows the anchor and
  // the bounds to clamp into.
  elementRef?: React.Ref<HTMLDivElement>;
  from: number;
  to: number;
  quotedText: string;
  /** The passage as its reader sees it, each entity chip as its label. `quotedText` is what an anchor compares, and holds U+FFFC there. */
  quoteShown: string;
  // PLAN.md §13o — passed straight through to LiveAnnotationComposer; "mark"
  // only from the doc editor, which is also the only caller of the three
  // props below.
  anchorMode?: "mark" | "columns";
  // PLAN.md §13q — the document version the selection was read against,
  // captured at selection time by useSelectionPopover. Threaded straight
  // through; only postAnnotation knows what to do with it.
  atVersion?: string | null;
  // PLAN.md §12p/§13 — the reading view's own scrub position when known
  // precisely, threaded straight through to LiveAnnotationComposer.
  ydocUpdateId?: string | null;
  // False on the doc editor (PLAN.md §18/COLLAB.md §5) — there is no bottom
  // composer there for a draft to move to.
  allowMoveToBottom?: boolean;
  // Opens straight into the composer instead of showing the "Annotate"
  // button first (PLAN.md §18f). Set by the doc editor, whose collapsed
  // marker already *is* the stage this button would be: the reason the
  // button exists — not spinning up a DRAFT row and a live connection on
  // every micro-adjustment of a selection still being dragged — is already
  // paid for by the marker, and a second click to reach the same composer
  // would be one too many. Never set on the reading views, which have no
  // marker stage of their own.
  autoOpen?: boolean;
  // PLAN.md §18/COLLAB.md §5 — present only from the doc editor's own
  // selection widget, which captured `from`/`to` as Y.RelativePositions
  // rather than trusting the offsets above to still be right by the time
  // the reader clicks Post. Threaded straight through to
  // LiveAnnotationComposer, which is where it actually matters (submit
  // time, not composer-open time).
  resolveAnchor?: () => { from: number; to: number } | null;
  // docs/ANCHORED_LINKS.md — posts the current selection as a part of the
  // viewer's open link (their draft, or a minted link they are editing);
  // resolves to an error message, or null on success (the caller
  // clears the selection itself, which unmounts this popover). Supplied by
  // the reading view only — the doc editor's widget leaves it undefined and
  // gets no button, the same way autoOpen keys that surface's other
  // differences.
  onAddToLink?: () => Promise<string | null>;
  // docs/HIGHLIGHTS.md — highlights the selection for the viewer alone, with
  // the same contract as onAddToLink: an error message, or null once the
  // caller has cleared the selection. Reading views only, like it.
  onHighlight?: () => Promise<string | null>;
  onPosted: () => void;
  onCancel: () => void;
};

// The inline annotation popover (PLAN.md §13j Phase 3). Two stages, not one:
// selecting text alone never creates anything — DocReadingBody's own
// pending-selection decoration (pending-annotation-extension.ts) already
// shows the selection is "about to be annotated" for free, so there's no
// need to also spin up a draft row and a live editor connection on every
// micro-adjustment of a selection someone is still dragging. A row (and its
// ydoc) exists only once "Annotate" — or "Move to bottom", which needs one
// too — is actually clicked.
export default function AnnotationPopover({
  docId,
  elementRef,
  from,
  to,
  quotedText,
  quoteShown,
  anchorMode = "columns",
  atVersion = null,
  ydocUpdateId = null,
  allowMoveToBottom = true,
  autoOpen = false,
  resolveAnchor,
  onAddToLink,
  onHighlight,
  onPosted,
  onCancel,
}: Props) {
  // The draft this popover created, with the connection bundle the same
  // action handed back (annotation-connection.ts). One state value rather
  // than two, so the composer can never mount on the id in a render where
  // the bundle hasn't landed yet — it is only read once, when the composer's
  // connection effect first runs.
  const [draft, setDraft] = useState<{ id: string; connection?: AnnotationConnectionBundle } | null>(null);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const { setMovedDraft } = useAnnotationMove();

  function ensureDraft(after: (id: string) => void) {
    setError(null);
    startTransition(async () => {
      const existing = draft;
      if (existing) {
        after(existing.id);
        return;
      }
      const result = await createDraftAnnotation(docId);
      if ("error" in result) {
        setError(result.error);
        return;
      }
      // The selection goes onto the row too, so the draft keeps it through a
      // reload — unawaited, since the composer posts the anchor it has in
      // hand and only a reload needs the row's (updateDraftAnchor). From the
      // doc editor as well: its post clears the stored trio as it writes the
      // mark, and a reload sends the draft to the reading view's "Your
      // private notes", which posts by columns.
      updateDraftAnchor(result.id, { from, to, quotedText, atVersion, ydocUpdateId }).catch(() => {});
      setDraft({ id: result.id, connection: result.connection });
      after(result.id);
    });
  }

  function handleMoveToBottom() {
    ensureDraft((id) => {
      setMovedDraft({ id, anchorFrom: from, anchorTo: to, quotedText });
      onCancel();
    });
  }

  // Success clears the selection upstream, which unmounts this popover; an
  // error keeps it open with the message in the shared error slot. A throw
  // (a lost connection, an expired session) is caught into that slot too: one
  // left to escape an async transition goes to the nearest error boundary and
  // replaces the reading view.
  function runSelectionAction(action: () => Promise<string | null>) {
    setError(null);
    startTransition(async () => {
      let message: string | null;
      try {
        message = await action();
      } catch {
        message = UNREACHABLE_MESSAGE;
      }
      if (message) setError(message);
    });
  }

  function handleAddToLink() {
    if (onAddToLink) runSelectionAction(onAddToLink);
  }

  function handleHighlight() {
    if (onHighlight) runSelectionAction(onHighlight);
  }

  // Fires once, on mount, for the marker-first surface. A ref rather than a
  // `draft === null` guard: `ensureDraft` is async inside a transition, so
  // a second effect run before the first resolves would create a second
  // orphan DRAFT row.
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (!autoOpen || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    ensureDraft(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only by construction; ensureDraft closes over state this deliberately doesn't re-run for
  }, [autoOpen]);

  // No coordinates of its own: placement is the caller's job, written onto
  // this element through `elementRef` (the gap below the selection is
  // POPOVER_GAP in the caller's offset() middleware, not an extra offset
  // stacked here).
  return (
    <div ref={elementRef} data-testid="annotation-popup" className={styles.popover}>
      <p className={styles.quotedText}>
        Annotating: “{quoteShown.length > 80 ? `${quoteShown.slice(0, 80)}…` : quoteShown}”
      </p>
      {draft ? (
        <LiveAnnotationComposer
          annotationId={draft.id}
          connection={draft.connection}
          anchorFrom={from}
          anchorTo={to}
          quotedText={quotedText}
          anchorMode={anchorMode}
          atVersion={atVersion}
          ydocUpdateId={ydocUpdateId}
          resolveAnchor={resolveAnchor}
          onPosted={onPosted}
          onCancel={onCancel}
          bounded
          onMoveToBottom={
            allowMoveToBottom
              ? () => {
                  setMovedDraft({ id: draft.id, anchorFrom: from, anchorTo: to, quotedText });
                  onCancel();
                }
              : undefined
          }
        />
      ) : autoOpen ? (
        // The marker was the decision; offering "Annotate" now would be
        // asking for it twice. Only the round trip that creates the row is
        // left to wait out — and Cancel, since it can fail.
        <div className={composerStyles.buttonRow}>
          <p className={composerStyles.status}>Opening…</p>
          <button type="button" onClick={onCancel} className={composerStyles.cancel}>
            Cancel
          </button>
        </div>
      ) : (
        <div className={composerStyles.buttonRow}>
          <button
            type="button"
            onClick={() => ensureDraft(() => {})}
            disabled={pending}
            className={`${composerStyles.submit} ${pending ? composerStyles.submitPending : ""}`}
          >
            {pending ? "Opening…" : "Annotate"}
          </button>
          {onHighlight && (
            <button type="button" onClick={handleHighlight} disabled={pending} className={composerStyles.moveToBottom}>
              Highlight
            </button>
          )}
          {onAddToLink && (
            <button type="button" onClick={handleAddToLink} disabled={pending} className={composerStyles.moveToBottom}>
              Add to link
            </button>
          )}
          {allowMoveToBottom && (
            <button type="button" onClick={handleMoveToBottom} disabled={pending} className={composerStyles.moveToBottom}>
              Move to bottom ⤓
            </button>
          )}
          <button type="button" onClick={onCancel} className={composerStyles.cancel}>
            Cancel
          </button>
        </div>
      )}
      {error && <p className={composerStyles.error}>{error}</p>}
    </div>
  );
}
