"use client";

import { useCallback, useState, useTransition } from "react";
import { UNREACHABLE_MESSAGE } from "@/lib/unreachable-message";

/**
 * What a button in a selection popover runs (AnnotationPopover,
 * NoteSelectionPopover), and one in a highlight's popover or the byline's
 * list of them: an action answering null once it is done, or the
 * message to show in the popover's error slot. Success usually clears the
 * selection upstream, which unmounts the popover; a message keeps it open.
 * `working` is true while one runs, for the buttons to disable on. `run`
 * keeps its identity, so an effect may depend on it.
 *
 * A throw (a lost connection, an expired session) is caught into that slot
 * too: one left to escape an async transition goes to the nearest error
 * boundary and replaces the reading view.
 */
export function useSelectionAction() {
  const [working, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = useCallback((action: () => Promise<string | null>) => {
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
  }, []);

  return { working, error, run };
}
