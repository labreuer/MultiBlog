import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { getHighlightRanges } from "./annotation-highlight-extension";

// docs/HIGHLIGHTS.md — a click on one of the viewer's highlights opens its
// popover (the note, Done). Listed *after* AnnotationClick, and ProseMirror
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

/** Dispatched on the editor's DOM, bubbling, with the hit highlights' ids. */
export const HIGHLIGHT_HIT_EVENT = "highlight-hit";

export type HighlightHitDetail = { ids: string[] };

/** On an ancestor of the editor while the reader has hidden highlights: a hidden one is not there to click. */
export const HIGHLIGHTS_HIDDEN_ATTRIBUTE = "data-highlights-hidden";

export const HighlightClick = Extension.create({
  name: "highlightClick",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("highlightClick"),
        props: {
          handleClick(view, pos) {
            if (view.dom.closest(`[${HIGHLIGHTS_HIDDEN_ATTRIBUTE}]`)) return false;
            const ids: string[] = [];
            for (const [id, range] of getHighlightRanges(view.state)) {
              if (pos >= range.from && pos <= range.to) ids.push(id);
            }
            if (ids.length === 0) return false;
            view.dom.dispatchEvent(new CustomEvent<HighlightHitDetail>(HIGHLIGHT_HIT_EVENT, { detail: { ids }, bubbles: true }));
            return true;
          },
        },
      }),
    ];
  },
});
