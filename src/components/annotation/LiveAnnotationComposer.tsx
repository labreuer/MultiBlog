"use client";

import { usePdfCaptureOrigin } from "@/components/pdf/pdf-capture-context";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import AnnotationBody from "./AnnotationBody";
import { OUT_OF_DATE_BODY, useAnnotationProvider } from "./use-annotation-provider";
import { useDocPresence } from "./doc-presence-context";
import { useAnnotationReload } from "./annotation-reload-context";
import { postAnnotation, saveDraftAnnotation, discardDraftAnnotation } from "@/app/actions/annotations";
import type { AnnotationTarget } from "@/lib/annotation-container";
import type { AnnotationConnectionBundle } from "@/lib/annotation-connection";
import styles from "./AnnotationComposer.module.css";
import { displayNameOf } from "@/lib/display-name";

type Props = {
  annotationId: string;
  // The connection bundle `createDraftAnnotation` handed back with the id,
  // when this composer is mounted on a row the same click created
  // (annotation-connection.ts). Absent for a draft that arrived some other
  // way — a moved draft, OwnDraftsList, the editor's rail — and the hook
  // then fetches one, which is what every caller used to do.
  connection?: AnnotationConnectionBundle;
  anchorFrom?: number;
  anchorTo?: number;
  quotedText?: string;
  // True from a parent that knows the reply quotes nothing, as opposed to one
  // that doesn't know (a draft reopened after a reload), for which posting
  // keeps the passage stored on the row.
  noAnchor?: boolean;
  // PLAN.md §13o — which anchoring mechanism this composer's surface uses.
  // Defaults to "columns" (either reading view); only the doc editor's own
  // popover passes "mark", because only it already holds a writable
  // connection to the document the mark would be written into.
  anchorMode?: "mark" | "columns";
  // PLAN.md §13q — passed to postAnnotation, which converts it to a
  // ydoc_update.id. Absent from any surface with no live Y.Doc to capture
  // from, in which case the action falls back to the log tail.
  atVersion?: string | null;
  // PLAN.md §12p/§13 — passed straight to postAnnotation; absent from every
  // caller but the inline popover on a scrub-frozen reading view, which is
  // the only one that ever knows a position more precise than "just now".
  ydocUpdateId?: string | null;
  // PLAN.md §18/COLLAB.md §5 — present only from the doc editor's own
  // selection widget. When set, this is authoritative over anchorFrom/
  // anchorTo at submit time: those two are what the selection was when
  // composing *started*, exactly the stale value Phase 3 exists to stop
  // trusting. A null result (the anchored text is gone) posts document-level
  // rather than falling back to the stale offsets.
  resolveAnchor?: () => { from: number; to: number } | null;
  // PLAN.md §19 — a PDF anchor (docs/PDF.md §2's Target), present only from the
  // /pdf/[slug] composer. Passed straight through to postAnnotation, which
  // validates it and derives `quotedText` from its own stored page text rather
  // than believing anything in here.
  pdfTarget?: unknown;
  // PLAN.md §19 — which surface this composer sits on. Decides its wording and
  // which outcomes it offers, and nothing else: the submit path is the same two
  // server actions either way. Defaults to "doc" so every doc call site is
  // untouched.
  container?: AnnotationTarget["kind"];
  onPosted: () => void;
  onCancel: () => void;
  // PLAN.md §13g — present only from the inline popover, absent from the
  // bottom composer and from a reply (neither has anywhere further to
  // move). Clicking it hands the draft's id (and its anchor, if any) to
  // AnnotationMoveProvider and leaves the row untouched — no post, no
  // discard, just a different slot rendering the same connection next.
  onMoveToBottom?: () => void;
  // True inside a box of limited height (the inline popover): the editor
  // shrinks to what the buttons leave and scrolls inside itself. Absent
  // where the page scrolls instead, and the editor grows with the body.
  bounded?: boolean;
};

// PLAN.md §13d — DRAFT/LIVE/RAISED as a single choice rather than two
// independent toggles ("keep private" + "raise"): the three
// outcomes are mutually exclusive (there's no such thing as a private
// RAISED annotation), so a select reads the actual state space directly
// instead of letting the UI express a combination that can't exist.
type Visibility = "private" | "post" | "raise";

// /pdf/[slug] offers two of the three, under the file surface's own words:
// PRIVATE/SHARED is what a file's visibility is called everywhere else in the
// app (DocVisibility, /files' Visibility column), so an annotation on one reads
// in the same vocabulary rather than a second one meaning the same thing.
// "Post & raise" is deliberately absent there — the `raise` path itself is
// untouched and still reachable from a doc.
//
// Raising marks a note for the container's authors on /annotations and sends
// no mail (docs/ANNOTATIONS.md, "Raising sends no mail"), so the option
// promises none: its title says so.
const RAISE_TITLE = "Marks the note for the authors on /annotations. Sends no email.";

const VISIBILITY_OPTIONS: Record<AnnotationTarget["kind"], { value: Visibility; label: string; title?: string }[]> = {
  doc: [
    { value: "private", label: "Keep private" },
    { value: "post", label: "Post" },
    { value: "raise", label: "Post & raise", title: RAISE_TITLE },
  ],
  file: [
    { value: "private", label: "PRIVATE" },
    { value: "post", label: "SHARED" },
  ],
};

// PLAN.md §13j Phase 2/4 — the provider-connection lifecycle around
// AnnotationBody, mirroring DocEditor.tsx's own connect-on-mount/
// destroy-on-unmount effect but scoped to one annotation's ydoc rather than
// a doc's. Mounted only once a DRAFT row already exists (createDraftAnnotation,
// called by whichever parent — the bottom composer, a reply, or "Edit" on
// an own saved draft — decided to open one) — this component never creates
// the row itself, only connects to it.
//
// **A parent whose draft can change mounts this keyed on the draft's id.**
// AnnotationBody's editor binds its Collaboration extension to a ydoc once,
// at construction, and `useEditor` never rebuilds it; and the provider this
// gates on stays set across an id change, so the editor never unmounts
// either. Handed a new id in place, the composer posts the new draft while
// the typing goes into the old one's destroyed ydoc, connected to nothing —
// and the post fails as empty.
export default function LiveAnnotationComposer({
  annotationId,
  connection,
  anchorFrom,
  anchorTo,
  quotedText,
  noAnchor = false,
  anchorMode = "columns",
  atVersion = null,
  ydocUpdateId,
  resolveAnchor,
  pdfTarget,
  container = "doc",
  onPosted,
  onCancel,
  onMoveToBottom,
  bounded = false,
}: Props) {
  const router = useRouter();
  const { data: session } = useSession();
  const { awareness } = useDocPresence();
  const reloadAnnotations = useAnnotationReload();
  // A composer only ever opens on this viewer's own DRAFT, so `readOnly`
  // cannot come back true here — it is threaded through rather than assumed
  // so that the one place deciding `editable` is the token, on both surfaces.
  const { provider, ydoc, readOnly, error: connectionError, outOfDate } = useAnnotationProvider(annotationId, connection);
  const [pending, setPending] = useState(false);
  // On a PDF, the version this page shows and how it was reached, which a
  // post names so its anchor lands on the version its writer is reading
  // (docs/PDF.md §13). Null on a doc.
  const pdfOrigin = usePdfCaptureOrigin();
  const [error, setError] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<Visibility>("post");

  const userId = session?.user?.id;
  const userDisplayName = session?.user ? displayNameOf(session.user) : "Someone";
  const userColor = session?.user?.color;

  // PLAN.md §13i — publishes "someone is writing an annotation" onto the
  // doc's own awareness (not this annotation's — that one is only visible
  // to whoever's already connected to it) whenever this composer is open
  // and not set to Keep private. The cleanup covers every way that stops
  // being true: switching to private, posting, cancelling, or unmounting —
  // all of them re-run or tear down this effect, which is what always
  // clears the field rather than needing a separate branch for each.
  useEffect(() => {
    if (!awareness || !userId || visibility === "private") return;
    awareness.setLocalStateField("annotationEditing", { annotationId, name: userDisplayName, color: userColor });
    return () => {
      awareness.setLocalStateField("annotationEditing", null);
    };
  }, [awareness, userId, userDisplayName, userColor, visibility, annotationId]);

  // Covers all three outcomes: posted LIVE, posted RAISED, or saved
  // privately (still DRAFT). All three end the same way from the parent's
  // point of view — the composer's job is done, close it — which is why
  // this fires onPosted rather than a fourth "onSavedPrivately" callback;
  // only discardDraftAnnotation (Cancel, below) actually removes the row.
  async function handleSubmit() {
    setPending(true);
    setError(null);
    // resolveAnchor, when present, is authoritative — see its own prop
    // comment. `resolved` undefined (no resolveAnchor at all) falls back to
    // the literal props; `resolved` null (resolveAnchor ran and found
    // nothing) posts document-level rather than reusing the stale literals.
    const resolved = resolveAnchor?.();
    const finalAnchorFrom = resolveAnchor ? resolved?.from : anchorFrom;
    const finalAnchorTo = resolveAnchor ? resolved?.to : anchorTo;
    const result =
      visibility === "private"
        ? await saveDraftAnnotation(annotationId)
        : await postAnnotation({
            annotationId,
            anchorMode,
            atVersion: atVersion ?? undefined,
            anchorFrom: finalAnchorFrom,
            anchorTo: finalAnchorTo,
            quotedText,
            noAnchor,
            raise: visibility === "raise",
            ydocUpdateId: ydocUpdateId ?? undefined,
            pdfTarget,
            pdfOrigin: pdfOrigin ?? undefined,
          });
    setPending(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    router.refresh();
    onPosted();
  }

  function handleCancel() {
    onCancel();
    discardDraftAnnotation(annotationId)
      // A discarded draft may have been listed in "Your private notes". The
      // doc page's list is server-rendered and follows the action's own
      // revalidation; /pdf/[slug]'s sits behind an ssr:false boundary and
      // follows only a fetch of its own (CLAUDE.md's router.refresh() note).
      .then(reloadAnnotations)
      .catch(() => {
        // Best-effort — an orphaned DRAFT is invisible to everyone but its own
        // author (§13d) and harmless, not worth surfacing a failure for.
      });
  }

  if (!provider || !session?.user) {
    return <p className={styles.status}>{error ?? connectionError ?? "Connecting…"}</p>;
  }

  // One verb on /pdf/[slug], because the select beside it already says what
  // the outcome is; the doc side keeps its three labels, which are the only
  // place that surface names the outcome at all.
  const submitLabel =
    container === "file"
      ? pending
        ? "Saving..."
        : "Save"
      : pending
        ? visibility === "private"
          ? "Saving..."
          : "Posting..."
        : visibility === "private"
          ? "Save privately"
          : visibility === "raise"
            ? "Post & raise"
            : "Post annotation";

  return (
    <div className={bounded ? styles.bounded : undefined}>
      <AnnotationBody
        annotationId={annotationId}
        provider={provider}
        ydoc={ydoc}
        userId={session.user.id}
        userName={displayNameOf(session.user)}
        userColor={session.user.color}
        editable={readOnly !== true && !outOfDate}
        bounded={bounded}
      />
      {outOfDate && <p className={styles.error}>{OUT_OF_DATE_BODY}</p>}
      {error && <p className={styles.error}>{error}</p>}
      <div className={styles.buttonRow}>
        <select
          value={visibility}
          onChange={(e) => setVisibility(e.target.value as Visibility)}
          disabled={pending}
          className={styles.visibilitySelect}
          aria-label="Annotation visibility"
        >
          {VISIBILITY_OPTIONS[container].map((option) => (
            <option key={option.value} value={option.value} title={option.title}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={pending || outOfDate}
          title={visibility === "raise" ? RAISE_TITLE : undefined}
          className={`${styles.submit} ${pending ? styles.submitPending : ""}`}
        >
          {submitLabel}
        </button>
        {onMoveToBottom && (
          <button type="button" onClick={onMoveToBottom} className={styles.moveToBottom}>
            Move to bottom ⤓
          </button>
        )}
        <button type="button" onClick={handleCancel} className={styles.cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
