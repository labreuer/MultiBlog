// docs/HIGHLIGHTS.md — finding a highlight's painted spans in the reading
// view. A highlight is drawn as one or more decoration spans carrying its id
// in `data-highlight-ids` (annotation-highlight-extension.ts), split wherever
// another anchor's range begins or ends inside it.

/** A selector for every span of one highlight. Ids are cuids, which need no escaping inside `~=`. */
export function highlightSpanSelector(id: string): string {
  return `[data-highlight-ids~="${id}"]`;
}

/** Scrolls the reading view to a highlight's first span; false when it has no span (its passage is gone). */
export function scrollToHighlight(id: string): boolean {
  const span = document.querySelector<HTMLElement>(highlightSpanSelector(id));
  if (!span) return false;
  span.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}
