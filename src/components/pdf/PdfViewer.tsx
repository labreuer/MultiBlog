"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { PDFJS_VERSION, documentOptions, ensurePdfWorker, pdfjs, pdfjsViewer } from "@/lib/pdfjs-client";
import { buildPageOffsets, type PageOffsets } from "@/lib/pdf-geometry";
import { pageTotalLabel, sheetsNamed, usablePageLabels } from "@/lib/pdf-page-labels";
import { pageFromHash, type PageName } from "@/lib/pdf-open-params";
import { createViewerEventBus } from "./pdf-event-bus";
import { createPdfHistory, type PdfHistory } from "./pdf-history";
import { usePdfZoomGestures } from "./use-pdf-zoom-gestures";
import { usePdfRefit } from "./use-pdf-refit";
import "pdfjs-dist/web/pdf_viewer.css";
import styles from "./PdfViewer.module.css";

// PLAN.md §19 Phase 2 — the viewer shell.
//
// Everything pdfjs owns here is imperative and lives outside React state on
// purpose. `PDFViewer` builds, renders and *evicts* page DOM itself
// (docs/PDF.md §6: it virtualises, so a page outside its buffer has no DOM at
// all), so React must never try to own children of the viewer element. What
// React owns is the chrome around it and the small amount of state the chrome
// displays.
//
// This component is loaded through `next/dynamic` with `ssr: false` by
// src/app/pdf/[slug]/PdfViewerClient.tsx — pdfjs touches `DOMMatrix` and
// `Path2D` at module scope, neither of which exists in Node.

export type PdfViewerHandle = {
  viewer: InstanceType<typeof pdfjsViewer.PDFViewer>;
  eventBus: InstanceType<typeof pdfjsViewer.EventBus>;
  /**
   * pdfjs's own destination resolver, exposed because an outline entry's `dest`
   * is not something to re-implement: it may be a *name* to look up, an
   * explicit array whose first element is a page ref rather than a number, and
   * any of `XYZ`/`Fit`/`FitH`/`FitR`/… — `goToDestination` handles all of it and
   * keeps the reader's own zoom for an `XYZ` whose zoom slot is null.
   *
   * Everything anchored still goes through `jumpDestinationY` instead: an
   * annotation's quads are ours, not a destination the document declared.
   *
   * Its `goToDestination` and `goToPage` leave a browser history entry
   * (docs/PDF.md §10d); a scroll straight through `viewer` leaves none.
   */
  linkService: InstanceType<typeof pdfjsViewer.PDFLinkService>;
  /** The link service's history, for a fragment jump to ask whether a `hashchange` is a Back it has restored. */
  history: PdfHistory;
  /**
   * Whether the viewer opened where the history entry it is on last had the
   * view: a Back or a Forward onto this page from another, or a reload
   * (docs/PDF.md §10d). The jumps an arrival makes stand down for it, as the
   * viewer's own opening at a `#sheet=` has.
   */
  reopened: boolean;
  pdf: pdfjs.PDFDocumentProxy;
  offsets: PageOffsets;
  container: HTMLDivElement;
  /**
   * What this document calls its own pages, or null where that is just 1…N
   * (`usablePageLabels` decides). Every surface that *displays* a page number
   * reads it through `pageLabelFor`; nothing computed from a page ever does.
   */
  pageLabels: string[] | null;
  /**
   * The labels the document itself gives, one per sheet, or null where it
   * gives none: what a `p=` is matched against (`sheetsNamed`), never
   * `pageLabels`, whose empty labels are filled with their sheet's number
   * (docs/PDF_FRAGMENT_LINKS.md §2). NULs are dropped, as the copy stored on
   * `file` drops them, so the viewer and the check name the same sheets.
   */
  ownPageLabels: string[] | null;
};

/**
 * The 1-based sheet a fragment's page opens at: a sheet, clamped to the
 * document, or the first sheet carrying a label; null for a label no sheet
 * carries, which leaves the viewer where it is.
 */
function openingSheet(page: PageName, ownLabels: readonly string[] | null, pageCount: number): number | null {
  if ("sheet" in page) return Math.min(page.sheet, pageCount);
  const sheets = sheetsNamed(page, ownLabels, pageCount);
  return sheets.length > 0 ? sheets[0] + 1 : null;
}

/**
 * The 1-based sheet to open at for a fragment's page, as the surface reads it
 * (`opensAt`): the sheet it names here, the sheet the page maps carried it
 * to, or none.
 */
function sheetToOpen(
  page: PageName,
  opensAt: ((page: PageName) => "as-written" | number | null) | undefined,
  ownLabels: readonly string[] | null,
  pageCount: number,
): number | null {
  const opening = opensAt ? opensAt(page) : "as-written";
  if (opening === null) return null;
  return opening === "as-written" ? openingSheet(page, ownLabels, pageCount) : Math.min(opening, pageCount);
}

/** One tab in the side panel, and the pane it selects. */
export type PdfPane = {
  /** Stable id; also part of the tab's and the pane's DOM ids, which
      `aria-controls`/`aria-labelledby` pair up. */
  value: string;
  /** The tab's text, and the pane's accessible name. */
  label: string;
  /**
   * What a dot beside the tab's text stands for, as its tooltip and its
   * accessible name; no dot where absent. The Metadata tab's, while a version
   * waits, for a manager (docs/PDF.md §14, "What the viewer keeps").
   */
  dot?: string;
  content: ReactNode;
};

/**
 * The "show the side panel" glyph: a pane outline with the right section
 * divided off, filled while the panel is open.
 *
 * **The fill tracks state rather than naming the target.** A fixed glyph would
 * make the button say "side panel" and leave `aria-pressed` as the only thing
 * saying whether there is one, which is invisible to everyone not using a
 * screen reader. Drawn rather than lettered because the toolbar's other glyphs
 * are all directional or rotational and there is no character for this.
 *
 * `currentColor` throughout, so it inherits `.toolbar button`'s color and needs
 * no token of its own (STYLE.md: no color literals in src/).
 */
function SidePanelIcon({ open }: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <line x1="10" y1="2.5" x2="10" y2="13.5" stroke="currentColor" strokeWidth="1.2" />
      {/* Inset by half the stroke width so the fill sits inside the outline
          rather than straddling it, and re-rounded on the right to follow the
          rect's own `rx`. */}
      {open && <path d="M10 3.1 H12.5 A1.4 1.4 0 0 1 13.9 4.5 V11.5 A1.4 1.4 0 0 1 12.5 12.9 H10 Z" fill="currentColor" />}
    </svg>
  );
}

type Props = {
  /** The download route's URL, hash included so it is immutable and cacheable. */
  fileUrl: string;
  title: string;
  /**
   * Called once the document is open and the first page has been laid out.
   * Everything anchoring- and presence-related hangs off this rather than off
   * props, because those features drive pdfjs imperatively too.
   */
  onReady?: (handle: PdfViewerHandle) => void;
  /**
   * The side panel's tabs, in order. Absent until Phase 3.
   *
   * **Every pane stays mounted; only the selected one is displayed.** The same
   * fact PdfAnnotationPanel's header records about individual cards holds for
   * the panel as a whole: a hidden card can be holding an open reply composer,
   * which is a live Hocuspocus connection and a DRAFT row, so changing tabs —
   * or closing the panel — must hide the annotations rather than unmount them.
   */
  panes?: PdfPane[];
  /** The selected tab's `value`. */
  activePane?: string;
  onSelectPane?: (value: string) => void;
  /** Whether the panel is showing at all — what the toolbar's icon toggles. */
  panelOpen?: boolean;
  onTogglePanel?: () => void;
  /** Rendered in the left presence rail slot. Absent until Phase 4. */
  presenceRail?: ReactNode;
  /** Rendered in the right indicator strip slot. Absent until Phase 4. */
  indicatorStrip?: ReactNode;
  /** The presence/follow control, rendered in the toolbar. Absent until Phase 4. */
  followBar?: ReactNode;
  /**
   * The sheet the viewer opens at for a fragment's page (docs/PDF.md §13,
   * "Links into the file"): the surface answers by the version the page
   * names, since a `#sheet=50&v=1` read on version 2 names a sheet of other
   * bytes. `"as-written"` is the sheet the page names here; a number is the
   * 1-based sheet the page maps carried it to; null opens at none. Absent,
   * every page opens as written, as on a file with one version.
   */
  opensAt?: (page: PageName) => "as-written" | number | null;
};

const ZOOM_PRESETS = ["page-fit", "page-width", "0.5", "0.75", "1", "1.25", "1.5", "2", "3"] as const;

export default function PdfViewer({
  fileUrl,
  title,
  onReady,
  panes = [],
  activePane,
  onSelectPane,
  panelOpen = true,
  onTogglePanel,
  presenceRail,
  indicatorStrip,
  followBar,
  opensAt,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerElementRef = useRef<HTMLDivElement>(null);
  /**
   * True while the reader is typing in the page box.
   *
   * The box is both an input and a readout, and the readout wins on every
   * `updateviewarea` — which fires continuously while a scroll settles. So
   * digits typed into it during those few hundred milliseconds were being
   * overwritten before the reader could press Enter, and the jump then went
   * back to where they already were. Invisible in ordinary use and maddening
   * when it happens; it surfaced as an e2e failure that only appeared under a
   * full-suite run, twice.
   *
   * A ref rather than state: it is read inside a rAF callback that must not
   * re-subscribe, and nothing renders differently because of it.
   */
  const editingPageRef = useRef(false);
  const handleRef = useRef<PdfViewerHandle | null>(null);
  const onReadyRef = useRef(onReady);
  const opensAtRef = useRef(opensAt);
  useEffect(() => {
    onReadyRef.current = onReady;
    opensAtRef.current = opensAt;
  });

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [pageDraft, setPageDraft] = useState("1");
  /**
   * What the document calls its pages, once it is open — null for the usual
   * 1…N. Held in state as well as on the handle because the toolbar is React
   * and has to re-render when it arrives.
   */
  const [pageLabels, setPageLabels] = useState<string[] | null>(null);
  const [zoom, setZoom] = useState<string>("page-width");

  useEffect(() => {
    const container = containerRef.current;
    const viewerElement = viewerElementRef.current;
    if (!container || !viewerElement) return;

    ensurePdfWorker();

    let cancelled = false;
    // pdfjs's own bus, but for the focus a jump leaves pending (pdf-event-bus.ts).
    const eventBus = createViewerEventBus(container);
    const linkService = new pdfjsViewer.PDFLinkService({ eventBus });
    const viewer = new pdfjsViewer.PDFViewer({ container, viewer: viewerElement, eventBus, linkService });
    linkService.setViewer(viewer);
    // docs/PDF.md §10d. Ours rather than pdfjs's `PDFHistory`; pdf-history.ts
    // says why. Before the document, since it measures the view from the
    // first `updateviewarea`; it writes nothing until `open()`, below.
    const history = createPdfHistory({ viewer, eventBus, fileUrl });
    linkService.setHistory(history);

    // Coalesced to one rAF tick before anything reads it: docs/PDF.md §8 notes
    // Mozilla's own tracker recording over a thousand `updateviewarea` fires
    // while scrolling a short document. Presence throttles again on top of
    // this (Phase 4); the page-number readout only needs the latest value.
    let frame = 0;
    const onViewArea = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (cancelled) return;
        setPageNumber(viewer.currentPageNumber);
        // The *label* in the box — "iv", not "4" — since that is what is
        // printed on the page the reader is looking at. `currentPageLabel` is
        // null whenever no labels were set, which is the ordinary case.
        //
        // Never over what the reader is currently typing (see editingPageRef).
        if (!editingPageRef.current) {
          setPageDraft(viewer.currentPageLabel ?? String(viewer.currentPageNumber));
        }
      });
    };
    eventBus.on("updateviewarea", onViewArea);
    eventBus.on("pagechanging", onViewArea);

    // The zoom control is a readout as well as a control, and a pinch changes
    // the scale without going through it. `presetValue` is set only when the
    // scale came from a named mode, so a gesture lands the numeric scale here
    // and the dropdown stops claiming "Fit width" for a document that is no
    // longer fitted to anything.
    const onScaleChanging = ({ scale, presetValue }: { scale: number; presetValue?: string }) => {
      if (cancelled) return;
      setZoom(presetValue ?? String(scale));
    };
    eventBus.on("scalechanging", onScaleChanging);

    // **Registered before `setDocument`, not after the awaits below.**
    // `pagesinit` fires almost immediately once the document is handed over,
    // and the page-dimension fetch afterwards is a few worker round trips — so
    // attaching this listener inside that `.then()` reliably misses the event.
    // The viewer then renders perfectly while never reporting ready, which
    // silently disables everything downstream of `onReady` (selection capture,
    // the annotation layer) with no error anywhere.
    //
    // Readiness needs *both* signals, so each records itself and the last one
    // to arrive completes: `pagesinit` for the layout, the dimension table for
    // the geometry every rail is computed against.
    let pagesReady = false;
    let pending: Omit<PdfViewerHandle, "reopened"> | null = null;

    const completeReady = () => {
      if (!pagesReady || !pending || cancelled) return;
      // The labels go to pdfjs as well as onto the handle, so its own page divs
      // carry `data-page-label` (it uses that for a page's accessible name and
      // when printing) and `currentPageLabel`/`pageLabelToPageNumber` agree
      // with what the toolbar shows. Handing over the *filled-in* array rather
      // than the raw one is what keeps those three in step.
      //
      // **Here rather than beside the fetch**, for the same reason the scale is:
      // it walks `_pages`, which doesn't exist until `pagesinit`. Called
      // earlier it would store the labels and silently label no page.
      viewer.setPageLabels(pending.pageLabels);
      // Settable only once the first page has been laid out; assigning earlier
      // is silently dropped and the viewer opens at some default.
      viewer.currentScaleValue = "page-width";
      // An entry that holds a view opens there (docs/PDF.md §10d): the reader
      // has come back to this page, or reloaded it, and where they left it
      // comes before the sheet its address names. After the scale, for the
      // reason below.
      const reopened = history.open();
      // `#sheet=<n>` or `#p=<label>` (pdf-open-params.ts) — a search hit on a
      // page opens the document there (docs/FULLTEXT.md §7). After the scale,
      // since a page jump is a scroll position and the scale change would
      // move it, and after the labels have been read, since a `p=` needs them.
      // Only a page the surface reads on this version (`opensAt`): the sheet
      // another version's link names is a sheet of other bytes.
      const namedPage = reopened ? null : pageFromHash(window.location.hash);
      const askedSheet = namedPage && sheetToOpen(namedPage, opensAtRef.current, pending.ownPageLabels, pending.pdf.numPages);
      if (askedSheet) viewer.currentPageNumber = askedSheet;
      const handle: PdfViewerHandle = { ...pending, reopened };
      handleRef.current = handle;
      setPageLabels(handle.pageLabels);
      setStatus("ready");
      onReadyRef.current?.(handle);
    };

    const onPagesInit = () => {
      pagesReady = true;
      completeReady();
    };
    eventBus.on("pagesinit", onPagesInit);

    // The same parameter arriving after load: following a second page link
    // into a document already open changes only the fragment. Not on a Back
    // or a Forward to an entry that holds a view, which the history has
    // already put back where the reader left it (docs/PDF.md §10d). It hears
    // of the step first: its listeners are added before this one.
    const onHashChange = () => {
      if (history.restored()) return;
      const named = pageFromHash(window.location.hash);
      const handle = handleRef.current;
      const sheet = named && handle && sheetToOpen(named, opensAtRef.current, handle.ownPageLabels, handle.pdf.numPages);
      if (handle && sheet) handle.viewer.currentPageNumber = sheet;
    };
    window.addEventListener("hashchange", onHashChange);

    const task = pdfjs.getDocument(documentOptions(fileUrl));

    task.promise
      .then(async (pdf) => {
        if (cancelled) {
          // The *task*, not the proxy: PDFDocumentProxy has no destroy() in
          // pdfjs 6 (it has cleanup(), which only drops cached fonts and leaves
          // the worker alive). Same trap as src/lib/pdf-extract.ts's teardown.
          await task.destroy().catch(() => {});
          return;
        }
        viewer.setDocument(pdf);
        linkService.setDocument(pdf, null);
        setPageCount(pdf.numPages);

        // The cumulative offset table, built once from the *public* per-page
        // viewport API rather than from PDFViewer's own page list — see
        // buildPageOffsets' note on why the internal one is the wrong source.
        // Fetched in parallel: getPage is a worker round trip apiece, and a
        // 300-page document would otherwise spend a visible moment here.
        const [heights, rawLabels] = await Promise.all([
          Promise.all(
            Array.from({ length: pdf.numPages }, async (_, i) => {
              const page = await pdf.getPage(i + 1);
              const height = page.getViewport({ scale: 1 }).height;
              page.cleanup();
              return height;
            }),
          ),
          // A page's label is what is printed on it — "iv" for the fourth
          // sheet of front matter. Never fatal: a document without them (most)
          // resolves null, and a malformed tree throws inside the worker and is
          // reported as none rather than taking the document down with it.
          pdf.getPageLabels().catch(() => null),
        ]);
        if (cancelled) return;

        const pageLabels = usablePageLabels(rawLabels, pdf.numPages);
        pending = {
          viewer,
          eventBus,
          linkService,
          history,
          pdf,
          offsets: buildPageOffsets(heights),
          container,
          pageLabels,
          ownPageLabels: Array.isArray(rawLabels) ? rawLabels.map((label) => String(label).replace(/\0/g, "")) : null,
        };
        completeReady();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error("[PdfViewer] couldn't open the document:", err);
        setErrorMessage(err instanceof Error ? err.message : "This PDF couldn't be opened.");
        setStatus("error");
      });

    return () => {
      cancelled = true;
      if (frame) cancelAnimationFrame(frame);
      eventBus.off("updateviewarea", onViewArea);
      eventBus.off("pagechanging", onViewArea);
      eventBus.off("scalechanging", onScaleChanging);
      eventBus.off("pagesinit", onPagesInit);
      window.removeEventListener("hashchange", onHashChange);
      history.destroy();
      linkService.setHistory(null);
      handleRef.current = null;
      // Order matters: drop the viewer's reference to the document before
      // destroying the loading task, or pdfjs renders into a document it no
      // longer has.
      //
      // `null` is the implementation's own reset path — PDFViewer.setDocument
      // begins `if (this._pdfDocument) this.#reset(); if (!pdfDocument) return;`
      // — but its generated .d.ts declares the parameter non-nullable. The cast
      // asserts what the code does rather than what the JSDoc says; passing
      // anything else (or skipping the call) leaks the page views.
      viewer.setDocument(null as unknown as pdfjs.PDFDocumentProxy);
      linkService.setDocument(null);
      task.destroy().catch(() => {});
    };
  }, [fileUrl]);

  // PLAN.md §19d — pinch and ctrl-wheel zoom the document rather than the page.
  // Bound to the scroll container for the life of the document, which is why it
  // takes the ref: nothing it does depends on this component re-rendering.
  usePdfZoomGestures(handleRef, status === "ready");
  // PLAN.md §19e — and keeping that zoom right when the container changes
  // shape: a rotation, a window drag, the side panel opening.
  usePdfRefit(handleRef, status === "ready");

  /**
   * ‹ and ›: a step, like a scroll, so straight to the viewer and **no history
   * entry** — one per click would bury every other entry under them, which is
   * why pdfjs's own viewer and the browsers' leave them out too
   * (docs/PDF.md §10d).
   */
  const stepPage = useCallback((next: number) => {
    const handle = handleRef.current;
    if (!handle) return;
    handle.viewer.currentPageNumber = Math.max(1, Math.min(handle.pdf.numPages, next));
  }, []);

  /**
   * What the page box does when it is submitted.
   *
   * **A label first, a page number second.** In a document with front matter
   * the two overlap — "1" is both the first sheet and, more usefully, the first
   * page of the body — and the reader typing into a box that is *showing* them
   * a label means the label. Falling through to the number keeps the box usable
   * on the vast majority of documents, which have no labels at all, and for
   * anyone who knows which sheet they want.
   *
   * A label that names no page and text that isn't a number both leave the
   * viewer where it is; the box is then put back to the current page by the
   * next `updateviewarea`, which is the same thing that would happen anyway.
   *
   * **Through the link service**, whose `goToPage` leaves a history entry
   * (docs/PDF.md §10d) — except for the page the reader is already on, since
   * the box submits on every blur.
   */
  const submitPage = useCallback(
    (draft: string) => {
      const handle = handleRef.current;
      if (!handle) return;
      const byLabel = handle.viewer.pageLabelToPageNumber(draft.trim());
      const typed = Number(draft);
      const sheet = byLabel ?? (Number.isFinite(typed) && typed > 0 ? Math.max(1, Math.min(handle.pdf.numPages, Math.floor(typed))) : pageNumber);
      handle.linkService.goToPage(sheet);
    },
    [pageNumber],
  );

  const applyZoom = useCallback((value: string) => {
    const handle = handleRef.current;
    setZoom(value);
    if (!handle) return;
    // `currentScaleValue` takes both the named modes and a numeric string, so
    // one setter covers the whole dropdown.
    handle.viewer.currentScaleValue = value;
  }, []);

  // Arrow-key movement across the tab strip, which a row of <button>s does not
  // get for free. **Focus follows selection** (the "automatic activation"
  // tablist pattern) rather than waiting for Enter: every pane is already
  // mounted, so selecting one loads nothing and there is nothing to protect a
  // reader from doing by accident.
  const tabsRef = useRef<HTMLDivElement>(null);
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = panes.findIndex((pane) => pane.value === activePane);
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % panes.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + panes.length) % panes.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = panes.length - 1;
    else return;
    event.preventDefault();
    onSelectPane?.(panes[next].value);
    tabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  const rotate = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) return;
    // Normalised to 0..270: pdfjs accepts any multiple of 90 but reports what
    // it was given, and an ever-growing number would eventually read oddly in
    // anything that logs it.
    handle.viewer.pagesRotation = (handle.viewer.pagesRotation + 90) % 360;
  }, []);

  return (
    <div className={styles.shell} data-pdf-viewer data-pdfjs-version={PDFJS_VERSION}>
      <div className={styles.toolbar}>
        <span className={styles.title}>{title}</span>

        {/* The page controls read as one instrument — step back, where you are,
            how many there are, step forward — so they are grouped and share a
            tighter gap than the toolbar's own. Without the wrapper the only
            lever is the toolbar's single `gap`, which also sets the distance
            between the *clusters*, and closing one up closes up the other. */}
        <div className={styles.pageGroup}>
          <button type="button" onClick={() => stepPage(pageNumber - 1)} disabled={pageNumber <= 1} aria-label="Previous page">
            ‹
          </button>
          <label>
            {/* Visible text, and always was: this carried a `sr-only` class
                that is defined in no stylesheet in the project, so it has been
                rendering as an ordinary word since the day it was written. Kept
                visible on purpose now — the box beside it holds a page *label*
                as often as a number ("iv"), which needs saying — and named for
                what it is. */}
            <span className={styles.controlLabel}>Page</span>
            <input
              className={styles.pageInput}
              value={pageDraft}
              aria-label="Page number"
              onChange={(event) => {
                editingPageRef.current = true;
                setPageDraft(event.target.value);
              }}
              // Focusing selects what's there, so typing a page number replaces
              // it rather than appending to it — the box is three characters
              // wide and a reader who has to clear it first will get "412" out
              // of an intended "12" often enough to notice.
              //
              // Focus also counts as editing, which is what makes that
              // selection survive: the readout would otherwise rewrite the
              // value out from under it on the next scroll frame, dropping the
              // selection with it. The cost is that the box stops following the
              // document while it has focus, which is the right trade — it is
              // the reader's box at that point.
              onFocus={(event) => {
                editingPageRef.current = true;
                event.currentTarget.select();
              }}
              // Cleared *before* submitting, both here and on Enter, so the move
              // that follows resyncs the box to the page it landed on — a reader
              // who typed a sheet number into a labelled document sees the label
              // it corresponds to, rather than their own input left standing.
              onBlur={() => {
                editingPageRef.current = false;
                submitPage(pageDraft);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  editingPageRef.current = false;
                  submitPage(pageDraft);
                }
              }}
              // Where the box shows a label, the sheet number is the thing the
              // reader can no longer see — and it is what a scrollbar position,
              // a "page 4 of 350" habit and every other viewer are counting in.
              title={pageLabels ? `Sheet ${pageNumber} of ${pageCount}` : undefined}
            />
          </label>
          {/* The box's counterpart, so it counts in the same units the box
              shows — the document's last numbered page, not its sheet count,
              wherever the two differ (`pageTotalLabel` has the tail rule). The
              sheet count keeps a home in the title for the same reason it does
              on the box: it is what the scrollbar is counting in. */}
          <span className={styles.pageCount} title={pageLabels ? `${pageCount} sheets` : undefined}>
            of {pageCount ? pageTotalLabel(pageLabels, pageCount) : "…"}
          </span>

          <button type="button" onClick={() => stepPage(pageNumber + 1)} disabled={pageCount > 0 && pageNumber >= pageCount} aria-label="Next page">
            ›
          </button>
        </div>

        <label>
          <span className={styles.controlLabel}>Zoom</span>
          <select value={zoom} aria-label="Zoom" onChange={(event) => applyZoom(event.target.value)}>
            {/* A pinch lands on any scale it likes, and a <select> whose value
                matches no option renders blank — so the current scale gets an
                option of its own whenever it isn't one of the presets. Listed
                first so it reads as the current state rather than as a tenth
                zoom level someone chose to offer. */}
            {!(ZOOM_PRESETS as readonly string[]).includes(zoom) && (
              <option value={zoom}>{`${Math.round(Number(zoom) * 100)}%`}</option>
            )}
            {ZOOM_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {preset === "page-fit" ? "Fit page" : preset === "page-width" ? "Fit width" : `${Number(preset) * 100}%`}
              </option>
            ))}
          </select>
        </label>

        {/* The glyph says "rotate" and nothing about *what*, which matters here
            because pdfjs's `pagesRotation` turns the whole document rather than
            the page on screen — the reader is owed that before they press it,
            not after. The accessible name says the same words as the tooltip:
            a title that a screen reader never reads is half a fix. */}
        <button
          type="button"
          onClick={rotate}
          aria-label="Rotate all pages 90° clockwise"
          title="Rotate all pages 90° clockwise"
        >
          ⟳
        </button>

        {followBar}

        {/* The toolbar answers only "is there a panel"; *which* pane is the
            panel's own business and lives on the tabs inside it. Splitting it
            that way keeps this row a row of document controls — page, zoom,
            rotate — rather than a place that also names the panel's contents,
            and it means adding a fourth pane later touches nothing here. */}
        {panes.length > 0 && onTogglePanel && (
          <button
            type="button"
            className={styles.panelToggle}
            onClick={onTogglePanel}
            aria-pressed={panelOpen}
            aria-label={panelOpen ? "Hide the side panel" : "Show the side panel"}
            title={panelOpen ? "Hide the side panel" : "Show the side panel"}
          >
            <SidePanelIcon open={panelOpen} />
          </button>
        )}
      </div>

      <div className={styles.body}>
        {presenceRail}

        <div className={styles.viewerWrap}>
          {/* pdfjs requires exactly this nesting: an absolutely positioned,
              scrollable container holding one `.pdfViewer` element it owns
              outright. Nothing React renders may go inside that element. */}
          <div ref={containerRef} className={styles.viewerContainer} data-pdf-container>
            <div ref={viewerElementRef} className="pdfViewer" />
          </div>
          {status === "loading" && <p className={styles.status}>Loading…</p>}
          {status === "error" && <p className={styles.error}>{errorMessage}</p>}
        </div>

        {indicatorStrip}

        {panes.length > 0 && (
          <div className={`${styles.panelColumn} ${panelOpen ? styles.panelColumnOpen : ""}`}>
            {/* The strip is a sibling *above* the panes, never a child of one —
                `.panel` is the scroller and the box use-pdf-margin-notes.ts
                measures a card's `targetTop` against, so anything inserted
                between the two shifts every card by its own height. The
                stylesheet carries the long version. */}
            <div ref={tabsRef} className={styles.tabs} role="tablist" aria-label="Side panel" onKeyDown={moveTab}>
              {panes.map((pane) => (
                <button
                  key={pane.value}
                  id={`pdf-tab-${pane.value}`}
                  type="button"
                  role="tab"
                  aria-selected={pane.value === activePane}
                  aria-controls={`pdf-pane-${pane.value}`}
                  // Roving tabindex: a tablist is one tab stop, and the arrow
                  // keys move within it (see moveTab).
                  tabIndex={pane.value === activePane ? 0 : -1}
                  className={`${styles.tab} ${pane.value === activePane ? styles.tabActive : ""}`}
                  onClick={() => onSelectPane?.(pane.value)}
                >
                  {pane.label}
                  {pane.dot && <span className={styles.tabDot} role="img" aria-label={pane.dot} title={pane.dot} data-testid={`pdf-tab-dot-${pane.value}`} />}
                </button>
              ))}
            </div>

            {/* Each pane its own `.panel`, all of them mounted, only the
                selected one displayed — the `panes` prop above says why the
                mounting is load-bearing. */}
            {panes.map((pane) => (
              <div
                key={pane.value}
                id={`pdf-pane-${pane.value}`}
                role="tabpanel"
                aria-labelledby={`pdf-tab-${pane.value}`}
                className={`${styles.panel} ${pane.value === activePane ? styles.panelOpen : ""}`}
              >
                {pane.content}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
