"use server";

import { auth } from "@/lib/auth";
import { actorFromSessionUser } from "@/lib/actor";
import { ApiError } from "@/lib/api/errors";
import { captureAnchorInYdoc, docRangeAnchorColumns } from "@/lib/anchors/capture";
import { resolveCaptureStamp, scrubbedCaptureStamp } from "@/lib/capture-stamp";
import { highlightsByIds, type HighlightView } from "@/lib/highlight-data";
import { assertMayHighlightDoc, createHighlights, removeHighlights, setHighlightColor, setHighlightNote } from "@/lib/highlight-write";
import { parseHighlightColor } from "@/lib/highlight-color";
import { docContentExtensions, pmDocContentSchema } from "@/lib/tiptap-schema";
import { ydocIdForDoc } from "@/lib/ydoc-names";

// docs/HIGHLIGHTS.md — the reading view's front door onto
// src/lib/highlight-write.ts, which holds the gate and the owner rule; the
// MCP server's highlight tools are the other.
//
// **No revalidatePath anywhere, deliberately**, as in anchored-links.ts: the
// reading routes are per-request dynamic, and the surface keeps its own list,
// so each action answers with what the list needs and nothing is refreshed.

async function sessionActor() {
  const session = await auth();
  if (!session?.user) throw new Error("Unauthorized.");
  return actorFromSessionUser(session.user);
}

/** A refusal the surface shows, as `{ error }`; anything else is thrown. */
function refusal(err: unknown): { error: string } {
  if (err instanceof ApiError) return { error: err.message };
  throw err;
}

/** A list of ids as a client sent it, or none: never more than a page could show. */
function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && id !== "").slice(0, 1000);
}

/**
 * Highlights one selection in a doc, captured and verified *now* against the
 * version it was read at (§12i's trust rule: what lands in `quoted_text` is
 * this server's reading of the stamped state, never the client's), and
 * answers the new highlight as the surface lists it.
 */
export async function addHighlight(
  docId: string,
  part: { from: number; to: number; quotedText: string },
  /** PLAN.md §13q — the live document version the range was measured against, base64. */
  atVersion?: string,
  /** The `ydoc_update` id a scrubbed view was showing, when it was scrubbed (`scrubbedCaptureStamp`). */
  scrubUpdateId?: string,
  /**
   * The color this tab last picked, from its session storage: a convenience
   * the browser keeps, so one that doesn't parse is the yellow, not a refusal.
   */
  color?: string,
): Promise<{ highlight?: HighlightView; error?: string }> {
  const actor = await sessionActor();
  if (typeof docId !== "string" || docId === "") throw new Error("Malformed doc.");
  // Named fields only: what a client sends is never a Prisma write's data.
  const from = Number(part?.from);
  const to = Number(part?.to);
  const quotedText = typeof part?.quotedText === "string" ? part.quotedText : "";
  try {
    await assertMayHighlightDoc(actor, docId);
    const ydocId = ydocIdForDoc(docId);
    const stamp =
      (await scrubbedCaptureStamp(actor, docId, scrubUpdateId)) ??
      (await resolveCaptureStamp(ydocId, typeof atVersion === "string" ? atVersion : undefined));
    if (stamp === null) return { error: "This document can't be highlighted yet." };
    const captured = await captureAnchorInYdoc({
      ydocId,
      throughUpdateId: stamp,
      extensions: docContentExtensions,
      schema: pmDocContentSchema,
      from,
      to,
      quotedText,
    });
    if (!captured) {
      return { error: "The selected passage couldn't be highlighted — the document may have changed under the selection." };
    }
    const created = await createHighlights(actor, [
      { anchor: docRangeAnchorColumns(docId, captured, stamp), note: null, color: parseHighlightColor(color) ?? null },
    ]);
    const [highlight] = await highlightsByIds(created.ownerId, created.ids);
    return highlight ? { highlight } : { error: "The highlight was saved but couldn't be read back; reload to see it." };
  } catch (err) {
    return refusal(err);
  }
}

/**
 * Done, or Clear all: removes the viewer's highlights among `ids` in this
 * doc. The ids are the list the viewer was shown, never "every one in the
 * doc", so a highlight made since the page loaded stays.
 */
export async function removeHighlightsInDoc(docId: string, ids: string[]): Promise<void> {
  const actor = await sessionActor();
  if (typeof docId !== "string" || docId === "") return;
  await removeHighlights(actor, idList(ids), docId);
}

/** Sets or clears one of the viewer's highlights' note. */
export async function editHighlightNote(id: string, note: string): Promise<{ error?: string }> {
  const actor = await sessionActor();
  if (typeof id !== "string" || id === "") throw new Error("Malformed highlight.");
  try {
    await setHighlightNote(actor, id, typeof note === "string" ? note : null);
    return {};
  } catch (err) {
    return refusal(err);
  }
}

/** Sets one of the viewer's highlights' color, and answers it as stored. */
export async function editHighlightColor(id: string, color: string | null): Promise<{ color?: string | null; error?: string }> {
  const actor = await sessionActor();
  if (typeof id !== "string" || id === "") throw new Error("Malformed highlight.");
  try {
    return { color: await setHighlightColor(actor, id, color) };
  } catch (err) {
    return refusal(err);
  }
}
