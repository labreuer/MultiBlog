import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { pmDocContentSchema } from "./tiptap-schema";
import {
  AnnotationHighlight,
  annotationHighlightKey,
  getAnnotationAnchorRanges,
  getHighlightPlaces,
  type AnnotationAnchorInput,
} from "./annotation-highlight-extension";

// The plugin's own tracking, driven through a bare EditorState — no DOM, no
// editor. What is pinned here is the part resolve.test.ts can't see: which
// range each pass *starts from*. A reading view pushes content with
// `setContent`, whose mapping sends every position to the document's edges,
// and an anchor push re-resolves the whole list — so starting from the wrong
// range is what detached a multi-block annotation with nothing edited at all.

function plugin(anchors: AnnotationAnchorInput[], retryDetached = false): Plugin {
  const configured = AnnotationHighlight.configure({ anchors, retryDetached });
  // addProseMirrorPlugins reads only `this.options`.
  const make = configured.config.addProseMirrorPlugins as unknown as (this: { options: unknown }) => Plugin[];
  return make.call({ options: configured.options })[0];
}

const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

// A lead-in paragraph and a nested list, the quote running into the bullets.
const PASSAGE = {
  type: "bulletList",
  content: [
    {
      type: "listItem",
      content: [
        para("Lead-in sentence."),
        {
          type: "bulletList",
          content: ["First bullet.", "Second bullet."].map((text) => ({ type: "listItem", content: [para(text)] })),
        },
      ],
    },
  ],
};

function docOf(...content: object[]): PMNode {
  return pmDocContentSchema.nodeFromJSON({ type: "doc", content });
}

// The first "Lead-in sentence." through the first "Second bullet.".
function passageRange(doc: PMNode) {
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    if (node.isText && node.text === "Lead-in sentence." && from < 0) from = pos;
    if (node.isText && node.text === "Second bullet." && to < 0) to = pos + node.nodeSize;
  });
  return { from, to };
}

// What useLiveDocContent's `setContent` amounts to: the whole document replaced.
function pushContent(state: EditorState, doc: PMNode): EditorState {
  return state.apply(state.tr.replaceWith(0, state.doc.content.size, doc.content));
}

function stateWith(doc: PMNode): { state: EditorState; anchor: AnnotationAnchorInput } {
  const { from, to } = passageRange(doc);
  const anchor = { id: "a1", from, to, quotedText: doc.textBetween(from, to, " ") };
  assert.ok(to - from > anchor.quotedText.length, "the fixture must actually cross block boundaries");
  return { state: EditorState.create({ doc, plugins: [plugin([anchor])] }), anchor };
}

test("a cross-block anchor survives a push of unchanged content", () => {
  const doc = docOf(PASSAGE);
  const { state, anchor } = stateWith(doc);
  const after = pushContent(state, docOf(PASSAGE));
  assert.deepEqual(getAnnotationAnchorRanges(after).get("a1"), { from: anchor.from, to: anchor.to });
});

test("a cross-block anchor follows a push that moved it further than the window", () => {
  // Text added above and as much removed below: the net size change — what
  // sizes the window — is zero, while the passage moved. A catch-up after
  // FROZEN delivers exactly this, several updates as one push.
  const added = "x".repeat(200);
  const { state, anchor } = stateWith(docOf(PASSAGE, para(added)));
  const after = pushContent(state, docOf(para(added), PASSAGE));
  const shift = added.length + 2; // a paragraph of n characters is n + 2 positions
  assert.equal(after.doc.content.size, state.doc.content.size);
  assert.deepEqual(getAnnotationAnchorRanges(after).get("a1"), { from: anchor.from + shift, to: anchor.to + shift });
});

test("an anchor push starts from the tracked range, not the stored one", () => {
  // Two copies of the passage, so a whole-document search is ambiguous: the
  // only way to stay on the first after the push is to start where the
  // plugin had already followed it to. The gap keeps the second copy out of
  // the per-update window, so the edit itself is tracked unambiguously.
  const gap = para("y".repeat(200));
  const { state, anchor } = stateWith(docOf(PASSAGE, gap, PASSAGE));
  const moved = pushContent(state, docOf(para("Typed above."), PASSAGE, gap, PASSAGE));
  const tracked = getAnnotationAnchorRanges(moved).get("a1");
  assert.ok(tracked && tracked.from > anchor.from, "the edit must have moved it");

  // Someone else posts; the list arrives again with the same stored columns.
  const pushed = moved.apply(moved.tr.setMeta(annotationHighlightKey, [anchor]));
  assert.deepEqual(getAnnotationAnchorRanges(pushed).get("a1"), tracked);
});

// docs/HIGHLIGHTS.md, "Across a scrub": the scrub bar moves the reading view
// through versions with content pushes, and one version can hold none of a
// passage the next has. The reading view looks again for a detached anchor at
// every content push (`retryDetached`); the doc editor waits for an anchor push.

const FOX = "The fox jumps over the dog.";
// "fox jumps" in a paragraph that is the document's `index`th block, each block FOX.
function foxAt(index: number) {
  const from = index * (FOX.length + 2) + FOX.indexOf("fox jumps") + 1; // a paragraph opens one position in
  return { from, to: from + "fox jumps".length, quotedText: "fox jumps" };
}

function scrubbedAway(retryDetached: boolean) {
  const highlight: AnnotationAnchorInput = { id: "h1", ...foxAt(0), kind: "highlight" };
  const note: AnnotationAnchorInput = { id: "n1", ...foxAt(0) };
  const start = EditorState.create({ doc: docOf(para(FOX)), plugins: [plugin([highlight, note], retryDetached)] });
  // Only highlights are reported, and a placed one by where it starts.
  assert.deepEqual(getHighlightPlaces(start), new Map([["h1", highlight.from]]));

  // Scrubbed to a version without the passage: given, and lost.
  const earlier = pushContent(start, docOf(para("Nothing here but cats.")));
  assert.deepEqual(getHighlightPlaces(earlier), new Map([["h1", null]]));
  assert.equal(getAnnotationAnchorRanges(earlier).get("n1"), undefined);
  return { earlier, highlight, note };
}

test("a reading view's anchor one version detached is found again at the next version that has it", () => {
  const { earlier, highlight, note } = scrubbedAway(true);
  // A version that still lacks it, then one that has it, lower down.
  const still = pushContent(earlier, docOf(para("Nothing here but dogs.")));
  assert.deepEqual(getHighlightPlaces(still), new Map([["h1", null]]));
  const later = pushContent(still, docOf(para("A line above."), para(FOX)));
  const shift = "A line above.".length + 2;
  assert.deepEqual(getHighlightPlaces(later), new Map([["h1", highlight.from + shift]]));
  assert.deepEqual(getAnnotationAnchorRanges(later).get("n1"), { from: note.from + shift, to: note.to + shift });
});

test("a doc editor's detached anchor is found again by a push of the same list, not by content alone", () => {
  const { earlier, highlight, note } = scrubbedAway(false);
  const later = pushContent(earlier, docOf(para(FOX)));
  assert.deepEqual(getHighlightPlaces(later), new Map([["h1", null]]));
  const repushed = later.apply(later.tr.setMeta(annotationHighlightKey, [highlight, note]));
  assert.deepEqual(getHighlightPlaces(repushed), new Map([["h1", highlight.from]]));
  assert.deepEqual(getAnnotationAnchorRanges(repushed).get("n1"), { from: note.from, to: note.to });
});

// A passage across blocks is found by a window of its own width, or one a
// boundary token wider, and by none narrower. An edit that reshapes it without
// touching its words (its second paragraph lifted out of a blockquote) leaves
// it tracked narrower than it is stored. A push back to the stored shape,
// lower down, is then found neither from the tracked range nor at the stored
// offsets, only by the whole document searched at the stored width: the
// search `fromColumnsAfter` must not skip.
test("a reading view's anchor tracked narrower than it is stored is found by a search at its stored width", () => {
  const LEAD = "Lead one.";
  const TAIL = "Tail two.";
  const stored = () => [para(LEAD), { type: "blockquote", content: [para(TAIL)] }];
  // LEAD's paragraph, then the blockquote's and its paragraph's opening tokens.
  const anchor: AnnotationAnchorInput = { id: "a1", from: 1, to: 1 + LEAD.length + 3 + TAIL.length, quotedText: `${LEAD} ${TAIL}` };
  for (const retryDetached of [true, false]) {
    const start = EditorState.create({ doc: docOf(...stored()), plugins: [plugin([anchor], retryDetached)] });
    assert.deepEqual(getAnnotationAnchorRanges(start).get("a1"), { from: anchor.from, to: anchor.to });

    const inTail = start.doc.resolve(anchor.to - 1);
    const lifted = start.apply(start.tr.lift(inTail.blockRange()!, 0));
    assert.deepEqual(getAnnotationAnchorRanges(lifted).get("a1"), { from: anchor.from, to: anchor.to - 1 });

    const above = "A line above.";
    const back = pushContent(lifted, docOf(para(above), ...stored()));
    const shift = above.length + 2;
    assert.deepEqual(
      getAnnotationAnchorRanges(back).get("a1"),
      retryDetached ? { from: anchor.from + shift, to: anchor.to + shift } : undefined,
    );
  }
});

// The version an anchor was made on, reached from one where it sat elsewhere:
// the passage is there twice, so no search from the tracked range can choose,
// and only the stored offsets say which. An anchor push starts a detached
// anchor from them; so does the content push that detached it.
test("a reading view's anchor the search can't follow is found by its stored columns in the same push", () => {
  const twice = () => docOf(para(FOX), para(FOX));
  const anchor: AnnotationAnchorInput = { id: "a1", ...foxAt(1) };
  for (const retryDetached of [true, false]) {
    const start = EditorState.create({ doc: twice(), plugins: [plugin([anchor], retryDetached)] });
    // A version with the passage once, where neither copy was: followed there.
    const once = pushContent(start, docOf(para("xx"), para(FOX)));
    const moved = foxAt(0).from + "xx".length + 2;
    assert.deepEqual(getAnnotationAnchorRanges(once).get("a1"), { from: moved, to: moved + anchor.quotedText.length });
    // Back to the version it was made on.
    const back = pushContent(once, twice());
    assert.deepEqual(getAnnotationAnchorRanges(back).get("a1"), retryDetached ? { from: anchor.from, to: anchor.to } : undefined);
  }
});
