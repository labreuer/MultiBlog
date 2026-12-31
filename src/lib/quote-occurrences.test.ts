import { test } from "node:test";
import assert from "node:assert/strict";
import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { findQuoteOccurrences, flatTextOf } from "./quote-occurrences";
import { pmDocContentSchema } from "./tiptap-schema";

// `findQuoteOccurrences` reads only the windows the flattened text names, and
// its answer has to be the one reading every window gives. That is a claim
// about every document shape, so it is tested as one: for every range of each
// document below, the range's own text is searched for at both widths a
// caller passes (the quote's length and the range's), against the scan
// written out here.

function scan(node: PMNode, quotedText: string, width: number): { from: number; to: number }[] {
  const found: { from: number; to: number }[] = [];
  for (let from = 0; from + width <= node.content.size; from++) {
    if (node.textBetween(from, from + width, " ") === quotedText) found.push({ from, to: from + width });
  }
  return found;
}

const text = (value: string): JSONContent => ({ type: "text", text: value });
const para = (...content: (JSONContent | string)[]): JSONContent => ({
  type: "paragraph",
  ...(content.length > 0 ? { content: content.map((c) => (typeof c === "string" ? text(c) : c)) } : {}),
});
const chip = (iid: string, userId: string): JSONContent => ({ type: "entityChip", attrs: { kind: "mention", iid, data: { userId } } });
const item = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });
const cell = (type: "tableCell" | "tableHeader", ...content: JSONContent[]): JSONContent => ({ type, content });
const docOf = (...blocks: JSONContent[]) => pmDocContentSchema.nodeFromJSON({ type: "doc", content: blocks });

const DOCS: Record<string, PMNode> = {
  // Repeats, a repeat across a break, empty paragraphs, spaces at the edges of a block and doubled inside one.
  paragraphs: docOf(para("the cat the cat"), para(), para(" the cat "), para(), para(), para("a  b the"), para("cat a b")),
  // Blocks inside blocks, and the leaves: a break and a rule with no text, a chip with one character of it.
  nested: docOf(
    { type: "heading", attrs: { level: 2 }, content: [text("On it")] },
    { type: "blockquote", content: [para("On it, "), para("it is")] },
    { type: "horizontalRule" },
    {
      type: "bulletList",
      content: [item(para("it"), { type: "orderedList", content: [item(para("is on")), item(para())] }), item(para("on", { type: "hardBreak" }, "it"))],
    },
    { type: "codeBlock", content: [text("it\n is")] },
    para("by ", chip("i1", "u1"), " and ", chip("i2", "u2"), chip("i3", "u1")),
    para(chip("i4", "u1")),
  ),
  table: docOf(
    para("a b"),
    {
      type: "table",
      content: [
        { type: "tableRow", content: [cell("tableHeader", para("a")), cell("tableHeader", para("b"))] },
        { type: "tableRow", content: [cell("tableCell", para("a b"), para("b")), cell("tableCell", para())] },
      ],
    },
    para("b a"),
  ),
};

for (const [name, doc] of Object.entries(DOCS)) {
  test(`every range's text is found where a scan finds it: ${name}`, () => {
    const size = doc.content.size;
    const asked = new Set<string>();
    for (let from = 0; from < size; from++) {
      for (let to = from + 1; to <= size; to++) {
        const quote = doc.textBetween(from, to, " ");
        for (const width of [quote.length, to - from]) {
          const key = `${width}:${quote}`;
          if (!quote || asked.has(key)) continue;
          asked.add(key);
          assert.deepEqual(findQuoteOccurrences(doc, quote, width), scan(doc, quote, width), `${JSON.stringify(quote)} at width ${width}`);
        }
      }
    }
    assert.ok(asked.size > 100);
  });

  test(`the flattened text is textBetween's, each character where its node is: ${name}`, () => {
    const flat = flatTextOf(doc);
    if (!flat) return assert.fail("a document of this schema has a flattened text");
    assert.equal(flat.text, doc.textBetween(0, doc.content.size, " "));
    for (let i = 0; i < flat.text.length; i++) {
      const pos: number = flat.positions[i];
      if (pos === -1) assert.equal(flat.text[i], " ");
      else assert.equal(doc.textBetween(pos, pos + 1, " "), flat.text[i]);
    }
  });
}

test("a quote that is nowhere is found nowhere", () => {
  assert.deepEqual(findQuoteOccurrences(DOCS.paragraphs, "the dog"), []);
  assert.deepEqual(findQuoteOccurrences(DOCS.paragraphs, "the cat", 500), []);
});

test("a quote of spaces alone is still answered", () => {
  for (const [quote, width] of [[" ", 1], [" ", 2], [" ", 4], ["  ", 2], ["  ", 4]] as const) {
    assert.deepEqual(findQuoteOccurrences(DOCS.paragraphs, quote, width), scan(DOCS.paragraphs, quote, width), `${JSON.stringify(quote)} at width ${width}`);
  }
});

test("a short quote at a wide width is still answered", () => {
  const doc = docOf(...Array.from({ length: 30 }, () => para("a a a a")));
  assert.deepEqual(findQuoteOccurrences(doc, "a", 1).length, 120);
  for (const width of [3, 9, 40, doc.content.size]) {
    assert.deepEqual(findQuoteOccurrences(doc, "a a a a", width), scan(doc, "a a a a", width), `width ${width}`);
    assert.deepEqual(findQuoteOccurrences(doc, "a", width), scan(doc, "a", width), `"a" at width ${width}`);
  }
});

test("text holding the separator's own character has no flattened text, and is still answered", () => {
  const doc = docOf(para("one\u0000two"), para("two one"));
  assert.equal(flatTextOf(doc), null);
  for (const quote of ["one", "two", "one\u0000two", "two two"]) {
    assert.deepEqual(findQuoteOccurrences(doc, quote), scan(doc, quote, quote.length), JSON.stringify(quote));
  }
});
