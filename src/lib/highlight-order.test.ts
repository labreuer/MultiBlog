import { test } from "node:test";
import assert from "node:assert/strict";
import { highlightPlace, orderHighlights, type HighlightPositions } from "./highlight-order";

// docs/HIGHLIGHTS.md, "Positions": what a body's report says about each
// highlight, and the byline list's order built from it.

const h = (id: string, noteId: string | null = null) => ({ id, noteId });

test("a body's report places a highlight, loses it, or says nothing about it", () => {
  const positions: HighlightPositions = new Map([
    ["", new Map([["placed", 40], ["gone", null]])],
    ["note1", new Map([["inNote", 3]])],
  ]);
  assert.equal(highlightPlace(positions, h("placed")), 40);
  assert.equal(highlightPlace(positions, h("gone")), "lost");
  // Left out of its body's report: made while the doc was scrubbed.
  assert.equal(highlightPlace(positions, h("madeWhileScrubbed")), null);
  assert.equal(highlightPlace(positions, h("inNote", "note1")), 3);
  // Its body never reported (a collapsed card): not lost, only not yet placed.
  assert.equal(highlightPlace(positions, h("collapsed", "note2")), null);
  // Position 0 is a place, not a missing one.
  assert.equal(highlightPlace(new Map([["", new Map([["first", 0]])]]), h("first")), 0);
});

test("the list is the doc's in text order, then each note's in the notes' order, then the lost", () => {
  const positions: HighlightPositions = new Map([
    ["", new Map<string, number | null>([["docLate", 90], ["docEarly", 10], ["docGone", null]])],
    ["noteA", new Map([["aLate", 50], ["aEarly", 5]])],
    ["noteB", new Map([["b", 1]])],
  ]);
  // In the order they were made.
  const made = [
    h("aLate", "noteA"),
    h("docGone"),
    h("b", "noteB"),
    h("docLate"),
    h("aEarly", "noteA"),
    h("docEarly"),
    h("unplacedDoc"),
    h("inUnlistedNote", "noteZ"),
  ];
  const { placed, lost } = orderHighlights(made, ["noteA", "noteB"], (x) => highlightPlace(positions, x));
  assert.deepEqual(
    placed.map((x) => x.id),
    ["docEarly", "docLate", "unplacedDoc", "aEarly", "aLate", "b", "inUnlistedNote"],
  );
  assert.deepEqual(
    lost.map((x) => x.id),
    ["docGone"],
  );
});

test("highlights not yet placed keep the order they were made in", () => {
  const made = [h("third"), h("first"), h("second")];
  const { placed, lost } = orderHighlights(made, [], () => null);
  assert.deepEqual(
    placed.map((x) => x.id),
    ["third", "first", "second"],
  );
  assert.deepEqual(lost, []);
});
