import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { anchorHolds, chipPositions, rangeWithEdgeChips, resolveAnchorInDoc, type AnchorRange, type ChipRecord } from "./anchors";
import type { AnchorSelector } from "./anchors";
import { buildSegments } from "./decoration-segments";
import { highlightLayer } from "./highlight-color";

// PLAN.md §13o — the inline highlight for a **column-anchored** annotation
// (one written from a reading view), and the live resolution behind it.
//
// A mark-anchored annotation needs none of this: the mark is content, so it
// renders itself and moves with its text for free (§12i). A stored offset
// moves with nothing, so this plugin re-resolves on every transaction and
// draws the result as a decoration — the same display-only layer
// quote-highlight-extension.ts gives a post comment, which is exactly the
// mechanism a reading-view annotation now shares with one.
//
// Why the ranges live in plugin state rather than being recomputed inside
// `decorations()`: two other things need the same answer (both margin-note
// rails, via annotation-marks.ts's resolveAnnotationRanges), and recomputing
// it per consumer would multiply the one genuinely expensive step below by
// however many of them there are.

export type AnnotationAnchorInput = {
  /** The root annotation's id — the same value a mark would carry. For a link part, the anchor row's id. */
  id: string;
  from: number;
  to: number;
  /** Derived server-side at post time; here it is what re-finds the range. */
  quotedText: string;
  /**
   * Author color for an annotation; absent for a link part, whose paint is a
   * class, not a per-author tint. For a highlight, its stored color
   * (src/lib/highlight-color.ts), absent for the yellow.
   */
  color?: string;
  // docs/ANCHORED_LINKS.md — an anchored-link part rides the same plugin
  // state and per-transaction resolve pass as an annotation range, so twenty
  // link ranges cost what twenty more annotations would (annotation-marks.ts's
  // "one pass for every id" rule). What differs is only presentation and
  // routing, which is what this field keys: the decoration class, and which
  // of the two range maps the id lands in.
  //
  // `draft-link` is a part of the viewer's own *open* link — a draft, or a
  // minted link reopened for editing — same table, same resolve, drawn with
  // a dashed underline instead of a solid one (prose.module.css). It is kept
  // a separate kind rather than a flag because the two are painted
  // differently and queried differently: only a *followed* part is a banner
  // jump target, so only it gets `data-anchored-link-ids` (a part that is
  // both, the creator editing the link they follow, gets both attributes).
  //
  // `edge` is a **mark-anchored** annotation whose passage has entity chips a
  // mark can't sit on (docs/ENTITY_CHIPS.md, step 1, item 11): one before its
  // first character or after its last, or a passage that is a chip alone. It
  // has no offsets and no quote (`from`/`to` are -1, `quotedText` ""); its
  // `chips` are found by instance id, and what resolves is the mark's hull
  // stretched over them.
  //
  // `highlight` is one of the viewer's own highlights (docs/HIGHLIGHTS.md):
  // same resolve, its own range map and data attribute, and a paint of its
  // own that composes with an annotation's tint rather than fighting it.
  kind?: "annotation" | "link" | "draft-link" | "edge" | "highlight";
  /**
   * The entity chips in the passage (src/lib/anchors/chips.ts). For a stored
   * quote, what the resolve checks beside the text: every chip reads U+FFFC
   * there. For an `edge`, the chips themselves.
   */
  chips?: ChipRecord[];
};

type TrackedAnchor = AnnotationAnchorInput & {
  /** Where it is *now*, or null once it has failed a full-document search. */
  resolved: AnchorRange | null;
  /** An `edge` anchor's chips that are part of its passage now: what its decoration covers. */
  edgeChips?: number[];
};

export type AnnotationHighlightState = {
  anchors: TrackedAnchor[];
  /** Annotation ids only — the map every §13o consumer already reads. */
  ranges: Map<string, AnchorRange>;
  /**
   * Mark-anchored annotations whose passage reaches past its mark, over a
   * chip: the whole passage, mark and chips. Apart from `ranges` because a
   * mark otherwise wins over a column anchor (annotation-marks.ts), and here
   * the wider range is the right one.
   */
  edgeRanges: Map<string, AnchorRange>;
  /**
   * `anchored_link_anchor` row ids — one id family, whether the link is
   * followed or the viewer's own open one — kept apart from `ranges` so a rail
   * card and a thread jump can't mistake one family for the other.
   */
  linkRanges: Map<string, AnchorRange>;
  /** `highlight` row ids (docs/HIGHLIGHTS.md), a family of their own for the same reason. */
  highlightRanges: Map<string, AnchorRange>;
};

export const annotationHighlightKey = new PluginKey<AnnotationHighlightState>("annotationHighlight");

/**
 * Replaces the anchor set — call whenever the server's annotation list
 * changes (a post, a delete, any `router.refresh()`). Also the *only* thing
 * that gives a detached anchor another chance to re-attach; see the note on
 * `apply` below for why that isn't attempted per keystroke.
 */
export function setAnnotationAnchors(view: EditorView, anchors: AnnotationAnchorInput[]): void {
  view.dispatch(view.state.tr.setMeta(annotationHighlightKey, anchors));
}

/** Where each column-anchored annotation currently sits, or an empty map on an editor without this plugin. */
export function getAnnotationAnchorRanges(state: EditorState): Map<string, AnchorRange> {
  return annotationHighlightKey.getState(state)?.ranges ?? new Map();
}

/** Where each mark-anchored passage that reaches over a chip currently is, mark and chips together. */
export function getAnnotationEdgeRanges(state: EditorState): Map<string, AnchorRange> {
  return annotationHighlightKey.getState(state)?.edgeRanges ?? new Map();
}

/** Where each anchored-link part currently sits (docs/ANCHORED_LINKS.md), keyed by anchor row id. */
export function getAnchoredLinkRanges(state: EditorState): Map<string, AnchorRange> {
  return annotationHighlightKey.getState(state)?.linkRanges ?? new Map();
}

/** Where each of the viewer's highlights currently sits (docs/HIGHLIGHTS.md), keyed by highlight id; absent ones are detached. */
export function getHighlightRanges(state: EditorState): Map<string, AnchorRange> {
  return annotationHighlightKey.getState(state)?.highlightRanges ?? new Map();
}

/**
 * Every highlight this editor was given, by id: where it starts now, or null
 * when its passage isn't in this body. One it wasn't given is absent, which
 * says nothing about it (docs/HIGHLIGHTS.md, "Positions").
 */
export function getHighlightPlaces(state: EditorState): Map<string, number | null> {
  const places = new Map<string, number | null>();
  for (const anchor of annotationHighlightKey.getState(state)?.anchors ?? []) {
    if (anchor.kind === "highlight") places.set(anchor.id, anchor.resolved?.from ?? null);
  }
  return places;
}

/**
 * The viewer's highlights in the shape this plugin tracks (docs/HIGHLIGHTS.md).
 * Structural for the reason `anchoredLinkAnchorInputs` is: `HighlightView`
 * (highlight-data.ts) satisfies it without this browser-safe file importing a
 * Prisma-touching one.
 */
export function highlightAnchorInputs(
  highlights: { id: string; from: number; to: number; quotedText: string; selector?: AnchorSelector | null; color?: string | null }[],
): AnnotationAnchorInput[] {
  return highlights
    .filter((h) => h.quotedText !== "")
    .map((h) => ({
      id: h.id,
      from: h.from,
      to: h.to,
      quotedText: h.quotedText,
      kind: "highlight" as const,
      ...(h.color ? { color: h.color } : {}),
      ...(h.selector?.kind === "DOC_RANGE" && h.selector.selector.chips ? { chips: h.selector.selector.chips } : {}),
    }));
}

/**
 * The column-anchored subset of a page's annotation entries, in the shape
 * this plugin tracks.
 *
 * Lives here, not beside `AnnotationEntry` in AnnotationList.tsx, because
 * both doc pages call it from a **server** component and that file is
 * `"use client"` — importing a function across that boundary fails at
 * runtime, not at build ("attempted to call … from the server"). The
 * parameter is structural for the same reason: `src/lib` doesn't import from
 * `src/components` (CLAUDE.md), and `AnnotationEntry` satisfies this shape
 * without either side naming the other.
 */
export function annotationAnchorInputs(
  entries: {
    threadId: string;
    quotedText: string;
    anchorFrom: number | null;
    anchorTo: number | null;
    anchorChips?: ChipRecord[];
    color: string;
  }[],
): AnnotationAnchorInput[] {
  return entries.flatMap((entry): AnnotationAnchorInput[] => {
    const chips = entry.anchorChips && entry.anchorChips.length > 0 ? { chips: entry.anchorChips } : {};
    if (entry.anchorFrom !== null && entry.anchorTo !== null && entry.quotedText !== "") {
      return [{ id: entry.threadId, from: entry.anchorFrom, to: entry.anchorTo, quotedText: entry.quotedText, color: entry.color, ...chips }];
    }
    // No offsets, and chips on record: a mark-anchored passage's edge chips.
    if (entry.anchorFrom === null && entry.anchorChips && entry.anchorChips.length > 0) {
      return [{ id: entry.threadId, from: -1, to: -1, quotedText: "", color: entry.color, kind: "edge", ...chips }];
    }
    return [];
  });
}

/**
 * An anchored link's DOC_RANGE parts in the shape this plugin tracks
 * (docs/ANCHORED_LINKS.md). Structural parameter for the same reason as
 * above — `AnchoredLinkPart` (anchored-link-data.ts) and `DraftLinkPart`
 * (the actions file) both satisfy it without this browser-safe file
 * importing a Prisma-touching one. PDF_TEXT parts (null offsets) fall out
 * here; theirs is the anno-layer's job.
 *
 * `kind` picks which link the parts belong to: a followed one from `?sel=`
 * (server props, the default) or the viewer's own draft (fetched client-side
 * — see open-link-store.ts).
 */
export function anchoredLinkAnchorInputs(
  parts: { anchorId: string; from: number | null; to: number | null; quotedText: string; selector?: AnchorSelector | null }[],
  kind: "link" | "draft-link" = "link",
): AnnotationAnchorInput[] {
  return parts
    .filter((part) => part.from !== null && part.to !== null && part.quotedText !== "")
    .map((part) => ({
      id: part.anchorId,
      from: part.from!,
      to: part.to!,
      quotedText: part.quotedText,
      kind,
      ...(part.selector?.kind === "DOC_RANGE" && part.selector.selector.chips ? { chips: part.selector.selector.chips } : {}),
    }));
}

/** The hull of each of `ids`' annotation marks in `doc`: where a mark-anchored passage's text is. */
function markHulls(doc: PMNode, ids: ReadonlySet<string>): Map<string, AnchorRange> {
  const hulls = new Map<string, AnchorRange>();
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const mark of node.marks) {
      if (mark.type.name !== "annotation" || !ids.has(mark.attrs.id as string)) continue;
      const hull = hulls.get(mark.attrs.id as string);
      if (hull) {
        hull.from = Math.min(hull.from, pos);
        hull.to = Math.max(hull.to, pos + node.nodeSize);
      } else {
        hulls.set(mark.attrs.id as string, { from: pos, to: pos + node.nodeSize });
      }
    }
  });
  return hulls;
}

// Every `edge` anchor, resolved: its mark's hull stretched over the recorded
// chips still beside it (`rangeWithEdgeChips`), and which of those chips are
// inside the result. One pass over the document for all of them, and none
// when no anchor is an edge, which is every doc with no chip annotated.
function resolveEdges<A extends AnnotationAnchorInput>(anchors: A[], doc: PMNode): (A & Pick<TrackedAnchor, "resolved" | "edgeChips">)[] | null {
  if (!anchors.some((anchor) => anchor.kind === "edge")) return null;
  const chipAt = chipPositions(doc);
  const hulls = markHulls(doc, new Set(anchors.filter((anchor) => anchor.kind === "edge").map((anchor) => anchor.id)));
  return anchors.map((anchor) => {
    if (anchor.kind !== "edge") return { ...anchor, resolved: null };
    const resolved = rangeWithEdgeChips(doc, hulls.get(anchor.id) ?? null, anchor.chips ?? [], chipAt);
    const edgeChips = (anchor.chips ?? []).flatMap((chip) => {
      const pos = chipAt(chip.iid);
      return resolved && pos !== undefined && pos >= resolved.from && pos < resolved.to ? [pos] : [];
    });
    return { ...anchor, resolved, edgeChips };
  });
}

// A full re-resolve: the initial pass, and every explicit anchor push.
//
// On a push, an anchor this plugin is already tracking starts from where it
// *is*, not from its stored columns. A push arrives on any change to the
// list (someone else posting is enough), and the columns describe the doc at
// the anchor's stamp: once earlier text has been edited they name the wrong
// place, and a quote spanning a block boundary can then only be re-found
// from a range of the right width (resolveAnchorInDoc). Starting from the
// stored offsets threw away a position tracked correctly all session. A
// detached anchor, or a new one, has nothing better than its columns.
function resolveAll(anchors: AnnotationAnchorInput[], doc: PMNode, tracked: TrackedAnchor[] = []): TrackedAnchor[] {
  // Kind as well as id: one anchored-link part can arrive under both `link`
  // and `draft-link`.
  const current = new Map(tracked.map((anchor) => [`${anchor.kind ?? "annotation"}:${anchor.id}`, anchor]));
  const edges = resolveEdges(anchors, doc);
  return anchors.map((anchor, index) => {
    if (anchor.kind === "edge") return edges![index];
    const was = current.get(`${anchor.kind ?? "annotation"}:${anchor.id}`);
    // Same text, or the tracked range describes something else.
    const start = was?.resolved && was.quotedText === anchor.quotedText ? was.resolved : anchor;
    return { ...anchor, resolved: resolveAnchorInDoc(doc, start.from, start.to, anchor.quotedText, undefined, anchor.chips) };
  });
}

// The per-transaction pass, which is where all the cost would be if it were
// written naively. Three tiers, and the ordering is the whole point:
//
//  1. **Map through the transaction.** An ordinary edit carries a mapping, so
//     the previous range moves for free — biased away from the range
//     (`map(from, 1)` / `map(to, -1)`, the same convention anchor-remap.ts
//     uses) so text typed against a boundary isn't pulled into a quote that
//     is supposed to be stable. Verified against quotedText, since a mapping
//     says where the positions went, not whether the words survived.
//  2. **Search near where it was.** The reading views push remote updates in
//     with `setContent`, which replaces the document wholesale and makes the
//     mapping meaningless (COLLAB.md §4's trap). But the text has usually
//     barely moved, so the window is sized by how much the document's own
//     size changed — a keystroke elsewhere gives a window of a few dozen
//     positions instead of a scan of the whole document. It and tier 3 start
//     from the *previous* range, whose width is what re-finds a quote
//     spanning a block boundary (resolveAnchorInDoc).
//  3. **A full scan**, once, and if that fails the anchor is left detached
//     and *not* retried on later transactions. Retrying would mean an
//     O(document × quote) scan per keystroke, forever, for an annotation
//     whose text is genuinely gone — the exact cost tier 2 exists to avoid,
//     reintroduced by the case least likely to repay it. Detachment is
//     re-evaluated on the next anchor push instead, which is the doc-side
//     equivalent of the post side re-testing a DETACHED thread at the next
//     publish rather than continuously (COLLAB.md §1).
function reresolve(
  anchors: TrackedAnchor[],
  tr: Transaction,
  oldSize: number,
  newDoc: PMNode,
  retryDetached: boolean,
): TrackedAnchor[] {
  const radius = Math.abs(newDoc.content.size - oldSize) + NEARBY_PAD;
  // An edge anchor has no quote to map or search for: its chips are looked
  // up by instance id in the new document, every time.
  const edges = resolveEdges(anchors, newDoc);
  return anchors.map((anchor, index) => {
    if (anchor.kind === "edge") return edges![index];
    if (!anchor.resolved) {
      // PLAN.md §22e / docs/COLLAB.md's 2026-08-13 entry — tier 3's
      // detached-is-sticky rule, relaxed for an **annotation body**.
      //
      // The rule exists because `findQuoteOccurrences` is O(document × quote)
      // and a doc is large, so retrying a genuinely-gone quote per keystroke
      // reintroduces exactly the cost tier 2 avoids. A body has no keystrokes
      // here: AnnotationBodyReader is read-only, and its content changes only
      // when a new settled version is pushed in, so a full scan runs once per
      // edit of the parent, as one already runs on load and on every anchor
      // push. That is cheap at any length (about 50ms for a detached quote in
      // a 100,000-character body), and it buys something the doc side cannot
      // have: a reply re-attaches live as its parent is edited back toward
      // what it quoted, which is the ordinary case when someone is rewording
      // their own annotation around a passage that was replied to.
      //
      // `null` stays null when the text really is gone; what changes is only
      // that the question is asked again.
      if (!retryDetached) return anchor;
      return { ...anchor, resolved: resolveAnchorInDoc(newDoc, anchor.from, anchor.to, anchor.quotedText, undefined, anchor.chips) };
    }
    const from = tr.mapping.map(anchor.resolved.from, 1);
    const to = tr.mapping.map(anchor.resolved.to, -1);
    if (anchorHolds(newDoc, from, to, anchor.quotedText, anchor.chips)) {
      return { ...anchor, resolved: { from, to } };
    }
    // The *previous* range, not the mapped one: after a `setContent` the
    // mapping is meaningless (it sends both ends to the document's edges),
    // while the previous range is still right whenever nothing before it
    // changed — and its width is what lets resolveAnchorInDoc re-find a quote
    // spanning a block boundary when something did.
    return {
      ...anchor,
      resolved: resolveAnchorInDoc(
        newDoc,
        anchor.resolved.from,
        anchor.resolved.to,
        anchor.quotedText,
        { pos: anchor.resolved.from, radius },
        anchor.chips,
      ),
    };
  });
}

/** Slack around the size-delta window, so a same-length edit still has somewhere to look. */
const NEARBY_PAD = 64;

function rangeMaps(anchors: TrackedAnchor[]): Pick<AnnotationHighlightState, "ranges" | "linkRanges" | "edgeRanges" | "highlightRanges"> {
  const ranges = new Map<string, AnchorRange>();
  const linkRanges = new Map<string, AnchorRange>();
  const edgeRanges = new Map<string, AnchorRange>();
  const highlightRanges = new Map<string, AnchorRange>();
  for (const anchor of anchors) {
    if (!anchor.resolved) continue;
    const map =
      anchor.kind === "edge"
        ? edgeRanges
        : anchor.kind === "link" || anchor.kind === "draft-link"
          ? linkRanges
          : anchor.kind === "highlight"
            ? highlightRanges
            : ranges;
    map.set(anchor.id, anchor.resolved);
  }
  return { ranges, linkRanges, edgeRanges, highlightRanges };
}

export const AnnotationHighlight = Extension.create<{
  anchors: AnnotationAnchorInput[];
  /**
   * Whether a detached anchor is re-searched on every content change
   * (PLAN.md §22e) — true only where content changes are rare enough for
   * that to be free, which means an annotation body (once per settled
   * version) and not a doc (once per remote keystroke). See `reresolve`'s own
   * comment for the measurement behind the split.
   */
  retryDetached: boolean;
}>({
  name: "annotationHighlight",

  addOptions() {
    return { anchors: [], retryDetached: false };
  },

  addProseMirrorPlugins() {
    const initial = this.options.anchors;
    const retryDetached = this.options.retryDetached;

    return [
      new Plugin<AnnotationHighlightState>({
        key: annotationHighlightKey,
        state: {
          init: (_config, state) => {
            const anchors = resolveAll(initial, state.doc);
            return { anchors, ...rangeMaps(anchors) };
          },
          apply(tr, value, oldState, newState) {
            const meta = tr.getMeta(annotationHighlightKey) as AnnotationAnchorInput[] | undefined;
            if (meta !== undefined) {
              const anchors = resolveAll(meta, newState.doc, value.anchors);
              return { anchors, ...rangeMaps(anchors) };
            }
            if (!tr.docChanged) return value;
            const anchors = reresolve(value.anchors, tr, oldState.doc.content.size, newState.doc, retryDetached);
            return { anchors, ...rangeMaps(anchors) };
          },
        },
        props: {
          decorations(state) {
            const current = annotationHighlightKey.getState(state);
            if (!current || current.anchors.length === 0) return null;

            // Pre-split rather than one decoration per anchor: overlapping
            // inline decorations silently drop each other's data-* attributes
            // (decoration-segments.ts). The mark path gets overlap for free
            // from `excludes: ""` and needs no such handling — which is why
            // the attribute here is plural (`data-annotation-ids`) where the
            // mark's is singular, the same split quote-highlight-extension.ts
            // already has against it.
            //
            // Both kinds go through **one** buildSegments pass rather than one
            // per kind, for the same reason: an annotation range overlapping a
            // link range is two decorations fighting over one span, so it
            // has to become one segment carrying both classes — a background
            // wash *and* an outline compose; two overlapping inline
            // decorations don't.
            //
            // An `edge` anchor paints only its chips: its text carries a mark,
            // which draws itself.
            const decorations = buildSegments(
              current.anchors
                .filter((a) => a.resolved)
                .flatMap((a) =>
                  a.kind === "edge"
                    ? (a.edgeChips ?? []).map((pos) => ({ id: a.id, from: pos, to: pos + 1, color: a.color ?? null, kind: "annotation" as const }))
                    : [
                        {
                          id: a.id,
                          from: a.resolved!.from,
                          to: a.resolved!.to,
                          color: a.kind === "link" || a.kind === "draft-link" ? null : (a.color ?? null),
                          kind: a.kind ?? ("annotation" as const),
                        },
                      ],
                ),
              state.doc.content.size,
            ).map((segment) => {
              const annotationSources = segment.sources.filter((s) => s.kind === "annotation");
              const linkSources = segment.sources.filter((s) => s.kind === "link");
              const draftSources = segment.sources.filter((s) => s.kind === "draft-link");
              const highlightSources = segment.sources.filter((s) => s.kind === "highlight");
              const annotationColors = new Set(annotationSources.map((s) => s.color));
              const style = [
                annotationSources.length > 0 && annotationColors.size === 1 && annotationSources[0].color
                  ? `--thread-color:${annotationSources[0].color}`
                  : null,
                // One translucent layer per highlight on the span, so two
                // colors over one passage mix rather than one hiding the
                // other. Each is built by highlightLayer from the stored
                // color, never the string itself (DocReadingBody.module.css).
                highlightSources.length > 0 ? `--highlight-paint:${highlightSources.map((s) => highlightLayer(s.color)).join(", ")}` : null,
              ].filter(Boolean);
              return Decoration.inline(segment.from, segment.to, {
                // A draft part carries the link class *as well*: the wash is
                // the same "a link names this passage" statement, and the
                // draft class only restyles the underline (dashed, the
                // in-progress convention .pending-annotation set).
                class: [
                  annotationSources.length > 0 ? "annotation-highlight" : null,
                  linkSources.length > 0 || draftSources.length > 0 ? "anchored-link-highlight" : null,
                  draftSources.length > 0 ? "anchored-link-draft-highlight" : null,
                  // A highlight's wash is a translucent background *image*,
                  // so an annotation's tint (a background color) on the same
                  // span mixes in instead of being replaced
                  // (DocReadingBody.module.css).
                  highlightSources.length > 0 ? "doc-highlight" : null,
                ]
                  .filter(Boolean)
                  .join(" "),
                ...(annotationSources.length > 0
                  ? { "data-annotation-ids": annotationSources.map((s) => s.id).join(" ") }
                  : {}),
                // Minted and draft ids stay in separate attributes: the
                // banner's jump queries the first, and a draft part is not a
                // jump target — nothing links to a link that doesn't exist yet.
                ...(linkSources.length > 0
                  ? { "data-anchored-link-ids": linkSources.map((s) => s.id).join(" ") }
                  : {}),
                ...(draftSources.length > 0
                  ? { "data-anchored-link-draft-ids": draftSources.map((s) => s.id).join(" ") }
                  : {}),
                ...(highlightSources.length > 0
                  ? { "data-highlight-ids": highlightSources.map((s) => s.id).join(" ") }
                  : {}),
                // Null exactly when annotations by different authors overlap
                // here: one span, one background, so it goes to the neutral
                // fallback rather than arbitrarily picking an author. Link
                // and highlight sources are excluded from the vote — their paint is the
                // class, not a tint — so a link part over one author's
                // annotation doesn't gray it out.
                ...(style.length > 0 ? { style: style.join("; ") } : {}),
              });
            });

            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});
