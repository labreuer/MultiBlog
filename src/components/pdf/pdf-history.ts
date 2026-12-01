import type { pdfjsViewer } from "@/lib/pdfjs-client";

// docs/PDF.md §10d — the browser history the viewer keeps: a link the document
// draws, an entry of its outline and the page box each leave an entry behind,
// so Back returns to where the reader was.
//
// **Handed to `PDFLinkService.setHistory` in place of pdfjs's `PDFHistory`**,
// with the five methods the link service calls (pdfjs 6.2.108:
// `goToDestination` and `goToPage` call `pushCurrentPosition` and then `push`
// or `pushPage` before they scroll; a document's GoBack/GoForward actions call
// `back`/`forward`). Nothing else in pdfjs reads it. `PDFHistory` itself
// doesn't fit this page, and §10d has the four reasons; the one that decides
// it is that it restores an entry by `setHash`, which reads only pdfjs's own
// fragment grammar, so Back to an entry reached by `#sheet=` does nothing.
//
// **An entry carries state and never a URL.** `pushState(state, "")` keeps the
// address as it is, so going back and forth between our entries fires no
// `hashchange` (half a dozen listeners on this page read the fragment, one of
// which can send the reader to another version), puts no fragment into Next's
// router (§0's last mistake) and raises no question of which version a `v=`
// should name. Next's patched `pushState` copies its own fields onto the
// state we hand it, so its router still owns the entry.
//
// **An entry the browser made is given Next's fields before anything else.**
// A fragment followed in the page (a note's permalink, a passage link in the
// banner or in a note's body) and a fragment typed into the address bar each
// make an entry whose state is null, which Next never hears of. Next reloads
// the whole page on a `popstate` to an entry whose state is an object without
// its `__NA` (16.2.11, app-router.js's `onPopState`), and its patched
// `pushState` copies its fields from the current entry, where a null one has
// none. So a view written to such an entry as it stands, or an entry pushed
// from it, would cost the reader the page when they come back to it. On
// arriving at one, this history writes it the fields the entry before it
// held (`adopt`): a fragment navigation stays on the route, which is what
// Next's own restore assumes of an entry without them (restore-reducer.js).
// Where it has seen no such fields it writes nothing, and from that entry
// the viewer moves as it would with no history.
//
// **No view is written before `open()`.** The view pdfjs reports while a
// document loads is the top of its first sheet. Written, it would replace the
// position a Back onto this page, or a reload of it, is about to be opened at.

/** The field of `history.state` an entry's view is kept under. */
const FIELD = "pdfView";

/**
 * How long the view stays still before the entry it is on is told where it
 * now is. A debounce, not a throttle: Safari refuses a page more than about a
 * hundred history calls in thirty seconds (`src/lib/scrub-url.ts`), and a
 * throttle while following another reader would spend them.
 */
const SETTLE_MS = 1000;

/** What an entry keeps of the view. JSON-safe, as `history.state` must be structured-cloneable. */
type PdfView = {
  /** Which viewer the entry is for: the bytes' URL and the page's address (`keyFor`). */
  key: string;
  /** The entry's place among this viewer's entries, from 0 on the one it opened on. */
  index: number;
  /** The 1-based sheet. Absent on an entry the browser made, until the entry is first told where the view is. */
  page?: number;
  /** The view's top-left in PDF user space, as pdfjs measures it for `updateviewarea`, once measured. */
  left?: number;
  top?: number;
  /** The destination a jump to this entry went to, for an entry Back reaches before its view is measured. */
  dest?: unknown[] | null;
  /** Where that jump left the view, measured as it landed: the same jump again from there adds no entry. */
  landed?: ViewLocation;
};

/** What `updateviewarea` reports, as far as this reads it: the top-left of the view, in the first visible page's space. */
type ViewLocation = { pageNumber: number; left: number; top: number };

const sameLocation = (a: ViewLocation, b: ViewLocation) => a.pageNumber === b.pageNumber && a.left === b.left && a.top === b.top;

/** Whether an entry holds a view to put back, where one the browser made holds only its index at first. */
const placed = (view: PdfView | null): view is PdfView & { page: number } => view?.page !== undefined;

export type PdfHistory = {
  pushCurrentPosition(): void;
  push(args: { namedDest: string | null; explicitDest: unknown[]; pageNumber: number }): void;
  pushPage(pageNumber: number): void;
  back(): void;
  forward(): void;
  /**
   * Called once, when the viewer's pages are laid out and before it opens at
   * the sheet its address names. Puts the view where the entry the page is on
   * last had it, and answers whether it did: true on a Back or a Forward onto
   * this page from another, and on a reload, whose entry still holds its
   * view; false on a fresh arrival, whose entry holds none, and which then
   * opens as its address says. No view is written to history before this.
   */
  open(): boolean;
  /**
   * Writes the entry's view back where Next has rewritten the entry without
   * it, as a `router.refresh()` does. For whoever can tell that a refresh has
   * landed; a no-op on an entry that still holds its view.
   */
  keep(): void;
  /**
   * Whether the last arrival on an entry was one this history answered by
   * putting a view back: `open()` on an entry that held one, or a Back or a
   * Forward since. A fragment followed in the page is an arrival too, and
   * answers false; an entry this history pushes is not one, and leaves the
   * answer as it was. So the answer is the last arrival's, never the
   * mount's. The jumps an arrival or a `hashchange` makes ask, and stand
   * down where it is true. Known as the arrival happens, so a jump that
   * waits on something (a passage's text) gets the answer of the arrival it
   * is for, whatever the entry has been told since.
   */
  restored(): boolean;
  destroy(): void;
};

/** The address an entry belongs to: the path and query, without the fragment, which our entries share. */
function here(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Whether an entry's state is one a view may be written to, or pushed from:
 * Next's own, by the field its reload test reads (the header). A state
 * without it is not written to, so nothing here can make the entry Next
 * reloads on.
 */
function isNexts(state: unknown): state is Record<string, unknown> {
  return isObject(state) && Boolean(state.__NA);
}

/**
 * One history call, which a browser may refuse: Safari throws past its limit
 * (`SETTLE_MS`). pdfjs calls this history before it scrolls, so a throw here
 * would cost the reader the jump. Refused, the call costs the entry alone,
 * and the caller goes on as if there were no history. Answers whether the
 * entry was written.
 */
function write(how: "pushState" | "replaceState", state: Record<string, unknown>): boolean {
  try {
    window.history[how](state, "");
    return true;
  } catch {
    return false;
  }
}

export function createPdfHistory({
  viewer,
  eventBus,
  fileUrl,
}: {
  viewer: InstanceType<typeof pdfjsViewer.PDFViewer>;
  eventBus: InstanceType<typeof pdfjsViewer.EventBus>;
  /** The bytes' URL, which names the version: an entry restores only onto the sheets it was measured on. */
  fileUrl: string;
}): PdfHistory {
  const address = here();
  const key = `${fileUrl} ${address}`;
  let latest: ViewLocation | null = null;
  let settle: ReturnType<typeof setTimeout> | null = null;
  /** The furthest index an entry has been pushed at, so a document's GoForward never leaves the page. */
  let maxIndex = 0;
  /** Whether `open()` has run. Until it has, no view is written. */
  let opened = false;
  /**
   * The view of the entry the page is on, as this history last read it from
   * the entry or wrote it there, and the fragment the address had then.
   *
   * **The entry itself can lose the field**: a `router.refresh()` rewrites
   * the current entry with Next's fields alone. This copy is what the field
   * is written back from, with the entry's index, destination and landing,
   * which nothing else remembers. It is the entry's only while the page is
   * still on that entry, so every way of changing entry brings it up to date:
   * a push here, a `popstate`, a `hashchange`. The fragment is compared as
   * well, for a push the router makes to this address.
   */
  let kept: { view: PdfView; hash: string } | null = null;
  /**
   * What the last entry seen at this address held beside the view, which is
   * Next's own fields: what an entry the browser made is given (`adopt`).
   */
  let nextFields: Record<string, unknown> | null = null;
  /** `restored()`'s answer. */
  let restoredHere = false;

  const viewOf = (state: unknown): PdfView | null => {
    const view = isObject(state) ? state[FIELD] : null;
    if (!isObject(view) || view.key !== key || !Number.isInteger(view.index)) return null;
    return view.page === undefined || Number.isInteger(view.page) ? (view as PdfView) : null;
  };
  const hold = (view: PdfView | null) => {
    kept = view ? { view, hash: window.location.hash } : null;
  };
  const see = (state: Record<string, unknown>) => {
    if (here() !== address) return;
    nextFields = { ...state };
    delete nextFields[FIELD];
  };
  {
    const state = window.history.state;
    if (isObject(state)) see(state);
    const found = viewOf(state);
    hold(found);
    if (found) maxIndex = found.index;
  }

  /**
   * The view of the entry the page is on: what the entry holds, or what it
   * held before Next rewrote it. Null on an entry this history may not write
   * (its state is null, or the address is another page's by now), and on one
   * it hasn't written yet.
   */
  const current = (): PdfView | null => {
    const state = window.history.state;
    if (!isObject(state) || here() !== address) return null;
    const written = viewOf(state);
    if (kept && kept.hash === window.location.hash && (!written || written.index === kept.view.index)) return kept.view;
    return written;
  };

  const cancelSettle = () => {
    if (settle !== null) clearTimeout(settle);
    settle = null;
  };

  /** Tells the current entry where the view is, keeping how it was reached. */
  const record = () => {
    cancelSettle();
    if (!opened) return;
    const state = window.history.state;
    // Mid-navigation the address is already the next page's, and its entry is not ours to write.
    if (!isNexts(state) || here() !== address) return;
    see(state);
    const was = current();
    const at = latest ? { page: latest.pageNumber, left: latest.left, top: latest.top } : { page: viewer.currentPageNumber };
    const view: PdfView = { key, index: was?.index ?? 0, dest: was?.dest ?? null, ...at };
    if (was?.landed) view.landed = was.landed;
    if (write("replaceState", { ...state, [FIELD]: view })) hold(view);
  };

  /**
   * Measures where the jump that pushed the entry at `index` left the view.
   *
   * **A microtask after the push, by asking pdfjs.** The link service scrolls
   * straight after `push` returns, in the same task, so by then the view is
   * where the jump put it and nothing else has moved it. pdfjs would report
   * it on the scroll event, which is too late (the reader may have scrolled
   * on by then, and the first view this history saw would be theirs, not the
   * landing) and never comes for a jump that moved nothing.
   *
   * Written to the entry at once, so an entry left within the second holds
   * its view and its landing all the same.
   */
  const measureLanding = (index: number) => {
    queueMicrotask(() => {
      const before = latest;
      // Reports the view through `updateviewarea`, synchronously; it reports nothing while no page is visible.
      viewer.update();
      if (latest === null || latest === before || kept?.view.index !== index) return;
      kept = { ...kept, view: { ...kept.view, landed: latest } };
      record();
    });
  };

  const pushView = (page: number, dest: unknown[] | null) => {
    if (!opened) return;
    const state = window.history.state;
    if (!isNexts(state) || here() !== address) return;
    const was = current();
    // The same jump again, before the view has moved from where the last one
    // left it, adds nothing for Back to undo. Asked of where the jump landed
    // rather than of the entry's view, which the link service has just had
    // brought up to date (`pushCurrentPosition`).
    if (was?.dest && dest && JSON.stringify(was.dest) === JSON.stringify(dest)) {
      if (!was.landed || (latest !== null && sameLocation(was.landed, latest))) return;
    }
    // The entry being left holds its view already: the link service calls
    // `pushCurrentPosition` before either push, in the same task.
    const index = (was?.index ?? 0) + 1;
    const view: PdfView = { key, index, page, dest };
    if (!write("pushState", { [FIELD]: view })) return;
    maxIndex = index;
    hold(view);
    if (dest) measureLanding(index);
  };

  const onViewArea = ({ location }: { location: ViewLocation }) => {
    latest = { pageNumber: location.pageNumber, left: location.left, top: location.top };
    cancelSettle();
    if (opened) settle = setTimeout(record, SETTLE_MS);
  };

  /** Straight to the viewer, not through the link service, which would push. */
  const restore = (view: PdfView & { page: number }) => {
    if (view.left !== undefined && view.top !== undefined) {
      // `null` zoom keeps the reader's own; a top above the page's edge is the gap above it, as pdfjs's own restore allows.
      viewer.scrollPageIntoView({ pageNumber: view.page, destArray: [null, { name: "XYZ" }, view.left, view.top, null], allowNegativeOffset: true });
    } else if (view.dest) {
      viewer.scrollPageIntoView({ pageNumber: view.page, destArray: view.dest, ignoreDestinationZoom: true });
    } else {
      viewer.currentPageNumber = view.page;
    }
  };

  /**
   * Makes an entry the browser made (the header's null state) one this
   * history can write: Next's fields, as the entry before it held them, and
   * its place after that entry, `from`.
   *
   * **No view yet.** The fragment's own jump comes after this, on the
   * `hashchange`, so the view now is still the one the reader left. Written
   * here, a Forward onto this entry within the second would put that view
   * back in place of the jump. The entry is told where the view is once it
   * has rested, as any entry is, and until then it moves as its address says.
   *
   * **Only where Next's `__NA` is among the fields.** That is the one field
   * its reload test reads. Without it this writes nothing, and the entry
   * stays one the viewer leaves alone.
   *
   * **Counted as a navigation from the entry the page was on**, which is how
   * a null entry is met while this history is listening. A Back or a Forward
   * onto one made before the viewer mounted is counted the same way.
   */
  const adopt = (from: PdfView | null) => {
    if (window.history.state !== null || here() !== address || !nextFields?.__NA) return;
    const entry: PdfView = { key, index: (from?.index ?? 0) + 1 };
    if (!write("replaceState", { ...nextFields, [FIELD]: entry })) return;
    // A navigation, not a history step, so nothing lies ahead of it.
    maxIndex = entry.index;
    hold(entry);
    cancelSettle();
    if (opened) settle = setTimeout(record, SETTLE_MS);
  };

  /** The page has come onto another entry: by a Back or a Forward, or by a fragment followed in the page. */
  const arrive = (state: unknown): PdfView | null => {
    const left = kept?.view ?? null;
    const entry = viewOf(state);
    restoredHere = placed(entry);
    hold(entry);
    if (isObject(state)) see(state);
    else adopt(left);
    return entry;
  };

  const onPopState = (event: PopStateEvent) => {
    // A pending write is the entry just left's, and would land on this one.
    cancelSettle();
    const entry = arrive(event.state);
    // Before the viewer has opened there are no pages to scroll, and `open()` restores this entry when there are.
    if (placed(entry) && opened) restore(entry);
  };

  // A fragment followed in the page is a new entry, and not every browser need say so by a `popstate`.
  const onHashChange = () => {
    arrive(window.history.state);
  };

  // Added before the viewer's own `hashchange` listener, which asks
  // `restored()`: in a browser that sends no `popstate` for a fragment
  // navigation, this `hashchange` is where the answer changes.
  eventBus.on("updateviewarea", onViewArea);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("hashchange", onHashChange);

  return {
    pushCurrentPosition: record,
    push: ({ explicitDest, pageNumber }) => pushView(pageNumber, explicitDest),
    // The page box submits on every blur, so the page the reader is on adds nothing.
    pushPage: (pageNumber) => {
      if (pageNumber !== viewer.currentPageNumber) pushView(pageNumber, null);
    },
    back: () => {
      const view = current();
      if (view && view.index > 0) window.history.back();
    },
    forward: () => {
      const view = current();
      if (view && view.index < maxIndex) window.history.forward();
    },
    open: () => {
      opened = true;
      const view = current();
      restoredHere = placed(view);
      if (!placed(view)) return false;
      restore(view);
      // So pdfjs knows where the view is before the scroll event tells it: a
      // change of scale in between (the first fit to the container) scrolls
      // back to the last place it measured, which is still the first sheet.
      viewer.update();
      return true;
    },
    keep: () => {
      const state = window.history.state;
      if (isObject(state) && viewOf(state) === null && current() !== null) record();
    },
    restored: () => restoredHere,
    // Writes nothing: by the time a page's effects are cleaned up, Next has
    // already written the next page's entry.
    destroy: () => {
      cancelSettle();
      eventBus.off("updateviewarea", onViewArea);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    },
  };
}
