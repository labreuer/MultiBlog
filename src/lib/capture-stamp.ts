import type { Actor } from "@/lib/actor";
import { canUserSeeDocHistory } from "@/lib/doc-authz";
import { isDocVersion } from "@/lib/doc-state";
import { parseUpdateId } from "@/lib/diff-side";
import { resolveUpdateIdForSnapshot } from "@/lib/ydoc-version";
import { ydocStore } from "../../server/ydoc-store";

/**
 * The coordinate system a doc passage's offsets are about to be expressed in
 * (§20b: the stamp and the target live on the same row), for a selection made
 * in a reading view. The client's own version wins when it sent one — it
 * names what the reader was looking at — with the log's tail as the fallback,
 * exactly `postAnnotation`'s §13q order. A failure to resolve the client's
 * version degrades to the tail rather than failing the write:
 * `captureAnchorInYdoc` re-derives against whatever is stamped, so the row
 * stays self-consistent either way. Null when the ydoc has no log at all.
 *
 * Anchored-link parts and highlights both take theirs here.
 */
export async function resolveCaptureStamp(ydocId: string, atVersion: string | undefined): Promise<bigint | null> {
  if (atVersion) {
    try {
      const resolved = await resolveUpdateIdForSnapshot(ydocId, Buffer.from(atVersion, "base64"));
      return resolved.updateId;
    } catch (err) {
      console.error(`[capture-stamp] couldn't resolve the client's version for ${ydocId}:`, err);
    }
  }
  return ydocStore.maxUpdateId(ydocId);
}

/**
 * The stamp for a selection made in a reading view scrubbed to an earlier
 * version (docs/DOCS.md, the scrub bar): the `ydoc_update` id the view was
 * showing, which the client sends as a decimal string. Its offsets were
 * measured in that version's body, and the live version `atVersion` names
 * would put them on whatever sits there now. `postAnnotation`'s
 * `ydocUpdateId` serves the same case.
 *
 * Null, for the caller to fall back to `resolveCaptureStamp`, unless the
 * actor may see this doc's history **and then** the id is in its log — in
 * that order (docs/FORKS.md, "Asking whether a version exists before whether
 * the viewer may see it"), so a viewer without the history learns nothing
 * about which ids the log holds: every id they send is ignored alike.
 */
export async function scrubbedCaptureStamp(actor: Actor, docId: string, updateId: unknown): Promise<bigint | null> {
  // A bigint the database can hold, or a larger one would be a 500 from the query below.
  const id = typeof updateId === "string" ? parseUpdateId(updateId) : null;
  if (id === null) return null;
  if (!(await canUserSeeDocHistory(actor.userId, actor.role, docId))) return null;
  return (await isDocVersion(docId, id)) ? id : null;
}
