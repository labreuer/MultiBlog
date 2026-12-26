"use client";

import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { Editor } from "@tiptap/react";
import { NEUTRAL_THREAD_COLOR } from "@/lib/author-colors";
import { setPendingAnnotation, type PendingRange } from "@/lib/pending-annotation-extension";
import { useSelectionPopover, type PendingSelection } from "@/lib/use-selection-popover";
import { useHighlights } from "../highlights/highlights-context";

export type BodySelection = { from: number; to: number; quotedText: string };

/** A card's reply, as its body needs it: what a selection in the body can do to it. */
export type NoteReply = {
  /** A composer is open, or its draft is on the way. */
  open: boolean;
  /** The passage of this body it quotes. */
  current: BodySelection | null;
  /** Opens one, quoting this passage. */
  start: (selection: BodySelection) => void;
  /** Points the open one at another passage, storing it once the selection settles. */
  repoint: (selection: BodySelection) => void;
  /** Puts back the passage the open one quoted before, or none, storing it at once. */
  restore: (selection: BodySelection | null) => void;
};

export type NoteSelection = {
  /** The selection a popover is open over, or null. */
  pending: PendingSelection | null;
  /** The open reply was pointed at this selection as it was made. */
  requoted: boolean;
  popoverRef: (el: HTMLDivElement | null) => void;
  /** Wire to the body editor's selection updates. */
  onSelectionUpdate: (editor: Editor) => void;
  /** Call with the body's editor as it is built, and after a new body is pushed into it. */
  redraw: (editor: Editor) => void;
  /** Null when there is nothing to reply with: one is open, or one was posted from this card. */
  onReply: (() => void) | null;
  /** Null on a surface with no highlights. Resolves to an error message, or null once done. */
  onHighlight: (() => Promise<string | null>) | null;
  dismiss: () => void;
};

/**
 * docs/ANNOTATIONS.md, "Replies anchor into their parent" — a selection in a
 * posted note's body, and what it offers: a reply that quotes it, or, on a
 * page that has them, a highlight (docs/HIGHLIGHTS.md). The gesture, the
 * popover's place and its dismissal are the doc's own (`useSelectionPopover`).
 *
 * What is a note's alone is the reply that may already be open. A selection
 * then points that reply at the passage, since the reader is refining what
 * they are answering, and Highlight, where there is one, is an "instead": it
 * gives the reply back the passage it had.
 */
export function useNoteSelection({
  noteId,
  editorRef,
  containerRef,
  viewerColor,
  reply,
}: {
  noteId: string;
  editorRef: RefObject<Editor | null>;
  containerRef: RefObject<HTMLElement | null>;
  viewerColor: string | null;
  reply: NoteReply | null;
}): NoteSelection {
  const highlights = useHighlights();
  const color = viewerColor ?? NEUTRAL_THREAD_COLOR;

  // The passage an open reply quotes, drawn whenever no selection is.
  const restingRef = useRef<PendingRange>(null);
  // From a selection's first step to its end: what the reply quoted before it.
  // A ref written as the selection is captured, because a drag captures many
  // times between renders, and only the first of them still sees the answer.
  const gestureRef = useRef<{ before: BodySelection | null } | null>(null);
  const onRelease = useCallback(() => {
    gestureRef.current = null;
    return restingRef.current;
  }, []);

  // Above the selection once a reply is open: its composer is right under the
  // card, and under a short note a popover below would cover it.
  const side = reply?.open ? "above" : "below";
  const selection = useSelectionPopover({ editorRef, containerRef, userColor: color, onRelease, side });

  const current = reply?.current ?? null;
  useEffect(() => {
    restingRef.current = current ? { from: current.from, to: current.to, color } : null;
    if (editorRef.current && !gestureRef.current) setPendingAnnotation(editorRef.current.view, restingRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- editorRef is a stable ref
  }, [current, color]);

  const canReply = reply !== null && !reply.open;
  const offersSomething = canReply || highlights !== null;

  function onSelectionUpdate(editor: Editor) {
    const { from, to, empty } = editor.state.selection;
    const quotedText = empty ? "" : editor.state.doc.textBetween(from, to, " ");
    const selected = quotedText.trim() ? { from, to, quotedText } : null;
    // Only where a popover opens, since its release is what ends the gesture.
    // Where none does, the reply's new passage is drawn by the effect above.
    if (selected && offersSomething && !gestureRef.current) gestureRef.current = { before: current };
    // An empty selection goes too, and closes the popover: a click in the body
    // is a dismissal, as it is in the doc's.
    if (offersSomething || !selected) selection.capture(editor);
    if (selected && reply?.open) reply.repoint(selected);
  }

  function redraw(editor: Editor) {
    // The words under a selection may be gone, and the decoration went with
    // the document it was drawn in.
    if (gestureRef.current) selection.clear(editor);
    else setPendingAnnotation(editor.view, restingRef.current);
  }

  const pending = offersSomething ? selection.pending : null;
  const requoted = pending !== null && !!reply?.open && current?.from === pending.from && current.to === pending.to;

  return {
    pending,
    requoted,
    popoverRef: selection.popoverRef,
    onSelectionUpdate,
    redraw,
    onReply:
      canReply && pending
        ? () => {
            reply.start({ from: pending.from, to: pending.to, quotedText: pending.quotedText });
            selection.clear();
          }
        : null,
    onHighlight:
      highlights && pending
        ? async () => {
            // Before the highlight is awaited, so a reply posted meanwhile
            // quotes what it did before this selection.
            const gesture = gestureRef.current;
            if (reply?.open && gesture) reply.restore(gesture.before);
            const message = await highlights.addInNote(noteId, {
              from: pending.from,
              to: pending.to,
              quotedText: pending.quotedText,
            });
            if (message) return message;
            // Only its own selection: the reader may have gone back to the
            // composer meanwhile, whose caret clearing would take, or have
            // selected something else.
            if (gestureRef.current === gesture) selection.clear();
            return null;
          }
        : null,
    dismiss: () => selection.clear(),
  };
}
