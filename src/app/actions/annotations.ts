"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canUserReadDoc } from "@/lib/doc-authz";
import { canUserAccessAnnotationYdoc, canUserEditAnnotationBody } from "@/lib/annotation-authz";
import { STALE_EDIT_SESSION_MS } from "@/lib/edit-grace";
import { canUserReadFile } from "@/lib/file-authz";
import {
  applyAnnotationMark,
  flushAnnotationCache,
  replaceAnnotationBody,
} from "@/lib/annotation-admin";
import { docTitleOrFallback } from "@/lib/doc-title";
import { sendMail } from "@/lib/mail";
import { appUrl } from "@/lib/app-url";
import { seedAnnotationYdoc } from "@/lib/annotation-ydoc-seed";
import { mintAnnotationConnection, type AnnotationConnectionBundle } from "@/lib/annotation-connection";
import { decodeAnnotationBody, decodeAnnotationSnapshot } from "@/lib/annotation-body";
import {
  annotationRevalidationPaths,
  requireDocAnnotationId,
  type AnnotationTarget,
} from "@/lib/annotation-container";
import { captureAnchorInYdoc, capturePdfTextAnchor, chipRecordsColumn } from "@/lib/anchors/capture";
import type { ChipRecord } from "@/lib/anchors";
import { parsePdfTarget, type PdfTarget } from "@/lib/pdf-anchor";
import { pdfAnnotationEntriesFor, type OtherVersionNote } from "@/lib/pdf-annotation-entries";
import type { WorklistItem } from "@/lib/file-note-move";
import { getOwnFileDraftAnnotations, type OwnDraft } from "@/lib/annotation-data";
import type { PdfAnnotationEntry } from "@/components/pdf/PdfAnnotationPanel";
import { resolveUpdateIdForSnapshot } from "@/lib/ydoc-version";
import { materializeYdocAt } from "@/lib/ydoc-snapshot";
import {
  annotationContentExtensions,
  docContentExtensions,
  pmAnnotationContentSchema,
  pmDocContentSchema,
} from "@/lib/tiptap-schema";
import { ydocIdForAnnotation, ydocIdForDoc } from "@/lib/ydoc-names";
import { ydocStore } from "../../../server/ydoc-store";
import { Prisma } from "@/generated/prisma/client";
import type { Role } from "@/generated/prisma/enums";
import { settleBulk, type BulkResult } from "@/lib/bulk-result";
import { displayNameOf } from "@/lib/display-name";
import { parentSettledMark, settleAnnotationBody, writeSettledBody, type SettledBody } from "@/lib/annotation-settle";
import { annotationHistoryFor, type AnnotationVersion } from "@/lib/annotation-history";
import { actorFromSessionUser } from "@/lib/actor";
import type { JSONContent } from "@tiptap/core";
import { chipInputsForBodies, chipInputsForBody } from "@/lib/entity-chips/context";
import { chipsInJSON } from "@/lib/entity-chips/renderings";
import type { ChipInputs } from "@/lib/entity-chips/types";
import { setAnnotationDeleted } from "@/lib/annotation-manage";
import { CaptureRefused, assertCaptureVersion, assertDraftOnVersion, noteVersions } from "@/lib/file-version-data";
import { CAPTURE_RELOAD_MESSAGE, parseCaptureOrigin, pdfNoteContainer, type CaptureOrigin } from "@/lib/file-version";

/**
 * `mintAnnotationConnection`, degraded to "no bundle" on any failure.
 *
 * What the bundle saves is one HTTP round trip on the way into an editor
 * (annotation-connection.ts says why the action is the right place to mint
 * it). That is an optimization, and an optimization must never be able to
 * fail the thing it is optimizing: a draft row that got created, or an edit
 * session that got stamped, is a success even if the token couldn't be
 * signed. The client simply falls back to fetching one from
 * /api/annotation/[id]/token, which is what it did before this existed.
 */
async function connectionBundleFor(
  annotationId: string,
  annotationUserId: string,
  viewer: { id: string; role: Role },
): Promise<AnnotationConnectionBundle | undefined> {
  try {
    return (await mintAnnotationConnection({ annotationId, annotationUserId, viewer })) ?? undefined;
  } catch (err) {
    console.error(`[annotations] couldn't mint a connection bundle for ${annotationId}:`, err);
    return undefined;
  }
}

/**
 * What a composer was opened on, kept on the DRAFT row so that a draft
 * reopened later — after a reload, or from "Your private notes" — posts where
 * it was started rather than document-level. Request input only: what is
 * stored is the server's own capture of it, exactly as at post time.
 *
 * A PDF target is captured as the row is created, from stored page text. A
 * range — a root on a doc, or a reply on either — goes to updateDraftAnchor
 * instead, and the composer doesn't wait for it: capturing one materializes
 * the document at its stamp, which on a large doc would hold the editor back
 * by a noticeable fraction of a second.
 */
export type DraftAnchorInput = {
  pdfTarget: unknown;
  /** Where the selection was made: the version the viewer loaded and the address it loaded it from (docs/PDF.md §13). */
  origin?: unknown;
};

/** A draft's range anchor: postAnnotation's own fields, meaning what they mean there. */
export type DraftRangeInput = {
  from: number;
  to: number;
  quotedText: string;
  atVersion?: string | null;
  ydocUpdateId?: string | null;
};

function pdfTargetOf(anchor: unknown): unknown {
  return typeof anchor === "object" && anchor !== null && "pdfTarget" in anchor ? anchor.pdfTarget : undefined;
}

type RangeRequest = { from: number; to: number; quotedText: string; atVersion?: string; ydocUpdateId?: string };

// A range out of whatever JSON the client sent — a server action's argument
// is the caller's, whatever its type says — or null when there isn't one.
function rangeRequestOf(anchor: unknown): RangeRequest | null {
  if (typeof anchor !== "object" || anchor === null) return null;
  const { from, to, quotedText, atVersion, ydocUpdateId } = anchor as Record<string, unknown>;
  if (typeof from !== "number" || typeof to !== "number" || typeof quotedText !== "string") return null;
  if (!quotedText || to <= from) return null;
  return {
    from,
    to,
    quotedText,
    atVersion: typeof atVersion === "string" ? atVersion : undefined,
    ydocUpdateId: typeof ydocUpdateId === "string" ? ydocUpdateId : undefined,
  };
}

// A client's scrub position, string because BigInt doesn't survive a server-
// action boundary. A malformed value (should never happen, but this is a
// server action) is no position, and the caller falls through to its own
// fallback rather than failing over metadata.
function parseStamp(value: string | undefined): bigint | null {
  if (value === undefined) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/** What a range anchor is measured into: a root's doc, or — for a reply, on either container — its parent's body (§13p). */
type RangeTarget = { kind: "doc"; docId: string } | { kind: "reply"; parentId: string };

/**
 * The version stamp a range anchor is measured against, and the anchor
 * captured at it — postAnnotation's rule, and the one a draft stores its
 * anchor by before it posts, so a draft reopened later posts exactly what
 * posting when it was opened would have. `capture: false` stamps only (the
 * doc editor's mark mode, which writes no columns).
 */
async function stampRangeAnchor(
  target: RangeTarget,
  request: RangeRequest,
  capture: boolean,
): Promise<{ stamp: bigint | null; range: { from: number; to: number; quotedText: string; chips: ChipRecord[] } | null }> {
  // Which ydoc the anchor is measured into — and therefore which update log
  // stamps it (§13o: the stamp is the coordinate system, so the two cannot be
  // chosen independently).
  const anchorYdocId = target.kind === "reply" ? ydocIdForAnnotation(target.parentId) : ydocIdForDoc(target.docId);

  // The client's own position when it knew one precisely; otherwise the tail
  // of the log that is about to matter.
  //
  // Computed before the anchor, not alongside it: the anchor has to be
  // resolved against *this* state rather than whatever the document has
  // become by the time the update lands.
  let stamp = parseStamp(request.ydocUpdateId);
  // PLAN.md §13q — the client's own version, converted. Tried before the tail
  // because the two answer different questions: this one is "what was the
  // annotator looking at", the tail is "what does the server hold now", and
  // they diverge exactly when somebody else is editing — which is the case
  // the stamp exists for.
  //
  // Only for an anchor into the doc. A reply's anchor targets its parent
  // annotation's ydoc, which the client has no live connection to — an
  // annotation body renders from its `proseJson` cache, not a tap — so there
  // is no Yjs snapshot for it to capture and this path cannot apply. The
  // reply's stamp comes from the parent's newest settled version instead,
  // below.
  if (stamp === null && request.atVersion && target.kind === "doc") {
    try {
      const headDoc = await materializeYdocAt(anchorYdocId, (await ydocStore.maxUpdateId(anchorYdocId))!);
      const resolved = await resolveUpdateIdForSnapshot(
        anchorYdocId,
        Buffer.from(request.atVersion, "base64"),
        headDoc,
      );
      headDoc.destroy();
      stamp = resolved.updateId;
      if (resolved.walked > 200) {
        console.info(
          `[annotations] resolved a version ${resolved.walked} rows back in ${anchorYdocId} — ` +
            `checkpointing is one debounce behind head, so this means the annotator was frozen for a while`,
        );
      }
    } catch (err) {
      // A malformed or undecodable snapshot, or a store failure. Falls to the
      // tail below, which is exactly the behaviour before this existed — the
      // anchor stays self-consistent with whatever gets stamped either way
      // (captureAnchorInYdoc re-derives against it), so this degrades
      // rather than fails.
      console.error(`[annotations] couldn't resolve the client's version for ${anchorYdocId}:`, err);
    }
  }
  // PLAN.md §22e — **an anchored reply stamps the version its author was
  // actually reading, which is the parent's newest settled version**: the
  // mark of its newest snapshot (`parentSettledMark`). A reader of a body
  // sees settled text and never keystrokes, so that is the exact answer, and
  // no client-side capture is needed — which is just as well, since the
  // client has no live connection to the parent body to capture from.
  //
  // It is *more* precise than the tail now that bodies are mutable, and in
  // exactly the case that matters: while an edit session is open the tail
  // names text the replier has never seen, while the snapshot names the text
  // they quoted.
  if (stamp === null && target.kind === "reply") {
    stamp = await parentSettledMark(target.parentId);
  }
  if (stamp === null) {
    stamp = await ydocStore.maxUpdateId(anchorYdocId);
  }

  if (!capture || stamp === null) {
    return { stamp, range: null };
  }
  const range = await captureAnchorInYdoc({
    ydocId: anchorYdocId,
    throughUpdateId: stamp,
    // The two targets are different documents with different schemas —
    // decoding a doc body with the annotation schema would silently drop
    // every annotation mark in it, and decoding an annotation body with the
    // doc schema would register a mark that body can never contain.
    extensions: target.kind === "reply" ? annotationContentExtensions : docContentExtensions,
    schema: target.kind === "reply" ? pmAnnotationContentSchema : pmDocContentSchema,
    from: request.from,
    to: request.to,
    quotedText: request.quotedText,
  });
  return { stamp, range: range && { from: range.from, to: range.to, quotedText: range.quotedText, chips: range.selector.chips ?? [] } };
}

// PLAN.md §13d/§13j Phase 2 — a composer needs a row to attach a live
// editor to before a single keystroke lands, so opening one (the bottom
// composer, or Reply) creates a DRAFT eagerly: invisible to every other
// reader (annotation-data.ts's getDocAnnotationsAsThreads excludes another
// user's DRAFT rows outright) and carrying no inline mark until posted
// (applyAnnotationMark is only ever called from postAnnotation below, never
// from here). Seeded with an empty paragraph, same shape seedAnnotationYdoc
// already produces for real content.
//
// `anchor` is the PDF selection the composer was opened on, captured now and
// stored on the row (see DraftAnchorInput) — the composer's own state does
// not survive a reload, and postAnnotation falls back to the row when the
// client sends no anchor of its own.
export async function createDraftAnnotation(
  container: string | AnnotationTarget,
  parentAnnotationId?: string,
  anchor?: DraftAnchorInput,
): Promise<{ id: string; connection?: AnnotationConnectionBundle } | { error: string }> {
  const session = await auth();
  if (!session?.user) {
    return { error: "You must be signed in to annotate." };
  }

  // PLAN.md §19 — a bare string still means a doc id. Every existing caller
  // (NewAnnotationComposer, AnnotationNode's Reply, the doc editor's popover)
  // passes one, and they are all doc surfaces; widening the parameter rather
  // than changing them keeps the file work from touching the doc tree at all.
  const target: AnnotationTarget = typeof container === "string" ? { kind: "doc", id: container } : container;

  if (target.kind === "doc") {
    const doc = await prisma.doc.findUnique({ where: { id: target.id }, select: { id: true, visibility: true } });
    if (!doc) {
      return { error: "Doc not found." };
    }
    if (!(await canUserReadDoc(session.user.id, session.user.role, doc))) {
      return { error: "You don't have permission to annotate this doc." };
    }
  } else {
    const file = await prisma.storedFile.findUnique({
      where: { id: target.id },
      select: { id: true, visibility: true },
    });
    if (!file) {
      return { error: "File not found." };
    }
    if (!(await canUserReadFile(session.user.id, session.user.role, file))) {
      return { error: "You don't have permission to annotate this file." };
    }
  }

  let parentId: string | null = null;
  if (parentAnnotationId) {
    const parent = await prisma.annotation.findUnique({
      where: { id: parentAnnotationId },
      select: { docId: true, fileId: true },
    });
    // A reply has to live in the same container as its parent — otherwise a
    // thread could straddle a doc and a file, and every query that scopes by
    // container would see half of it.
    const parentContainerId = target.kind === "doc" ? parent?.docId : parent?.fileId;
    if (!parent || parentContainerId !== target.id) {
      return { error: "Invalid reply target." };
    }
    parentId = parentAnnotationId;
  }

  // A root on a PDF: the same capture postFileAnnotation runs, so the stored
  // target is the server's reading of it, never the client's. A reply never
  // carries one (§13p), and a target that doesn't parse leaves the draft
  // document-level, as it would have posted.
  //
  // The capture is against the version the viewer loaded, which the insert
  // checks under the file row's lock (`assertCaptureVersion`): a tab left
  // open across a promotion is refused there, and never lands a draft on an
  // earlier version unseen.
  const rawPdfTarget = pdfTargetOf(anchor);
  const wantsPdfAnchor = target.kind === "file" && parentId === null && rawPdfTarget !== undefined;
  const origin = wantsPdfAnchor ? parseCaptureOrigin((anchor as DraftAnchorInput).origin) : null;
  if (wantsPdfAnchor && !origin) {
    return { error: CAPTURE_RELOAD_MESSAGE };
  }
  const pdfAnchor = origin ? await capturePdfTextAnchor({ fileVersionId: origin.fileVersionId, rawTarget: rawPdfTarget }) : null;

  const seed = seedAnnotationYdoc("");
  const created = await prisma
    .$transaction(async (tx) => {
      if (pdfAnchor && origin) await assertCaptureVersion(tx, { ...origin, fileId: target.id });
      return tx.annotation.create({
    data: {
      ...(target.kind === "doc" ? { docId: target.id } : { fileId: target.id }),
      parentAnnotationId: parentId,
      userId: session.user.id,
      proseJson: seed.proseJson as Prisma.InputJsonValue,
      bodyText: "",
      status: "DRAFT",
      ...(pdfAnchor
        ? {
            pdfTarget: pdfAnchor.target as unknown as Prisma.InputJsonValue,
            quotedText: pdfAnchor.quotedText,
            fileVersionId: pdfAnchor.fileVersionId,
          }
        : {}),
    },
      });
    })
    .catch((err: unknown) => {
      if (err instanceof CaptureRefused) return { refused: err.message };
      throw err;
    });
  if ("refused" in created) {
    return { error: created.refused };
  }
  const annotation = created;
  await ydocStore.createIfAbsent(ydocIdForAnnotation(annotation.id), seed.ydoc, seed.stateVector);

  // The composer this id is about to mount would otherwise spend a second
  // round trip asking /api/annotation/[id]/token what we already know: the
  // row is this viewer's own, and its ydoc was just created above. Handing
  // the bundle back lets the composer connect on its first render instead.
  const connection = await connectionBundleFor(annotation.id, session.user.id, {
    id: session.user.id,
    role: session.user.role,
  });

  return { id: annotation.id, connection };
}

// A draft's range anchor — a root on a doc, or a reply on either — stored on
// its row (see DraftAnchorInput), with its stamp, by the rule postAnnotation
// uses: stampRangeAnchor. Sent by the composer just after the row exists, and
// not awaited by it; again by a reply's composer on every settled re-point
// in its parent's body (§13p), or a reload would bring the reply back quoting
// whatever it was first opened on. A client sends its actions one at a time
// (Next's action queue), so these land in order and before its Post. Null
// takes the draft's passage away, for a reply given back the "none" it had.
//
// Captured whichever surface opened the composer — the doc editor included,
// whose post clears the trio as it writes its mark instead, so the row is
// still one mechanism or the other once posted. A PDF root's target is not a
// range and is fixed at creation; its composer is remounted per selection.
export async function updateDraftAnchor(annotationId: string, anchor: DraftRangeInput | null): Promise<{ error?: string }> {
  const session = await auth();
  if (!session?.user) {
    return { error: "Unauthorized." };
  }
  const annotation = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: { userId: true, status: true, docId: true, parentAnnotationId: true },
  });
  if (!annotation) {
    return { error: "Annotation not found." };
  }
  if (annotation.userId !== session.user.id) {
    return { error: "You don't have permission to change this annotation." };
  }
  if (annotation.status !== "DRAFT") {
    return { error: "This annotation has already been posted." };
  }
  const request = rangeRequestOf(anchor);
  const target: RangeTarget | null =
    annotation.parentAnnotationId !== null
      ? { kind: "reply", parentId: annotation.parentAnnotationId }
      : annotation.docId !== null
        ? { kind: "doc", docId: annotation.docId }
        : null;
  if ((!request && anchor !== null) || !target) {
    return { error: "Invalid anchor." };
  }

  // Not found at its stamp is no anchor rather than the previous one: the
  // draft then posts as the composer would have, document-level.
  //
  // Conditional on still being a DRAFT at the write, not just at the read
  // above: the capture takes long enough on a large doc for a post or a
  // discard from another tab to land in between.
  const { stamp, range } = request ? await stampRangeAnchor(target, request, true) : { stamp: null, range: null };
  await prisma.annotation.updateMany({
    where: { id: annotationId, status: "DRAFT" },
    data: {
      anchorFrom: range?.from ?? null,
      anchorTo: range?.to ?? null,
      quotedText: range?.quotedText ?? "",
      anchorChips: chipRecordsColumn(range?.chips),
      ydocUpdateId: range ? stamp : null,
    },
  });
  return {};
}

// docs/ANNOTATIONS.md, "Raising sends no mail". Raising an annotation once
// mailed each author on the doc's byline, or each owner of the file, once per
// raise and with no limit, which any account that can annotate a SHARED doc
// could set off. Whether, and how, a raise should mail anyone is undecided,
// so until it is decided it mails no one. Both mail paths below are kept, for
// when it is, and this one constant turns them off; a raise still sets the
// status and stamps `raisedAt`. Not exported: a "use server" file exports
// only async functions.
// Typed boolean, so the guarded blocks still typecheck as code that can run.
const RAISE_SENDS_MAIL: boolean = false;

// Who a RAISED annotation would email, as a filter on a doc's `DocAuthor` rows or
// a file's `FileOwner` rows — the two share the `userId`/`user` shape. Never
// the poster, who already knows what they raised, and never a soft-deleted
// account: its row stays on the byline, its inbox is no longer ours to write
// to. The deleted check is spelled out because src/lib/prisma.ts's
// soft-delete filter applies to top-level User reads only, not to a user
// reached through a relation.
function raiseRecipientWhere(posterUserId: string) {
  return { userId: { not: posterUserId }, user: { deletedByUserId: null } };
}

/**
 * What a post answers. `captureRefused` marks an error that is about the
 * version the post's page shows and not about the draft (docs/PDF.md §13,
 * "Versions"): nothing was written, the draft is whole, and a caller that
 * discards a draft it could not post must keep this one.
 */
export type PostAnnotationResult = { error?: string; captureRefused?: true };

// Flips a DRAFT to LIVE (or RAISED — PLAN.md §13d) — the live ydoc editor
// (AnnotationBody) has already been writing the real content in via the
// collab server the whole time (server/annotation-cache.ts's store debounce
// keeps proseJson/bodyText current), so this only changes visibility and
// records the anchor, if the composer captured one.
//
// PLAN.md §13o — *how* it records that anchor is the one thing this action
// branches on, and it branches on `anchorMode`, which names the surface the
// annotation was composed on rather than anything about the author:
//
//   - "mark" — the doc editor. Applies the in-ydoc mark exactly as before
//     (row-first-mark-second, the ordering §12i's original submitAnnotation
//     established: a mark naming a still-DRAFT row would be
//     visible-but-unreadable to anyone who resolved it before this commits),
//     and writes no columns.
//   - "columns" — either reading view, and the default. Writes
//     anchorFrom/anchorTo/quotedText and touches the document not at all.
//     A reader annotating a doc no longer causes a write to it.
export async function postAnnotation(opts: {
  annotationId: string;
  // PLAN.md §13o. Defaults to "columns": every caller but the doc editor's
  // own popover is a reading surface, and a caller that forgets to say
  // should get the mechanism that can't mutate the document.
  anchorMode?: "mark" | "columns";
  anchorFrom?: number;
  anchorTo?: number;
  // The client's own reading of its selection. In "mark" mode the collab
  // server verifies the offsets against it; in "columns" mode
  // captureAnchorInYdoc does. Never stored as sent either way — §12i's
  // "a request field only, never a column" survives the column's arrival.
  quotedText?: string;
  // A reply that quotes nothing, said outright. Without it a post that sends
  // no anchor keeps the one on the draft's row, which can be a passage the
  // writer has since taken away. Ignored on a root.
  noAnchor?: boolean;
  // "Post & raise" (PLAN.md §13d) — RAISED is LIVE plus raisedAt stamped,
  // marking the note for the container's authors on /annotations; nothing
  // else about visibility or the mark differs from a plain LIVE post. It
  // sends no mail (RAISE_SENDS_MAIL, above).
  raise?: boolean;
  // PLAN.md §12p/§13 — the ydoc_update the author's own view showed, string
  // because BigInt doesn't survive a server-action boundary. Supplied by the
  // inline popover only when it knows precisely (annotating while
  // scrub-frozen, DocView threads DocScrubBar's own position down); every
  // other caller (the bottom composer, a reply) omits it and falls back to
  // the doc's own update-log tail below.
  ydocUpdateId?: string;
  // PLAN.md §13q — the document version the offsets were measured against, as
  // a base64 Yjs snapshot captured at selection time. Preferred over the tail
  // below: it names what the annotator was actually looking at, where the
  // tail names what the server happens to hold now. Absent from any surface
  // with no live Y.Doc to capture from.
  atVersion?: string;
  // PLAN.md §19 — a PDF anchor (docs/PDF.md §2's Target), for an annotation on
  // a file. Mutually exclusive with the three doc fields above by construction:
  // the branch below is chosen by which container the annotation is in, never
  // by which fields the client filled in.
  pdfTarget?: unknown;
  // docs/PDF.md §13 — where a note on a PDF is being posted from: the version
  // the viewer loaded and the address it loaded it from. Sent by the PDF
  // surface with every post, and checked wherever the note has a target.
  pdfOrigin?: unknown;
}): Promise<PostAnnotationResult> {
  const session = await auth();
  if (!session?.user) {
    return { error: "Unauthorized." };
  }

  const annotation = await prisma.annotation.findUnique({
    where: { id: opts.annotationId },
    select: {
      id: true,
      docId: true,
      fileId: true,
      userId: true,
      parentAnnotationId: true,
      status: true,
      pdfTarget: true,
      fileVersionId: true,
      quotedText: true,
      anchorFrom: true,
    },
  });
  if (!annotation) {
    return { error: "Annotation not found." };
  }
  if (annotation.userId !== session.user.id) {
    return { error: "You don't have permission to post this annotation." };
  }
  if (annotation.status !== "DRAFT") {
    return { error: "This annotation has already been posted." };
  }

  // PLAN.md §22e — version 1 is the DRAFT -> LIVE/RAISED transition, not the
  // row's creation. A draft is visible to nobody but its author, so nothing
  // before this moment is a state a reader was ever shown — and §22b's grace
  // window is measured from `postedAt` precisely so it starts when readers
  // could first have seen the text.
  //
  // Settled first, before the anchor: the body is validated against what the
  // author actually typed (a keystroke can outrun the click; the helper's
  // bounded retry absorbs that), and nothing below writes until it passes.
  const settled = await settleAnnotationBody(annotation.id, session.user, { expectChange: false });
  if ("error" in settled) {
    return settled;
  }
  const bodyText = settled.bodyText;

  const parentId = annotation.parentAnnotationId;

  // PLAN.md §19 — **a file annotation takes a completely different path from
  // here**, and short-circuits rather than threading a condition through the
  // doc logic below. What follows this branch stamps the doc's update log,
  // may write a mark into the doc's ydoc, and would email the doc's byline on a
  // raise (RAISE_SENDS_MAIL); a file
  // has no update log, no ydoc and a different byline table, so almost none of
  // it would survive being made conditional.
  if (annotation.fileId !== null) {
    const draftTarget = parsePdfTarget(annotation.pdfTarget);
    return postFileAnnotation({
      annotationId: annotation.id,
      fileId: annotation.fileId,
      parentId,
      settled,
      rawTarget: opts.pdfTarget,
      origin: parseCaptureOrigin(opts.pdfOrigin),
      // The draft's own target with the version it was measured on, which a
      // post keeps: its quads are that version's sheets'.
      draftTarget:
        draftTarget && annotation.fileVersionId
          ? { target: draftTarget, quotedText: annotation.quotedText, fileVersionId: annotation.fileVersionId }
          : null,
      raise: opts.raise === true,
      raisedBy: displayNameOf(session.user),
      authorUserId: session.user.id,
      // A reply anchors into its parent's *body*, exactly as on the doc side
      // (§13p) — that mechanism is container-independent, because an
      // annotation's body is a ydoc whatever it hangs off.
      replyAnchor:
        parentId !== null &&
        typeof opts.anchorFrom === "number" &&
        typeof opts.anchorTo === "number" &&
        !!opts.quotedText &&
        opts.anchorTo > opts.anchorFrom
          ? { from: opts.anchorFrom, to: opts.anchorTo, quotedText: opts.quotedText }
          : null,
      quotesNothing: parentId !== null && opts.noAnchor === true,
    });
  }

  // Everything below this line assumes the annotation is about a *doc*.
  const docId = requireDocAnnotationId(annotation, "postAnnotation");

  // PLAN.md §13p — **what an anchor points at is decided by whether this is a
  // reply, not by what the client asked for.** A root annotation anchors into
  // the doc; a reply anchors into the annotation it answers, and cannot
  // anchor into the doc at all. That falls out of what a reply *is*: it is
  // about something its parent said, and a quotation of the doc belongs to
  // whichever annotation is about the doc.
  const anchorRequested =
    typeof opts.anchorFrom === "number" &&
    typeof opts.anchorTo === "number" &&
    !!opts.quotedText &&
    opts.anchorTo > opts.anchorFrom;

  // A reply is always columns, never a mark, and not as a policy choice: an
  // annotation's own body schema has no `annotation` mark in it
  // (annotationContentExtensions, §13a) precisely so a body can't carry an
  // anchor onto another annotation, and §13p doesn't change that.
  const anchorMode = parentId !== null ? "columns" : (opts.anchorMode ?? "columns");

  // Posting a draft this client didn't open — reopened after a reload, or
  // from "Your private notes" — sends no anchor, and the one updateDraftAnchor
  // stored on the row is the anchor: offsets, quote and stamp together,
  // captured by stampRangeAnchor as posting would have captured them then,
  // and self-consistent with each other whatever the document has done
  // since. Never in mark mode: the doc editor sends no anchor only when its
  // selection's text is gone, and that posts document-level.
  // Nor when a reply says it quotes nothing.
  const quotesNothing = parentId !== null && opts.noAnchor === true;
  const keepDraftAnchor = !anchorRequested && !quotesNothing && anchorMode === "columns" && annotation.anchorFrom !== null;

  // Resolved *before* the status write, unlike the mark below, because it is
  // part of the row rather than a separate document edit: one update, no
  // window in which a LIVE annotation exists without the anchor it was
  // posted with.
  let ydocUpdateId: bigint | null = null;
  let capturedAnchor: { from: number; to: number; quotedText: string; chips: ChipRecord[] } | null = null;
  if (anchorRequested) {
    ({ stamp: ydocUpdateId, range: capturedAnchor } = await stampRangeAnchor(
      parentId !== null ? { kind: "reply", parentId } : { kind: "doc", docId },
      {
        from: opts.anchorFrom!,
        to: opts.anchorTo!,
        quotedText: opts.quotedText!,
        atVersion: opts.atVersion,
        ydocUpdateId: opts.ydocUpdateId,
      },
      anchorMode === "columns",
    ));
  } else if (!keepDraftAnchor) {
    // An *anchorless* annotation — including an anchorless reply, which is
    // what the plain Reply button still produces — stamps the doc's log, as
    // every row did before §13p: with no offsets to be a coordinate system
    // for, the column means only §13n's "what was I looking at", and that is
    // the doc.
    ydocUpdateId = parseStamp(opts.ydocUpdateId) ?? (await ydocStore.maxUpdateId(ydocIdForDoc(docId)));
  }

  // Version 1, the status and `postedAt` in one transaction (writeSettledBody),
  // so a posted annotation with no version cannot exist even briefly.
  const now = new Date();
  await writeSettledBody({
    annotationId: annotation.id,
    settled,
    userId: session.user.id,
    at: now,
    alongside: {
      ...(opts.raise ? { status: "RAISED", raisedAt: now } : { status: "LIVE" }),
      postedAt: now,
      // A kept draft anchor is already on the row, stamp and all. Otherwise
      // the trio is written even when nothing was captured, so a draft's
      // stored anchor never outlives one the client replaced, or the mark
      // the doc editor anchors with instead.
      ...(keepDraftAnchor
        ? {}
        : {
            ydocUpdateId,
            anchorFrom: capturedAnchor?.from ?? null,
            anchorTo: capturedAnchor?.to ?? null,
            quotedText: capturedAnchor?.quotedText ?? "",
            anchorChips: chipRecordsColumn(capturedAnchor?.chips),
          }),
    },
  });

  // Unreachable for a reply — `anchorMode` was forced to "columns" above —
  // which is what makes this branch's use of `docId` safe without a second
  // root check of its own.
  if (anchorRequested && anchorMode === "mark") {
    const { applied, markUpdateId, chips: edgeChips } = await applyAnnotationMark({
      docId,
      userId: session.user.id,
      role: session.user.role,
      annotationId: annotation.id,
      from: opts.anchorFrom!,
      to: opts.anchorTo!,
      quotedText: opts.quotedText!,
    });
    // LIVE is already correct whether or not the mark landed — that part is
    // unchanged. What the result *is* now read for is the stamp.
    //
    // PLAN.md §13n — a mark is applied as an update strictly after the state
    // its author was looking at, so stamping that earlier state named a
    // revision where the annotation provably isn't attached yet: "at this
    // revision" scrubbed to a document with no such mark in it, and the card
    // fell out of the margin rail on arrival. Re-stamping to the update that
    // carries the mark makes the stamp mean, for both mechanisms, *the
    // earliest revision at which this annotation is locatable* — which is
    // what the control was always trying to show.
    //
    // Only on success. A mark that never landed leaves the annotation
    // document-level, and its original stamp ("what the author was looking
    // at") stays the most honest thing available.
    //
    // docs/ENTITY_CHIPS.md, step 1, item 11 — and with it, the passage's edge
    // chips: a mark can't sit on a chip, so one at the passage's edge, or a
    // passage that is a chip alone, is anchored by this record and found by
    // instance id. The row still has one mechanism: no offsets, no quote.
    if (applied && (markUpdateId || edgeChips.length > 0)) {
      try {
        await prisma.annotation.update({
          where: { id: annotation.id },
          data: {
            ...(markUpdateId ? { ydocUpdateId: BigInt(markUpdateId) } : {}),
            ...(edgeChips.length > 0 ? { anchorChips: chipRecordsColumn(edgeChips) } : {}),
          },
        });
      } catch (err) {
        console.error(`[annotations] couldn't re-stamp ${annotation.id} to its mark's update:`, err);
      }
    }
  }

  if (opts.raise && RAISE_SENDS_MAIL) {
    const doc = await prisma.doc.findUnique({
      where: { id: docId },
      select: {
        title: true,
        slug: true,
        authors: { where: raiseRecipientWhere(session.user.id), select: { user: { select: { email: true } } } },
      },
    });
    if (doc) {
      const raisedBy = displayNameOf(session.user);
      const subject = `${raisedBy} raised an annotation on "${docTitleOrFallback(doc.title)}"`;
      const text = `${bodyText}\n\n${appUrl(`/doc/${doc.slug}`)}`;
      // One recipient per byline author, not a single multi-recipient
      // message — same reasoning src/app/actions/forgot-password.ts's own
      // one-off sendMail call has no need to weigh, but real here: nothing
      // ties these authors together as a group the way a Cc/To list would
      // otherwise imply.
      await Promise.all(doc.authors.map((a) => sendMail({ to: a.user.email, subject, text })));
    }
  }

  revalidatePath(`/doc/${docId}`);
  return {};
}

// "Keep private" (PLAN.md §13d) — the row is already DRAFT by default
// (createDraftAnnotation), so there's no status to change; this just
// forces the same flush postAnnotation does, so what was typed is actually
// saved rather than left at whatever the last debounce happened to catch.
export async function saveDraftAnnotation(annotationId: string): Promise<{ error?: string }> {
  const session = await auth();
  if (!session?.user) {
    return { error: "Unauthorized." };
  }
  const annotation = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: { userId: true, status: true, docId: true, fileId: true },
  });
  if (!annotation) {
    return { error: "Annotation not found." };
  }
  if (annotation.userId !== session.user.id) {
    return { error: "You don't have permission to save this annotation." };
  }
  if (annotation.status !== "DRAFT") {
    return { error: "This annotation has already been posted." };
  }

  await flushAnnotationCache({ userId: session.user.id, role: session.user.role, annotationId });
  for (const path of annotationRevalidationPaths(annotation)) revalidatePath(path);
  return {};
}

// Cancel on a not-yet-posted composer — discards the row and its ydoc
// outright rather than leaving an empty (or abandoned-mid-thought) DRAFT
// behind forever. Silently no-ops on a row that's already gone (e.g. a
// second Cancel click racing the first) rather than erroring.
export async function discardDraftAnnotation(annotationId: string): Promise<void> {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Unauthorized.");
  }
  const annotation = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: { userId: true, status: true, docId: true, fileId: true },
  });
  if (!annotation) {
    return;
  }
  if (annotation.userId !== session.user.id) {
    throw new Error("You don't have permission to discard this draft.");
  }
  if (annotation.status !== "DRAFT") {
    throw new Error("This annotation has already been posted.");
  }
  await prisma.annotation.delete({ where: { id: annotationId } });
  await prisma.ydoc.deleteMany({ where: { id: ydocIdForAnnotation(annotationId) } });
  for (const path of annotationRevalidationPaths(annotation)) revalidatePath(path);
}

// PLAN.md §22e — the edit session. Three actions, one for each way it can
// end, and the shape of them is what keeps a posted annotation's cache
// meaning "the last settled body":
//
//   begin   — stamps `editingSince`, which is what stops the store debounce
//             from writing the cache while someone types.
//   finish  — settles: validates the body at the drained mark, snapshots it as
//             the next version and writes the cache from it, clears the stamp.
//   cancel  — puts the newest version's content back, clears the stamp.
//
// **The gate is the writer or an ADMIN** (`canUserEditAnnotationBody`), the
// same pair that gates deleting a posted annotation, and deliberately not
// the doc's read gate: until PR 1 of §22e
// every reader of a doc held a writable connection to every annotation on it
// (docs/COLLAB.md's 2026-08-13 entry called this the real gate on mutable
// bodies). The token route now refuses to mint a writable token for anyone
// else, and these three refuse to open a session for them.
async function requireEditableBody(annotationId: string) {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Unauthorized.");
  }
  const annotation = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: {
      userId: true,
      status: true,
      docId: true,
      fileId: true,
      editingSince: true,
      deletedAt: true,
    },
  });
  if (!annotation) {
    throw new Error("Annotation not found.");
  }
  // A DRAFT is not "posted", and its composer already owns a live editor —
  // saveDraftAnnotation/postAnnotation are its vocabulary, not this.
  if (annotation.status === "DRAFT") {
    throw new Error("This annotation hasn't been posted yet.");
  }
  if (annotation.deletedAt !== null) {
    throw new Error("This annotation has been deleted.");
  }
  if (!canUserEditAnnotationBody(session.user.id, session.user.role, annotation)) {
    throw new Error("You don't have permission to edit this annotation.");
  }
  return { session, annotation };
}

export async function beginAnnotationEdit(
  annotationId: string,
): Promise<{ error?: string; connection?: AnnotationConnectionBundle }> {
  try {
    const { session, annotation } = await requireEditableBody(annotationId);

    // Someone else's session, still fresh. Two people editing one body is
    // not a data problem — it is a ydoc, and concurrent editing is what a
    // ydoc is for — but it is a *revision* problem: whoever finishes second
    // records a revision attributed to them containing the other's words. So
    // one session at a time, and the second person is told who has it.
    if (annotation.editingSince && annotation.userId !== session.user.id) {
      const age = Date.now() - annotation.editingSince.getTime();
      if (age < STALE_EDIT_SESSION_MS) {
        return { error: "Someone else is editing this annotation right now." };
      }
    }

    await prisma.annotation.update({
      where: { id: annotationId },
      data: { editingSince: new Date() },
    });

    // Same shortcut createDraftAnnotation takes, and the one that shows: the
    // card swaps a rendered body for an editor, so every millisecond before
    // the connection is a visibly emptier card than the one that was there.
    // `requireEditableBody` has already decided this viewer may write, which
    // is the same question the bundle's `readOnly` answers.
    const connection = await connectionBundleFor(annotationId, annotation.userId, {
      id: session.user.id,
      role: session.user.role,
    });
    return { connection };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Couldn't start editing." };
  }
}

export async function finishAnnotationEdit(annotationId: string): Promise<{ error?: string }> {
  try {
    const { session, annotation } = await requireEditableBody(annotationId);

    // Validated at the drained mark before anything is written: a Done on an
    // emptied body returns the error with every cache column untouched, so
    // readers keep the last settled text and the session stays open.
    const settled = await settleAnnotationBody(annotationId, session.user, { expectChange: true });
    if ("error" in settled) {
      return settled;
    }

    if (settled.unchanged) {
      // Opening the editor and closing it again is not an edit. Writing a
      // version here would cost the author §22b's grace window for having
      // changed nothing — the same no-op rule editComment has, and load-
      // bearing for the same reason.
      await prisma.annotation.update({ where: { id: annotationId }, data: { editingSince: null } });
      for (const path of annotationRevalidationPaths(annotation)) revalidatePath(path);
      return {};
    }

    const now = new Date();
    await writeSettledBody({
      annotationId,
      settled,
      // The ADMIN when an ADMIN edited it, which is why this is the acting
      // user rather than `annotation.userId`.
      userId: session.user.id,
      at: now,
      alongside: { editingSince: null, editedAt: now },
    });

    for (const path of annotationRevalidationPaths(annotation)) revalidatePath(path);
    revalidatePath("/annotations");
    return {};
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Couldn't save the annotation." };
  }
}

export async function cancelAnnotationEdit(annotationId: string): Promise<{ error?: string }> {
  try {
    const { session, annotation } = await requireEditableBody(annotationId);

    const newest = await prisma.ydocSnapshot.findFirst({
      where: { ydocId: ydocIdForAnnotation(annotationId) },
      orderBy: { lastYdocUpdateId: "desc" },
      select: { ydoc: true },
    });
    if (!newest) {
      // No settled state to go back to. Only reachable for a row posted
      // before §22e's backfill ran against a database it didn't cover, which
      // is not a state to guess at: leaving the session open is recoverable,
      // silently accepting the draft as the body is not.
      return { error: "This annotation has no earlier version to restore." };
    }
    let last;
    try {
      last = await decodeAnnotationSnapshot(new Uint8Array(newest.ydoc));
    } catch (err) {
      console.error(`[annotations] the newest version of ${annotationId} isn't TipTap-decodable:`, err);
      return { error: "Couldn't read the earlier version. Nothing was changed." };
    }

    const { replaced } = await replaceAnnotationBody({
      userId: session.user.id,
      role: session.user.role,
      annotationId,
      proseJson: last.proseJson,
    });
    if (!replaced) {
      // Deliberately not best-effort, unlike a mark: the session stays open
      // so the author sees their words still there and can try again, rather
      // than being told it rolled back while the abandoned text is live.
      return { error: "Couldn't restore the earlier version. Nothing was changed." };
    }

    // Cleared *after* the restore, so no debounce can write the abandoned
    // text into the cache in between.
    await prisma.annotation.update({ where: { id: annotationId }, data: { editingSince: null } });
    for (const path of annotationRevalidationPaths(annotation)) revalidatePath(path);
    return {};
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Couldn't cancel editing." };
  }
}

// PLAN.md §22e — the history behind an annotation's "edited" marker. The body
// is src/lib/annotation-history.ts's, shared with the MCP server's thread read.
export type { AnnotationVersion } from "@/lib/annotation-history";

/** A version as the history panel draws it: with what labels its entity chips, when it holds any. */
export type AnnotationVersionShown = AnnotationVersion & { chipInputs?: ChipInputs };

export async function getAnnotationHistory(annotationId: string): Promise<AnnotationVersionShown[]> {
  const session = await auth();
  if (!session?.user) {
    return [];
  }
  const versions = await annotationHistoryFor(actorFromSessionUser(session.user), annotationId);
  // One context for every version, by the reader's right to the versions
  // themselves: each names only people its own text already shows.
  const bodies = versions.map((version) => version.proseJson as JSONContent | null);
  const chipInputs = await chipInputsForBodies(bodies);
  return versions.map((version, index) => {
    const body = bodies[index];
    return body && chipsInJSON(body).length > 0 ? { ...version, chipInputs } : version;
  });
}

// PLAN.md §22e — the state a reply's stored anchor was measured against, for
// a reply whose quote no longer resolves in its parent's current body.
//
// **This is where §13q's version stamp finally earns its keep.** A reply
// already records which update of its parent's log it was written against —
// since §22e the mark of a settled version, so `materializeYdocAt` finds a
// snapshot exactly there and replays nothing; even without one, the replay is
// one annotation body's log rather than a doc's — the cost that makes
// COLLAB.md §7's materialize half affordable here and not on the doc side.
// The *diff* half stays unbuilt: this shows the reader the text that was
// quoted, it does not try to repair the anchor.
export async function getQuotedParentVersion(
  replyAnnotationId: string,
): Promise<{ proseJson: unknown; quotedText: string; chipInputs?: ChipInputs } | null> {
  const session = await auth();
  if (!session?.user) {
    return null;
  }
  const reply = await prisma.annotation.findUnique({
    where: { id: replyAnnotationId },
    select: {
      parentAnnotationId: true,
      ydocUpdateId: true,
      quotedText: true,
      anchorFrom: true,
      parent: {
        select: {
          userId: true,
          status: true,
          doc: { select: { id: true, visibility: true } },
          file: { select: { id: true, visibility: true } },
        },
      },
    },
  });
  if (!reply?.parentAnnotationId || !reply.parent || reply.ydocUpdateId === null || reply.anchorFrom === null) {
    return null;
  }
  // The parent's gate, not the reply's: what is being handed back is a state
  // of the parent's body.
  if (!(await canUserAccessAnnotationYdoc(session.user.id, session.user.role, reply.parent))) {
    return null;
  }

  const ydocId = ydocIdForAnnotation(reply.parentAnnotationId);
  let materialized;
  try {
    materialized = await materializeYdocAt(ydocId, reply.ydocUpdateId);
  } catch (err) {
    console.error(`[annotations] couldn't materialize ${ydocId} at ${reply.ydocUpdateId}:`, err);
    return null;
  }
  try {
    const { proseJson } = await decodeAnnotationBody(materialized);
    const hasChips = chipsInJSON(proseJson).length > 0;
    return { proseJson, quotedText: reply.quotedText, ...(hasChips ? { chipInputs: await chipInputsForBody(proseJson) } : {}) };
  } catch (err) {
    console.error(`[annotations] ${ydocId} at ${reply.ydocUpdateId} isn't TipTap-decodable:`, err);
    return null;
  } finally {
    materialized.destroy();
  }
}

/**
 * Delete and restore: the writer's, or an ADMIN's for a posted annotation —
 * never another user's DRAFT (`setAnnotationDeleted`).
 */
async function setAnnotationDeletedAction(annotationId: string, deleted: boolean): Promise<void> {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Unauthorized.");
  }
  const container = await setAnnotationDeleted(actorFromSessionUser(session.user), annotationId, deleted);
  for (const path of annotationRevalidationPaths(container)) revalidatePath(path);
  revalidatePath("/annotations");
}

export async function deleteAnnotation(annotationId: string): Promise<void> {
  await setAnnotationDeletedAction(annotationId, true);
}

export async function restoreAnnotation(annotationId: string): Promise<void> {
  await setAnnotationDeletedAction(annotationId, false);
}

// Bulk delete/restore (PLAN.md §16g) — see bulkDeletePosts for why these are
// per-row rather than one transaction.
export async function bulkDeleteAnnotations(annotationIds: string[]): Promise<BulkResult> {
  return settleBulk(annotationIds, (id) => deleteAnnotation(id));
}

export async function bulkRestoreAnnotations(annotationIds: string[]): Promise<BulkResult> {
  return settleBulk(annotationIds, (id) => restoreAnnotation(id));
}

// PLAN.md §19 — posting an annotation on a file.
//
// The doc path's whole apparatus is absent here, and each absence is a
// consequence of the file being immutable rather than a simplification:
//
//   - no `ydocUpdateId`. That column is the *coordinate system* a doc anchor
//     was measured in, and it exists because a doc moves. A file's bytes are
//     its identity (sha256), so a PDF anchor needs no version stamp: replaying
//     is meaningless when there is nothing to replay.
//   - no mark, because there is no ydoc to write one into.
//   - no re-resolution. `pdfTarget`'s quads are correct forever.
//
// What it keeps is the thing that actually matters: **quotedText is derived
// server-side, never taken from the client** (§12i's "a request field only,
// never a column"). The client's `position` is a hint; the server slices the
// page text *it* extracted at upload and stores its own slice. That makes the
// stored row self-consistent by construction — which is exactly what
// scripts/integrity/check-pdf-anchors.ts later verifies.
async function postFileAnnotation(opts: {
  annotationId: string;
  fileId: string;
  parentId: string | null;
  /** The validated body, from `settleAnnotationBody` — version 1 is written from it. */
  settled: SettledBody;
  rawTarget: unknown;
  /** The target createDraftAnnotation captured and stored, if any: what a reopened draft posts with. */
  draftTarget: { target: PdfTarget; quotedText: string; fileVersionId: string } | null;
  /** Where the post was made (docs/PDF.md §13); null from a client that sent none. */
  origin: CaptureOrigin | null;
  raise: boolean;
  /** Display name for the notification email, were a raise to send one (RAISE_SENDS_MAIL) — resolved by the caller, which already has the session. */
  raisedBy: string;
  /** Who is posting — PLAN.md §22e's version 1 is attributed to them. */
  authorUserId: string;
  /** A reply's selection in its parent's body, as the client read it: verification input only. */
  replyAnchor: { from: number; to: number; quotedText: string } | null;
  /** The reply says it quotes nothing, so a passage stored on its draft goes. */
  quotesNothing: boolean;
}): Promise<PostAnnotationResult> {
  const { annotationId, fileId, parentId, settled, raise, raisedBy, replyAnchor, quotesNothing } = opts;
  const bodyText = settled.bodyText;

  // A root annotation may carry a PDF target; a reply never does — its anchor
  // points into its parent's body, not into the document, for the same reason
  // §13p gives on the doc side. `capturePdfTextAnchor` parses rather than
  // trusts, and derives the quote from this server's own page text — since
  // PR 2 it is the one writer of a PDF anchor's `quote.exact`, shared with
  // `tag_anchor`'s PDF_TEXT parts.
  //
  // A client that sends no target is posting a draft it did not open here —
  // reopened after a reload, or from "Your private notes" — so the row's own,
  // stored by that same capture when the draft was created, is the anchor.
  // A version's bytes don't move, so the stored target needs nothing redone.
  //
  // **A note with a target is posted from a page showing its version**
  // (docs/PDF.md §13, "Versions"). A fresh selection was measured on the
  // version the viewer loaded, so that is the one it is captured against; a
  // reopened draft keeps the version it was opened on, and is posted from
  // that version's page and no other. Either way the version is checked
  // again inside the transaction that writes the anchor.
  const wantsAnchor = parentId === null && (opts.rawTarget !== undefined || opts.draftTarget !== null);
  const origin = wantsAnchor ? opts.origin : null;
  if (wantsAnchor && !origin) {
    return { error: CAPTURE_RELOAD_MESSAGE, captureRefused: true };
  }
  const captured = !origin
    ? null
    : opts.rawTarget !== undefined
      ? await capturePdfTextAnchor({ fileVersionId: origin.fileVersionId, rawTarget: opts.rawTarget })
      : opts.draftTarget;
  if (captured && origin && captured.fileVersionId !== origin.fileVersionId) {
    return { error: "This draft is on another version of the file. Open it on that version's page to post it.", captureRefused: true };
  }
  const claim = captured && origin ? { ...origin, fileId } : null;
  const quotedText = captured?.quotedText ?? "";

  // The parent's newest settled version — what the replier was actually
  // reading (see the doc path's own comment on this).
  const parentStamp = parentId !== null && replyAnchor !== null ? await parentSettledMark(parentId) : null;

  // The reply's anchor resolved against exactly that version, with the
  // server's own text for the range as its quote — what the doc path does for
  // a reply, through the same function and the same arguments, since an
  // annotation body is a ydoc whatever it hangs off. A body is editable once
  // posted (§22), so a client's offsets can name text the stamped version
  // doesn't hold; then this is null, and the reply posts without an anchor,
  // as a doc reply does.
  const capturedReply =
    parentId !== null && replyAnchor !== null && parentStamp !== null
      ? await captureAnchorInYdoc({
          ydocId: ydocIdForAnnotation(parentId),
          throughUpdateId: parentStamp,
          extensions: annotationContentExtensions,
          schema: pmAnnotationContentSchema,
          from: replyAnchor.from,
          to: replyAnchor.to,
          quotedText: replyAnchor.quotedText,
        })
      : null;

  // PLAN.md §22e — version 1, exactly as on the doc side. An annotation's
  // body is a ydoc whatever it hangs off, so its history is container-
  // independent: the file path differs in its *anchor*, not in its body.
  const now = new Date();
  const refused = await writeSettledBody({
    annotationId,
    settled,
    userId: opts.authorUserId,
    at: now,
    // The version the post names, and then that the draft is still on it: a
    // draft moved from another tab since this composer opened is not written
    // back to the target and version it left.
    ...(claim && captured
      ? {
          before: async (tx) => {
            await assertCaptureVersion(tx, claim);
            await assertDraftOnVersion(tx, annotationId, captured.fileVersionId);
          },
        }
      : {}),
    alongside: {
      ...(raise ? { status: "RAISED" as const, raisedAt: now } : { status: "LIVE" as const }),
      postedAt: now,
      ...(captured
        ? {
            pdfTarget: captured.target as unknown as Prisma.InputJsonValue,
            quotedText,
            // By the relation, since this is the checked update input: it
            // sets the pair, the version and its own file.
            fileVersion: { connect: { id: captured.fileVersionId } },
          }
        : {}),
      // A reply's anchor into its parent's body, unchanged from the doc side.
      // A reply that sends none keeps whatever its draft stored, which is
      // something only for a reopened draft first opened on a selection; one
      // that asked and didn't resolve, or said it quotes nothing, clears it, so the draft's never stands
      // in for the one requested.
      ...(capturedReply
        ? {
            anchorFrom: capturedReply.from,
            anchorTo: capturedReply.to,
            quotedText: capturedReply.quotedText,
            anchorChips: chipRecordsColumn(capturedReply.selector.chips),
            // PLAN.md §22e — the same stamp the doc side's anchored reply
            // gets, and for the same reason: an annotation body is a ydoc
            // whatever it hangs off, so once bodies are mutable a reply into
            // one needs to name the version it quoted. This is the only
            // circumstance in which a *file* annotation carries a
            // `ydoc_update_id` at all — it names the parent body's log, never
            // the file, which has none. The triple was derived against
            // exactly this version above, so it is self-consistent with it by
            // construction, as a doc reply's is.
            ydocUpdateId: parentStamp,
          }
        : replyAnchor !== null || quotesNothing
          ? { anchorFrom: null, anchorTo: null, quotedText: "", anchorChips: Prisma.DbNull, ydocUpdateId: null }
          : {}),
    },
  })
    .then(() => null)
    .catch((err: unknown) => {
      if (err instanceof CaptureRefused) return err.message;
      throw err;
    });
  // The draft stays a draft, with the body its writer settled: nothing of the
  // post was written.
  if (refused !== null) {
    return { error: refused, captureRefused: true };
  }

  if (raise && RAISE_SENDS_MAIL) {
    const file = await prisma.storedFile.findUnique({
      where: { id: fileId },
      select: {
        title: true,
        slug: true,
        owners: { where: raiseRecipientWhere(opts.authorUserId), select: { user: { select: { email: true } } } },
      },
    });
    if (file) {
      // The note's own version's address, a reply's being its root's: the
      // file named and linked as every listing of the note does (docs/PDF.md
      // §13, "Addresses").
      const container = pdfNoteContainer(file, (await noteVersions([annotationId])).get(annotationId));
      const subject = `${raisedBy} raised an annotation on "${container.title}"`;
      const text = `${bodyText}\n\n${appUrl(container.path)}`;
      // One message per owner, not one multi-recipient message — same
      // reasoning as the doc side's raise.
      await Promise.all(file.owners.map((o) => sendMail({ to: o.user.email, subject, text })));
    }
  }

  revalidatePath("/files");
  revalidatePath("/annotations");
  return {};
}

/**
 * Every annotation on one file, in the shape /pdf/[slug]'s panel renders.
 *
 * **Why a read lives in an actions file.** The PDF surface cannot get a posted
 * annotation on screen through `router.refresh()` alone: that refresh is a
 * React *transition*, rendering into the `next/dynamic({ ssr: false })`
 * Suspense boundary the whole viewer sits behind, and during a transition
 * React holds the old UI rather than showing a fallback — so a refresh that
 * doesn't commit promptly is invisible. This is the fetch the client owns and
 * can await. PdfAnnotationSurface's `liveEntries` has the measurements.
 *
 * Gated here rather than inherited: unlike `pdfAnnotationEntriesFor`, which
 * takes a resolved id from a page that has already run its check, this is
 * reachable directly with any id a client cares to send. It throws rather than
 * returning `[]` on refusal, so a caller can leave the list it already has
 * standing instead of blanking the panel on a permission error.
 *
 * The viewer's own drafts ride along, for the same reason: "Your private
 * notes" sits inside the same island, and a private save or a discard changes
 * it through nothing but this fetch.
 */
export async function loadPdfAnnotationEntries(
  fileId: string,
  /** The version the surface shows: what is drawn is that version's alone (docs/PDF.md §13, "Addresses"). */
  fileVersionId: string,
): Promise<{ entries: PdfAnnotationEntry[]; ownDrafts: OwnDraft[]; elsewhere: OtherVersionNote[]; worklist: WorklistItem[] }> {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Unauthorized.");
  }
  // A server action is sent whatever its caller likes, and both of these go
  // into a `where`: an object there is a filter, not an id.
  if (typeof fileId !== "string" || typeof fileVersionId !== "string") {
    throw new Error("That isn't a version of this file.");
  }
  const file = await prisma.storedFile.findUnique({
    where: { id: fileId },
    select: { id: true, slug: true, visibility: true, versions: { where: { id: fileVersionId }, select: { id: true } } },
  });
  if (!file || !(await canUserReadFile(session.user.id, session.user.role, file))) {
    throw new Error("You don't have permission to read this file.");
  }
  // A version of another file names no notes of this one.
  if (file.versions.length === 0) {
    throw new Error("That isn't a version of this file.");
  }
  const [{ entries, elsewhere, worklist }, ownDrafts] = await Promise.all([
    pdfAnnotationEntriesFor(file, fileVersionId, session.user.id),
    getOwnFileDraftAnnotations(fileId, session.user.id, { slug: file.slug, fileVersionId }),
  ]);
  return { entries, ownDrafts, elsewhere, worklist };
}
