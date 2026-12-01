"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnnotationMoveProvider } from "@/components/annotation/annotation-move-context";
import PdfViewer, { type PdfPane, type PdfViewerHandle } from "./PdfViewer";
import PdfAnnotationPanel, { type PdfAnnotationEntry } from "./PdfAnnotationPanel";
import { entryHasVisibleContent } from "@/lib/annotation-visibility";
import PdfMetadataPanel from "./PdfMetadataPanel";
import PdfOutlinePanel from "./PdfOutlinePanel";
import PdfCollabPanel from "./PdfCollabPanel";
import { loadPdfAnnotationEntries } from "@/app/actions/annotations";
import { addAnchoredLinkPart } from "@/app/actions/anchored-links";
import { moveNoteForward } from "@/app/actions/note-moves";
import { notifyAnchoredLinkChanged } from "@/lib/anchored-link-tray-events";
import { useOpenLinkParts } from "@/components/anchored-link/open-link-store";
import { AnnotationReloadProvider } from "@/components/annotation/annotation-reload-context";
import { attachAnnoClicks, attachAnnoLayers, type AnnoLayerEntry } from "./anno-layer";
import { usePdfPresence } from "./use-pdf-presence";
import { usePdfOutline } from "./use-pdf-outline";
import { usePdfFragment } from "./use-pdf-fragment";
import { openingOf, parseLinkVersions, readPage } from "@/lib/pdf-link-reading";
import { mapsJoin } from "@/lib/pdf-page-map";
import type { PageName } from "@/lib/pdf-open-params";
import PdfFragmentBanner from "./PdfFragmentBanner";
import { PdfFollowBar, PdfIndicatorStrip, PdfPresenceRail, type AnnotationTick } from "./PdfRails";
import {
  JUMP_VIEWPORT_FRACTION,
  READING_LINE_FRACTION,
  documentFraction,
  jumpDestinationY,
  pageHeightAt,
  visibleFractionRange,
} from "@/lib/pdf-geometry";
import { activeNodeAt, type OutlineNode } from "@/lib/pdf-outline";
import { pageLabelFor } from "@/lib/pdf-page-labels";
import { captureTextTarget, type CapturePage } from "@/lib/pdf-anchor-capture";
import { resolveTargetRects } from "@/lib/pdf-anchor-resolve";
import { quadsTopY, type PdfTarget } from "@/lib/pdf-anchor";
import AnchoredLinkBanner from "@/components/anchored-link/AnchoredLinkBanner";
import type { AnchoredLinkPart, AnchoredLinkView } from "@/lib/anchored-link-data";
import type { OwnDraft } from "@/lib/annotation-data";
import type { ShownVersion } from "@/lib/file-version";
import type { FileVersionSummary } from "@/lib/file-version-data";
import type { OtherVersionNote } from "@/lib/pdf-annotation-entries";
import type { NoteRef, WorklistItem } from "@/lib/file-note-move";
import PdfVersionBanner from "./PdfVersionBanner";
import PdfPlacingBanner from "./PdfPlacingBanner";
import { PdfCaptureProvider } from "./pdf-capture-context";
import type { RemoteReader } from "./use-pdf-presence";
import { PDFJS_VERSION, pdfjs } from "@/lib/pdfjs-client";
import type { PdfTextItemLike } from "@/lib/pdf-text";
import { revealThen } from "@/lib/collapsed-annotations";
import styles from "./PdfAnnotations.module.css";

// PLAN.md §19 Phase 3 — the seam between the viewer (imperative, pdfjs-owned)
// and the annotation tree (React, server-fed).
//
// It owns three things the two halves can't own separately: the live
// `PdfViewerHandle`, the `.annoLayer` lifecycle, and the "a selection is
// waiting to become an annotation" state that the popover raises and the panel
// consumes.

// Deliberately *not* the doc side's 1180px rail breakpoint (that's an 800px
// reading column + a 340px rail's own math, src/lib/margin-notes-layout.ts).
// This panel is a fixed-width card list beside a viewer that has nothing to
// reflow, not a rail that needs room for live prose — so it can go narrower.
// 768px is the narrowest common iPad width (Mini, portrait); every iPad in
// landscape is wider than its own portrait width, so this covers both.
const POSITIONED_MEDIA_QUERY = "(min-width: 768px)";

// The side panel's tab ids. Plain strings rather than an enum because they are
// also half of each tab's and pane's DOM id, which `aria-controls` pairs up.
const CONTENTS_PANE = "contents";
const ANNOTATIONS_PANE = "annotations";
const METADATA_PANE = "metadata";
const COLLAB_PANE = "collab";

/**
 * Whether a fragment is a note's permalink: a bare name, with no `=`, where
 * every fragment that names a page or a passage is parameters
 * (src/lib/pdf-open-params.ts).
 */
function isNoteFragment(hash: string): boolean {
  const fragment = hash.replace(/^#/, "");
  return fragment !== "" && !fragment.includes("=");
}

// How long a selection has to stop changing before it's captured. Matches
// AnnotationNode's constant of the same name, for the same reason: a drag emits
// a selection update per pixel, and each capture behind this one is a pdfjs
// worker round trip.
const SELECTION_SETTLE_MS = 300;

/** One selection, by value: its sheet and its quads. */
function selectionKey(target: PdfTarget): string {
  return JSON.stringify([target.pageIndex, target.quads]);
}

type Props = {
  fileId: string;
  slug: string;
  /**
   * The version shown (docs/PDF.md §13, "Addresses"). **What this surface
   * draws is this version's alone**: the notes arrive already narrowed to it,
   * and the two lists of link parts below are narrowed here, in the browser,
   * by each part's own version. A part drawn on another version's sheets
   * sits over other ink with nothing to say so, and no check on the server
   * can see a filter made here.
   */
  version: ShownVersion;
  versions: FileVersionSummary[];
  /** The file's versions as a link's reading takes them, as one string (`linkVersionsJson`). */
  linkVersions: string;
  /** The file's manage page, for whoever may manage it (a waiting version's banner links it); null for every other reader. */
  manageHref: string | null;
  fileUrl: string;
  /**
   * Whether the document has an outline, as the server has it stored, or null
   * where it has nothing stored. It stands in for the document's own answer
   * until that arrives (`activePane`).
   */
  hasOutline: boolean | null;
  title: string;
  entries: PdfAnnotationEntry[];
  /** The file's notes on its other versions — refetched alongside `entries`. */
  elsewhere: OtherVersionNote[];
  /** The viewer's notes on earlier versions, on the latest's page — refetched alongside `entries`. */
  worklist: WorklistItem[];
  /** The viewer's own drafts — refetched alongside `entries`, see `liveEntries`. */
  ownDrafts: OwnDraft[];
  /**
   * The link a ?sel= visit resolved for this viewer, delivered as an initial
   * prop — the one delivery that safely crosses this island's ssr:false
   * boundary (docs/ANCHORED_LINKS.md). Its PDF_TEXT parts for this file are
   * drawn in the anno-layer as outline regions; the banner overlays the
   * viewer and jumps by target.
   */
  anchoredLink: AnchoredLinkView | null;
  /**
   * The Metadata pane's contents, rendered on the *server* and handed in as a
   * prop — see PdfSurfaceClient's header for why it can't be imported here.
   */
  metadata: ReactNode;
};

export default function PdfAnnotationSurface({
  fileId,
  slug,
  version,
  versions,
  linkVersions,
  manageHref,
  fileUrl,
  hasOutline,
  title,
  entries,
  elsewhere,
  worklist,
  ownDrafts,
  anchoredLink,
  metadata,
}: Props) {
  const handleRef = useRef<PdfViewerHandle | null>(null);
  const [ready, setReady] = useState(false);
  // Two separate questions, and the UI asks them in two places: the toolbar's
  // icon says whether there is a panel at all, the tabs inside it say which
  // pane. Keeping them apart is what lets closing and reopening the panel come
  // back to the tab you were on.
  // Open by default where the panel is a *column* beside the viewer, closed
  // where it is an overlay *over* it. Below 768px PdfViewer.module.css makes
  // the open panel `position: absolute; inset: 0` over the whole viewer row,
  // so defaulting it open there means every phone arrival hides the document
  // behind the annotations — reported as "I'm not seeing PDFs on my phone".
  //
  // Reading matchMedia in a lazy initializer is safe here specifically because
  // this island is behind `next/dynamic({ ssr: false })` (PdfSurfaceClient), so
  // it never renders on the server and there is no HTML for a width-dependent
  // first render to mismatch against. Don't copy the pattern into a component
  // that *is* server-rendered.
  //
  // The initial value only, deliberately not kept in sync with the query below:
  // once a reader has opened or closed the panel, a rotation must not overrule
  // them. `positioned` tracks the same query for layout and is a separate
  // question.
  const [panelOpen, setPanelOpen] = useState(
    () => window.matchMedia(POSITIONED_MEDIA_QUERY).matches,
  );
  // The tab the reader picked, or null while they haven't, when the panel
  // shows Contents or Annotations by whether the document has an outline
  // (`activePane`, below the outline). A link to a note picks Annotations for
  // them: the card it names is in that pane, and the browser can't scroll to
  // a card in a pane that isn't displayed.
  const [chosenPane, setChosenPane] = useState<string | null>(() => (isNoteFragment(window.location.hash) ? ANNOTATIONS_PANE : null));
  useEffect(() => {
    const onHashChange = () => {
      if (isNoteFragment(window.location.hash)) setChosenPane(ANNOTATIONS_PANE);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  // What every capture made here names: this version, and whether the page is
  // the bare address or the version's own (docs/PDF.md §13, "Versions").
  const captureOrigin = useMemo(() => ({ fileVersionId: version.id, address: version.address }), [version.id, version.address]);
  const showAnnotationsPane = useCallback(() => {
    setPanelOpen(true);
    setChosenPane(ANNOTATIONS_PANE);
  }, []);
  const [positioned, setPositioned] = useState(false);
  // The captured selection waiting to become an annotation, plus a token that
  // changes on every capture. The token is what remounts the composer: two
  // successive selections can be *equal* by value (re-selecting the same
  // phrase), so the target alone can't distinguish "a new capture" from "the
  // same one re-rendered".
  const [pending, setPending] = useState<{ target: PdfTarget; key: number } | null>(null);
  const [popover, setPopover] = useState<{ left: number; top: number; target: PdfTarget } | null>(null);
  // "Add to link" failing (docs/ANCHORED_LINKS.md), or a note's move
  // refused — shown inside the selection popover. Remembers *which selection* it was raised against, so
  // a new selection's popover simply doesn't render the stale error — no
  // effect resetting state. **By the selection's value, never the popover
  // object's identity**: the click on the button is itself a pointerup, which
  // settles the same selection into a new popover object, and an error keyed
  // on the object was never shown at all. A refused capture's message (a
  // newer version, a candidate: docs/PDF.md §13) is the only thing telling
  // the reader to reload, so it has to be.
  const [linkError, setLinkError] = useState<{ owner: string; message: string } | null>(null);
  // docs/PDF.md §13, "Moving a note forward" — the note of the viewer's
  // worklist being placed by hand: while one is, the selection popover
  // offers to move it to the passage selected. `moving` holds the buttons
  // while the move is being written.
  const [placing, setPlacing] = useState<WorklistItem | null>(null);
  const [moving, setMoving] = useState(false);

  // Subscribers that want to hear "the rendering moved" — the panel's layout
  // hook, today. A plain listener set rather than React state: this fires on
  // every scroll frame, and bumping state would re-render every card in the
  // panel to reposition cards that are moved imperatively anyway (the same
  // reasoning MarginNotesProvider gives for its own subscribe).
  const listenersRef = useRef(new Set<() => void>());
  const notify = useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);
  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    const query = window.matchMedia(POSITIONED_MEDIA_QUERY);
    const apply = () => setPositioned(query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  // Mirrored into a ref so the imperative callbacks below (which pdfjs invokes
  // long after render, on its own events) always read the current set without
  // being re-created — and therefore without tearing down and re-attaching the
  // layer on every server refresh.
  //
  // Synced in an effect rather than during render: writing a ref while
  // rendering is a real hazard, not just a lint rule (React may discard and
  // re-run a render, leaving the ref describing a tree that was never
  // committed). Declared *before* the layer effect so it has already run by the
  // time that one attaches.
  // PLAN.md §19 — what this surface renders: the server's list, until a post
  // gives us a fresher one.
  //
  // **A posted annotation cannot reach the panel through `router.refresh()`
  // alone here.** That refresh is a React *transition*, and this whole surface
  // sits behind `next/dynamic({ ssr: false })` — a Suspense boundary. During a
  // transition React keeps showing the old UI rather than dropping to a
  // fallback, so a refresh that doesn't commit promptly is completely silent:
  // no error, no spinner, no console line, just a panel still reading "No
  // annotations yet" while a fully parsed payload sits on the client. Measured
  // against a production build on one worker: ~50% of posts had not rendered
  // 2.5s later and ~25% were still missing at 15s, with the page *idle* — zero
  // scroll events, zero DOM mutations — and any unrelated click rendering them
  // at once. docs/playwright-flakiness.html carries the forensics.
  //
  // So the composer says it posted and we ask the server ourselves. This fetch
  // is ours: we know when it lands, and nothing about it can be deprioritised.
  // `router.refresh()` still runs underneath — it is what reconciles the rest
  // of the page — and the effect below stands down the moment it does, so the
  // server prop stays the single source of truth rather than this becoming a
  // parallel one.
  // The local copy remembers **which `entries` it was fetched against**, and is
  // used only while that is still the prop in hand. So a refresh landing later
  // supersedes it by simply existing — no effect resetting state, no window
  // where the two disagree, and no way for this to become a second source of
  // truth that outlives its usefulness.
  //
  // The viewer's own drafts ride on the same fetch and the same key: both
  // props come from one server render, so a refresh that replaces one has
  // replaced the other.
  const [refetched, setRefetched] = useState<{
    base: PdfAnnotationEntry[];
    list: PdfAnnotationEntry[];
    drafts: OwnDraft[];
    elsewhere: OtherVersionNote[];
    worklist: WorklistItem[];
  } | null>(null);
  const liveEntries = refetched?.base === entries ? refetched.list : entries;
  const liveDrafts = refetched?.base === entries ? refetched.drafts : ownDrafts;
  const liveElsewhere = refetched?.base === entries ? refetched.elsewhere : elsewhere;
  const liveWorklist = refetched?.base === entries ? refetched.worklist : worklist;

  const reloadEntries = useCallback(() => {
    const base = entries;
    loadPdfAnnotationEntries(fileId, version.id)
      .then(({ entries: list, ownDrafts: drafts, elsewhere: others, worklist: mine }) => setRefetched({ base, list, drafts, elsewhere: others, worklist: mine }))
      // Deliberately quiet, and deliberately not an empty list: the panel keeps
      // whatever it is already showing. The annotation is written either way —
      // this only decides how soon it is drawn — so the worst a failure here
      // costs is the wait this exists to remove.
      .catch(() => {});
  }, [fileId, version.id, entries]);

  // A refresh rewrites the current history entry without the view the
  // viewer's history keeps on it (docs/PDF.md §10d), and new server props are
  // how this island learns that one has landed: `entries` is a new array on
  // every server render. Written back here, and not left to the next time the
  // view moves, so a Back and a Forward with no scroll between still find it.
  useEffect(() => {
    handleRef.current?.history.keep();
  }, [entries]);

  const entriesRef = useRef(liveEntries);
  useEffect(() => {
    entriesRef.current = liveEntries;
  }, [liveEntries]);

  // docs/ANCHORED_LINKS.md — this file's PDF_TEXT parts, with their targets
  // parsed out of the selector blob (already through parseSelector on the
  // server; a part that didn't parse has selector null and simply isn't
  // drawn — it still lists in the banner). Static for the life of the page
  // (initial prop, never refetched), but mirrored into a ref like the
  // entries so the layer's callbacks read it without re-attaching.
  //
  // Only the parts on the version shown: the link's group is the whole
  // file's, and its parts on other versions were measured on other sheets.
  // The banner names those, each linked at its own version.
  const linkParts = useMemo((): { part: AnchoredLinkPart; target: PdfTarget }[] => {
    const group =
      anchoredLink?.groups.find((g) => g.target.kind === "file" && g.target.id === fileId) ?? null;
    return (group?.parts ?? []).flatMap((part) =>
      part.selector?.kind === "PDF_TEXT" && part.version?.id === version.id ? [{ part, target: part.selector.selector }] : [],
    );
  }, [anchoredLink, fileId, version.id]);
  const linkPartsRef = useRef(linkParts);
  useEffect(() => {
    linkPartsRef.current = linkParts;
  }, [linkParts]);

  // The viewer's own open link's parts for this file (a draft's, or a
  // reopened minted link's) — the same regions dashed (anno-layer.ts),
  // arriving from the client-side store rather than a prop, since adding
  // one revalidates nothing by design.
  //
  // **Deliberately a second list, not merged into `linkParts`**: that one
  // also decides the on-load `?sel=` jump, and an in-progress part must
  // never hijack where a followed link lands.
  //
  // Narrowed to the version shown, as `linkParts` is: the store holds the
  // open link's parts in the whole file.
  const draftParts = useOpenLinkParts("file", fileId);
  const draftRegions = useMemo(
    (): { anchorId: string; target: PdfTarget }[] =>
      draftParts.flatMap((part) =>
        part.selector?.kind === "PDF_TEXT" && part.fileVersionId === version.id
          ? [{ anchorId: part.anchorId, target: part.selector.selector }]
          : [],
      ),
    [draftParts, version.id],
  );
  const draftRegionsRef = useRef(draftRegions);
  useEffect(() => {
    draftRegionsRef.current = draftRegions;
  }, [draftRegions]);

  // Set by the layer effect below; called when the annotation set changes so
  // the highlights follow a post or a delete without waiting for a scroll.
  const layerRedrawRef = useRef<(() => void) | null>(null);

  // Likewise for "the rendering moved": the outline arrives a few worker round
  // trips after the viewer is ready, and no scroll event follows it. Without
  // this the Contents pane opens with nothing highlighted until the reader
  // happens to scroll — which looks exactly like the highlight not working.
  const movedRef = useRef<(() => void) | null>(null);

  // Held in state as well as in the ref: the rails are React and need the
  // offsets table to re-render against, where the imperative callbacks need the
  // stable ref.
  const [handle, setHandle] = useState<PdfViewerHandle | null>(null);
  const onReady = useCallback((next: PdfViewerHandle) => {
    handleRef.current = next;
    setHandle(next);
    setReady(true);
  }, []);

  const presence = usePdfPresence(fileId, version.id, handle);

  // docs/PDF_FRAGMENT_LINKS.md — the passages a `#sheet=…&text=…` fragment
  // names, found in this document on arrival and on every hashchange. Drawn
  // with a followed anchored link's outline, and mirrored into a ref for the
  // layer's callbacks like the link parts above.
  //
  // Each is read by the version it names (docs/PDF.md §13, "Links into the
  // file"): `linkContext` is what that reading takes, this page's address and
  // the file's versions.
  //
  // **Keyed on what the versions are, never on a list handed over as a
  // prop.** A list from the server has a new identity on every
  // `router.refresh()`: posting a note, editing one, tagging the file. A
  // context that changed with it would resolve the fragment again each time,
  // scroll the reader back to the linked passage and bring back a banner they
  // had dismissed. So the server sends them as one string (`linkVersions`),
  // which is equal to itself.
  const linkContext = useMemo(
    () => ({ address: { shown: version.number, own: version.address === "version" }, versions: parseLinkVersions(linkVersions) }),
    [version.number, version.address, linkVersions],
  );
  const opensAt = useCallback((page: PageName) => openingOf(readPage(page, linkContext.address, linkContext.versions)), [linkContext]);

  // docs/PDF.md §14, "What the viewer keeps" — a version waiting to replace
  // the latest. Its number puts a dot on the Metadata tab for a manager, and
  // the selection popover says to everyone what becomes of a capture made
  // here: carried to it at its promotion where page maps join the version
  // shown to it (`mapsJoin`, over the versions this page already holds), left
  // on the version shown where they don't. "Can be carried", since a manager
  // may promote without the carry. The waiting version's own page takes no
  // capture (`assertCaptureVersion`), so it has no line.
  const waitingNumber = versions.find((candidate) => candidate.state === "candidate")?.number ?? null;
  const waitingLine = useMemo(() => {
    if (waitingNumber === null || version.state === "candidate") return null;
    return mapsJoin(version.number, waitingNumber, linkContext.versions)
      ? `Version ${waitingNumber} is waiting. A note or link part made here can be carried to it when it's promoted.`
      : `Version ${waitingNumber} is waiting. A note or link part made here stays on version ${version.number} unless the pages are matched.`;
  }, [waitingNumber, version.number, version.state, linkContext]);
  const fragment = usePdfFragment(handle, fileId, version.id, linkContext);
  const fragmentRegionsRef = useRef(fragment.regions);
  useEffect(() => {
    fragmentRegionsRef.current = fragment.regions;
  }, [fragment.regions]);

  // Same mirroring, for the same reason: the layer's callbacks are invoked by
  // pdfjs long after render and must see the current readers without the layer
  // being re-attached every time somebody scrolls.
  // Read by the selection effect, which must not re-attach its document-level
  // listener every time somebody else scrolls.
  const presenceRef = useRef(presence);
  useEffect(() => {
    presenceRef.current = presence;
  }, [presence]);

  const readersRef = useRef(presence.readers);
  useEffect(() => {
    readersRef.current = presence.readers;
    layerRedrawRef.current?.();
  }, [presence.readers]);

  // The visible slab, as a 0..1 range, recomputed on the same "rendering moved"
  // signal everything else here uses.
  const [visibleRange, setVisibleRange] = useState<{ start: number; end: number } | null>(null);
  const [railHeight, setRailHeight] = useState(0);

  // PLAN.md §19b — the document's own table of contents, and which of its
  // entries the reader is inside.
  //
  // Only the *id* is state. The reading line moves on every scroll frame, and
  // keeping the fraction would re-render the whole surface (the panel, every
  // card) for a number nothing displays; the id changes a few times per
  // document. So the fraction lives in the scroll handler and the id is set
  // only when it actually differs — see `onMoved` below.
  const outline = usePdfOutline(handle);
  // The side panel opens on Contents for a document with an outline, and on
  // Annotations for one with none (docs/PDF.md §10a): a tab saying there is
  // nothing to show is no place to land. The document's own answer comes only
  // once it has loaded, which can be seconds, so until then the server's
  // stored copy answers, and the panel opens on the right tab from its first
  // paint. Where nothing is stored the panel waits on Contents. Derived, not
  // set from an effect, so a reader who has picked a tab is never moved off
  // it when the outline arrives.
  const outlineFound = outline.status === "loading" ? hasOutline : outline.status === "ready";
  const activePane = chosenPane ?? (outlineFound === false ? ANNOTATIONS_PANE : CONTENTS_PANE);
  const activePaneRef = useRef(activePane);
  useEffect(() => {
    activePaneRef.current = activePane;
  }, [activePane]);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const outlineNodesRef = useRef(outline.nodes);
  useEffect(() => {
    outlineNodesRef.current = outline.nodes;
    movedRef.current?.();
  }, [outline.nodes]);

  // ---- the highlight layer ------------------------------------------------
  useEffect(() => {
    const handle = handleRef.current;
    if (!ready || !handle) return;

    const layers = attachAnnoLayers(handle.viewer, handle.eventBus, {
      entriesForPage: (pageIndex) => {
        // A followed part that is also in the open link (the creator editing
        // the very link they are following) draws once, dashed: two outlines
        // on one set of quads would read as solid whichever was on top. The
        // doc surface keeps both, since its jump needs the followed-link
        // attribute; here the jump is target-based and needs no region.
        const openIds = new Set(draftRegionsRef.current.map((region) => region.anchorId));
        return [
          // Link regions first: append order is stacking order in this layer,
          // and wayfinding yields to discussion — every annotation fill draws
          // over the outline, and with no data-anno-id the outline never
          // intercepts a click either (anno-layer.ts).
          ...linkPartsRef.current
            .filter(({ part, target }) => target.pageIndex === pageIndex && !openIds.has(part.anchorId))
            .map(({ part, target }): AnnoLayerEntry => ({ id: part.anchorId, target, color: "", variant: "link" })),
          // A fragment link's passages: the same region a followed link's
          // part draws, since a reader shouldn't have to know which kind of
          // link they followed.
          ...fragmentRegionsRef.current.flatMap(({ id, target }): AnnoLayerEntry[] =>
            target?.pageIndex === pageIndex ? [{ id, target, color: "", variant: "link" }] : [],
          ),
          ...draftRegionsRef.current
            .filter(({ target }) => target.pageIndex === pageIndex)
            .map(({ anchorId, target }): AnnoLayerEntry => ({ id: anchorId, target, color: "", variant: "draft-link" })),
          ...entriesRef.current
            // entryHasVisibleContent, not just a page match: a soft-deleted
            // thread must take its highlight with it.
            .filter((entry) => entry.target?.pageIndex === pageIndex && entryHasVisibleContent(entry))
            .map((entry): AnnoLayerEntry => ({ id: entry.root.id, target: entry.target!, color: entry.color })),
        ];
      },
      // PLAN.md §19 — other readers' live selections, drawn in the same layer
      // and with the same filled highlight an annotation gets, in that
      // reader's own colour. They appear for whichever pages are rendered,
      // which is exactly "show it if it would be visible on this reader's
      // view" without needing to compute that separately.
      remoteForPage: (pageIndex) =>
        readersRef.current
          .filter((reader) => reader.presence.selection?.pageIndex === pageIndex)
          .map((reader): AnnoLayerEntry => ({
            id: `remote-${reader.clientId}`,
            color: reader.presence.user.color,
            target: {
              pageIndex,
              quads: reader.presence.selection!.quads,
              quote: { exact: "", prefix: "", suffix: "" },
              position: null,
              textVersion: "",
            },
          })),
    });

    layerRedrawRef.current = layers.redraw;

    const detachClicks = attachAnnoClicks(handle.container, (hits) => {
      // The topmost note wins. Another reader's live selection is drawn over
      // every note with an id of its own, and has no card (docs/PDF.md §7).
      const id = hits.find((hit) => entriesRef.current.some((entry) => entry.root.id === hit));
      if (id === undefined) return;
      // Overlapping annotations are normal (docs/PDF.md §7 offers a
      // disambiguation menu as the richer answer); scrolling the first into
      // view in the panel is the useful minimum — opened first if it is
      // collapsed, for this visit only (docs/ANNOTATIONS.md, "Collapsing a
      // card").
      //
      // On the Annotations pane, which the panel need not be showing: it opens
      // on Contents. A frame later when it wasn't, since a card in a pane that
      // isn't displayed has no box to scroll to until the switch renders. The
      // panel itself stays as it was, so a tap on a phone, where it is an
      // overlay, doesn't cover the document.
      const reveal = () =>
        revealThen([id], () => {
          const card = document.querySelector<HTMLElement>(`[data-margin-note-id="${CSS.escape(id)}"]`);
          card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        });
      if (activePaneRef.current === ANNOTATIONS_PANE) {
        reveal();
      } else {
        setChosenPane(ANNOTATIONS_PANE);
        requestAnimationFrame(reveal);
      }
    });

    // The panel repositions — and the right-hand strip's thumb moves — on the
    // same events the layer redraws on.
    const onMoved = () => {
      notify();
      const containerRect = handle.container.getBoundingClientRect();
      const top = fractionAtViewportY(handle, containerRect.top);
      const bottom = fractionAtViewportY(handle, containerRect.bottom);
      setVisibleRange(top && bottom ? visibleFractionRange(handle.offsets, top, bottom) : null);

      // Where the reader is, for the Contents pane. Measured at the reading
      // line rather than at the top edge, and falling back to the top edge
      // when the line lands between two pages — `fractionAtViewportY` answers
      // null there, and dropping the highlight for the frame it takes to
      // scroll past a page break would make it blink on every page.
      const nodes = outlineNodesRef.current;
      if (nodes.length > 0) {
        const lineY = containerRect.top + containerRect.height * READING_LINE_FRACTION;
        const at = fractionAtViewportY(handle, lineY) ?? top;
        if (at) {
          const active = activeNodeAt(nodes, documentFraction(handle.offsets, at.pageIndex, at.yFromTop));
          // Set only on a change: this runs on every scroll frame.
          setActiveOutlineId((current) => (current === (active?.id ?? null) ? current : (active?.id ?? null)));
        }
      }
    };
    movedRef.current = onMoved;
    handle.eventBus.on("updateviewarea", onMoved);
    handle.eventBus.on("pagerendered", onMoved);
    handle.eventBus.on("scalechanging", onMoved);
    handle.eventBus.on("rotationchanging", onMoved);
    handle.container.addEventListener("scroll", onMoved, { passive: true });
    onMoved();

    return () => {
      layerRedrawRef.current = null;
      movedRef.current = null;
      layers.destroy();
      detachClicks();
      handle.eventBus.off("updateviewarea", onMoved);
      handle.eventBus.off("pagerendered", onMoved);
      handle.eventBus.off("scalechanging", onMoved);
      handle.eventBus.off("rotationchanging", onMoved);
      handle.container.removeEventListener("scroll", onMoved);
    };
  }, [ready, notify]);

  // Redraw when the annotation set changes (a post, a delete, a refresh).
  // Runs after the ref sync above, so the layer reads the new set.
  //
  useEffect(() => {
    layerRedrawRef.current?.();
    notify();
  }, [liveEntries, linkParts, draftRegions, fragment.regions, notify]);

  // ---- selection capture --------------------------------------------------
  const capturePageFor = useCallback(async (pageIndex: number): Promise<CapturePage | null> => {
    const handle = handleRef.current;
    if (!handle) return null;
    const pageView = handle.viewer.getPageView(pageIndex) as
      | { div?: HTMLElement; viewport?: CapturePage["viewport"] }
      | undefined;
    if (!pageView?.div || !pageView.viewport) return null;

    // Text content comes from pdfjs, never from the rendered text layer —
    // docs/PDF.md §11's trap, where Hypothesis captured a placeholder's own
    // text into a selector.
    const page = await handle.pdf.getPage(pageIndex + 1);
    const content = await page.getTextContent();
    const textItems: PdfTextItemLike[] = [];
    for (const item of content.items) {
      if (!("str" in item)) continue;
      textItems.push({
        str: item.str,
        transform: item.transform,
        width: item.width,
        height: item.height,
        hasEOL: item.hasEOL,
      });
    }
    return { pageIndex, div: pageView.div, viewport: pageView.viewport, textItems };
  }, []);

  useEffect(() => {
    if (!ready) return;

    // Two triggers plus a debounce means a run can still be awaiting
    // `capturePageFor` when the next one starts — dragging an iOS selection
    // handle emits a `selectionchange` per pixel of drag. Each run claims a
    // generation and drops its own results if a newer one has started, so an
    // older capture finishing late can't publish over a newer selection.
    let generation = 0;

    const onSelectionSettled = async () => {
      const run = ++generation;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setPopover(null);
        presenceRef.current?.publishSelection(null);
        return;
      }
      // Cloned, because `getRangeAt` hands back the *live* range: left as-is it
      // would mutate under the await below, and the rects measured for the
      // popover would then describe a different selection than the one captured.
      const range = selection.getRangeAt(0).cloneRange();
      const pageElement = (range.startContainer.parentElement as HTMLElement | null)?.closest<HTMLElement>(".page");
      const pageNumber = Number(pageElement?.dataset.pageNumber);
      if (!pageElement || !Number.isInteger(pageNumber)) {
        setPopover(null);
        // Clearing, not just returning: awareness is *sticky*, so a selection
        // that isn't in the PDF still has to retract the one that was. The
        // collapsed branch above cannot cover this — there is a real selection
        // here, just not on a page — and reaching it is routine rather than
        // exceptional, because selecting text inside a posted annotation is the
        // gesture that anchors a reply to it (AnnotationNode renders bodies
        // through AnnotationBodyReader for exactly that). Without this, a
        // reader who highlights a passage and then goes to reply in the panel
        // leaves that highlight burning on everyone else's view until some
        // later click happens to collapse the selection.
        presenceRef.current?.publishSelection(null);
        return;
      }

      // Guarded, because everything behind it is pdfjs: a worker round trip
      // and a parse of somebody's arbitrary PDF. A rejection here used to
      // surface as an unhandledRejection and take the capture with it — which
      // is exactly how the WebKit ReadableStream gap presented on an iPad
      // (src/lib/pdfjs-webkit-polyfills.ts): a selection captured, then
      // silently dropped, indistinguishable from the trigger never firing.
      // Failing closed keeps the surface usable — no popover, no stale
      // broadcast — rather than leaving a dead listener behind.
      let page: CapturePage | null;
      try {
        page = await capturePageFor(pageNumber - 1);
      } catch (error) {
        console.warn("[pdf] couldn't read the page's text to anchor this selection:", error);
        setPopover(null);
        presenceRef.current?.publishSelection(null);
        return;
      }
      if (!page || run !== generation) return;
      const target = captureTextTarget(page, range, PDFJS_VERSION);
      if (!target) {
        setPopover(null);
        // Same rule as the page lookup above, for the rarer shape of the same
        // thing: the selection is real but has no quads on this page (every
        // rect zero-area, or the selection falling in the gap between two
        // pages), so what was broadcast before is now wrong and has to be
        // retracted rather than left standing.
        presenceRef.current?.publishSelection(null);
        return;
      }

      // Broadcast it, so other readers see what this one is looking at even if
      // it never becomes an annotation. Ephemeral by construction — it lives in
      // awareness and disappears when the selection or the connection does.
      presenceRef.current?.publishSelection({ pageIndex: target.pageIndex, quads: target.quads });

      // Anchored to the end of the selection, in viewport coordinates, so the
      // control appears where the reader's pointer finished rather than over
      // the text they just read.
      const rects = Array.from(range.getClientRects());
      const last = rects[rects.length - 1];
      if (!last) return;
      setPopover({ left: last.right, top: last.bottom + 6, target });
    };

    // Two triggers into one handler, because neither covers every way a
    // selection can be made:
    //
    //  - **`pointerup`** is "the drag is definitely over", so a mouse
    //    selection gets its popover immediately rather than after the settle
    //    delay. A tick, so the selection the browser reports is the finished one.
    //  - **`selectionchange`, debounced** is the one that fires for everything
    //    else. It is deliberately *not* the sole trigger on desktop — it emits
    //    per character of drag, and the capture behind it is a worker round
    //    trip — but pointerup alone cannot see a **keyboard selection
    //    (shift+arrows), which emits no pointer event on any platform.** That
    //    is the permanent reason this trigger exists.
    //
    //    Two further reasons used to be listed here — an iPadOS long-press
    //    supposedly yielding `pointercancel` rather than `pointerup`, and the
    //    selection handles supposedly being native views emitting nothing on
    //    `document`. Both were **measured false** on 2026-08-25 against a real
    //    iPhone 13 Pro (iOS 18.6.2) and iPad (iPadOS 18.6), by instrumenting 18
    //    event types in the page via scripts/remote-console.ts: a long-press
    //    ends in `pointerup` (+1375ms / +1155ms), and dragging a handle emits
    //    74-76 `pointermove`s with live coordinates, `pointercancel` never once.
    //    The cancel is real for *scrolling*, which is where the observation
    //    seems to have come from. docs/PDF.md §10 has the traces.
    //
    //    **So do not delete the pointerup branch as unreachable on touch** —
    //    it fires there, and it is what makes a touch selection settle
    //    promptly rather than after the debounce. AnnotationNode's
    //    handleBodySelect settles on a timer for the same reason.
    //
    // They share one timer rather than running independently, so a mouse drag
    // costs the same single capture it always did: the per-pixel
    // `selectionchange`s keep rescheduling, and the pointerup that ends the
    // drag supersedes the pending one instead of adding a second run.
    let settleTimer: number | undefined;
    const settle = (delay: number) => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => void onSelectionSettled(), delay);
    };
    const onPointerUp = () => settle(0);
    const onSelectionChange = () => settle(SELECTION_SETTLE_MS);

    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.clearTimeout(settleTimer);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [ready, capturePageFor]);

  // ---- where each card wants to sit ---------------------------------------
  // Viewport-space top per annotation whose passage is **on screen right now**,
  // which is what bounds the rail: a card is only ever placed level with text
  // the reader can see, so the packed column can't grow past the panel's own
  // height however far away the next annotation is. Anything absent from this
  // map is not in the rail at all (PdfAnnotationPanel hides it), rather than
  // cascading to the end of a column that then has to be scrolled.
  //
  // "On screen" is intersection with the viewer container's own rect, not "on a
  // page pdfjs has built" — pdfjs keeps a buffer of pages above and below the
  // visible region, and those were exactly the cards that used to be placed
  // hundreds of pixels below the fold.
  const resolveTops = useCallback(() => {
    const handle = handleRef.current;
    const tops = new Map<string, number>();
    if (!handle) return tops;

    const viewRect = handle.container.getBoundingClientRect();

    for (const entry of entriesRef.current) {
      const target = entry.target;
      if (!target) continue;
      const pageView = handle.viewer.getPageView(target.pageIndex) as
        | { div?: HTMLElement; viewport?: Parameters<typeof resolveTargetRects>[1] }
        | undefined;
      // No page view means pdfjs has evicted (or not yet built) this page, so
      // the annotation has no on-screen position — which is the normal state
      // for most of them, not an error.
      if (!pageView?.div || !pageView.viewport) continue;
      const rects = resolveTargetRects(target, pageView.viewport);
      if (rects.length === 0) continue;
      const pageRect = pageView.div.getBoundingClientRect();
      // Viewport space, matching what the layout hook subtracts its container's
      // own rect from.
      const top = pageRect.top + Math.min(...rects.map((r) => r.top));
      const bottom = pageRect.top + Math.max(...rects.map((r) => r.top + r.height));
      // Partially visible counts: a passage half off the bottom edge still has
      // a card to sit beside, and requiring full visibility would make cards
      // flicker in and out at the edges as the reader scrolls.
      //
      // **The band is deliberately asymmetric**, extending one viewport height
      // *above* the top edge and not one pixel below the bottom. A card hangs
      // downwards from its passage, so one arriving at the bottom is already
      // gradual: it is placed below the fold and rises into view. One arriving
      // at the top had nowhere to be until it was due, so it appeared at full
      // height in the frame its passage crossed the edge. Given a lead-in it is
      // placed above the panel (clipped) or under the panel's chrome, and
      // slides out from under it instead.
      //
      // A whole viewport height rather than a card's height because this
      // function has no idea how tall a card is, and the bound has to exceed the
      // tallest one to hide it completely. It costs nothing downstream: the
      // packer cascades *downwards*, so a lead-in card placed at a negative top
      // cannot move a visible one, and the container height it reports is the
      // bottom of the last card either way. A card taller than the panel itself
      // can never be fully hidden, and still arrives partly formed.
      if (bottom <= viewRect.top - viewRect.height || top >= viewRect.bottom) continue;
      tops.set(entry.root.id, top);
    }
    return tops;
  }, []);

  // The thumb's 20px minimum is a pixel threshold, so the rail's real height
  // has to be measured. Measured off the **viewer container**, not the rail
  // element: the two are siblings in a stretched flex row and therefore the
  // same height, and the container is the one that reliably has a box. (The
  // rail is wrapped for layout reasons at the call site, and a wrapper is
  // exactly the kind of thing that can end up with no height of its own.)
  useEffect(() => {
    const container = handle?.container;
    if (!container) return;
    // No explicit initial measurement: ResizeObserver fires once on `observe`
    // with the element's current size, so a synchronous setState here would
    // only add a cascading render before the observer's own first callback.
    //
    // **clientHeight, not offsetHeight** — this is now both rails' actual
    // height, not just the input to the thumb-visibility threshold, and the
    // difference is exactly the horizontal scrollbar the vertical track also
    // loses. PdfRails.tsx's header has the measurement.
    const observer = new ResizeObserver(() => setRailHeight(container.clientHeight));
    observer.observe(container);
    return () => observer.disconnect();
  }, [handle]);

  /**
   * Scroll a passage into view, landing it `fraction` of the way down rather
   * than flush against the top edge — see JUMP_VIEWPORT_FRACTION for why.
   *
   * The caller chooses, because only it knows whether the panel's chrome is
   * over the rail: the indicator strip's ticks and a card's page badge in rail
   * mode both want the offset, while "Show all" has no positioned card to keep
   * clear of and passes 0.
   */
  const jumpToTarget = useCallback((target: PdfTarget, fraction: number = JUMP_VIEWPORT_FRACTION) => {
    const handle = handleRef.current;
    if (!handle) return;
    const top = quadsTopY(target.quads) ?? 0;
    handle.viewer.scrollPageIntoView({
      pageNumber: target.pageIndex + 1,
      // A PDF destination array — the same shape PDF.js consumes for a link,
      // and the same one presence uses to follow a reader (docs/PDF.md §9).
      // `null` for zoom preserves the local reader's own zoom.
      //
      // The scale is read at click time rather than closed over: the reader may
      // have zoomed since. `currentScale * PDF_TO_CSS_UNITS`, never the bare
      // zoom level — docs/PDF.md §5.
      destArray: [
        target.pageIndex,
        { name: "XYZ" },
        0,
        jumpDestinationY(
          top,
          handle.container.clientHeight,
          handle.viewer.currentScale * pdfjs.PixelsPerInch.PDF_TO_CSS_UNITS,
          fraction,
        ),
        null,
      ],
    });
  }, []);

  const jumpTo = useCallback(
    (entry: PdfAnnotationEntry, fraction: number = JUMP_VIEWPORT_FRACTION) => {
      if (entry.target) jumpToTarget(entry.target, fraction);
    },
    [jumpToTarget],
  );

  /**
   * Jump to an outline entry (PLAN.md §19b).
   *
   * **pdfjs's own `goToDestination`, not `jumpToTarget`.** A destination is
   * something the *document* declared — it may be a name, an array leading with
   * a page ref, or any of the Fit variants — and pdfjs already resolves all of
   * that, keeping the reader's zoom where the destination doesn't set one.
   *
   * The visible difference from an annotation jump is deliberate: this lands
   * the heading at the top of the viewport rather than a quarter of the way
   * down. A quote needs the context above it; a heading is the context, and has
   * nothing above it worth showing. It also leaves the heading just above the
   * reading line, so the entry the reader clicked is the entry that lights up.
   */
  const jumpToOutlineNode = useCallback(
    (node: OutlineNode) => {
      const current = handleRef.current;
      if (!current || node.dest === null) return;
      void current.linkService.goToDestination(node.dest);
      // On a phone the panel is an overlay *over* the viewer
      // (PdfViewer.module.css below 768px), so jumping without closing it
      // scrolls the document behind a list that is still covering it.
      if (!positioned) setPanelOpen(false);
    },
    [positioned],
  );

  // docs/ANCHORED_LINKS.md — the follow path's on-load jump, once, when the
  // viewer says it's ready: the banner can't do this itself here (the doc
  // side's DOM-query retry has nothing to query — quads live in a
  // canvas-positioned layer), so the surface, which knows `ready`, owns it.
  //
  // Not where the viewer opened on the view its history entry held (a Back
  // onto this page, or a reload: docs/PDF.md §10d). The reader is back where
  // they left it, and the link's parts are still drawn.
  const linkJumpedRef = useRef(false);
  useEffect(() => {
    if (!ready || linkJumpedRef.current) return;
    const first = linkPartsRef.current[0];
    if (!first) return;
    linkJumpedRef.current = true;
    if (handleRef.current?.history.restored()) return;
    jumpToTarget(first.target);
  }, [ready, jumpToTarget]);

  // docs/PDF_FRAGMENT_LINKS.md §6 — a fragment's jump, once per resolution:
  // on arrival, and again when a hashchange names new passages. PdfViewer has
  // already opened at the first `#sheet=`; this lands the first passage found
  // the way any jump lands a passage.
  //
  // Two resolutions draw their passages and make no jump. One is of an
  // arrival or a hashchange on which the viewer's history put the view back
  // (docs/PDF.md §10d): a reload, a Back onto this page, a Back or a Forward
  // within it. The other is the arrival's on a page with a followed ?sel=
  // link, which keeps its own jump. Which resolution is the arrival's is the
  // hook's to say (`arrival`), and whether the view was put back is asked of
  // the history as it stands, so a passage link followed after either is
  // jumped to like any other.
  const fragmentJumpedRef = useRef(0);
  useEffect(() => {
    if (!ready || fragment.resolution === fragmentJumpedRef.current) return;
    fragmentJumpedRef.current = fragment.resolution;
    if (handleRef.current?.history.restored()) return;
    if (fragment.arrival && linkPartsRef.current.length > 0) return;
    const first = fragment.regions.find((region) => region.target !== null)?.target;
    if (first) jumpToTarget(first);
  }, [ready, fragment, jumpToTarget]);

  const jumpToPage = useCallback((pageIndex: number) => {
    const current = handleRef.current;
    if (current) current.viewer.currentPageNumber = Math.min(pageIndex + 1, current.pdf.numPages);
  }, []);

  // One tick per anchored annotation, at its own document fraction.
  const ticks = useMemo((): AnnotationTick[] => {
    if (!handle) return [];
    return liveEntries.flatMap((entry) => {
      const target = entry.target;
      // Same rule as the highlight above — a deleted thread leaves no tick.
      if (!target || !entryHasVisibleContent(entry)) return [];
      const top = quadsTopY(target.quads);
      if (top === null) return [];
      const pageHeight = pageHeightAt(handle.offsets, target.pageIndex);
      // PDF user space measures y upward from the page's bottom; a document
      // fraction measures downward from its top. This subtraction is the whole
      // conversion, and it is the one place the sign flip happens for ticks.
      return [
        {
          id: entry.root.id,
          fraction: documentFraction(handle.offsets, target.pageIndex, Math.max(0, pageHeight - top)),
          color: entry.color,
          label: entry.quotedText || `Annotation on page ${pageLabelFor(handle.pageLabels, target.pageIndex)}`,
        },
      ];
    });
  }, [liveEntries, handle]);

  const jumpToReader = useCallback((reader: RemoteReader) => {
    const current = handleRef.current;
    const viewport = reader.presence.viewport;
    if (!current || !viewport) return;
    current.viewer.scrollPageIntoView({
      pageNumber: viewport.pageIndex + 1,
      destArray: [viewport.pageIndex, { name: "XYZ" }, viewport.pdfPoint[0], viewport.pdfPoint[1], null],
    });
  }, []);

  const jumpToAnnotation = useCallback(
    (id: string) => {
      const entry = entriesRef.current.find((candidate) => candidate.root.id === id);
      if (entry) jumpTo(entry);
    },
    [jumpTo],
  );

  // docs/PDF.md §13, "Moving a note forward" — after a note of the worklist
  // is moved or marked, the page loads its notes again. A moved part of the
  // open link reloads the tray's store too: it holds its parts as it loaded
  // them, each with its version, and this surface draws a part by that
  // version. A part of the link this page was opened on (`?sel=`) arrived
  // as an initial prop, which only a full reload replaces.
  const onNoteChanged = useCallback(
    (ref: NoteRef) => {
      if (ref.kind === "link-part" && anchoredLink) {
        window.location.reload();
        return;
      }
      reloadEntries();
      if (ref.kind === "link-part") notifyAnchoredLinkChanged();
    },
    [reloadEntries, anchoredLink],
  );
  const onPlace = useCallback((item: WorklistItem | null) => {
    setPlacing(item);
    // Where the panel lies over the document, the selection is made under it.
    if (item && !window.matchMedia(POSITIONED_MEDIA_QUERY).matches) setPanelOpen(false);
  }, []);
  const shownForPanel = useMemo(
    () => ({ number: version.number, isEarlier: version.state === "earlier", latestNumber: versions.find((candidate) => candidate.state === "latest")?.number ?? null }),
    [version.number, version.state, versions],
  );
  const placingKey = placing ? `${placing.kind}:${placing.id}` : null;

  const panel = useMemo(
    () => (
      // Everything that can change this file's annotations renders inside
      // here — the composer, every card's Reply, every card's Delete — so one
      // provider covers all of them without a prop per path.
      <AnnotationReloadProvider reload={reloadEntries}>
        <PdfAnnotationPanel
          fileId={fileId}
          entries={liveEntries}
          ownDrafts={liveDrafts}
          elsewhere={liveElsewhere}
          onArriveElsewhere={showAnnotationsPane}
          worklist={liveWorklist}
          shown={shownForPanel}
          placing={placingKey}
          onPlace={onPlace}
          onNoteChanged={onNoteChanged}
          onLook={jumpToTarget}
          resolveTops={resolveTops}
          subscribe={subscribe}
          positioned={positioned}
          onJumpTo={jumpTo}
          pendingTarget={pending?.target ?? null}
          pendingKey={pending?.key ?? 0}
          onClearPending={() => setPending(null)}
          pageLabels={handle?.pageLabels ?? null}
        />
      </AnnotationReloadProvider>
    ),
    [
      fileId,
      liveEntries,
      liveDrafts,
      liveElsewhere,
      liveWorklist,
      shownForPanel,
      placingKey,
      onPlace,
      onNoteChanged,
      jumpToTarget,
      showAnnotationsPane,
      resolveTops,
      subscribe,
      positioned,
      jumpTo,
      pending,
      reloadEntries,
      handle,
    ],
  );

  const panes = useMemo<PdfPane[]>(
    () => [
      {
        value: CONTENTS_PANE,
        label: "Contents",
        content: (
          <PdfOutlinePanel
            state={outline}
            activeId={activeOutlineId}
            onJumpTo={jumpToOutlineNode}
            pageLabels={handle?.pageLabels ?? null}
            visible={panelOpen && activePane === CONTENTS_PANE}
          />
        ),
      },
      { value: ANNOTATIONS_PANE, label: "Annotations", content: panel },
      {
        value: METADATA_PANE,
        label: "Metadata",
        // A reader has nothing to act on there, so the dot is a manager's alone;
        // and the waiting version's own page pins nothing there to point at.
        dot: manageHref && waitingNumber !== null && version.state !== "candidate" ? `Version ${waitingNumber} is waiting` : undefined,
        content: <PdfMetadataPanel>{metadata}</PdfMetadataPanel>,
      },
      { value: COLLAB_PANE, label: "Collab", content: <PdfCollabPanel /> },
    ],
    [panel, metadata, outline, activeOutlineId, jumpToOutlineNode, panelOpen, activePane, handle, manageHref, waitingNumber, version.state],
  );

  return (
    // The DocPresenceProvider this used to render sits in PdfSurfaceClient
    // now, above this component, because `usePdfPresence` above needs the
    // socket it owns (docs/YDOC.md "One socket per page") and a hook cannot
    // read a context its own component renders. Its awareness stays null
    // here — the presence hook never publishes it — which the composer
    // already handles.
    <PdfCaptureProvider value={captureOrigin}>
      <AnnotationMoveProvider>
        <PdfViewer
          fileUrl={fileUrl}
          title={title}
          onReady={onReady}
          opensAt={opensAt}
          panes={panes}
          activePane={activePane}
          onSelectPane={setChosenPane}
          panelOpen={panelOpen}
          onTogglePanel={() => setPanelOpen((open) => !open)}
          presenceRail={
            <PdfPresenceRail
              readers={presence.readers}
              offsets={handle?.offsets ?? null}
              railHeightPx={railHeight}
              onJumpTo={jumpToReader}
            />
          }
          indicatorStrip={
            <PdfIndicatorStrip
              ticks={ticks}
              visibleRange={visibleRange}
              railHeightPx={railHeight}
              onJumpTo={jumpToAnnotation}
            />
          }
          followBar={
            <PdfFollowBar
              readers={presence.readers}
              leading={presence.leading}
              onSetLeading={presence.setLeading}
              following={presence.following}
              onFollow={presence.follow}
            />
          }
        />

        {(anchoredLink || fragment.regions.length > 0 || fragment.page !== null || !version.isLatest || placing !== null) && (
          // One overlay for every banner: a ?sel= visit and a fragment can
          // arrive together, on a version that is not the latest, and fixed
          // boxes at one spot would cover each other.
          <div className={styles.anchoredLinkOverlay}>
            <PdfVersionBanner slug={slug} version={version} versions={versions} manageHref={manageHref} className={styles.overlayBanner} />
            {placing && <PdfPlacingBanner item={placing} versionNumber={version.number} onCancel={() => setPlacing(null)} className={styles.overlayBanner} />}
            {anchoredLink && (
              <AnchoredLinkBanner
                link={anchoredLink}
                currentTarget={{ kind: "file", id: fileId }}
                shownVersionId={version.id}
                className={styles.overlayBanner}
                onJumpToPart={(part) => {
                  if (part.selector?.kind === "PDF_TEXT") jumpToTarget(part.selector.selector);
                }}
              />
            )}
            {(fragment.regions.length > 0 || fragment.page !== null) && (
              <PdfFragmentBanner
                // A new fragment is a new arrival: one dismissed before shows again.
                key={fragment.resolution}
                regions={fragment.regions}
                page={fragment.page}
                slug={slug}
                shownVersion={version.number}
                address={linkContext.address}
                versionCount={versions.length}
                pageLabels={handle?.pageLabels ?? null}
                ownPageLabels={handle?.ownPageLabels ?? null}
                pageCount={handle?.pdf.numPages ?? 0}
                className={styles.overlayBanner}
                onJumpToTarget={(target) => jumpToTarget(target)}
                onJumpToPage={jumpToPage}
              />
            )}
          </div>
        )}

        {popover && (
          <div className={styles.selectionPopover} style={{ left: popover.left, top: popover.top }}>
            {placing && (
              <button
                type="button"
                disabled={moving}
                data-testid="pdf-place-note-here"
                onClick={async () => {
                  // docs/PDF.md §13, "Moving a note forward" — a note placed
                  // by hand: the selection is sent as a capture is, and
                  // checked on the server as a move. The destination is the
                  // version this page loaded, the latest when it did.
                  const owner = selectionKey(popover.target);
                  setMoving(true);
                  const answer = await moveNoteForward({
                    kind: placing.kind,
                    id: placing.id,
                    fromVersionId: placing.versionId,
                    fingerprint: placing.fingerprint,
                    destinationVersionId: version.id,
                    target: popover.target,
                  }).catch(() => ({ ok: false as const, error: "That didn't work. Reload the page and try again." }));
                  setMoving(false);
                  if (!answer.ok) {
                    setLinkError({ owner, message: answer.error });
                    return;
                  }
                  onNoteChanged(placing);
                  setPlacing(null);
                  if (!answer.value.moved) {
                    setLinkError({ owner, message: "This note had changed since you chose it, and was not moved. Choose it again in your list." });
                    return;
                  }
                  setPopover(null);
                  window.getSelection()?.removeAllRanges();
                }}
              >
                Move the note here
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setPending((previous) => ({ target: popover.target, key: (previous?.key ?? 0) + 1 }));
                setPopover(null);
                // Both, and neither is enough alone: the composer they just
                // asked for is in the annotations pane, which is no help if the
                // panel is closed or if they are looking at Metadata.
                setPanelOpen(true);
                setChosenPane(ANNOTATIONS_PANE);
                // Clearing the selection stops the highlight-under-highlight
                // confusion once the composer opens with the same passage
                // quoted in it.
                window.getSelection()?.removeAllRanges();
              }}
            >
              Annotate
            </button>
            <button
              type="button"
              onClick={async () => {
                // docs/ANCHORED_LINKS.md — the part posts now, verified
                // server-side against this file's page text; the tray
                // re-fetches on the notify. A capture failure keeps the
                // popover open with the message beside the buttons.
                const result = await addAnchoredLinkPart("file", fileId, {
                  kind: "pdf-text",
                  target: popover.target,
                  origin: captureOrigin,
                });
                if (result.error) {
                  setLinkError({ owner: selectionKey(popover.target), message: result.error });
                  return;
                }
                setPopover(null);
                window.getSelection()?.removeAllRanges();
                notifyAnchoredLinkChanged();
              }}
            >
              Add to link
            </button>
            {linkError?.owner === selectionKey(popover.target) && (
              <span style={{ color: "var(--error)", fontSize: "0.75rem", alignSelf: "center" }}>
                {linkError.message}
              </span>
            )}
            {waitingLine && (
              <p className={styles.popoverNote} data-testid="pdf-popover-waiting">
                {waitingLine}
              </p>
            )}
          </div>
        )}
      </AnnotationMoveProvider>
    </PdfCaptureProvider>
  );
}

/**
 * Which page, and how far down it, sits at a given viewport y — the input to
 * the visible-range calculation.
 *
 * Walks the *rendered* pages rather than computing from scroll offset, because
 * only rendered pages have a box to measure and pdfjs virtualises. At the top
 * and bottom edges of a long document the answer can be null (the edge falls in
 * a gap, or on a page not yet built), which the caller treats as "no thumb"
 * rather than guessing.
 */
function fractionAtViewportY(
  handle: PdfViewerHandle,
  clientY: number,
): { pageIndex: number; yFromTop: number } | null {
  const pages = handle.container.querySelectorAll<HTMLElement>(".page");
  for (const page of pages) {
    const rect = page.getBoundingClientRect();
    if (clientY < rect.top || clientY > rect.bottom) continue;
    const pageNumber = Number(page.dataset.pageNumber);
    if (!Number.isInteger(pageNumber)) continue;
    const pageIndex = pageNumber - 1;
    const height = pageHeightAt(handle.offsets, pageIndex);
    // Scaled back to the unrotated, scale-1 space every fraction is measured
    // in — a fraction that depended on the reader's zoom would mean something
    // different to each of them, which is the whole thing this avoids.
    const fractionDownPage = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
    return { pageIndex, yFromTop: fractionDownPage * height };
  }
  return null;
}
