import { revealCards } from "@/lib/collapsed-annotations";

// docs/HIGHLIGHTS.md — finding a highlight's painted spans in the reading
// view, and bringing one on screen. A highlight is drawn as one or more
// decoration spans carrying its id in `data-highlight-ids`
// (annotation-highlight-extension.ts), split wherever another anchor's range
// begins or ends inside it.

/** A selector for every span of one highlight. Ids are UUIDs or older cuids, neither of which needs escaping inside `~=`. */
export function highlightSpanSelector(id: string): string {
  return `[data-highlight-ids~="${id}"]`;
}

/** Frames a jump waits for a note's card to open and its body to paint, or for a cut body to open. */
const FRAMES = 60;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** What `find` answers, asked again each frame until it has something or `frames` have gone. */
async function within<T>(frames: number, find: () => T | null): Promise<T | null> {
  for (let i = 0; ; i++) {
    const found = find();
    if (found !== null || i >= frames) return found;
    await nextFrame();
  }
}

/** The highlight's first span that is laid out: a body still behind its server copy has undrawn ones. */
function drawnSpan(id: string): HTMLElement | null {
  for (const span of document.querySelectorAll<HTMLElement>(highlightSpanSelector(id))) {
    if (span.getClientRects().length > 0) return span;
  }
  return null;
}

/**
 * Scrolls to a highlight's first span. `cards` are the note cards it is under,
 * outermost first and its own note last, or none for one in the doc's text:
 * each is opened for this visit (docs/ANNOTATIONS.md, "Collapsing a card"),
 * and a body cut to its first lines is opened if the passage is past the cut.
 *
 * False when it has no span: its passage is gone, or its note's body is behind
 * an edit or its history. The note's card is scrolled to then.
 */
export async function jumpToHighlight(id: string, cards: readonly string[]): Promise<boolean> {
  revealCards(cards);
  const span = await within(cards.length > 0 ? FRAMES : 1, () => drawnSpan(id));
  if (!span) {
    const note = cards.at(-1);
    if (note) document.querySelector(`[data-comment-id="${note}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    return false;
  }
  // A cut body opens when something scrolls it (ClampedBody), and then shifts
  // its scroller to match. A smooth scroll begun before that would be cut
  // short by it, so go there at once first, and wait for the body to open.
  const box = span.closest<HTMLElement>("[data-clamp]");
  if (box && box.dataset.clamp !== "open") {
    span.scrollIntoView({ block: "nearest" });
    if (box.scrollTop > 0) await within(FRAMES, () => (box.dataset.clamp === "open" ? true : null));
  }
  (drawnSpan(id) ?? span).scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}
