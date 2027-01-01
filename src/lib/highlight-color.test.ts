import { test } from "node:test";
import assert from "node:assert/strict";
import { highlightLayer, highlightPaint, parseHighlightColor } from "./highlight-color";

// docs/HIGHLIGHTS.md, "Color": a stored color reaches a style attribute only
// through highlightPaint, so what it accepts is the point.

test("the yellow is stored as null, however it arrives", () => {
  for (const raw of [null, undefined, "", "yellow", "Yellow", "YELLOW"]) assert.equal(parseHighlightColor(raw), null);
});

test("a preset is stored by its name, and a picked color in lower case", () => {
  assert.equal(parseHighlightColor("green"), "green");
  assert.equal(parseHighlightColor("PINK"), "pink");
  assert.equal(parseHighlightColor("#A1b2C3"), "#a1b2c3");
});

test("anything else is refused", () => {
  for (const raw of [
    "red",
    "#abc",
    "#abcdef0",
    "abcdef",
    " #abcdef",
    "#abcdef;background:url(x)",
    "var(--highlight)",
    "rgb(1 2 3)",
    42,
    {},
  ]) {
    assert.equal(parseHighlightColor(raw), undefined, JSON.stringify(raw));
  }
});

test("a paint is a token or a color-mix of a checked hex, and junk paints yellow", () => {
  assert.equal(highlightPaint(null), "var(--highlight)");
  assert.equal(highlightPaint("blue"), "var(--highlight-blue)");
  assert.equal(highlightPaint("#a1b2c3"), "color-mix(in srgb, #a1b2c3 var(--highlight-custom-strength), transparent)");
  assert.equal(highlightPaint("#abcdef;background:url(x)"), "var(--highlight)");
  assert.equal(highlightLayer("green"), "linear-gradient(var(--highlight-green), var(--highlight-green))");
});
