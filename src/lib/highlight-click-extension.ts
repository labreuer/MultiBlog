import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";

// docs/HIGHLIGHTS.md — a click on one of the viewer's highlights opens its
// popover (the note, Remove). Listed *after* AnnotationClick, and ProseMirror
// asks each plugin's handleClick in order until one answers true, so a span
// that is an annotation as well jumps to the annotation's card: the highlight
// is still reachable from the byline's list. Kept out of AnnotationClick's
// union for the reason link parts are: that union is "which annotation did I
// click", and a highlight id is not an annotation id.
//
// It answers through the DOM, not a callback: the reading editor is built
// once, so a callback option would have to reach the surface's current state
// through a ref; an event the surface listens for needs none. Hidden
// highlights are an attribute on an ancestor for the same reason.
//
// What was hit is read off the painted span under the pointer, not off the
// position ProseMirror resolves the click to: a click in the blank space after
// a line resolves to that line's end, which is inside a highlight ending
// there. The first click of a double-click opens the popover too; the surface
// closes it when the selection that double-click makes arrives.

/** Dispatched on the editor's DOM, bubbling, with the hit highlights' ids. */
export const HIGHLIGHT_HIT_EVENT = "highlight-hit";

export type HighlightHitDetail = { ids: string[] };

/** On each painted span of a highlight: the ids of every highlight over it, space-separated. */
const HIGHLIGHT_IDS_ATTRIBUTE = "data-highlight-ids";

/** On an ancestor of the editor while the reader has hidden highlights: a hidden one is not there to click. */
export const HIGHLIGHTS_HIDDEN_ATTRIBUTE = "data-highlights-hidden";

export const HighlightClick = Extension.create({
  name: "highlightClick",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("highlightClick"),
        props: {
          handleClick(view, _pos, event) {
            if (view.dom.closest(`[${HIGHLIGHTS_HIDDEN_ATTRIBUTE}]`)) return false;
            const target = event.target instanceof Element ? event.target : null;
            const span = target?.closest(`[${HIGHLIGHT_IDS_ATTRIBUTE}]`);
            if (!span || !view.dom.contains(span)) return false;
            const ids = (span.getAttribute(HIGHLIGHT_IDS_ATTRIBUTE) ?? "").split(" ").filter(Boolean);
            if (ids.length === 0) return false;
            view.dom.dispatchEvent(new CustomEvent<HighlightHitDetail>(HIGHLIGHT_HIT_EVENT, { detail: { ids }, bubbles: true }));
            return true;
          },
        },
      }),
    ];
  },
});
