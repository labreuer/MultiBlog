import type * as Y from "yjs";
import type { Extensions } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { chipInputsForBody } from "../entity-chips/context";
import { chipsInJSON } from "../entity-chips/renderings";
import { chipStylesOf } from "../entity-chips/settings";
import { chipLabels } from "../entity-chips/text";
import { parsePdfTarget, type PdfTarget } from "../pdf-anchor";
import { storedPageText } from "../pdf-page-text";
import { materializeYdocAt } from "../ydoc-snapshot";
import { Prisma } from "@/generated/prisma/client";
import type { ChipRecord } from "./chips";
import { captureAnchorInNode } from "./capture-node";
import type { DocRangeSelector } from "./selector";
import { targetToColumns } from "./target";

export { captureAnchorInNode } from "./capture-node";

/**
 * A passage captured in a ydoc as every anchor table's columns hold it
 * (§20b): the doc or annotation whose ydoc it is as the one target, the
 * `DOC_RANGE` selector, and the stamp, in that ydoc's log, the offsets are in.
 * One builder for every consumer, so a link part and a highlight can't come to
 * store the same capture two ways.
 */
export function ydocRangeAnchorColumns(
  target: { kind: "doc" | "annotation"; id: string },
  captured: { from: number; to: number; quotedText: string; selector: DocRangeSelector },
  stamp: bigint,
) {
  return {
    ...targetToColumns(target),
    selectorKind: "DOC_RANGE" as const,
    anchorFrom: captured.from,
    anchorTo: captured.to,
    quotedText: captured.quotedText,
    selector: captured.selector as unknown as Prisma.InputJsonValue,
    ydocUpdateId: stamp,
  };
}

/** `ydocRangeAnchorColumns` for a passage of a doc. */
export function docRangeAnchorColumns(
  docId: string,
  captured: { from: number; to: number; quotedText: string; selector: DocRangeSelector },
  stamp: bigint,
) {
  return ydocRangeAnchorColumns({ kind: "doc", id: docId }, captured, stamp);
}

/**
 * A chip record list as `annotation.anchor_chips` holds it: null for a
 * passage with no chip, so "has a record" is one test in SQL.
 */
export function chipRecordsColumn(chips: readonly ChipRecord[] | null | undefined): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return chips && chips.length > 0 ? (chips as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
}

// PLAN.md §13o — what a ydoc-backed anchor actually stores, and the one place
// a `quoted_text` is ever written.
//
// **Server-only.** It reaches Postgres through `materializeYdocAt`, which is
// why `src/lib/anchors/index.ts` deliberately does not re-export it: the pure
// half of this library (resolve, target, selector, types) is imported by
// `annotation-highlight-extension.ts`, which ships to the browser, and a
// barrel that mixed the two would drag PrismaClient into the client bundle.
// Same split `avatar.ts`/`avatar-url.ts` already makes.
//
// PLAN.md §20h moved it here from src/lib/annotation-anchor-capture.ts. The
// only change is the name: it was never annotation-specific — every argument
// is about a ydoc and a range — and a `tag_anchor` row with a `DOC_RANGE`
// selector (PR 2) establishes its quote through this same call. The
// invariant below is what §20b means by "one integrity checker covers every
// anchor row in the system."
//
// **Resolved against the state `ydocUpdateId` names, not the live one.** That
// is the whole point of stamping it: the stored triple (anchorFrom, anchorTo,
// quotedText) is then true *by construction* of a document state anyone can
// reconstruct — replay to that update id and textBetween(from, to) is
// quotedText, forever, no matter what the doc does afterwards. Resolving
// against "now" instead would store a triple describing a state nothing
// records, which is exactly what makes COLLAB.md §7's materialize-and-diff
// repair unbuildable after the fact.
//
// The staleness that would normally make this a bad trade doesn't apply:
// `ydocOnChange` appends a `ydoc_update` row per Yjs update, not per store
// debounce, so the log's tail is within a websocket round trip of live — a
// different guarantee entirely from `Doc.proseJson`, which lags by seconds and
// must never be used to decide *where* anything is (CLAUDE.md, COLLAB.md's
// cross-cutting hazard).
//
// **The client's `quotedText` is a hint, never the stored value.** It is used
// only to verify — and if the document moved under the selection, to re-find —
// the range; what lands in the column is this process's own textBetween at
// whatever range that resolves to. So §12i's "the selected text is a request
// field only, never a column" still governs the trust boundary: a client that
// names text which isn't in the stamped state gets no anchor at all, not an
// anchor of its choosing. A client that names text which *is* there gets an
// annotation on that passage — indistinguishable from having selected it,
// which is why that residual isn't worth closing.
//
// Null means document-level: the annotation still posts, with no anchor. That
// is a state every surface already renders (§12h), not a failure.
export async function captureAnchorInYdoc(opts: {
  /** The ydoc the offsets are into — a doc's, or an annotation's own (§13p). */
  ydocId: string;
  /** The version stamp being written alongside; the state to resolve against. */
  throughUpdateId: bigint;
  /** Which schema decodes that ydoc — doc bodies and annotation bodies differ. */
  extensions: Extensions;
  schema: Schema;
  from: number;
  to: number;
  /** The client's own reading of its selection. Verification input only. */
  quotedText: string;
}): Promise<{ from: number; to: number; quotedText: string; selector: DocRangeSelector } | null> {
  return (await captureAnchorWithBody(opts))?.captured ?? null;
}

/**
 * `captureAnchorInYdoc`, and beside what it captured the body it was measured
 * in: the ydoc at the stamp, as a node. For a caller with more to ask of that
 * version than the one range, which a second replay would only rebuild
 * (`createHighlights` looks in it for the owner's earlier highlights).
 */
export async function captureAnchorWithBody(opts: Parameters<typeof captureAnchorInYdoc>[0]): Promise<{
  captured: { from: number; to: number; quotedText: string; selector: DocRangeSelector };
  body: PMNode;
} | null> {
  const { ydocId, throughUpdateId, extensions, schema, from, to, quotedText } = opts;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || !quotedText.trim()) {
    return null;
  }

  let doc: Y.Doc | null = null;
  try {
    doc = await materializeYdocAt(ydocId, throughUpdateId);
    const json = TiptapTransformer.extensions(extensions).fromYdoc(doc, "default");
    // Each chip's label as of now, for the records the selector keeps
    // (chips.ts). A body with no chip asks the database nothing.
    const labels = chipsInJSON(json).length > 0 ? chipLabels(json, await chipInputsForBody(json, chipStylesOf(doc))) : undefined;
    const body = schema.nodeFromJSON(json);
    const captured = captureAnchorInNode(body, from, to, quotedText, labels);
    return captured && { captured, body };
  } catch (err) {
    // Best-effort, same stance applyAnnotationMark takes on an unreachable
    // collab server: the annotation row is valid either way, and posting
    // document-level is a state the reader already understands. Logged
    // because "my annotation lost its quote" is otherwise indistinguishable
    // from a rendering bug.
    console.error(`[anchor] couldn't resolve an anchor in ${ydocId}@${throughUpdateId}:`, err);
    return null;
  } finally {
    doc?.destroy();
  }
}

/**
 * The `PDF_TEXT` capture — the file-side counterpart of the ydoc capture
 * above, and from PR 2 the one place a PDF anchor's `quote.exact` is ever
 * written, for `annotation.pdf_target` and `tag_anchor.selector` alike.
 *
 * Same trust boundary as the ydoc path (§12i via §19): the client's blob is
 * parsed, never believed. The page text *this server* extracted — at the
 * same `textVersion` the client measured against, at upload or on first use
 * if the version predates it (src/lib/pdf-page-text.ts) — is sliced at
 * the client's offsets and kept only if it matches the client's own reading.
 * A mismatch (a stale normaliser after a deploy mid-session, say) keeps the
 * quads, which are version-independent, and drops the quote rather than
 * storing text the offsets don't describe. Null means the blob didn't parse
 * at all — there is no anchor in it to keep.
 *
 * No stamp, no re-resolution: a version's sha256 is its identity, so there
 * is no state to replay a PDF anchor against (§19, docs/PDF.md §4). The
 * caller stores `fileVersionId` beside the target it gets back.
 */
export async function capturePdfTextAnchor(opts: {
  /** The version whose sheets the target was measured on (docs/PDF.md §13); never a file's id. */
  fileVersionId: string;
  rawTarget: unknown;
}): Promise<{ target: PdfTarget; quotedText: string; fileVersionId: string } | null> {
  const target = parsePdfTarget(opts.rawTarget);
  if (!target) return null;

  let quotedText = "";
  if (target.position) {
    const pageText = await storedPageText(opts.fileVersionId, target.pageIndex, target.textVersion);
    if (pageText !== null) {
      const slice = pageText.slice(target.position.start, target.position.end);
      quotedText = slice === target.quote.exact ? slice : "";
    }
  }

  // Whatever the quote came to, the stored target carries the server's answer
  // rather than the client's, so the row cannot disagree with itself.
  // The version rides with the target it was verified against, so a writer
  // stores the pair and can't stamp another version beside these quads.
  return { target: { ...target, quote: { ...target.quote, exact: quotedText } }, quotedText, fileVersionId: opts.fileVersionId };
}
