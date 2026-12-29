"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import TableDownloadButtons from "./TableDownloadButtons";
import { EditorContent, type Editor, type JSONContent } from "@tiptap/react";
import LiveBibliography from "@/components/bibliography/LiveBibliography";
import { useLiveDocContent } from "@/lib/use-live-doc-content";
import { useSelectionPopover } from "@/lib/use-selection-popover";
import { markMouseDownInside } from "@/lib/outside-mousedown";
import { AnnotationClick } from "@/lib/annotation-click-extension";
import {
  AnnotationHighlight,
  anchoredLinkAnchorInputs,
  getHighlightPlaces,
  highlightAnchorInputs,
  setAnnotationAnchors,
  type AnnotationAnchorInput,
} from "@/lib/annotation-highlight-extension";
import {
  HIGHLIGHT_HIT_EVENT,
  HIGHLIGHTS_HIDDEN_ATTRIBUTE,
  HighlightClick,
  type HighlightHitDetail,
} from "@/lib/highlight-click-extension";
import { useHighlights } from "./highlights/highlights-context";
import HighlightPopover from "./highlights/HighlightPopover";
import { activatePseudoBordersForThread } from "@/lib/pseudo-border";
import { flashHighlight } from "@/lib/flash-highlight";
import { NEUTRAL_THREAD_COLOR } from "@/lib/author-colors";
import { addAnchoredLinkPart } from "@/app/actions/anchored-links";
import { notifyAnchoredLinkChanged } from "@/lib/anchored-link-tray-events";
import { useOpenLinkParts } from "./anchored-link/open-link-store";
import AnnotationPopover from "./annotation/AnnotationPopover";
import { revealThen } from "@/lib/collapsed-annotations";
import { useDocPresence } from "./annotation/doc-presence-context";
import { useMarginNotes, useRegisterMarginNotesEditor } from "./margin-notes/margin-notes-context";
import proseStyles from "@/styles/prose.module.css";
import styles from "./DocReadingBody.module.css";

// A stable default, so the push effect below doesn't fire on every render of
// a surface that has no column-anchored annotations at all.
const EMPTY_ANCHORS: AnnotationAnchorInput[] = [];

type Props = {
  docId: string;
  initialBodyJSON: JSONContent;
  staticBody: ReactNode;
  // See useLiveDocContent's identical option — DocScrubBar (PLAN.md §12).
  overrideBodyJSON?: JSONContent | null;
  // The viewer's own color (PLAN.md §13f), resolved server-side and passed
  // down rather than read here via useSession() — see DocView.tsx.
  userColor: string;
  // True while DocView's scrub bar sits anywhere but the live end (PLAN.md
  // §12) — one of the two independent reasons this view freezes, the other
  // being a held selection, tracked below via `selection.pending`.
  scrubFrozen?: boolean;
  // The ydoc_update id `scrubFrozen`'s position corresponds to, or null when
  // not scrub-frozen (PLAN.md §12p/§13) — passed straight through to
  // AnnotationPopover so an annotation posted from here records precisely
  // what the author was looking at, rather than the server's own
  // point-of-posting fallback.
  scrubUpdateId?: string | null;
  // Clicking FROZEN — clears the scrub override and reports it back up so
  // DocView can also reset the scrub bar's own slider position.
  onReturnToLive?: () => void;
  // The live tap's title, for DocView's <h1> — useLiveDocContent's option of
  // the same name. Raw; DocView applies the fallback.
  onLiveTitle?: (title: string) => void;
  // Each change the live tap receives once it has synced, for the scrub bar's
  // "changes have come in" note. useLiveDocContent's option of the same name.
  onLiveUpdate?: () => void;
  // PLAN.md §13o — every column-anchored annotation on this doc, so their
  // ranges can be tracked against the live document and drawn. Mark-anchored
  // ones aren't in here and don't need to be: their highlight is the mark's
  // own renderHTML, which arrives with the content.
  annotationAnchors?: AnnotationAnchorInput[];
};

// Clicking an annotation-highlighted span jumps to (and briefly tints) its
// entry in AnnotationSection below, plus a persistent author-colored
// pseudo-border — the doc-side mirror of AnnotatableArticle's quote-
// indicator badge click. AnnotationList already tags each entry's root div
// with data-thread-id/data-thread-color (same attributes CommentEntryList
// uses), so this needs no data of its own beyond the clicked mark's id.
// Module scope, not a component closure: it reads nothing but the DOM at
// click time, so there's no per-render state for useLiveDocContent's
// once-only useEditor construction (see use-live-doc-content.ts) to go
// stale over — unlike AnnotatableArticle's onIndicatorClick, which reads
// `threads` and so is rebound via that editor's own [threads] deps array.
//
// A collapsed card is opened for the reader who clicked its passage, for this
// visit only (docs/ANNOTATIONS.md, "Collapsing a card").
function jumpToAnnotationEntry(ids: string[]) {
  const id = ids[0];
  if (!id) return;
  const first = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`);
  if (!first) return;
  const rootId = first.dataset.marginNoteId;
  revealThen(rootId ? [rootId] : [], () => {
    const targets = document.querySelectorAll<HTMLElement>(`[data-thread-id="${id}"]`);
    if (targets.length === 0) return;
    const color = targets[0].dataset.threadColor ?? NEUTRAL_THREAD_COLOR;
    targets[0].scrollIntoView({ behavior: "smooth", block: "center" });
    targets.forEach((target) => flashHighlight(target, color));
    activatePseudoBordersForThread(id, color);
  });
}

// docs/HIGHLIGHTS.md — where each of the viewer's highlights sits now, for the
// byline's list: its order, and which have lost their passage. Not while
// scrubbed, where the body is an earlier version and a highlight missing from
// it is not lost; one made meanwhile is in no report yet, which the list reads
// as not yet placed.
function reportHighlightPositions(target: Editor, highlights: ReturnType<typeof useHighlights>, scrubbed: boolean) {
  if (!highlights || scrubbed) return;
  highlights.reportPositions(null, getHighlightPlaces(target.state));
}

// The reading view at /doc/[slug] (PLAN.md §12g): live doc content, where
// selecting text offers to annotate it.
//
// One of two thin surfaces over `useLiveDocContent`; the other is a
// /side-by-side column (PLAN.md §14p, docs/live-view-composition.html). They
// are separate components rather than one with a `selectionUi` flag so that
// this file can state plainly that it shows annotations and nothing else: an
// AnnotationPopover is always rendered, and the pending-selection state is
// not shared with the doc-link popover, whose positioning convention differs.
export default function DocReadingBody({
  docId,
  initialBodyJSON,
  staticBody,
  overrideBodyJSON,
  userColor,
  scrubFrozen = false,
  scrubUpdateId = null,
  onReturnToLive,
  onLiveTitle,
  onLiveUpdate,
  annotationAnchors = EMPTY_ANCHORS,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Declared here so both hooks below can take it as an input — see
  // useLiveDocContent's note on why it owns neither end of that.
  const editorRef = useRef<Editor | null>(null);
  const { setAwareness, getSocket, reportSignedOut } = useDocPresence();
  const marginNotes = useMarginNotes();

  // docs/HIGHLIGHTS.md — the viewer's own highlights, when the page has a
  // provider. Read through a ref by the content push's report, a callback
  // the live tap holds from its first render.
  const highlights = useHighlights();
  const highlightsRef = useRef(highlights);
  useEffect(() => {
    highlightsRef.current = highlights;
  }, [highlights]);
  const scrubFrozenRef = useRef(scrubFrozen);
  // Set while scrubbed, cleared by the first content push back at the live
  // end, which re-pushes every anchor (below).
  const repushAfterScrubRef = useRef(false);
  // The anchor list that re-push sends, kept current below (`allAnchors`).
  const allAnchorsRef = useRef<AnnotationAnchorInput[]>(annotationAnchors);
  useEffect(() => {
    scrubFrozenRef.current = scrubFrozen;
    if (scrubFrozen) repushAfterScrubRef.current = true;
  }, [scrubFrozen]);

  // Configured once, from the server's first answer, so the first painted
  // frame already has its highlights rather than acquiring them after an
  // effect. Every later change goes through the meta transaction below —
  // useLiveDocContent builds its editor exactly once (it owns a websocket),
  // so re-configuring an extension could never reach it. `useState` rather
  // than a ref because this is read during render.
  const [initialAnchors] = useState(annotationAnchors);
  const extensions = useMemo(
    () => [
      AnnotationClick.configure({ onHit: jumpToAnnotationEntry }),
      // After AnnotationClick, so a span that is both jumps to the card.
      HighlightClick,
      AnnotationHighlight.configure({ anchors: initialAnchors }),
    ],
    [initialAnchors],
  );

  // PLAN.md §13q — declared here so both hooks can take it: useLiveDocContent
  // owns the Y.Doc and fills this in, useSelectionPopover calls it at
  // selection time. Same shape as `editorRef` above, and for the same reason
  // (the selection hook is constructed first, since the content hook takes
  // its `capture`).
  const versionRef = useRef<(() => string) | null>(null);

  const selection = useSelectionPopover({ editorRef, containerRef, userColor, versionRef });

  // The view's other freeze reason (PLAN.md §12) — any non-empty selection,
  // not merely one whose popover happens to be open, since the two are set
  // together by `selection.capture`.
  const frozen = scrubFrozen || selection.pending !== null;

  const { editor, ready, synced, error, frozenUpdates } = useLiveDocContent({
    docId,
    initialBodyJSON,
    ariaLabel: "Post body",
    overrideBodyJSON,
    frozen,
    editorRef,
    versionRef,
    setAwareness,
    getSocket,
    reportSignedOut,
    extensions,
    onLiveTitle,
    onLiveUpdate,
    onSelectionUpdate: selection.capture,
    onContentPushed: (liveEditor) => {
      // Each version the scrub bar shows, and the live end after it: an
      // earlier version can hold none of a passage that is in the next one,
      // and a doc's detached anchor is never retried on a content push
      // (annotation-highlight-extension.ts), so every annotation, link part
      // and highlight one version detached would stay detached through every
      // later one until the list next changed. A push of the same list is the
      // retry that rule waits for. While scrubbed, a content push is a move of
      // the bar (live changes are held), so this runs once per version shown,
      // never per remote keystroke.
      if (scrubFrozenRef.current || repushAfterScrubRef.current) {
        if (!scrubFrozenRef.current) repushAfterScrubRef.current = false;
        setAnnotationAnchors(liveEditor.view, allAnchorsRef.current);
      }
      selection.reresolve(liveEditor);
      reportHighlightPositions(liveEditor, highlightsRef.current, scrubFrozenRef.current);
      // Content arrives here through setContent with `emitUpdate: false`, so
      // the editor's own "update" event never fires and the margin-notes
      // layout would keep every card at the position the *previous* body put
      // it. This is that layout's only signal on this surface — a remote
      // keystroke reflows the article, which moves every anchor below it.
      marginNotes?.notifyContentChanged();
    },
  });

  const frozenUpdateCount = useSyncExternalStore(
    frozenUpdates.subscribe,
    frozenUpdates.getSnapshot,
    frozenUpdates.getSnapshot,
  );

  // Lets AnnotationSection's cards sit level with the text they mark
  // (PLAN.md §18). Same ready-gating as AnnotatableArticle's: until then this
  // editor is display:none behind the SSR'd static body.
  useRegisterMarginNotesEditor(editor, ready);

  // docs/ANCHORED_LINKS.md — the viewer's own open link's parts for this
  // doc (a draft's, or a reopened minted link's), painted with a dashed
  // underline beside the annotations and any followed `?sel=` parts.
  // Client-side rather than a page prop because adding a part deliberately
  // revalidates nothing (the actions file's "no revalidatePath anywhere") —
  // the store's notify is the whole delivery.
  //
  // When the open link IS the followed one, the same anchor id arrives here
  // twice, under both kinds — and that is left alone on purpose: one segment
  // then carries both classes (the dashed rule wins the underline, which is
  // the honest reading) and *both* data attributes, so the banner's jump,
  // which queries the followed-link one, keeps working while editing.
  const openParts = useOpenLinkParts("doc", docId);
  // The viewer's highlights ride the same list, hidden or not: hiding is a
  // class on the container, so the list keeps its places while hidden.
  // Those in the doc's own text: one in a note is painted by that note's body.
  const listed = highlights?.highlights;
  const highlightList = useMemo(() => listed?.filter((h) => h.noteId === null), [listed]);
  const allAnchors = useMemo(() => {
    const extra = [
      ...anchoredLinkAnchorInputs(openParts, "draft-link"),
      ...(highlightList ? highlightAnchorInputs(highlightList) : []),
    ];
    return extra.length === 0 ? annotationAnchors : [...annotationAnchors, ...extra];
  }, [annotationAnchors, openParts, highlightList]);
  useEffect(() => {
    allAnchorsRef.current = allAnchors;
  }, [allAnchors]);

  // Posting, deleting or replying re-renders this tree with a new anchor list
  // (router.refresh()); this is what gets it into the already-built editor.
  // Also the only thing that gives a detached anchor another look — see
  // annotation-highlight-extension.ts on why that isn't retried per
  // keystroke.
  useEffect(() => {
    if (!editor) return;
    setAnnotationAnchors(editor.view, allAnchors);
    reportHighlightPositions(editor, highlightsRef.current, scrubFrozenRef.current);
  }, [editor, allAnchors]);

  // A click on a highlight (HighlightClick) opens its popover.
  const setOpenHighlight = highlights?.setOpenId;
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !setOpenHighlight) return;
    const onHit = (event: Event) => setOpenHighlight((event as CustomEvent<HighlightHitDetail>).detail.ids[0] ?? null);
    container.addEventListener(HIGHLIGHT_HIT_EVENT, onHit);
    return () => container.removeEventListener(HIGHLIGHT_HIT_EVENT, onHit);
  }, [setOpenHighlight]);
  // A selection here closes it, so the two popovers never stand together: the
  // double-click whose first click opened it, or a drag that began on it.
  const selecting = selection.pending !== null;
  useEffect(() => {
    if (selecting) setOpenHighlight?.(null);
  }, [selecting, setOpenHighlight]);

  function handleUnfreeze() {
    selection.clear();
    onReturnToLive?.();
  }

  if (error) {
    return <p style={{ color: "var(--error)" }}>{error}</p>;
  }

  return (
    <div
      ref={containerRef}
      onMouseDownCapture={markMouseDownInside}
      className={`${styles.container} ${frozen ? styles.frozen : ""}`}
      {...(highlights && !highlights.shown ? { [HIGHLIGHTS_HIDDEN_ATTRIBUTE]: "" } : {})}
    >
      {synced && <span data-testid="live-doc-synced" style={{ display: "none" }} />}
      {frozen && (
        <div className={styles.flagTrack}>
          <button
            type="button"
            className={styles.flag}
            title="switch to live view"
            aria-label={
              frozenUpdateCount > 0
                ? `Switch to live view (${frozenUpdateCount} update${frozenUpdateCount === 1 ? "" : "s"} arrived while frozen)`
                : "Switch to live view"
            }
            onClick={handleUnfreeze}
          >
            FROZEN{frozenUpdateCount > 0 && ` (+${frozenUpdateCount})`}
          </button>
        </div>
      )}
      <div style={{ display: ready ? "none" : "block" }}>{staticBody}</div>
      <div className={`${proseStyles.prose} ${styles.liveBody}`} style={{ display: ready ? "block" : "none" }}>
        <EditorContent editor={editor} />
        <TableDownloadButtons editor={editor} ready={ready} />
        <LiveBibliography editor={editor} download={`doc=${docId}`} />
      </div>
      {selection.pending && (
        <AnnotationPopover
          elementRef={selection.popoverRef}
          docId={docId}
          from={selection.pending.from}
          to={selection.pending.to}
          quotedText={selection.pending.quotedText}
          quoteShown={selection.pending.shown}
          atVersion={selection.pending.atVersion}
          ydocUpdateId={scrubUpdateId}
          onAddToLink={async () => {
            // docs/ANCHORED_LINKS.md — the part posts to the server *now*,
            // verified against the version this selection was read at; the
            // tray re-fetches on the notify. Reading views only — the doc
            // editor's widget never supplies this prop.
            const pending = selection.pending;
            if (!pending) return null;
            const result = await addAnchoredLinkPart(
              "doc",
              docId,
              { kind: "doc-range", from: pending.from, to: pending.to, quotedText: pending.quotedText },
              pending.atVersion ?? undefined,
              // A scrubbed view's offsets are in the version it shows, not
              // the live one `atVersion` names (scrubbedCaptureStamp).
              scrubUpdateId ?? undefined,
            );
            if (result.error) return result.error;
            selection.clear();
            notifyAnchoredLinkChanged();
            return null;
          }}
          onHighlight={
            highlights
              ? async () => {
                  // docs/HIGHLIGHTS.md — posted now, verified against the
                  // version this selection was read at, like a link part:
                  // the scrubbed one when the view is scrubbed.
                  const pending = selection.pending;
                  if (!pending) return null;
                  const message = await highlights.add(
                    { from: pending.from, to: pending.to, quotedText: pending.quotedText },
                    pending.atVersion ?? null,
                    scrubUpdateId,
                  );
                  if (message) return message;
                  selection.clear();
                  return null;
                }
              : undefined
          }
          onPosted={() => selection.clear()}
          onCancel={() => selection.clear()}
        />
      )}
      {highlights?.openId && highlightList?.some((h) => h.id === highlights.openId) && <HighlightPopover key={highlights.openId} containerRef={containerRef} />}
    </div>
  );
}
