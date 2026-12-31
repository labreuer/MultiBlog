import type { Node as PMNode } from "@tiptap/pm/model";

// Every from..from+width window whose text is quotedText exactly: the search
// for when stored offsets no longer land where they did (PLAN.md §12i/§13f),
// in ascending order of `from`. A window of the quote's own length can't
// match across a block boundary (a paragraph break is more than one position
// and one separator), unless the caller knows the width in positions the
// quote last spanned and passes it, which is how resolveAnchorInDoc re-finds
// a multi-block anchor.
//
// Shared by every surface that asks "find the quote again" (the anchor
// resolve, a pending selection, a doc link, the collab server's mark), on a
// live editor's `state.doc` or a node built server-side, so they can't drift
// on the answer.
//
// **What a match is, is `textBetween`'s to say**: every range returned was
// read with it and compared. The flattened text below only chooses which
// windows are read. Reading every window costs a walk from the node's start
// each, which is 60ms a quote in a 120,000-character doc; the flattened text
// names the few windows that can match, in one pass over the node.
//
// Why those windows are all of them. A range's text is a slice of the whole
// node's: `textBetween` walks the same nodes in the same order and puts a
// separator before each textblock but the first it meets, so the range's text
// is the whole text from the range's first character on. So a matching window
// is an occurrence of the quote in the whole text, and it holds every
// character of that occurrence: the window reaches at most `width - 1`
// positions back from any one of them. The character used is the quote's
// first that isn't a space, since a space in the whole text may be a
// separator, which has no position.
//
// docs/COLLAB.md §4 rejects flattening the document and mapping a match back
// to a range, for resting `textBetween(from, to) === quotedText` on a mirror
// of how `textBetween` separates blocks. Nothing here mirrors that: the
// separators are `textBetween`'s own (`flatTextOf`), and no range comes from
// the map.
export function findQuoteOccurrences(
  node: PMNode,
  quotedText: string,
  width: number = quotedText.length,
): { from: number; to: number }[] {
  return occurrencesByFlatText(node, quotedText, width) ?? occurrencesByScan(node, quotedText, width);
}

/** Every window, read. What `occurrencesByFlatText` answers too, where it answers. */
function occurrencesByScan(node: PMNode, quotedText: string, width: number): { from: number; to: number }[] {
  const occurrences: { from: number; to: number }[] = [];
  const size = node.content.size;
  for (let from = 0; from + width <= size; from++) {
    if (node.textBetween(from, from + width, " ") === quotedText) {
      occurrences.push({ from, to: from + width });
    }
  }
  return occurrences;
}

// Null where it has no answer and the scan must give one: a quote of spaces
// alone, a node `flatTextOf` can't describe, or more windows to read than the
// scan reads (a short common quote with a wide range).
function occurrencesByFlatText(node: PMNode, quotedText: string, width: number): { from: number; to: number }[] | null {
  const anchor = quotedText.search(/[^ ]/);
  if (anchor < 0 || width <= 0) return null;
  const flat = flatTextOf(node);
  if (!flat) return null;
  const size = node.content.size;
  const starts = new Set<number>();
  let reads = 0;
  for (let at = flat.text.indexOf(quotedText); at !== -1; at = flat.text.indexOf(quotedText, at + 1)) {
    const pos = flat.positions[at + anchor];
    const last = Math.min(pos, size - width);
    for (let from = Math.max(0, pos - width + 1); from <= last; from++) {
      if (starts.has(from)) continue;
      if (++reads > size) return null;
      if (node.textBetween(from, from + width, " ") === quotedText) starts.add(from);
    }
  }
  return [...starts].sort((a, b) => a - b).map((from) => ({ from, to: from + width }));
}

/** A node's whole text as `textBetween` gives it with a space between blocks, and where each character of it is. */
export type FlatText = {
  text: string;
  /** By index into `text`: the position of the text or leaf node the character is from, or -1 for a separator. */
  positions: Int32Array;
};

// Never in stored text (Postgres takes no NUL), so in the whole text it is a
// separator and nothing else.
const SEPARATOR = "\u0000";

// A node is immutable, so its text is too. Held only as long as the node is.
const flatTexts = new WeakMap<PMNode, FlatText | null>();

/**
 * The node's flattened text, or null when this can't account for it.
 *
 * The text and its separators are `textBetween`'s. What is added is where
 * each character came from: the text and leaf nodes in document order, laid
 * against that text character by character. A character that doesn't agree
 * (a leaf whose text is found some other way, a NUL in the text itself) makes
 * the answer null, never a wrong position.
 */
export function flatTextOf(node: PMNode): FlatText | null {
  const cached = flatTexts.get(node);
  if (cached !== undefined) return cached;
  const marked = node.textBetween(0, node.content.size, SEPARATOR);
  const positions = new Int32Array(marked.length).fill(-1);
  let at = 0;
  let agrees = true;
  node.descendants((child, pos) => {
    if (!agrees) return false;
    const text = child.isText ? child.text! : child.isLeaf ? (child.type.spec.leafText?.(child) ?? "") : "";
    for (let i = 0; i < text.length; i++) {
      while (marked[at] === SEPARATOR) at++;
      if (marked[at] !== text[i]) {
        agrees = false;
        return false;
      }
      positions[at++] = child.isText ? pos + i : pos;
    }
    return true;
  });
  while (marked[at] === SEPARATOR) at++;
  const flat = agrees && at === marked.length ? { text: marked.replaceAll(SEPARATOR, " "), positions } : null;
  flatTexts.set(node, flat);
  return flat;
}
