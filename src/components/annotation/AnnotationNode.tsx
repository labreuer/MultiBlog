"use client";

import type { AnnotationTarget } from "@/lib/annotation-container";
import { hasNonDeletedDescendant } from "@/lib/annotation-visibility";
import type { AnnotationConnectionBundle } from "@/lib/annotation-connection";
import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import type { JSONContent } from "@tiptap/react";
import type { ChipRecord } from "@/lib/anchors";
import { annotationAnchorInputs } from "@/lib/annotation-highlight-extension";
import { flashHighlight } from "@/lib/flash-highlight";
import { NEUTRAL_THREAD_COLOR } from "@/lib/author-colors";
// Aliased because the local `isAdmin` below is the resolved boolean for this
// viewer; role-checks.ts is safe in a client bundle by design (its own header
// says so — authz.ts is not, since it imports prisma).
import { isAdmin as isAdminRole } from "@/lib/role-checks";
import LocalTime from "../LocalTime";
import EditHistory from "../EditHistory";
import ClampedBody, { countWords } from "../ClampedBody";
import AnnotationBodyReader from "./AnnotationBodyReader";
import type { BodySelection, NoteReply } from "./use-note-selection";
import LiveAnnotationComposer from "./LiveAnnotationComposer";
import AnnotationEditSession from "./AnnotationEditSession";
import AnnotationVersionBody from "./AnnotationVersionBody";
import { useAnnotationReload } from "./annotation-reload-context";
import {
  beginAnnotationEdit,
  cancelAnnotationEdit,
  createDraftAnnotation,
  deleteAnnotation,
  getAnnotationHistory,
  getQuotedParentVersion,
  updateDraftAnchor,
  type AnnotationVersionShown,
} from "@/app/actions/annotations";
import { useDocScrub, useHasDocScrub } from "../DocScrubContext";
import { scrubHref } from "@/lib/scrub-url";
import { annotationAnchorName } from "@/lib/annotation-anchor-name";
import {
  collapseCards,
  expandCards,
  isCollapsed,
  newestInSubtree,
  replyCounts,
  revealCards,
  revealThen,
  useCollapseState,
} from "@/lib/collapsed-annotations";
import { extractText } from "@/lib/diff";
import { chipLabels, type ChipLabels } from "@/lib/entity-chips/text";
import type { ChipInputs } from "@/lib/entity-chips/types";
import styles from "./AnnotationNode.module.css";

export type AnnotationNodeData = {
  id: string;
  displayName: string;
  // Rendered server-side from proseJson (PLAN.md §13j Phase 2) — a static
  // rendering, same @tiptap/static-renderer call the doc reading view
  // already uses, not a live editor. Only an actively-open composer
  // (LiveAnnotationComposer) is ever connected to an annotation's ydoc.
  // Since §13p this is the pre-ready and no-JS copy rather than the whole
  // rendering; AnnotationBodyReader swaps in an equivalent read-only editor
  // once it mounts, which is what makes a body selectable.
  body: ReactNode;
  // The JSON that tree was rendered from — see §13p and annotation-entries.ts.
  proseJson: JSONContent | null;
  // What that tree's entity chips were labelled with, for the editors mounted
  // over the same JSON (docs/ENTITY_CHIPS.md). Absent on a body with no chip.
  chipInputs?: ChipInputs;
  // PLAN.md §13p — this annotation's own anchor into its *parent's* body, if
  // it is a reply that was made from a selection. Read by the parent, not by
  // the node itself: it is what tells the parent's body which range to
  // highlight in this reply's color.
  anchorFrom: number | null;
  anchorTo: number | null;
  quotedText: string;
  /** The entity chips in that quote (src/lib/anchors/chips.ts). */
  anchorChips: ChipRecord[];
  color: string;
  createdAt: string;
  // When it became visible to readers, which for a reply can be long after
  // `createdAt` (the moment its composer opened). What a collapsed card's
  // "new" count compares — docs/ANNOTATIONS.md, "Collapsing a card".
  postedAt: string | null;
  deletedByUserId: string | null;
  commenterUserId: string | null;
  // PLAN.md §12p/§13 — which ydoc_update this was posted against, or null
  // for a row from before the column existed. Metadata, not an anchor —
  // drives the "at this revision" control below, nothing else.
  ydocUpdateId: string | null;
  // PLAN.md §22b/§22e — resolved by the loader (annotation-data.ts), not
  // here: the silence rule needs every version's timestamp, and this tree is
  // built on the server precisely so the browser never receives them.
  visiblyEdited: boolean;
  editedAt: string | null;
  // PLAN.md §22e — non-null while someone has an edit session open on this
  // body. Two consequences here: nobody else is offered Edit, and the body
  // being rendered is the last *settled* state rather than live text.
  editingSince: string | null;
  // Whether that session has been abandoned, decided by the loader against
  // the server's clock — see annotation-data.ts for why not here.
  editSessionStale: boolean;
  replies: AnnotationNodeData[];
};

type Props = {
  annotation: AnnotationNodeData;
  /**
   * PLAN.md §22e — set by this node's *parent* when this reply's stored quote
   * no longer appears in the parent's current body, which is only knowable
   * from inside the parent's own editor (the highlight plugin resolves it).
   *
   * Undefined until the parent's body has reported once, which is why the
   * link below is keyed on `=== true` rather than on falsiness: "not yet
   * known" must not render as "the quote is gone".
   */
  quoteLost?: boolean;
  // PLAN.md §19 — the container this thread lives in, so Reply can create its
  // draft in the right one. A discriminated union rather than a doc id, since
  // the same node renders on /doc/[slug] and /pdf/[slug].
  target: AnnotationTarget;
  depth?: number;
};

// How long a selection has to stop changing before an open reply's DRAFT row is
// told what it quotes now (PLAN.md §13p), so that dragging across a sentence is
// one write and not thirty.
const SELECTION_SETTLE_MS = 300;

// Clicking a highlighted range inside an annotation's body scrolls to the
// reply that quoted it and flashes the card — the in-body counterpart of
// DocReadingBody's jumpToAnnotationEntry, keyed on `data-comment-id` (which
// every rendered annotation already carries) rather than on a thread id,
// since a reply is not a thread of its own.
// A collapsed reply is opened first, for this visit only (docs/ANNOTATIONS.md,
// "Collapsing a card").
function jumpToReply(replyIds: string[]) {
  const id = replyIds[0];
  if (!id) return;
  revealThen([id], () => {
    const target = document.querySelector<HTMLElement>(`[data-comment-id="${id}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    flashHighlight(target, NEUTRAL_THREAD_COLOR);
  });
}

// Where the "N new" pill lands, once its card is open: the first new reply
// brought into view, and each one tinted in its author's colour, the way a
// quoted range's click marks its reply. The only showing of *which* replies
// were new — opening the card forgets when it was collapsed.
function flashNewReplies(replies: readonly AnnotationNodeData[]) {
  let first = true;
  for (const reply of replies) {
    const target = document.querySelector<HTMLElement>(`[data-comment-id="${reply.id}"]`);
    if (!target) continue;
    if (first) target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    first = false;
    flashHighlight(target, reply.color);
  }
}

// One line of a collapsed card's body: its text with the block breaks
// flattened, cut well past anything a rail is wide enough to show, since the
// ellipsis is CSS's to place.
function excerptOf(proseJson: JSONContent | null, labels: ChipLabels | undefined): string {
  return proseJson ? extractText(proseJson, labels).replace(/\s+/g, " ").slice(0, 300) : "";
}

// The doc-side sibling of CommentNode (PLAN.md §13c) — un-shared from it now
// that an annotation and a post comment no longer share a rendering problem.
export default function AnnotationNode({ annotation, target, quoteLost, depth = 0 }: Props) {
  const reloadAnnotations = useAnnotationReload();
  const router = useRouter();
  const { data: session } = useSession();
  const viewerId = session?.user?.id ?? null;
  // The composing reader's own color, for the pending decoration (PLAN.md
  // §13f's convention: a not-yet-posted range is colored by whoever is making
  // it, since there is no annotation to take a color from yet). Null before
  // the client-side session resolves, which just means no decoration for that
  // moment rather than a wrongly-colored one.
  const viewerColor = session?.user?.color ?? null;
  const isAdmin = !!session?.user && isAdminRole(session.user.role);
  // A reply's own DRAFT, once "Reply" has created one (PLAN.md §13j
  // Phase 2) — null means the reply composer isn't open. Unlike the old
  // plain-textarea CommentForm, there's no separate "replying" boolean:
  // LiveAnnotationComposer needs a real row to connect to before it can
  // render anything, so "open" and "has a draft" are the same state. The
  // connection bundle rides along with the id because the action that
  // created the row returned both (annotation-connection.ts).
  const [replyDraft, setReplyDraft] = useState<{ id: string; connection?: AnnotationConnectionBundle } | null>(null);
  const [replyPending, startReplyTransition] = useTransition();
  const [replyError, setReplyError] = useState<string | null>(null);
  // PLAN.md §13p — the range in *this* annotation's body that the open (or
  // opening) reply quotes. Set as Reply is chosen for a selection, and by each
  // selection made while the reply is open.
  const [replyAnchor, setReplyAnchor] = useState<BodySelection | null>(null);
  const [posted, setPosted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletePending, startDeleteTransition] = useTransition();
  // Set only by this viewer's own click on "Yes" below — overrides the
  // collapse-to-nothing behavior so deleting your own annotation gets
  // visible "[deleted]" feedback instead of it just silently vanishing. A
  // fresh page load never sets this, so the collapse rule still applies there.
  const [justDeleted, setJustDeleted] = useState(false);
  // PLAN.md §22e — an edit session this viewer has open. Separate from
  // `annotation.editingSince`, which is what the *server* last knew: this one
  // says "the editor is mounted right here, in this browser". Null means no
  // editor mounted; a non-null value carries the connection bundle
  // `beginAnnotationEdit` returned with its go-ahead
  // (annotation-connection.ts), so the editor connects without a second
  // round trip. `connection` is undefined only if that mint failed, which
  // falls back to the fetch this always did.
  const [editing, setEditing] = useState<{ connection?: AnnotationConnectionBundle } | null>(null);
  // PLAN.md §22c — the history panel now opens *above* the body (the marker
  // moved into the meta line), and the current version is its first entry, so
  // the body underneath would be the same text twice. Hidden while the panel
  // is actually listing versions, and back the moment it closes. Set from
  // `EditHistory` rather than from a click here, because the panel has states
  // — loading, failed, every version withheld — in which it stands in for
  // nothing and the body has to stay. `CommentNode` carries the identical
  // pair; this is that, on the annotation side.
  const [historyShown, setHistoryShown] = useState(false);
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  // PLAN.md §22e — which of this body's anchored replies currently resolve in
  // it, as reported by AnnotationBodyReader. Null until it has reported once;
  // the complement is what gets the "quoted an earlier version" link, so the
  // distinction between "nothing resolves" and "nothing known yet" matters.
  const [resolvedReplyIds, setResolvedReplyIds] = useState<string[] | null>(null);
  // The parent version this reply quoted, fetched on demand.
  const [quotedVersion, setQuotedVersion] = useState<{ proseJson: unknown; quotedText: string; chipInputs?: ChipInputs } | null>(null);
  const [quotedVersionPending, setQuotedVersionPending] = useState(false);
  // Null outside a DocScrubProvider (the doc editor's rail has none) or
  // before the reading view's scrub bar has been touched at all — both
  // supported states, see useDocScrub's own note. `hasDocScrub` is the first
  // of those two questions on its own: "at this revision" is a link as well
  // as a button now (docs/DOCS.md, "?at="), and a link needs only a page with
  // a scrub bar on it, not a bar that has already loaded.
  const seekToUpdateId = useDocScrub();
  const hasDocScrub = useHasDocScrub();
  // usePathname rather than useSearchParams: the latter opts its whole page
  // out of static rendering (SiteHeader's own note says why that matters
  // here), and the href wants only the path anyway.
  const pathname = usePathname();
  // PLAN.md §13p — an open reply's row is told of a new selection once it has
  // settled, so the timer that decides "settled" needs somewhere to live.
  // Declared up here with the other hooks, above the early return below, since
  // hook order has to be identical on every render — including the renders
  // where this node collapses to nothing.
  const storeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether a reply draft exists *or is on its way*: set the moment one is
  // asked for, cleared when it closes or the ask fails. Not `replyDraft`,
  // which stays null until createDraftAnnotation answers — a second ask in
  // that window would otherwise open a second draft beside the first.
  const replyOpenRef = useRef(false);
  // The reply's anchor as of the newest selection, as its DRAFT row last
  // stored it, and that row's id once it exists. Refs rather than state: the
  // settle timer runs a closure from the render that set it, which would read
  // `replyAnchor` one selection behind.
  const replyAnchorRef = useRef<BodySelection | null>(null);
  const storedReplyAnchorRef = useRef<BodySelection | null>(null);
  const replyDraftIdRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (storeTimerRef.current) clearTimeout(storeTimerRef.current);
    },
    [],
  );

  // docs/ANNOTATIONS.md, "Collapsing a card" — remembered per browser. A
  // collapsed card unmounts its body and its replies, so it never collapses
  // over a mounted editor: an edit session or a reply composer is a live
  // connection with unsent words in it, and either one holds the card open
  // (the toggle is disabled for as long as it does).
  const collapseState = useCollapseState();
  const holdsEditor = editing !== null || replyDraft !== null;
  const collapsed = isCollapsed(collapseState, annotation.id) && !holdsEditor;
  // The body's entity chips as text: the settled JSON holds no label, so the
  // excerpt and the word count compute them from what the card was labelled with.
  const chipLabelsOfBody = useMemo(
    () => (annotation.proseJson && annotation.chipInputs ? chipLabels(annotation.proseJson, annotation.chipInputs) : undefined),
    [annotation.proseJson, annotation.chipInputs],
  );
  const excerpt = useMemo(
    () => (collapsed ? excerptOf(annotation.proseJson, chipLabelsOfBody) : ""),
    [collapsed, annotation.proseJson, chipLabelsOfBody],
  );
  // The length a clamped body's button names (docs/ANNOTATIONS.md, "Clamping a long body").
  const words = useMemo(
    () => (annotation.proseJson ? countWords(extractText(annotation.proseJson, chipLabelsOfBody)) : 0),
    [annotation.proseJson, chipLabelsOfBody],
  );


  // Each direct reply that quotes part of this body, in its own author's
  // color. Only direct replies: an anchor points at the annotation it answers,
  // so a reply-of-a-reply is drawn inside *its* parent's body, by that node.
  const replyAnchors = useMemo(
    () =>
      annotationAnchorInputs(
        annotation.replies
          .filter((reply) => reply.deletedByUserId === null)
          .map((reply) => ({
            threadId: reply.id,
            quotedText: reply.quotedText,
            anchorFrom: reply.anchorFrom,
            anchorTo: reply.anchorTo,
            anchorChips: reply.anchorChips,
            color: reply.color,
          })),
      ),
    [annotation.replies],
  );

  const anchorId = annotationAnchorName(annotation.displayName, annotation.createdAt);
  const isDeleted = annotation.deletedByUserId !== null || justDeleted;

  if (isDeleted && !justDeleted && !hasNonDeletedDescendant(annotation)) {
    return null;
  }

  const isOwnAnnotation = viewerId !== null && annotation.commenterUserId === viewerId;
  const canDelete = isAdmin || isOwnAnnotation;
  // PLAN.md §22f — the same pair that gates deleting. Editing someone's words
  // and removing them outright are the same kind of act on the same person's
  // work, so they get the same answer; an EDITOR who can merely read the doc
  // gets neither.
  const canEditBody = canDelete;
  const sessionIsStale = annotation.editSessionStale;
  // A session is open on the server and this viewer has no editor mounted for
  // it — either a reload of their own, or somebody else's.
  const sessionOpenElsewhere = annotation.editingSince !== null && !editing && !sessionIsStale;
  // The author's own open session, seen from a browser that isn't the one
  // holding it. `beginAnnotationEdit` lets the *annotation's author* re-begin
  // a fresh session at any time and only makes a stranger wait out
  // STALE_EDIT_SESSION_MS, so the offer here is keyed on exactly the predicate
  // the server uses (`Annotation.userId`, which is what `commenterUserId`
  // carries). Two tabs of one author are not the version problem the
  // one-session-at-a-time rule exists for — whoever ends last, the version is
  // attributed to the same person either way — while a reload mid-edit is
  // common, and without this it cost the author an hour's lockout from their
  // own words.
  const ownSessionOpen = sessionOpenElsewhere && isOwnAnnotation;
  // Someone *else* has a session open: no Resume, no Discard, wait for it to
  // go stale. There is no column recording who holds a session, so an ADMIN
  // who reloads mid-edit on someone else's annotation still waits — the
  // server refuses their re-begin too, so the UI is not hiding anything that
  // would work.
  const heldByAnother = sessionOpenElsewhere && !isOwnAnnotation;
  // Admin power being used on someone else's annotation gets a visibly
  // different (maroon) button; deleting your own, even as an admin, is just
  // the normal action.
  const isAdminOnOthers = isAdmin && !isOwnAnnotation;

  const startEditing = () => {
    setEditError(null);
    setEditPending(true);
    void beginAnnotationEdit(annotation.id).then((result) => {
      setEditPending(false);
      if (result.error) {
        setEditError(result.error);
        return;
      }
      setEditing({ connection: result.connection });
    });
  };

  // Discarding *someone else's* abandoned session: the same action Cancel
  // calls, from the other side. It restores the last settled version, which
  // is already what everyone has been reading — so what it actually discards
  // is an edit nobody ever saw.
  const discardStaleSession = () => {
    setEditError(null);
    setEditPending(true);
    void cancelAnnotationEdit(annotation.id).then((result) => {
      setEditPending(false);
      if (result.error) {
        setEditError(result.error);
        return;
      }
      router.refresh();
      reloadAnnotations();
    });
  };

  const showQuotedVersion = () => {
    if (quotedVersion) {
      setQuotedVersion(null);
      return;
    }
    setQuotedVersionPending(true);
    void getQuotedParentVersion(annotation.id).then((result) => {
      setQuotedVersionPending(false);
      setQuotedVersion(result);
    });
  };

  const endEditing = () => {
    setEditing(null);
    router.refresh();
    // The PDF surface cannot count on that refresh landing (CLAUDE.md's
    // `router.refresh()` note), and this is exactly a change that arrives
    // only through one.
    reloadAnnotations();
  };

  const handleDelete = () => {
    setDeleteError(null);
    startDeleteTransition(async () => {
      try {
        await deleteAnnotation(annotation.id);
        setJustDeleted(true);
        router.refresh();
        // And a surface that can't count on that refresh landing says so —
        // on /pdf/[slug] this is what takes the card, its highlight and its
        // tick away together rather than eventually.
        reloadAnnotations();
      } catch (e) {
        setDeleteError(e instanceof Error ? e.message : "Failed to delete annotation.");
      }
    });
  };

  // The composer posts the anchor it has in hand; the row's copy is for a
  // reload, which would otherwise bring the reply back unanchored, or quoting
  // whatever it was first opened on (updateDraftAnchor). Once as the row
  // appears and then once per settled selection, not per drag step, and
  // best-effort: a failure costs only that copy. Null when the reply was given
  // back "no passage" (`bodyReply.restore`).
  const storeReplyAnchor = () => {
    const id = replyDraftIdRef.current;
    const anchor = replyAnchorRef.current;
    if (!id || anchor === storedReplyAnchorRef.current) return;
    storedReplyAnchorRef.current = anchor;
    updateDraftAnchor(id, anchor).catch(() => {});
  };

  const openReply = () => {
    if (storeTimerRef.current) clearTimeout(storeTimerRef.current);
    if (replyOpenRef.current) return;
    replyOpenRef.current = true;
    setReplyError(null);
    startReplyTransition(async () => {
      const result = await createDraftAnnotation(target, annotation.id);
      if ("error" in result) {
        replyOpenRef.current = false;
        // Or the next reply, opened from the plain button, would quote it.
        replyAnchorRef.current = null;
        setReplyAnchor(null);
        setReplyError(result.error);
        return;
      }
      replyDraftIdRef.current = result.id;
      setReplyDraft({ id: result.id, connection: result.connection });
      // The selection that opened it, or wherever it has moved to since.
      storeReplyAnchor();
    });
  };

  // PLAN.md §13p — what a selection in this annotation's body can do about a
  // reply (use-note-selection.ts, which offers it). Two states:
  //
  //  - **No reply open** → the selection's popover offers one, and it opens
  //    quoting the selection. No row before that, so a selection made to copy
  //    or to highlight leaves no DRAFT behind.
  //  - **A reply already open, or opening** → re-point it, and its row once
  //    the selection settles. Not a second composer: the reader is refining
  //    what they are replying *about*, not starting a second reply.
  //
  // The anchor lands in state immediately (the decoration is free), and the
  // row waits: a drag emits a selection update per pixel. A timer rather than
  // pointerup, so a keyboard selection (shift+arrows, which never emits one)
  // settles the same way.
  const pointReplyAt = (selection: BodySelection | null) => {
    if (storeTimerRef.current) clearTimeout(storeTimerRef.current);
    setReplyAnchor(selection);
    replyAnchorRef.current = selection;
  };
  const bodyReply: NoteReply | null = posted
    ? null
    : {
        open: replyDraft !== null || replyPending,
        current: replyAnchor,
        start: (selection) => {
          pointReplyAt(selection);
          openReply();
        },
        repoint: (selection) => {
          pointReplyAt(selection);
          storeTimerRef.current = setTimeout(storeReplyAnchor, SELECTION_SETTLE_MS);
        },
        restore: (selection) => {
          pointReplyAt(selection);
          storeReplyAnchor();
        },
      };

  const closeReply = () => {
    if (storeTimerRef.current) clearTimeout(storeTimerRef.current);
    replyOpenRef.current = false;
    replyAnchorRef.current = null;
    storedReplyAnchorRef.current = null;
    replyDraftIdRef.current = null;
    setReplyDraft(null);
    setReplyAnchor(null);
  };

  const toggleCollapsed = () => {
    if (collapsed) expandCards([annotation.id]);
    else collapseCards([{ id: annotation.id, seen: newestInSubtree(annotation) }]);
  };

  const collapseToggle = (
    <button
      type="button"
      onClick={toggleCollapsed}
      disabled={holdsEditor}
      aria-expanded={!collapsed}
      aria-label={collapsed ? "Expand annotation" : "Collapse annotation"}
      title={holdsEditor ? "Stays open while it is being edited or replied to" : undefined}
      className={styles.collapseToggle}
    >
      {collapsed ? "▸" : "▾"}
    </button>
  );

  // What a collapsed card still says about what it hides: how many live
  // replies, and which of those arrived since it was collapsed.
  const {
    replies: replyCount,
    unseen,
    through,
  } = collapsed
    ? replyCounts(annotation, collapseState.collapsed.get(annotation.id) ?? null)
    : { replies: 0, unseen: [], through: [] };

  // Open the card, and — for this visit only — any reply it had collapsed
  // separately on the way to a new one; then, a frame later when they are on
  // the page, show which replies are new.
  const showNewReplies = () => {
    expandCards([annotation.id]);
    revealCards(through);
    requestAnimationFrame(() => flashNewReplies(unseen));
  };

  const collapsedCounts = replyCount > 0 && (
    <span className={styles.collapsedCounts}>
      {replyCount} {replyCount === 1 ? "reply" : "replies"}
      {unseen.length > 0 && (
        <>
          {" "}
          <button
            type="button"
            onClick={showNewReplies}
            aria-label={`Show ${unseen.length} new ${unseen.length === 1 ? "reply" : "replies"}`}
            className={styles.newReplies}
          >
            {unseen.length} new
          </button>
        </>
      )}
    </span>
  );

  return (
    <div className={`${styles.node} ${depth > 0 ? styles.nested : ""}`}>
      {isDeleted ? (
        <div className={styles.deleted} data-comment-id={annotation.id}>
          {collapseToggle}[deleted]{collapsedCounts}
        </div>
      ) : (
        <div data-comment-id={annotation.id}>
          {/* A `div`, not a `p`: opening the history panel puts `EditHistory`'s
              own `p`s and `div`s inside this element, and a block inside a `p`
              is invalid nesting React refuses at render time. The comment side
              made exactly this change when its marker moved into the meta line
              (PLAN.md §22c); this is the same fault on the same placement. */}
          <div className={styles.meta}>
            {collapseToggle}
            <span className={styles.name}>{annotation.displayName}</span>
            <a id={anchorId} href={`#${anchorId}`} className={styles.timestamp}>
              <LocalTime value={annotation.createdAt} />
            </a>
            {!collapsed && annotation.ydocUpdateId && hasDocScrub && (
              // A real link, not a button that looks like one: the revision
              // it names is a URL now, so this is something to copy, open in
              // a new tab, or send to somebody. The click is still handled in
              // place when it can be — seeking the slider keeps the live tap,
              // the rail and any draft where they are, where following the
              // href is a full page load. preventDefault is conditional on
              // the seek having actually landed, so the two cases it can't
              // cover fall through to the navigation and let a fresh load
              // sort them out: the bar not loaded yet (the common one, since
              // this now renders before the reader has touched the slider),
              // and an id the loaded replay has no row for.
              <a
                href={scrubHref(pathname, annotation.ydocUpdateId, anchorId)}
                className={styles.revisionButton}
                title="Scrub the reading view back to this annotation's revision"
                onClick={(e) => {
                  // Let the browser have every click that means "somewhere
                  // else": a new tab, a new window, a download.
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  if (seekToUpdateId?.(annotation.ydocUpdateId!)) e.preventDefault();
                }}
              >
                at this revision
              </a>
            )}
            {!collapsed && annotation.visiblyEdited && (
              <>
                {" "}
                <EditHistory
                  what="annotation"
                  placement="meta"
                  onVersionsShown={setHistoryShown}
                  editedAt={annotation.editedAt}
                  load={() => getAnnotationHistory(annotation.id)}
                  renderBody={(version: AnnotationVersionShown) => (
                    <AnnotationVersionBody proseJson={version.proseJson} bodyText={version.bodyText} chipInputs={version.chipInputs} />
                  )}
                />
              </>
            )}
            {collapsedCounts}
          </div>
          {collapsed ? (
            // A click anywhere on the line opens it: a bigger target than the
            // toggle, for the pointer. Keyboard users have the toggle.
            excerpt && (
              <div className={styles.excerpt} onClick={toggleCollapsed}>
                {excerpt}
              </div>
            )
          ) : (
            <>
              {/* Never clamped over the edit session, which scrolls itself,
                  nor over the history panel standing in for the body. The
                  reader and the session share the one wrapper, so a body the
                  reader opened is still open after Done. */}
              <ClampedBody
                words={words}
                clamp={!editing && !historyShown}
                quoteAttribute="data-annotation-ids"
              >
                {editing ? (
                  <AnnotationEditSession
                    annotationId={annotation.id}
                    chipInputs={annotation.chipInputs}
                    connection={editing.connection}
                    onFinished={endEditing}
                    onCancelled={endEditing}
                  />
                ) : (
                  !historyShown && (
                    <AnnotationBodyReader
                      annotationId={annotation.id}
                      chipInputs={annotation.chipInputs}
                      proseJson={annotation.proseJson}
                      staticBody={annotation.body}
                      replyAnchors={replyAnchors}
                      viewerColor={viewerColor}
                      reply={bodyReply}
                      onAnchorClick={jumpToReply}
                      onResolvedAnchorsChange={setResolvedReplyIds}
                    />
                  )
                )}
              </ClampedBody>
              {quoteLost === true && (
                <p className={styles.editStatus}>
                  <button
                    type="button"
                    onClick={showQuotedVersion}
                    className={styles.revisionButton}
                    title="The passage this reply quoted is no longer in the annotation above"
                  >
                    {quotedVersionPending
                      ? "Loading…"
                      : quotedVersion
                        ? "Hide the version this quoted"
                        : "quoted an earlier version"}
                  </button>
                </p>
              )}
              {quotedVersion && (
                <div className={styles.quotedVersion}>
                  <p className={styles.editStatus}>The annotation as it read when this reply quoted it:</p>
                  <AnnotationVersionBody
                    proseJson={quotedVersion.proseJson}
                    bodyText={quotedVersion.quotedText}
                    chipInputs={quotedVersion.chipInputs}
                  />
                </div>
              )}
              {heldByAnother && (
                <p className={styles.editStatus}>
                  Being edited since <LocalTime value={annotation.editingSince!} /> — what you see is the last saved
                  version.
                </p>
              )}
              {ownSessionOpen && (
                <p className={styles.editStatus}>
                  You have an edit open since <LocalTime value={annotation.editingSince!} /> — what you see is the last
                  saved version.
                </p>
              )}
              {!posted && !replyDraft && !editing && (
                <button type="button" onClick={openReply} disabled={replyPending} className={styles.replyButton}>
                  {replyPending ? "Opening…" : "Reply"}
                </button>
              )}
              {replyError && <p className={styles.error}>{replyError}</p>}
              {canEditBody && !editing && !confirmingDelete && !heldByAnother && (
                <button type="button" onClick={startEditing} disabled={editPending} className={styles.editButton}>
                  {editPending ? "Opening…" : sessionIsStale || ownSessionOpen ? "Resume editing" : "Edit"}
                </button>
              )}
              {canEditBody && !editing && sessionIsStale && (
                <button
                  type="button"
                  onClick={discardStaleSession}
                  disabled={editPending}
                  className={styles.discardButton}
                  title="Put the last saved version back and close the abandoned session"
                >
                  Discard unsaved edit
                </button>
              )}
              {editError && <p className={styles.error}>{editError}</p>}
              {canDelete && !editing && !confirmingDelete && (
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(true)}
                  className={isAdminOnOthers ? styles.deleteButtonAdmin : styles.deleteButton}
                >
                  Delete
                </button>
              )}
              {confirmingDelete && (
                <span className={styles.confirmPrompt}>
                  Are you sure you want to delete?{" "}
                  <button type="button" onClick={handleDelete} disabled={deletePending} className={styles.confirmYes}>
                    Yes
                  </button>{" "}
                  /{" "}
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    disabled={deletePending}
                    className={styles.confirmNo}
                  >
                    No
                  </button>
                </span>
              )}
              {deleteError && <p className={styles.error}>{deleteError}</p>}
            </>
          )}
        </div>
      )}
      {replyDraft && !posted && (
        <LiveAnnotationComposer
          // A new draft is a new composer (LiveAnnotationComposer's header).
          key={replyDraft.id}
          annotationId={replyDraft.id}
          connection={replyDraft.connection}
          // Read at submit time, so re-selecting while this sits open changes
          // what the reply ends up quoting (PLAN.md §13p). Undefined when the
          // reply was opened from the Reply button and no selection followed —
          // an anchorless reply, exactly as before.
          anchorFrom={replyAnchor?.from}
          anchorTo={replyAnchor?.to}
          quotedText={replyAnchor?.quotedText}
          noAnchor={replyAnchor === null}
          container={target.kind}
          onPosted={() => {
            setPosted(true);
            closeReply();
            reloadAnnotations();
          }}
          onCancel={closeReply}
        />
      )}
      {!collapsed &&
        annotation.replies.map((reply) => (
          <AnnotationNode
            key={reply.id}
            annotation={reply}
            target={target}
            // PLAN.md §22e — only this node can answer it: the reply's anchor
            // points into *this* body, and whether it still resolves is what
            // this body's own editor just reported. A reply with no anchor at
            // all (the plain Reply button) is never "lost".
            quoteLost={
              resolvedReplyIds !== null &&
              reply.anchorFrom !== null &&
              reply.quotedText !== "" &&
              reply.deletedByUserId === null &&
              !resolvedReplyIds.includes(reply.id)
            }
            depth={depth + 1}
          />
        ))}
    </div>
  );
}
