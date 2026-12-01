import { pdfjsViewer } from "@/lib/pdfjs-client";

// docs/PDF.md §10, "Traps verified against 6.2.108" — the viewer's event bus,
// which is pdfjs's `EventBus` with one of pdfjs's own listeners kept from
// moving the view.
//
// **`PDFLinkService.goToDestination` focuses the destination page's text
// layer when that layer is next drawn**, by a listener for `textlayerrendered`
// it adds after it scrolls. A browser scrolls a focused element into view, and
// the layer is drawn whenever pdfjs gets to it: at once for a page on screen,
// much later for one that was already drawn when the jump was made, and then
// only when the reader comes near that page again. A reader who has gone on
// from the jump (a Back, a fragment, a scroll) is pulled to the middle of the
// page it went to, by nothing they did.
//
// So that one listener is handed an event whose layer focuses without
// scrolling, and only while the page is in view; for a page out of view it
// focuses nothing, and pdfjs's listener is spent either way. The jump has
// already put the view where it belongs, and the focus is for a reader who is
// still there.
//
// **By wrapping the listener as pdfjs adds it**, since nothing later can get
// in front of it: pdfjs marks its own listeners with an option, `internal`,
// and an internal listener runs before every other. That option is how the
// listener is told from ours (`anno-layer.ts` listens for the same event),
// and `goToDestination` is the only internal listener for it in 6.2.108.
// pdfjs asks for one value there, a string it doesn't export; any value at
// all is taken for the mark here, and nothing of ours passes the option. The
// layer itself is not touched (§0's fourth invariant).

type Listener = (data: unknown) => void;

type TextLayerRendered = { pageNumber: number; source: { textLayer: { div: HTMLElement } } };

/** The event bus a viewer in `container` is built on. */
export function createViewerEventBus(container: HTMLElement): InstanceType<typeof pdfjsViewer.EventBus> {
  const inView = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    const view = container.getBoundingClientRect();
    return box.bottom > view.top && box.top < view.bottom;
  };

  /** The same event, with a layer whose `focus` is all pdfjs's listener can reach. */
  const withQuietFocus = (event: TextLayerRendered) => ({
    ...event,
    source: {
      textLayer: {
        div: {
          focus: () => {
            const layer = event.source.textLayer.div;
            if (inView(layer)) layer.focus({ preventScroll: true });
          },
        },
      },
    },
  });

  class ViewerEventBus extends pdfjsViewer.EventBus {
    on(eventName: string, listener: Listener, options?: object) {
      const internal = (options as { internal?: unknown } | undefined)?.internal !== undefined;
      if (eventName === "textlayerrendered" && internal) {
        super.on(eventName, (event: TextLayerRendered) => listener(withQuietFocus(event)), options);
        return;
      }
      super.on(eventName, listener, options);
    }
  }

  return new ViewerEventBus();
}
