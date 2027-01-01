"use server";

import type { Node as PMNode } from "@tiptap/pm/model";
import { auth } from "@/lib/auth";
import { actorFromSessionUser, type Actor } from "@/lib/actor";
import { ApiError } from "@/lib/api/errors";
import { captureAnchorWithBody, docRangeAnchorColumns, ydocRangeAnchorColumns } from "@/lib/anchors/capture";
import { parentSettledMark } from "@/lib/annotation-settle";
import { resolveCaptureStamp, scrubbedCaptureStamp } from "@/lib/capture-stamp";
import { highlightsByIds, type HighlightView } from "@/lib/highlight-data";
import {
  assertMayHighlightDoc,
  assertMayHighlightNote,
  createHighlights,
  type HighlightAnchorRow,
  removeHighlights,
  setHighlightColor,
  setHighlightNote,
} from "@/lib/highlight-write";
import { parseHighlightColor } from "@/lib/highlight-color";
import { annotationContentExtensions, docContentExtensions, pmAnnotationContentSchema, pmDocContentSchema } from "@/lib/tiptap-schema";
import { ydocIdForAnnotation, ydocIdForDoc } from "@/lib/ydoc-names";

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

/** The most ids one removal takes. A longer list is told how far it got, and sends the rest. */
const REMOVE_BATCH = 1000;

/** A selection out of whatever JSON the client sent: named fields only, never a Prisma write's data. */
function partOf(part: unknown): { from: number; to: number; quotedText: string } {
  const given = typeof part === "object" && part !== null ? (part as Record<string, unknown>) : {};
  return {
    from: Number(given.from),
    to: Number(given.to),
    quotedText: typeof given.quotedText === "string" ? given.quotedText : "",
  };
}

/**
 * Writes one captured passage as the actor's highlight, and answers it as the
 * surface lists it. `body` is what it was captured in, where `createHighlights`
 * looks for one of the owner's already on the passage.
 */
async function saved(actor: Actor, anchor: HighlightAnchorRow, body: PMNode, color: unknown): Promise<{ highlight?: HighlightView; error?: string }> {
  const created = await createHighlights(actor, [{ anchor, note: null, color: parseHighlightColor(color) ?? null, body }]);
  const [highlight] = await highlightsByIds(created.ownerId, created.ids);
  return highlight ? { highlight } : { error: "The highlight was saved but couldn't be read back; reload to see it." };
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
  try {
    await assertMayHighlightDoc(actor, docId);
    const ydocId = ydocIdForDoc(docId);
    const stamp =
      (await scrubbedCaptureStamp(actor, docId, scrubUpdateId)) ??
      (await resolveCaptureStamp(ydocId, typeof atVersion === "string" ? atVersion : undefined));
    if (stamp === null) return { error: "This document can't be highlighted yet." };
    const found = await captureAnchorWithBody({
      ydocId,
      throughUpdateId: stamp,
      extensions: docContentExtensions,
      schema: pmDocContentSchema,
      ...partOf(part),
    });
    if (!found) {
      return { error: "The selected passage couldn't be highlighted — the document may have changed under the selection." };
    }
    return await saved(actor, docRangeAnchorColumns(docId, found.captured, stamp), found.body, color);
  } catch (err) {
    return refusal(err);
  }
}

/**
 * Highlights one selection in a note's body, as `addHighlight` does one in a
 * doc's text. The stamp is the note's newest settled version, which is what
 * its reader is shown (`parentSettledMark`, an anchored reply's own rule), so
 * the client has no version to send. A card still showing an earlier one has
 * its passage re-found in the newest, or refused.
 */
export async function addNoteHighlight(
  noteId: string,
  part: { from: number; to: number; quotedText: string },
  color?: string,
): Promise<{ highlight?: HighlightView; error?: string }> {
  const actor = await sessionActor();
  if (typeof noteId !== "string" || noteId === "") throw new Error("Malformed annotation.");
  try {
    await assertMayHighlightNote(actor, noteId);
    const stamp = await parentSettledMark(noteId);
    if (stamp === null) return { error: "This annotation can't be highlighted yet." };
    const found = await captureAnchorWithBody({
      ydocId: ydocIdForAnnotation(noteId),
      throughUpdateId: stamp,
      extensions: annotationContentExtensions,
      schema: pmAnnotationContentSchema,
      ...partOf(part),
    });
    if (!found) {
      return { error: "The selected passage couldn't be highlighted — the annotation may have changed since this page loaded." };
    }
    return await saved(actor, ydocRangeAnchorColumns({ kind: "annotation", id: noteId }, found.captured, stamp), found.body, color);
  } catch (err) {
    return refusal(err);
  }
}

/**
 * Remove, or Clear all: removes the viewer's highlights among `ids` in this
 * doc and the notes on it. The ids are the list the viewer was shown, never "every one in the
 * doc", so a highlight made since the page loaded stays. One call takes the
 * first `REMOVE_BATCH` of them and answers how many that was (`taken`), for
 * the caller to send the rest: a list cut short without saying so would leave
 * highlights the surface has already taken off its list.
 */
export async function removeHighlightsInDoc(docId: string, ids: string[]): Promise<{ taken: number }> {
  const actor = await sessionActor();
  if (typeof docId !== "string" || docId === "" || !Array.isArray(ids)) return { taken: 0 };
  const batch: unknown[] = ids.slice(0, REMOVE_BATCH);
  await removeHighlights(
    actor,
    batch.filter((id): id is string => typeof id === "string" && id !== ""),
    { docId },
  );
  return { taken: batch.length };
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
