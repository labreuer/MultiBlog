// Direct-to-Postgres helpers for the e2e suite: throwaway users, posts, and
// comments.
//
// This mirrors what scripts/test-user.ts, scripts/test-post.ts and
// scripts/test-comment.ts do for manual testing (see docs/TEST_DATA.md), and keeps
// their safety rail: every write is gated on an @example.com address, so a
// misfiring test can't touch a real account or a real post.
//
// It runs in a `tsx` child process rather than inside Playwright, because
// Playwright's TypeScript loader can't require the generated Prisma client:
// src/generated/prisma/client.ts uses `import.meta.url`, which has no CJS
// equivalent, so Playwright's transform leaves ESM syntax in its own CJS
// output and Node dies with "exports is not defined". `tsx` handles the file
// fine — which is why every script in scripts/ already runs under it.
//
// e2e/db.ts is the client side: same function names, one JSON line each way.
import "dotenv/config";
import readline from "node:readline";
import bcrypt from "bcryptjs";
import * as Y from "yjs";
import { TiptapTransformer } from "@hocuspocus/transformer";
import type { JSONContent } from "@tiptap/core";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { prisma, prismaIncludingDeleted } from "@/lib/prisma";
import { extractText } from "@/lib/diff";
import { commentBodyTextFromJSON, commentDocFromText, isCommentBodyError } from "@/lib/comment-body";
import { resolveCommentBody } from "@/lib/comment-chips";
import { captureCommentQuotes } from "@/lib/comment-quote-capture";
import { colorForSeed } from "@/lib/author-colors";
import { changeUserSlug, uniqueUserSlug } from "@/lib/user-slug";
import { slugify } from "@/lib/slug";
import { changePostSlug, uniquePostSlug } from "@/lib/post-slug";
import { postPath } from "@/lib/post-path";
import { derivePostStatus } from "@/lib/post-status";
import { changeDocSlug, uniqueDocSlug } from "@/lib/doc-slug";
import { changeFileSlug, uniqueFileSlug } from "@/lib/file-slug";
import { countVersionsHolding, createFileWithFirstVersion, latestVersionIdOf, lockFileHash, lockFileRow } from "@/lib/file-version-data";
import { fileVersionState } from "@/lib/file-version";
import { recordUpload, recordVersionUpload, stageUpload } from "@/lib/file-ingest";
import { abandonFileVersion, promoteFileVersion } from "@/lib/file-manage";
import { planCarry, previewCarryFromVersion, runPlannedCarry } from "@/lib/file-anchor-move";
import { moveNote, setNoteMoveHidden, setNoteStays } from "@/lib/file-note-move";
import { ApiError } from "@/lib/api/errors";
import { forkDoc } from "@/lib/doc-fork";
import { highlightScopeWhere } from "@/lib/highlight-write";
import { chipStylesOf, setChipStyle } from "@/lib/entity-chips/settings";
import { storePageMap } from "@/lib/pdf-page-map-build";
import { changeTagSlug, uniqueTagSlug } from "@/lib/tag-slug";
import { targetFromColumns, targetToColumns, type AnchorTarget } from "@/lib/anchors";
import { UploadError, deleteBytesIfUnreferenced, storagePathFor, storedByteSize, storeUploadStream } from "@/lib/file-storage";
import { currentTextVersion, extractPdf, extractPdfMetadata } from "@/lib/pdf-extract";
import { pdfMetadata } from "@/lib/pdf-metadata";
import { parsePdfTarget, rectToQuad } from "@/lib/pdf-anchor";
import { parsePageMap } from "@/lib/pdf-page-map";
import { buildTestPdf, type TestLinkItem, type TestOutlineItem, type TestPageLabelRange } from "../scripts/make-test-pdf";
import {
  contentExtensions,
  titleExtensions,
  titleAuthorHighlightExtensions,
  collectMarkAttrValues,
  pmDocContentSchema,
  annotationContentExtensions,
  docContentExtensions,
  pmAnnotationContentSchema,
} from "@/lib/tiptap-schema";
import { findQuoteOccurrences } from "@/lib/quote-occurrences";
import { captureAnchor } from "@/lib/doc-link-anchor";
import { postContentFromYdoc } from "@/lib/post-content";
import { registerClient, revokeClient } from "@/lib/oauth/clients";
import { hashRefreshToken } from "@/lib/oauth/refresh";
import { docCacheFromYdoc } from "@/lib/doc-content";
import { ensureYdocSnapshotAt, materializeYdocAt } from "@/lib/ydoc-snapshot";
import { isTestYdocDocument, newTestYdocId, ydocIdForDoc, ydocIdForAnnotation } from "@/lib/ydoc-names";
import { decodeAnnotationSnapshot } from "@/lib/annotation-body";
import { seedAnnotationYdoc } from "@/lib/annotation-ydoc-seed";
import { applyAnnotationMark } from "@/lib/annotation-admin";
import { issueApiToken } from "@/lib/api/tokens";
import { softDeleteUser } from "@/lib/user-delete";
import { findOrCreateAnonymousCommenter, findOrCreateSignedInCommenter } from "@/lib/commenter-identity";
import { logEmailCollision, type EmailCollisionMeeting } from "@/lib/email-collision-log";
import { setDocByline, setDocDeleted, setDocSlug, setDocVisibility } from "@/lib/doc-manage";
import { wikiPathOfDoc } from "@/lib/wiki-address";
import { foldWikiName, type FoldedWikiName } from "@/lib/wiki-claim";
import { createWikiPage } from "@/lib/wiki-create";
import { forkIntoWiki } from "@/lib/wiki-fork";
import { moveDocIntoWiki, moveWikiPage } from "@/lib/wiki-move";
import { deleteWikiAddressRow, renameWikiPage, revertWikiAddress } from "@/lib/wiki-rename";
import { getFrontPagePreamble, heldCommonsPageBody, WELCOME_PAGE_NAME } from "@/lib/front-page";
import { mintJoinBatch } from "@/lib/join-codes/cards";
import { createBot, moveBot, requireBotRole, requireInvitable, restoreAccount, setBotAgent } from "@/lib/bots";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import type { Agent, ApiScope, ApiTokenClient } from "@/generated/prisma/enums";
import type { Role, ModerationPolicy, CommentStatus, DocVisibility } from "@/generated/prisma/enums";
import { Prisma } from "@/generated/prisma/client";
import { generateToken } from "@/lib/tokens";
import { INVITE_TTL_MS } from "@/lib/invite";
import { appUrl } from "@/lib/app-url";
import { SAFE_EMAIL, SAFE_BOT_EMAIL, TEST_PASSWORD, E2E_PREFIX, E2E_TITLE_PREFIX, ADMIN_EMAIL, uniqueTitle, docFromText } from "./naming";
// server/ isn't under src/, but it's still part of the one tsconfig project
// (CLAUDE.md's ydoc-store note) — same relative-import style server/collab.ts
// itself uses for src/lib.
import { ydocStore, encodeYdocState } from "../server/ydoc-store";

function assertSafe(email: string) {
  if (!SAFE_EMAIL.test(email) && !SAFE_BOT_EMAIL.test(email)) {
    throw new Error(
      `Refusing to touch "${email}" — the e2e helpers only operate on @example.com addresses, and on e2e-…@multiblog.invalid bots.`,
    );
  }
}

export type TestUser = { id: string; email: string; name: string; role: Role; slug: string };

export async function createTestUser(opts: {
  email: string;
  /** Default the email's local part; null for a nameless account, whose slug is then made from its email. */
  name?: string | null;
  role?: Role;
  /** approvedCount 100 — enough to clear any realistic trust threshold. */
  trusted?: boolean;
  forceModerate?: boolean;
  /** Landing-page contributor fields (PLAN.md §17), preset without going through the self-service panel. */
  isListedContributor?: boolean;
  contributorOrder?: number | null;
  orcid?: string | null;
  website?: string | null;
  /** Default `colorForSeed(email)`; set one to pin which text color a fill gets. */
  color?: string;
  /** Default the name's first two letters, uppercased. */
  adminInitials?: string;
}): Promise<TestUser> {
  const {
    email,
    name: givenName,
    role = "ADMIN",
    trusted = false,
    forceModerate = false,
    isListedContributor = false,
    contributorOrder = null,
    orcid = null,
    website = null,
    color = colorForSeed(email),
  } = opts;
  const name = givenName === undefined ? email.split("@")[0] : givenName;
  const adminInitials = opts.adminInitials ?? (name ?? email).slice(0, 2).toUpperCase();
  assertSafe(email);

  // Delete-then-create rather than upsert: a leftover row from a killed run
  // could carry the wrong role or a stale Commenter, and the point of a
  // fixture is a known starting state.
  await deleteTestUser(email);

  const passwordHash = await bcrypt.hash(TEST_PASSWORD, 12);
  const user = await prisma.user.create({
    data: {
      email,
      slug: await uniqueUserSlug(name, email),
      name,
      passwordHash,
      role,
      color,
      adminInitials,
      isListedContributor,
      contributorOrder,
      orcid,
      website,
    },
  });

  if (trusted || forceModerate) {
    await prisma.commenter.create({
      data: {
        userId: user.id,
        email: user.email,
        displayName: name ?? email.split("@")[0],
        approvedCount: trusted ? 100 : 0,
        forceModerate,
      },
    });
  }

  return { id: user.id, email: user.email, name: name ?? "", role, slug: user.slug };
}

/**
 * Changes a user's role behind the app's back, the way an admin promoting
 * someone in another browser would — the setup /dashboard's session refresh
 * exists to handle, since the signed-in JWT still carries the old role.
 */
export async function setTestUserRole(email: string, role: Role): Promise<void> {
  assertSafe(email);
  await prisma.user.update({ where: { email }, data: { role } });
}

export async function deleteTestUser(email: string): Promise<void> {
  assertSafe(email);
  await deleteAccount(email);
}

/**
 * `deleteTestUser`'s body, without its address check. **An account's bots go
 * before it, deleted ones included**, found by their person: hard-deleting a
 * person sets `works_for_user_id` to null on each bot, after which nothing
 * ties one to the suite, since a bot made at Approve takes its address from
 * its person's slug, which need not start with the suite's prefix
 * (docs/MCP.md §21, "Testing"). They skip the address check for that reason,
 * their person having passed it.
 */
async function deleteAccount(email: string): Promise<void> {
  const account = await prismaIncludingDeleted.user.findUnique({ where: { email }, select: { id: true } });
  if (account) {
    const bots = await prismaIncludingDeleted.user.findMany({ where: { worksForUserId: account.id }, select: { email: true } });
    for (const bot of bots) await deleteAccount(bot.email);
  }
  // Commenter.email is unique and its userId FK is optional, so deleting the
  // User alone strands a row that then blocks reusing this address — the same
  // collision scripts/test-user.ts documents. comment.commenter_id is ON
  // DELETE RESTRICT, so a second user who commented through the real form
  // during the test (comment-markdown.spec.ts) would otherwise block their
  // own teardown when their fixture tears down before the post's — the
  // comments go first, taking their revisions with them by cascade.
  await prisma.comment.deleteMany({ where: { commenter: { email } } });
  await prisma.commenter.deleteMany({ where: { email } });
  // The email-collision log names the account by a SET NULL key, so its rows
  // would outlive it; a spec that logged one meets them in the next run's
  // count otherwise (docs/COMMENTS.md, "The log").
  await deleteEmailCollisionsFor(email);
  // annotation.user_id is ON DELETE RESTRICT (an annotation's author is never
  // optional, unlike Commenter's) — a secondUser({role: "AUTHORIZED"}) who
  // annotated a doc during the test would otherwise block their own
  // teardown. deleted_by_user_id is ON DELETE SET NULL, so only the
  // authored side needs handling here. Each deleted annotation's own ydoc
  // row (§13a) has to go too, captured before the deleteMany — same "no FK
  // means nothing cascades this" reasoning as deleteTestDoc above.
  const user = account;
  if (user) {
    // doc.wiki_owner_user_id is RESTRICT, so the pages in this person's
    // namespace go before them (docs/WIKI.md "Data model"), as deleteTestDoc
    // deletes a doc, its ydoc and its annotations' ydocs.
    const pages = await prismaIncludingDeleted.doc.findMany({ where: { wikiOwnerUserId: user.id }, select: { id: true } });
    for (const page of pages) await deleteTestDoc(page.id);
    const annotationIds = (
      await prisma.annotation.findMany({ where: { userId: user.id }, select: { id: true } })
    ).map((a) => a.id);
    await prisma.annotation.deleteMany({ where: { userId: user.id } });
    if (annotationIds.length > 0) {
      await prisma.ydoc.deleteMany({ where: { id: { in: annotationIds.map(ydocIdForAnnotation) } } });
    }
    // doc_link.user_id and doc_link_group.user_id are the same shape of
    // required, RESTRICT-by-default FK — and unlike annotations, PLAN.md
    // §14b's soft delete is deletedAt-only, so a group "deleted" through
    // the UI (updateDocLinkGroup's soft delete) still owns the row and
    // still blocks this. Links first (a link can live in a group owned by
    // someone else), then this user's own groups (whose onDelete: Cascade
    // takes any remaining links in them, e.g. someone else's link inside
    // a group this user created).
    await prisma.docLink.deleteMany({ where: { userId: user.id } });
    await prisma.docLinkGroup.deleteMany({ where: { userId: user.id } });
    // anchored_link.created_by_id is the same shape of required RESTRICT FK
    // (docs/ANCHORED_LINKS.md) — a link minted or drafted during a test
    // would otherwise block its creator's teardown. Hard delete; the FK
    // cascade takes the anchor rows. deleted_by_user_id is SET NULL and
    // needs nothing.
    await prisma.anchoredLink.deleteMany({ where: { createdById: user.id } });
    // post_author.user_id cascades and post_author.created_user_id is
    // RESTRICT, and addTestPostAuthor points both at the same user. Which wins
    // is the order Postgres fires their triggers in, which is the order the
    // constraints were created in: a database built by the migrations
    // cascades first, one restored from a dump checks first and refuses. The
    // rows the cascade would take, deleted first, need neither.
    await prisma.postAuthor.deleteMany({ where: { userId: user.id } });
  }
  await prisma.user.deleteMany({ where: { email } });
}

export type TestPost = {
  id: string;
  slug: string;
  title: string;
  docId: string;
  /** null unless `publish` was requested. */
  eventId: string | null;
  /**
   * The public page, `/yyyy/mm/dd/slug` (PLAN.md §21) — null unless
   * `publish` was requested, since a draft has no date yet. Specs navigate
   * here rather than building the URL by hand; for a post the *browser*
   * publishes, `getPostPath` reads the path back afterwards.
   */
  path: string | null;
  bodyText: string;
};

// PLAN.md §15 — a post is a snapshot of a doc, so creating one always creates
// its own throwaway backing doc first (createTestDoc, below — same E2E_TITLE_
// PREFIX naming, so sweepTestData's existing doc sweep catches it even if a
// test's own teardown doesn't run). publish snapshots that doc's just-seeded
// content and publishes it immediately, the fixture-level equivalent of
// publishPostFromDoc (src/app/actions/posts.ts).
export async function createTestPost(opts: {
  authorEmail: string;
  title?: string;
  bodyText?: string;
  /** The backing doc's body as TipTap JSON, in place of `bodyText`: for a post made from a doc holding entity chips. */
  body?: JSONContent;
  policy?: ModerationPolicy;
  publish?: boolean;
  /**
   * ISO timestamp for `publishedAt` (a string, since this crosses the JSON
   * bridge in e2e/db.ts) — for a spec that needs a post on a *known* date,
   * such as the date archives (PLAN.md §21h). Must be in the past, or the
   * post is scheduled rather than published and `path` would lie. Defaults
   * to now.
   */
  publishedAt?: string;
  /**
   * ISO timestamp in the future: the post is *scheduled* for then rather than
   * published — the event is SCHEDULED and `publishedAt` is that time, as
   * schedulePostFromDoc writes them — so `path` is null. Implies `publish`.
   */
  scheduledFor?: string;
}): Promise<TestPost> {
  const {
    authorEmail,
    title = uniqueTitle("post"),
    bodyText = "The quick brown fox jumps over the lazy dog.",
    body,
    policy = "AUTO",
    scheduledFor: scheduledForIso,
    publish = scheduledForIso !== undefined,
    publishedAt: publishedAtIso,
  } = opts;
  assertSafe(authorEmail);

  const author = await prisma.user.findUnique({ where: { email: authorEmail } });
  if (!author) throw new Error(`No such test author: ${authorEmail}`);

  const doc = await createTestDoc({ authorEmail, title: uniqueTitle("post-doc"), ...(body ? { body } : { bodyText }) });

  const post = await prisma.post.create({
    data: {
      slug: await uniquePostSlug(title),
      title,
      docId: doc.id,
      moderationPolicy: policy,
      authors: { create: { userId: author.id, bylineOrder: 0, createdUserId: author.id } },
    },
  });

  let eventId: string | null = null;
  let path: string | null = null;
  if (publish) {
    const throughUpdateId = await ydocStore.maxUpdateId(ydocIdForDoc(doc.id));
    if (throughUpdateId === null) throw new Error(`Test doc ${doc.id} has no update history to publish.`);
    const { snapshotId, doc: materialized } = await ensureYdocSnapshotAt({
      ydocId: ydocIdForDoc(doc.id),
      throughUpdateId,
      userId: author.id,
    });
    const { proseJson, title: docTitle } = await postContentFromYdoc(materialized);
    materialized.destroy();
    const publishedTitle = title || docTitle || "Untitled";
    const scheduledFor = scheduledForIso ? new Date(scheduledForIso) : null;
    if (scheduledFor && (Number.isNaN(scheduledFor.getTime()) || scheduledFor.getTime() <= Date.now())) {
      throw new Error(`createTestPost: scheduledFor must be a valid timestamp in the future, got ${scheduledForIso}`);
    }
    const publishedAt = scheduledFor ?? (publishedAtIso ? new Date(publishedAtIso) : new Date());
    if (!scheduledFor && (Number.isNaN(publishedAt.getTime()) || publishedAt.getTime() > Date.now())) {
      throw new Error(`createTestPost: publishedAt must be a valid timestamp in the past, got ${publishedAtIso}`);
    }

    const event = await prisma.postPublicationEvent.create({
      data: {
        postId: post.id,
        type: scheduledFor ? "SCHEDULED" : "PUBLISHED",
        docId: doc.id,
        ydocSnapshotId: snapshotId,
        title: publishedTitle,
        proseJson: proseJson as Prisma.InputJsonValue,
        actorId: author.id,
        // What publishPostFromDoc writes: a first publish's event is the
        // same instant as publishedAt, so a fixture post dated 2001 is not
        // "updated" today on its editor (PLAN.md §15c). A scheduled one is
        // written now, for a publishedAt still to come.
        ...(scheduledFor ? { scheduledFor } : { createdAt: publishedAt }),
      },
    });
    await prisma.post.update({
      where: { id: post.id },
      data: {
        title: publishedTitle,
        proseJson: proseJson as Prisma.InputJsonValue,
        publishEventId: event.id,
        publishedAt,
      },
    });
    eventId = event.id;
    path = scheduledFor ? null : postPath({ slug: post.slug, publishedAt });
  }

  return { id: post.id, slug: post.slug, title: post.title, docId: doc.id, eventId, path, bodyText };
}

/**
 * Where the post is publicly readable *now* — null for a draft or a
 * scheduled post. The fixture can't know a draft's path up front (the date is
 * `publishedAt`, set by the publish itself), so a spec that publishes through
 * the browser asks here rather than guessing "today", which would cross
 * midnight in UTC at some point and read exactly like a regression.
 */
export async function getPostPath(postId: string): Promise<string | null> {
  const post = await prisma.post.findUnique({
    where: { id: postId },
    select: { slug: true, publishedAt: true, publishEventId: true },
  });
  if (!post || derivePostStatus(post) !== "published") return null;
  return postPath(post);
}

/**
 * Unpublishes a post the way unpublishPost does: publishEventId cleared, an
 * UNPUBLISHED event recorded, and publishedAt left set — the leftover a
 * `publishedAt`-only test mistakes for a live post. Revalidates nothing, so a
 * page already open stays as it was, which is the point for a spec asking what
 * that page can still fetch.
 */
export async function unpublishTestPost(postId: string): Promise<void> {
  const post = await prisma.post.findUniqueOrThrow({
    where: { id: postId },
    include: { authors: { include: { user: true } } },
  });
  if (post.authors.length === 0 || post.authors.some((a) => !SAFE_EMAIL.test(a.user.email))) {
    throw new Error(`Refusing to unpublish post "${post.title}" — it has a non-throwaway (or missing) author.`);
  }
  await prisma.$transaction([
    prisma.post.update({ where: { id: postId }, data: { publishEventId: null } }),
    prisma.postPublicationEvent.create({ data: { postId, type: "UNPUBLISHED", actorId: post.authors[0].userId } }),
  ]);
}

export async function deleteTestPost(idOrSlug: string): Promise<void> {
  // Deleted rows included: a post a spec soft-deleted still holds its doc.
  const post = await prismaIncludingDeleted.post.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: { authors: { include: { user: true } } },
  });
  if (!post) return;

  const unsafe = post.authors.filter((a) => !SAFE_EMAIL.test(a.user.email));
  if (post.authors.length === 0 || unsafe.length > 0) {
    throw new Error(`Refusing to delete post "${post.title}" — it has a non-throwaway (or missing) author.`);
  }
  const docId = post.docId;
  // Post.doc is ON DELETE RESTRICT (PLAN.md §15) — the post has to go first.
  await prisma.post.delete({ where: { id: post.id } });
  // Best-effort: createTestPost always creates its own private backing doc,
  // so cleaning it up here too (rather than waiting for sweepTestData's
  // generic doc sweep) is safe. deleteTestDoc no-ops on an id that's already
  // gone, which covers a post created from a *shared* fixture doc (draftDoc/
  // sharedDoc) whose own teardown will delete it separately.
  await deleteTestDoc(docId).catch(() => {});
}

// The transaction `lockCommentThreads` leaves open for
// `deletePostUnderThreadLock` to finish: one at a time in each worker's process.
let heldThreadLock: { docId: string; release: () => void; done: Promise<void> } | null = null;

/**
 * Takes the lock that makes every read of `comment_thread` wait, and answers
 * once it is held. `deletePostUnderThreadLock` then hard-deletes this post
 * under it and lets go. A page asked for between the two reads the post's
 * comments, waits for their threads, and finds none: a comment whose thread
 * is null, which is what a hard delete beside any read can leave
 * (docs/DATABASE.md, "A relation is loaded in a statement of its own").
 *
 * The whole table is held, since a plain read waits for nothing less, so every
 * other worker's read of a thread waits too: keep the time between the two
 * calls short. The lock is let go after 15 seconds whatever happens.
 */
export async function lockCommentThreads(postId: string): Promise<void> {
  if (heldThreadLock) throw new Error("lockCommentThreads: this worker already holds the lock.");
  const post = await prisma.post.findUnique({ where: { id: postId }, include: { authors: { include: { user: true } } } });
  if (!post) throw new Error(`lockCommentThreads: no post ${postId}.`);
  if (post.authors.length === 0 || post.authors.some((a) => !SAFE_EMAIL.test(a.user.email))) {
    throw new Error(`Refusing to delete post "${post.title}" — it has a non-throwaway (or missing) author.`);
  }
  let held!: () => void;
  let release!: () => void;
  const taken = new Promise<void>((resolve) => (held = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE "comment_thread" IN ACCESS EXCLUSIVE MODE`;
      held();
      await released;
      await tx.post.delete({ where: { id: postId } });
    },
    { timeout: 15_000 },
  );
  // Its failure is `deletePostUnderThreadLock`'s to report; unhandled, it would end this process.
  done.catch(() => {});
  heldThreadLock = { docId: post.docId, release, done };
  try {
    // The lock, or the transaction failing before it took it.
    await Promise.race([taken, done]);
  } catch (err) {
    heldThreadLock = null;
    throw err;
  }
}

/**
 * Waits `afterMs`, hard-deletes the post `lockCommentThreads` named, lets the
 * lock go, and removes the post's own doc as `deleteTestPost` does. `afterMs`
 * is the time a page asked for at the same moment has to read its comments
 * before the delete is committed.
 */
export async function deletePostUnderThreadLock(afterMs: number): Promise<{ releasedAt: number }> {
  const lock = heldThreadLock;
  if (!lock) throw new Error("deletePostUnderThreadLock: lockCommentThreads comes first.");
  heldThreadLock = null;
  await new Promise((resolve) => setTimeout(resolve, afterMs));
  lock.release();
  await lock.done;
  const releasedAt = Date.now();
  await deleteTestDoc(lock.docId).catch(() => {});
  return { releasedAt };
}

// ---------------------------------------------------------------------------
// Docs and annotations (PLAN.md §12) — same @example.com safety rail as
// posts/users; deleteTestDoc additionally removes the doc's derived ydoc:
// row (§12b: no FK between the two tables, so nothing cascades this).
// ---------------------------------------------------------------------------

export type TestDoc = { id: string; slug: string; title: string };

/**
 * Creates a doc the same way createDocAction does — a doc row plus an
 * eagerly-created ydoc row (ydocStore.createIfAbsent), so it's a real
 * invariant-1 document, not a hand-rolled shortcut around the code path
 * under test. bodyText, if given, seeds the "default" fragment via the same
 * TiptapTransformer.toYdoc path server/collab.ts's onLoadDocument uses to
 * seed a post from a revision — merged into a fresh Y.Doc via
 * encodeStateAsUpdate/applyUpdate so the seeded doc's own clientID isn't
 * reused, mirroring the caution in that same onLoadDocument's title-seeding
 * comment.
 */
export async function createTestDoc(opts: {
  authorEmail: string;
  title?: string;
  visibility?: DocVisibility;
  bodyText?: string;
  /** A body as TipTap JSON, for a doc that needs headings or lists — in place of `bodyText`. */
  body?: JSONContent;
  /** The doc's style per chip kind (docs/ENTITY_CHIPS.md, "Styling"), set in its ydoc and cached on its row as a store leaves them. */
  chipStyles?: Record<string, unknown>;
}): Promise<TestDoc> {
  const { authorEmail, title = uniqueTitle("doc"), visibility = "PRIVATE", bodyText, body } = opts;
  assertSafe(authorEmail);

  const author = await prisma.user.findUnique({ where: { email: authorEmail } });
  if (!author) throw new Error(`No such test author: ${authorEmail}`);

  const doc = await prisma.doc.create({
    data: {
      slug: await uniqueDocSlug(title),
      title,
      visibility,
      createdByUserId: author.id,
      authors: { create: { userId: author.id, bylineOrder: 0 } },
    },
  });

  const seed = new Y.Doc();
  if (bodyText || body) {
    // docContentExtensions, a superset of contentExtensions, so a `body`
    // may carry author and annotation marks as an edited doc does.
    const seeded = TiptapTransformer.toYdoc(body ?? docFromText(bodyText!), "default", docContentExtensions);
    Y.applyUpdate(seed, Y.encodeStateAsUpdate(seeded));
    seeded.destroy();
  }
  // The title is a *separate* Yjs fragment (PLAN.md §3d) and it, not the
  // Doc.title column, is canonical — server/doc-cache.ts derives the column
  // from it whenever the collab server touches the document. Seed only the
  // body and the first store debounce writes an empty title straight over the
  // title this fixture was asked for, so any spec that opens the doc and then
  // looks for its title by name fails in a way that reads like a title bug.
  const seededTitle = TiptapTransformer.toYdoc(
    { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: title }] }] },
    "title",
    titleExtensions,
  );
  Y.applyUpdate(seed, Y.encodeStateAsUpdate(seededTitle));
  seededTitle.destroy();
  for (const [kind, style] of Object.entries(opts.chipStyles ?? {})) setChipStyle(seed, kind, style);

  const { ydoc, stateVector } = encodeYdocState(seed);
  // Write the same title/prose_json cache the collab server would write on its
  // first store debounce, via that same derivation. Without it prose_json
  // stays NULL and nothing recomputes it on read, so a fixture doc measures 0
  // characters on /docs however much body text it was given — which is a
  // fixture that quietly can't be used to test anything reading a doc's body.
  const cached = await docCacheFromYdoc(seed);
  seed.destroy();
  await ydocStore.createIfAbsent(ydocIdForDoc(doc.id), ydoc, stateVector);
  // prose_json_length follows from the doc_sync_prose_json_length trigger.
  const cachedDoc = await prisma.doc.update({
    where: { id: doc.id },
    data: {
      proseJson: cached.proseJson as Prisma.InputJsonValue,
      title: cached.title,
      ...(cached.chipStyles ? { chipStyles: cached.chipStyles as Prisma.InputJsonValue } : {}),
    },
  });

  return { id: cachedDoc.id, slug: cachedDoc.slug, title: cachedDoc.title };
}

/**
 * Adds a co-author to an existing test doc. A PRIVATE doc admits its listed
 * authors alone, whatever the role (docs/PERMISSIONS.md), so a spec putting two
 * identities in one doc's editor — secondUser() alongside a fixture's
 * draftDoc, say — has to give the second one a byline of its own first.
 */
/**
 * Renames a doc's slug through changeDocSlug, the function the /doc/[slug]/slug
 * page's action calls, so the old slug lands in doc_slug_history exactly as a
 * real rename leaves it. Attributed to the doc's first byline author, who is a
 * throwaway by createTestDoc's construction. Returns the new slug.
 */
export async function renameTestDocSlug(docId: string): Promise<string> {
  const author = await prisma.docAuthor.findFirstOrThrow({
    where: { docId },
    orderBy: { bylineOrder: "asc" },
    include: { user: true },
  });
  assertSafe(author.user.email);
  return changeDocSlug(docId, await uniqueDocSlug(uniqueTitle("renamed")), author.userId);
}

/**
 * Gives a test file a new slug through the app's own `changeFileSlug`, so its
 * old one lands in FileSlugHistory and `/pdf/<old>` redirects, as a rename in
 * /files leaves it. Returns the new slug. Attributed to the file's first owner.
 */
export async function renameTestFileSlug(fileId: string): Promise<string> {
  const owner = await prisma.fileOwner.findFirstOrThrow({
    where: { fileId },
    orderBy: { ownerOrder: "asc" },
    include: { user: true },
  });
  assertSafe(owner.user.email);
  return changeFileSlug(fileId, await uniqueFileSlug(uniqueTitle("renamed")), owner.userId);
}

/**
 * Moves a test doc's, post's, user's or file's slug to a fresh one and then
 * back, both through its kind's own `change*Slug`, as "Use this url" on the
 * slug page (or the manage page's for a file) does when it offers the old slug
 * back. Answers the slug it started on, the one it moved to, the one it ended
 * on, and the slugs in its history afterwards. Whose the entity is is checked
 * through its first byline author, owner or its own email.
 */
export async function takeBackOwnOldSlug(opts: {
  kind: "doc" | "post" | "user" | "file";
  id: string;
}): Promise<{ start: string; away: string; final: string; history: string[] }> {
  const { kind, id } = opts;
  const away = slugify(uniqueTitle("away"), kind);
  switch (kind) {
    case "doc": {
      const doc = await prisma.doc.findUniqueOrThrow({
        where: { id },
        select: { slug: true, authors: { orderBy: { bylineOrder: "asc" }, take: 1, select: { user: { select: { id: true, email: true } } } } },
      });
      const actor = doc.authors[0].user;
      assertSafe(actor.email);
      await changeDocSlug(id, away, actor.id);
      const final = await changeDocSlug(id, doc.slug, actor.id);
      const history = await prisma.docSlugHistory.findMany({ where: { docId: id }, select: { slug: true } });
      return { start: doc.slug, away, final, history: history.map((row) => row.slug) };
    }
    case "post": {
      const post = await prisma.post.findUniqueOrThrow({
        where: { id },
        select: { slug: true, authors: { orderBy: { bylineOrder: "asc" }, take: 1, select: { user: { select: { email: true } } } } },
      });
      assertSafe(post.authors[0].user.email);
      await changePostSlug(id, away);
      const final = await changePostSlug(id, post.slug);
      const history = await prisma.postSlugHistory.findMany({ where: { postId: id }, select: { slug: true } });
      return { start: post.slug, away, final, history: history.map((row) => row.slug) };
    }
    case "user": {
      const user = await prisma.user.findUniqueOrThrow({ where: { id }, select: { slug: true, email: true } });
      assertSafe(user.email);
      await changeUserSlug(id, away);
      const final = await changeUserSlug(id, user.slug);
      const history = await prisma.userSlugHistory.findMany({ where: { userId: id }, select: { slug: true } });
      return { start: user.slug, away, final, history: history.map((row) => row.slug) };
    }
    case "file": {
      const file = await prisma.storedFile.findUniqueOrThrow({
        where: { id },
        select: { slug: true, owners: { orderBy: { ownerOrder: "asc" }, take: 1, select: { user: { select: { id: true, email: true } } } } },
      });
      const actor = file.owners[0].user;
      assertSafe(actor.email);
      await changeFileSlug(id, away, actor.id);
      const final = await changeFileSlug(id, file.slug, actor.id);
      const history = await prisma.fileSlugHistory.findMany({ where: { fileId: id }, select: { slug: true } });
      return { start: file.slug, away, final, history: history.map((row) => row.slug) };
    }
  }
}

export async function addTestDocAuthor(docId: string, email: string): Promise<void> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  const maxOrder = await prisma.docAuthor.aggregate({ where: { docId }, _max: { bylineOrder: true } });
  await prisma.docAuthor.create({
    data: { docId, userId: user.id, bylineOrder: (maxOrder._max.bylineOrder ?? -1) + 1 },
  });
}

/**
 * The doc's current author emails, in byline order — server truth for
 * settling DocSettingsPanel's author checkboxes, which flip optimistically
 * before their server action lands (handleAuthorToggle's setAuthors-then-
 * startTransition). A spec that toggles an author and only asserts
 * toBeChecked can end while the action is still in flight — or after the
 * "Author list changed — please retry" concurrency guard silently rejected
 * it — and the doc.spec Settings test once died in *teardown* that way:
 * with the admin's re-add unlanded and the co-author's row cascaded away by
 * secondUser's earlier teardown, deleteTestDoc found zero authors and its
 * safety guard refused (docs/playwright-flakiness.html, class 5).
 */
export async function getDocAuthorEmails(docId: string): Promise<string[]> {
  const rows = await prisma.docAuthor.findMany({
    where: { docId },
    orderBy: { bylineOrder: "asc" },
    include: { user: { select: { email: true } } },
  });
  return rows.map((r) => r.user.email);
}

/**
 * Adds a co-author to an existing test post — the /posts counterpart to
 * addTestDocAuthor above, needed to build a multi-author post at all (the
 * Authors filter's ALL/EXACTLY modes have nothing to distinguish from ANY
 * without one). Unlike DocAuthor, PostAuthor also carries createdUserId
 * (who granted the byline) — self-attributed here, the same shape
 * createTestPost's own first author gets.
 */
export async function addTestPostAuthor(postId: string, email: string): Promise<void> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  const maxOrder = await prisma.postAuthor.aggregate({ where: { postId }, _max: { bylineOrder: true } });
  await prisma.postAuthor.create({
    data: { postId, userId: user.id, bylineOrder: (maxOrder._max.bylineOrder ?? -1) + 1, createdUserId: user.id },
  });
}

export type TestFile = {
  id: string;
  /** Its version 1, the latest: an id of its own, never the file's (docs/PDF.md §13). */
  versionId: string;
  slug: string;
  title: string;
  sha256: string;
  pageCount: number;
  byteSize: number;
  /** Normalised text of each page, index 0 = page 1 — what a spec asserts a selection against. */
  pages: string[];
};


// File storage is content-addressed (src/lib/file-storage.ts), and nearly
// every test file is the *same* two pages of fixed text — one blob, one sha,
// shared by every spec that never passes `pages`. That makes the sweep in
// deleteTestFile a race across workers: it deletes its row, counts the rows
// left on the sha, and removes the bytes at zero, while another worker's
// createTestFile can land its bytes-then-row in between. The loser answers
// 503 "File contents are missing" for a row created milliseconds earlier —
// anchored-link-editing.spec.ts:291, once at 10 firefox workers (2026-09-14),
// once in a chromium full run (2026-09-17) and once more in firefox
// (2026-09-19), always on the default blob's sha.
//
// So both sides run under one Postgres advisory lock keyed on the sha: a
// create holds it from writing the bytes until its row is committed, a
// delete from removing its row until the bytes are gone or found still
// referenced. Transaction-scoped (`pg_advisory_xact_lock`) inside an
// interactive transaction, because Prisma's pool hands the lock and the
// unlock to whichever connection is free — a session lock would be released
// on the wrong one. The transaction holds one connection and nothing else;
// the work inside uses the ordinary client, so the row is committed and
// visible before the lock is released.
async function withShaLock<T>(sha256: string, work: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      // The app's own lock on a hash (docs/PDF.md §13, "The upload"), which
      // every upload's insert and every removal of a blob takes: a spec that
      // uploads through a route and another worker's delete of the same bytes
      // then can't cross either. Nothing `work` calls takes it again, which
      // would wait on this transaction for good.
      await lockFileHash(tx, sha256);
      return work();
    },
    // A cold extractPdf under a loaded suite runs well past the 5 s default.
    { maxWait: 30_000, timeout: 120_000 },
  );
}

/**
 * A throwaway uploaded file (PLAN.md §19).
 *
 * Goes through the **real** storage and extraction path — storeUploadStream and
 * extractPdf, not a hand-written row — so a fixture file is byte-for-byte what
 * the upload route would have produced. A shortcut here (a fake sha256, an
 * empty file_page_text) would leave every viewer and anchoring spec testing a
 * shape production never creates.
 *
 * Text comes from scripts/make-test-pdf.ts, and the returned `pages` are the
 * extractor's own output rather than the input strings — normalisation joins
 * lines and collapses whitespace, so what a spec must search for on screen is
 * this, not what was written into the PDF.
 */
export async function createTestFile(opts: {
  /** The file's sole owner — a file has owners, not authors (schema.prisma's FileOwner). */
  ownerEmail: string;
  title?: string;
  visibility?: DocVisibility;
  pages?: string[][];
  /**
   * A table of contents for the generated PDF, if the spec needs one. Most
   * don't: a PDF without an outline is the common case in the wild and the
   * default here, so the Contents pane's empty state is what every other spec's
   * fixture exercises.
   */
  outline?: readonly TestOutlineItem[];
  /**
   * What the generated PDF calls its own pages — front matter in roman
   * numerals, a body restarting at 1, and so on (PLAN.md §19c). Absent by
   * default, which is the common case in the wild.
   */
  pageLabels?: readonly TestPageLabelRange[];
  /** The pages (1-based) that draw a filled rectangle: one with no lines is a sheet with ink and no text. */
  inked?: readonly number[];
  /** Links the generated PDF draws from a line of one page to a place in the document. */
  links?: readonly TestLinkItem[];
}): Promise<TestFile> {
  const { ownerEmail, title = uniqueTitle("file"), visibility = "PRIVATE" } = opts;
  assertSafe(ownerEmail);

  const owner = await prisma.user.findUnique({ where: { email: ownerEmail } });
  if (!owner) throw new Error(`No such test user: ${ownerEmail}`);

  const pageLines = opts.pages ?? [
    ["The quick brown fox jumps over the lazy dog.", "Page one of a throwaway test document."],
    ["Page two begins here, well past the first screenful.", "Distinctive phrase: xylophone marmalade."],
  ];

  const bytes = buildTestPdf(pageLines, { outline: opts.outline, pageLabels: opts.pageLabels, inked: opts.inked, links: opts.links });
  // Hashed here as well as by the store, because the lock has to be taken
  // before the bytes are written and the store only reports the sha after.
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const { stored, parsed, file } = await withShaLock(sha256, async () => {
    const stored = await storeUploadStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
    if (stored.sha256 !== sha256) throw new Error(`Stored sha ${stored.sha256} differs from the computed ${sha256}.`);
    const parsed = await extractPdf(await readFile(storagePathFor(stored.sha256)));
    // Labels and the outline are stored as the upload stores them
    // (file-ingest.ts), so the page knows whether there is an outline before
    // the viewer has loaded the document (docs/PDF.md §10a).
    const metadata = await extractPdfMetadata(await readFile(storagePathFor(stored.sha256)));

    // The upload's own writer (createFileWithFirstVersion), so the file has
    // its version 1 as an uploaded one does: with an id of its own, which no
    // migrated file's version 1 has (docs/PDF.md §13, "Versions"). A spec
    // that passes a file's id for a version's therefore fails here.
    const slug = await uniqueFileSlug(title);
    const file = await prisma.$transaction((tx) =>
      createFileWithFirstVersion(tx, {
        slug,
        title,
        visibility,
        uploaderId: owner.id,
        ownerIds: [owner.id],
        bytes: {
          filename: `${title.replace(/[^\w.-]+/g, "-")}.pdf`,
          contentType: "application/pdf",
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          pageCount: parsed.pageCount,
          pages: { textVersion: parsed.textVersion, texts: parsed.pages },
          metadata,
        },
      }),
    );
    return { stored, parsed, file };
  });

  return {
    id: file.id,
    versionId: file.versionId,
    slug: file.slug,
    title,
    sha256: stored.sha256,
    pageCount: parsed.pageCount,
    byteSize: stored.byteSize,
    pages: parsed.pages,
  };
}

export type TestFileVersion = {
  /** Its own id: only a migrated version 1 shares its file's. */
  id: string;
  number: number;
  sha256: string;
  /** Normalised text of each sheet, as `TestFile.pages` is. */
  pages: string[];
};

/**
 * A further version of a throwaway file (docs/PDF.md §13): new bytes beside
 * the ones it has, made as an upload and a promotion make them, and promoted
 * unless asked otherwise. For a spec that only reads a second version: a
 * filter by version that is missing passes every test while each file has
 * one, and what it draws or lists wrongly here is the proof it exists.
 *
 * What is on the earlier version stays there: this moves no note and no link
 * part, as a promotion without a carry moves none.
 */
export async function addTestFileVersion(
  fileId: string,
  opts: { pages: string[][]; pageLabels?: readonly TestPageLabelRange[]; promote?: boolean; inked?: number[] },
): Promise<TestFileVersion> {
  const file = await prismaIncludingDeleted.storedFile.findUnique({
    where: { id: fileId },
    select: { id: true, title: true, currentVersionId: true, owners: { select: { userId: true, user: { select: { email: true } } } }, _count: { select: { versions: true } } },
  });
  if (!file || file.owners.length === 0) throw new Error(`addTestFileVersion: no file ${fileId}.`);
  file.owners.forEach((owner) => assertSafe(owner.user.email));
  const uploaderId = file.owners[0].userId;
  const promote = opts.promote ?? true;

  const bytes = buildTestPdf(opts.pages, { pageLabels: opts.pageLabels, inked: opts.inked });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return withShaLock(sha256, async () => {
    const stored = await storeUploadStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
    const parsed = await extractPdf(await readFile(storagePathFor(stored.sha256)));
    const version = await prisma.$transaction(async (tx) => {
      const tail = await tx.ydocUpdate.aggregate({ _max: { id: true } });
      const updateId = tail._max.id ?? BigInt(0);
      const now = new Date();
      const created = await tx.fileVersion.create({
        data: {
          fileId: file.id,
          // Never reused: one more than the file's rows, an abandoned one's included.
          number: file._count.versions + 1,
          filename: `${file.title.replace(/[^\w.-]+/g, "-")}-v${file._count.versions + 1}.pdf`,
          contentType: "application/pdf",
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          pageCount: parsed.pageCount,
          baseVersionId: file.currentVersionId,
          uploadedAt: now,
          uploadedByUserId: uploaderId,
          uploadedAtUpdateId: updateId,
          ...(promote ? { promotedAt: now, promotedByUserId: uploaderId, promotedAtUpdateId: updateId } : {}),
        },
        select: { id: true, number: true },
      });
      await tx.filePageText.createMany({
        data: parsed.pages.map((text, pageIndex) => ({ fileVersionId: created.id, pageIndex, textVersion: parsed.textVersion, text })),
      });
      if (promote) {
        await tx.storedFile.update({ where: { id: file.id }, data: { currentVersionId: created.id, updatedByUserId: uploaderId } });
      }
      return created;
    });
    return { id: version.id, number: version.number, sha256: stored.sha256, pages: parsed.pages };
  });
}

/** One version of a file as its row and the disk hold it: what a spec compares with what an upload, a promotion or an abandoning should have left. */
export type TestVersionFacts = {
  id: string;
  number: number;
  state: "latest" | "earlier" | "candidate" | "abandoned";
  sha256: string;
  filename: string;
  /** Whether the bytes its hash names are on disk. */
  bytesOnDisk: boolean;
  pageTextRows: number;
  /** The number of the version that was the latest when this one was uploaded. */
  baseNumber: number | null;
  uploadedByEmail: string | null;
  promotedByEmail: string | null;
  /** Whether the row holds the update id a promotion stamps. */
  promotedAtUpdateId: boolean;
  /**
   * Its page map as stored (docs/PDF.md §13, "Matching the pages"): for each
   * sheet of its base the 0-based sheet of this version, -1 for removed and
   * -2 for unmapped; the sheets of each side read as blank, which is the
   * blank-sheet read's own answer (`readSheetsInk`); with how many of its
   * questions are open, who stored it and the carry that did. Null where it
   * has none.
   */
  pageMap: { sheets: number[]; blank: { from: number[]; to: number[] }; openRuns: number; storedByEmail: string | null; carryId: string | null } | null;
};

/** A file's versions, in number order, each with what its row and the disk hold. */
export async function getFileVersionFacts(fileId: string): Promise<TestVersionFacts[]> {
  const file = await prismaIncludingDeleted.storedFile.findUniqueOrThrow({
    where: { id: fileId },
    select: {
      currentVersionId: true,
      versions: {
        orderBy: { number: "asc" },
        select: {
          id: true,
          number: true,
          sha256: true,
          filename: true,
          promotedAt: true,
          abandonedAt: true,
          promotedAtUpdateId: true,
          pageMap: true,
          pageMapCarryId: true,
          pageMapStoredBy: { select: { email: true } },
          baseVersion: { select: { number: true } },
          uploadedBy: { select: { email: true } },
          promotedBy: { select: { email: true } },
          _count: { select: { pageTexts: true } },
        },
      },
    },
  });
  return Promise.all(
    file.versions.map(async (version) => ({
      id: version.id,
      number: version.number,
      state: fileVersionState(version, file.currentVersionId),
      sha256: version.sha256,
      filename: version.filename,
      bytesOnDisk: (await storedByteSize(version.sha256)) !== null,
      pageTextRows: version._count.pageTexts,
      baseNumber: version.baseVersion?.number ?? null,
      uploadedByEmail: version.uploadedBy?.email ?? null,
      promotedByEmail: version.promotedBy?.email ?? null,
      promotedAtUpdateId: version.promotedAtUpdateId !== null,
      pageMap: ((map) =>
        map
          ? {
              sheets: map.sheets,
              blank: map.blank,
              openRuns: map.runs.filter((run) => run.answer === null).length,
              storedByEmail: version.pageMapStoredBy?.email ?? null,
              carryId: version.pageMapCarryId,
            }
          : null)(parsePageMap(version.pageMap)),
    })),
  );
}

async function testActor(email: string): Promise<{ userId: string; role: Role }> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, role: true } });
  return { userId: user.id, role: user.role };
}

function bodyOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** What a version's act came to: done, or the refusal's message, which is what a spec asserts on. */
export type VersionActOutcome = { ok: true; number: number } | { ok: false; error: string };

async function versionAct(run: () => Promise<{ number: number }>): Promise<VersionActOutcome> {
  try {
    return { ok: true, number: (await run()).number };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** `promoteFileVersion` as `email`, through the operation both front doors share: the version is named, never "the candidate". */
export async function promoteTestVersion(versionId: string, email: string): Promise<VersionActOutcome> {
  const actor = await testActor(email);
  return versionAct(() => promoteFileVersion(actor, versionId));
}

/** `abandonFileVersion` as `email`. */
export async function abandonTestVersion(versionId: string, email: string): Promise<VersionActOutcome> {
  const actor = await testActor(email);
  return versionAct(() => abandonFileVersion(actor, versionId));
}

/**
 * The interleaving the lock on a hash exists for, made to happen in order
 * (docs/PDF.md §13, "The upload"). An upload of bytes a candidate holds is
 * **staged**, which finds the blob on disk and stores nothing. It is then
 * **recorded**, as a new file, while this holds the lock on the hash as the
 * candidate's abandoning does: the record parses the bytes, which are still
 * there, and waits for the lock in the transaction that inserts its row. The
 * abandoning's own writes are made meanwhile, and the blob removed before the
 * lock is let go, no other row holding it. The record then has the lock, and
 * its check under it finds no blob.
 *
 * Without the lock the row is inserted before the removal, and without the
 * check after it: either leaves a version's row with no bytes.
 *
 * The abandoning is played here, statement for statement, since the real one
 * takes the lock itself and its place in the order couldn't be held. Answers
 * what the record came to, and the id of any file it made, for the spec to
 * delete.
 */
export async function uploadAcrossAbandon(opts: {
  candidateVersionId: string;
  email: string;
  /** The candidate's bytes again, as its uploader would send them. */
  pages: string[][];
  pageLabels?: readonly TestPageLabelRange[];
  /** Record them as the next version of this file, in place of a new file: `recordVersionUpload`'s check in place of `recordUpload`'s. */
  asVersionOf?: string;
}): Promise<{ deduped: boolean; recorded: { ok: true; fileId: string } | { ok: false; error: string; status: number } }> {
  const actor = await testActor(opts.email);
  const candidate = await prisma.fileVersion.findUniqueOrThrow({ where: { id: opts.candidateVersionId }, select: { sha256: true } });
  const staged = await stageUpload(actor, { body: bodyOf(buildTestPdf(opts.pages, { pageLabels: opts.pageLabels })), filename: "again.pdf" });
  if (staged.stored.sha256 !== candidate.sha256) throw new Error("uploadAcrossAbandon: those aren't the candidate's bytes.");
  type Recorded = { ok: true; fileId: string } | { ok: false; error: string; status: number };
  let recording: Promise<Recorded> | null = null;
  await prisma.$transaction(
    async (tx) => {
      await lockFileHash(tx, candidate.sha256);
      const record = opts.asVersionOf
        ? recordVersionUpload(actor, opts.asVersionOf, staged)
        : recordUpload(actor, staged, { title: uniqueTitle("across-abandon") });
      recording = record.then(
        (recorded): Recorded => ({ ok: true, fileId: recorded.file.id }),
        (err: unknown): Recorded => ({ ok: false, error: err instanceof Error ? err.message : String(err), status: err instanceof UploadError ? err.status : 0 }),
      );
      // Long enough for the record to parse two sheets and reach the lock.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      await tx.fileVersion.update({ where: { id: opts.candidateVersionId }, data: { abandonedAt: new Date() } });
      await tx.filePageText.deleteMany({ where: { fileVersionId: opts.candidateVersionId } });
      await deleteBytesIfUnreferenced(candidate.sha256, await tx.fileVersion.count({ where: { sha256: candidate.sha256, abandonedAt: null } }));
    },
    { timeout: 60_000 },
  );
  return { deduped: staged.stored.deduped, recorded: await recording! };
}

/**
 * A promotion and an abandoning of one candidate, begun together: two
 * managers' clicks. Each checks under the file row's lock that the version is
 * still the file's candidate, so exactly one may do what it was asked.
 * Without the lock both pass their check, and the file's latest version is
 * left abandoned, with no bytes.
 */
export async function raceVersionActs(versionId: string, email: string): Promise<{ promoted: VersionActOutcome; abandoned: VersionActOutcome }> {
  const actor = await testActor(email);
  const [promoted, abandoned] = await Promise.all([
    versionAct(() => promoteFileVersion(actor, versionId)),
    versionAct(() => abandonFileVersion(actor, versionId)),
  ]);
  return { promoted, abandoned };
}

/**
 * Holds the lock on a hash for `ms`, as an upload's insert or an abandoning
 * does, and answers when it let go: a spec starts it, runs the other of the
 * two against it, and checks that one finished only after this did.
 */
export async function holdFileHashLock(sha256: string, ms: number): Promise<{ releasedAt: number }> {
  await prisma.$transaction(
    async (tx) => {
      await lockFileHash(tx, sha256);
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    { timeout: ms + 30_000 },
  );
  return { releasedAt: Date.now() };
}

/**
 * A promotion that takes `ms` to commit: the file row locked and the pointer
 * moved, as `promoteFileVersion` does it, then a wait before the commit. A
 * capture that starts meanwhile has already resolved the old latest, and its
 * check, made inside its own transaction with the file row locked, has to
 * wait for this and then refuse (docs/PDF.md §13, "Versions"). A check made
 * before its transaction, or without the lock, lets the note land on the
 * outgoing version with nothing said.
 */
export async function promoteTestVersionSlowly(versionId: string, email: string, ms: number): Promise<{ committedAt: number }> {
  const actor = await testActor(email);
  const version = await prisma.fileVersion.findUniqueOrThrow({ where: { id: versionId }, select: { fileId: true } });
  await prisma.$transaction(
    async (tx) => {
      const file = await lockFileRow(tx, version.fileId);
      if (!file) throw new Error(`promoteTestVersionSlowly: no file for version ${versionId}.`);
      const tail = await tx.ydocUpdate.aggregate({ _max: { id: true } });
      await tx.fileVersion.update({
        where: { id: versionId },
        data: { promotedAt: new Date(), promotedByUserId: actor.userId, promotedAtUpdateId: tail._max.id ?? BigInt(0) },
      });
      await tx.storedFile.update({ where: { id: version.fileId }, data: { currentVersionId: versionId, updatedByUserId: actor.userId } });
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    { timeout: ms + 30_000 },
  );
  return { committedAt: Date.now() };
}

/** Same @example.com containment as deleteTestDoc, plus the shared-bytes rule. */
export type FileAnnotationFacts = {
  id: string;
  bodyText: string;
  /** The stored quote — derived server-side at post time, never client-supplied. */
  quotedText: string;
  pageIndex: number | null;
  quadCount: number;
  position: { start: number; end: number } | null;
  textVersion: string | null;
  /** The page text this server extracted at upload, at the target's own textVersion. */
  pageTextAtTarget: string | null;
};

/**
 * The stored anchor of every annotation on a file, alongside the page text the
 * *server* holds for it.
 *
 * Returning both is the point: it lets a spec assert that `quotedText` is
 * exactly `pageText.slice(position.start, position.end)` — that is, that the
 * quote was cut from the server's own extraction rather than accepted from the
 * client (PLAN.md §19, §12i's "a request field only, never a column"). Nothing
 * observable in the browser can distinguish those two.
 */
/** Which version each anchor into a file is on, by table: what a spec compares with the version it meant. */
export async function getFileAnchorVersions(fileId: string): Promise<{ annotations: (string | null)[]; linkParts: (string | null)[] }> {
  const [annotations, linkParts] = await Promise.all([
    prisma.annotation.findMany({ where: { fileId, pdfTarget: { not: Prisma.DbNull } }, orderBy: { createdAt: "asc" }, select: { fileVersionId: true } }),
    prisma.anchoredLinkAnchor.findMany({ where: { fileId }, orderBy: { id: "asc" }, select: { fileVersionId: true } }),
  ]);
  return { annotations: annotations.map((row) => row.fileVersionId), linkParts: linkParts.map((row) => row.fileVersionId) };
}

/** One anchor of a file, whole: every column of its row as Postgres writes it, so two readings compare exactly. */
export type TestAnchorRow = { kind: "annotation" | "link-part"; id: string; versionNumber: number | null; quotedText: string; row: string };

/**
 * Every row of a file that holds a PDF target, whole (docs/PDF.md §13,
 * "Moving a note forward"): what a spec compares before a carry and after
 * its undo. The row is `to_jsonb(row)::text`, which is canonical, so the
 * comparison passes no number through JavaScript.
 */
export async function getFileAnchorRows(fileId: string): Promise<TestAnchorRow[]> {
  const [notes, parts] = await Promise.all([
    prisma.$queryRaw<Omit<TestAnchorRow, "kind">[]>(Prisma.sql`
      SELECT a.id, v.number AS "versionNumber", a.quoted_text AS "quotedText", to_jsonb(a)::text AS "row"
      FROM annotation a LEFT JOIN file_version v ON v.id = a.file_version_id
      WHERE a.file_id = ${fileId} AND a.pdf_target IS NOT NULL ORDER BY a.created_at, a.id`),
    prisma.$queryRaw<Omit<TestAnchorRow, "kind">[]>(Prisma.sql`
      SELECT p.id, v.number AS "versionNumber", p.quoted_text AS "quotedText", to_jsonb(p)::text AS "row"
      FROM anchored_link_anchor p LEFT JOIN file_version v ON v.id = p.file_version_id
      WHERE p.file_id = ${fileId} ORDER BY p.link_id, p.part_order, p.id`),
  ]);
  return [...notes.map((row) => ({ kind: "annotation" as const, ...row })), ...parts.map((row) => ({ kind: "link-part" as const, ...row }))];
}

/** One row of a file's move history: a move, or a "stays here" mark (`toNumber` null). */
export type TestAnchorMove = {
  id: string;
  kind: "annotation" | "link-part";
  anchorId: string;
  fromNumber: number;
  toNumber: number | null;
  carryId: string | null;
  hidden: boolean;
  wasMarked: boolean;
  movedByEmail: string | null;
  /** The quote the anchor had on the version it left. */
  fromQuotedText: string;
};

/** A file's move history, oldest first. */
export async function getFileAnchorMoves(fileId: string): Promise<TestAnchorMove[]> {
  const rows = await prisma.fileAnchorMove.findMany({
    where: { fromVersion: { fileId } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      annotationId: true,
      anchoredLinkAnchorId: true,
      carryId: true,
      hidden: true,
      wasMarked: true,
      fromQuotedText: true,
      fromVersion: { select: { number: true } },
      toVersion: { select: { number: true } },
      movedBy: { select: { email: true } },
    },
  });
  return rows.map((row) => ({
    id: String(row.id),
    kind: row.annotationId ? "annotation" : "link-part",
    anchorId: (row.annotationId ?? row.anchoredLinkAnchorId)!,
    fromNumber: row.fromVersion.number,
    toNumber: row.toVersion?.number ?? null,
    carryId: row.carryId,
    hidden: row.hidden,
    wasMarked: row.wasMarked,
    movedByEmail: row.movedBy?.email ?? null,
    fromQuotedText: row.fromQuotedText,
  }));
}

/**
 * Writes one thing wrong into a throwaway file's page maps or its move
 * history, **beside every write layer**: what
 * `scripts/integrity/check-file-versions.ts` is there to report, and what
 * nothing in the app produces (docs/PDF.md §13, "Checks and tests").
 *
 * - `map`: a version's page map replaced with `map`; with `base: null` the
 *   version also forgets its base.
 * - `move`: a row of the history written by hand, a "stays here" mark where
 *   `toVersionId` is null. A move's row keeps the note's target as it stands,
 *   since the table's CHECK asks a move for one.
 * - `anchor`: a note put on a version by hand, its target and its history
 *   left as they were.
 * - `moved-at`: a note's newest move given a time `hours` off from the one
 *   it was written with, as a server that is not in UTC writes a
 *   `moved_at` left to the column's default.
 *
 * Answers the id of the history row it wrote, or null.
 */
export async function makeVersionFault(
  fault:
    | { fault: "map"; versionId: string; map: unknown; base?: null }
    | { fault: "move"; annotationId: string; fromVersionId: string; toVersionId: string | null }
    | { fault: "anchor"; annotationId: string; versionId: string }
    | { fault: "moved-at"; annotationId: string; hours: number },
): Promise<string | null> {
  if (fault.fault === "moved-at") {
    const [shifted] = await prisma.$queryRaw<{ id: bigint }[]>`
      UPDATE file_anchor_move SET moved_at = moved_at + make_interval(hours => ${fault.hours}::int)
      WHERE id = (SELECT max(id) FROM file_anchor_move WHERE annotation_id = ${fault.annotationId} AND to_version_id IS NOT NULL)
      RETURNING id`;
    if (!shifted) throw new Error(`makeVersionFault: annotation ${fault.annotationId} has no move`);
    return String(shifted.id);
  }
  if (fault.fault === "map") {
    await prisma.$executeRaw(Prisma.sql`
      UPDATE file_version
      SET page_map = ${JSON.stringify(fault.map)}::jsonb, page_map_stored_at = COALESCE(page_map_stored_at, ${new Date()}::timestamp(3)),
          base_version_id = ${fault.base === null ? Prisma.sql`NULL` : Prisma.sql`base_version_id`}
      WHERE id = ${fault.versionId}`);
    return null;
  }
  if (fault.fault === "anchor") {
    await prisma.$executeRaw`UPDATE annotation SET file_version_id = ${fault.versionId} WHERE id = ${fault.annotationId}`;
    return null;
  }
  const [row] =
    fault.toVersionId === null
      ? await prisma.$queryRaw<{ id: bigint }[]>`
          INSERT INTO file_anchor_move (annotation_id, from_version_id) VALUES (${fault.annotationId}, ${fault.fromVersionId}) RETURNING id`
      : await prisma.$queryRaw<{ id: bigint }[]>`
          INSERT INTO file_anchor_move (annotation_id, from_version_id, from_target, from_quoted_text, to_version_id, moved_at)
          SELECT a.id, ${fault.fromVersionId}, a.pdf_target, COALESCE(a.quoted_text, ''), ${fault.toVersionId}, ${new Date()}::timestamp(3) FROM annotation a WHERE a.id = ${fault.annotationId}
          RETURNING id`;
  if (!row) throw new Error(`makeVersionFault: no annotation ${fault.annotationId}`);
  return String(row.id);
}

/**
 * Replays a carry backwards, **in SQL alone**, as docs/PDF.md §13 says a
 * mistaken one is undone from the database ("The table holds what an undo
 * needs"): nothing in the app undoes a move, so this is the proof that the
 * history holds enough to.
 *
 * - Each of the carry's rows that is its anchor's newest move, the anchor
 *   still on the version the row reached, has its three columns written
 *   back: the target, the quote and the version. The row is then deleted.
 * - A row that says its note was marked "stays here" has the mark written
 *   back. A carry moves no marked note, so none of its rows says so; the
 *   statement is here because the rule is the same for a move of one note.
 * - The page maps the carry stored are taken away with it.
 *
 * Answers how many moves it undid and how many maps it removed.
 */
export async function undoCarryInSql(carryId: string): Promise<{ moves: number; maps: number }> {
  return prisma.$transaction(async (tx) => {
    const undone = await tx.$queryRaw<{ id: bigint }[]>(Prisma.sql`
      WITH newest AS (
        SELECT m.* FROM file_anchor_move m
        WHERE m.carry_id = ${carryId} AND m.to_version_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM file_anchor_move later
            WHERE later.id > m.id AND later.to_version_id IS NOT NULL
              AND (later.annotation_id = m.annotation_id OR later.anchored_link_anchor_id = m.anchored_link_anchor_id)
          )
      ),
      notes AS (
        UPDATE annotation a
        SET pdf_target = n.from_target, quoted_text = n.from_quoted_text, file_version_id = n.from_version_id
        FROM newest n WHERE a.id = n.annotation_id AND a.file_version_id = n.to_version_id
        RETURNING n.id
      ),
      parts AS (
        UPDATE anchored_link_anchor p
        SET selector = n.from_target, quoted_text = n.from_quoted_text, file_version_id = n.from_version_id
        FROM newest n WHERE p.id = n.anchored_link_anchor_id AND p.file_version_id = n.to_version_id
        RETURNING n.id
      ),
      marks AS (
        INSERT INTO file_anchor_move (annotation_id, anchored_link_anchor_id, from_version_id, moved_by_user_id)
        SELECT n.annotation_id, n.anchored_link_anchor_id, n.from_version_id, n.moved_by_user_id
        FROM newest n WHERE n.was_marked AND n.id IN (SELECT id FROM notes UNION ALL SELECT id FROM parts)
      )
      DELETE FROM file_anchor_move m WHERE m.id IN (SELECT id FROM notes UNION ALL SELECT id FROM parts)
      RETURNING m.id`);
    const maps = await tx.$executeRaw(Prisma.sql`
      UPDATE file_version
      SET page_map = NULL, page_map_stored_at = NULL, page_map_stored_by_user_id = NULL, page_map_carry_id = NULL
      WHERE page_map_carry_id = ${carryId}`);
    return { moves: undone.length, maps };
  });
}

/**
 * Runs the bulk carry a manager starts on `versionId`, **with something
 * happening between its working-out and its write**: each of the races the
 * write's own condition is there for, made to happen in order, since none
 * shows from one request (docs/PDF.md §13, "Writing a move").
 *
 * - `mark`: these notes are marked "stays here" meanwhile.
 * - `retarget`: these notes are given another target meanwhile, as a move
 *   from another tab would give one.
 * - `restamp`: these notes' targets name another text version meanwhile, as
 *   the text-version script leaves one whose sheet reads the same.
 * - `away`: these notes leave the version meanwhile, for the latest.
 * - `matched`: the maps the carry meant to store are stored meanwhile, as
 *   another manager's "Match them" would store them.
 *
 * The write is the carry's own transaction (`runPlannedCarry`), not a copy of
 * it. Answers what it then did, or the words it was refused with.
 */
export async function carryAcrossChanges(
  versionId: string,
  actorEmail: string,
  between: { mark?: string[]; retarget?: string[]; restamp?: string[]; away?: string[]; matched?: boolean },
): Promise<{ carryId: string; moved: number; skipped: number; stayed: { number: number; count: number }[]; storedMaps: number[] } | { refused: string }> {
  assertSafe(actorEmail);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: actorEmail }, select: { id: true, role: true } });
  const actor = { userId: user.id, role: user.role };
  const version = await prisma.fileVersion.findUniqueOrThrow({ where: { id: versionId }, select: { fileId: true, file: { select: { currentVersionId: true } } } });
  const latest = version.file.currentVersionId!;
  const plan = await planCarry(version.fileId, latest, versionId);

  for (const id of between.mark ?? []) await prisma.fileAnchorMove.create({ data: { annotationId: id, fromVersionId: versionId, movedByUserId: user.id } });
  if (between.retarget?.length) {
    await prisma.$executeRaw`UPDATE annotation SET pdf_target = jsonb_set(pdf_target, '{quads,0,0}', '1'::jsonb) WHERE id = ANY(${between.retarget}::text[])`;
  }
  if (between.restamp?.length) {
    await prisma.$executeRaw`UPDATE annotation SET pdf_target = jsonb_set(pdf_target, '{textVersion}', '"restamped/0"'::jsonb) WHERE id = ANY(${between.restamp}::text[])`;
  }
  if (between.away?.length) {
    await prisma.$executeRaw`UPDATE annotation SET file_version_id = ${latest} WHERE id = ANY(${between.away}::text[])`;
  }

  if (between.matched) for (const { version: mapped } of plan.mapsToStore) await storePageMap(mapped.id, { userId: user.id });

  try {
    const result = await runPlannedCarry(plan, actor);
    return { carryId: result.carryId, moved: result.moved, skipped: result.skipped, stayed: result.stayed, storedMaps: result.storedMaps };
  } catch (err) {
    if (err instanceof ApiError) return { refused: err.message };
    throw err;
  }
}

/**
 * What the carry a manager starts on `versionId` would do, as that user:
 * the look a person takes before running one, which works its maps out and
 * stores none (docs/PDF.md §13, "Matching the pages").
 */
export async function previewCarryAs(versionId: string, actorEmail: string): Promise<{ toNumber: number; notes: number; parts: number; storesMaps: number[] }> {
  const preview = await previewCarryFromVersion(await testActor(actorEmail), versionId);
  return { toNumber: preview.toNumber, notes: preview.notes, parts: preview.parts, storesMaps: preview.storesMaps };
}

/**
 * One note's act as a named user, through the write layer the server actions
 * wrap (src/lib/file-note-move.ts): a move to a version of the file, a
 * "stays here" mark, or a move shown or hidden. The gate is in that layer,
 * so this is what "the action refuses" means for a user the UI offers
 * nothing to. A move takes the note as it stands and the target given, or
 * the note's own target where none is: what is asked is who may, not where.
 *
 * Answers the refusal's code and words, or what the act did.
 */
export async function noteActAs(
  actorEmail: string,
  act:
    | { act: "move"; kind: "annotation" | "link-part"; id: string; toVersionId: string; target?: unknown }
    | { act: "stays"; kind: "annotation" | "link-part"; id: string; stays: boolean }
    | { act: "show"; moveId: string; shown: boolean },
): Promise<{ ok: true; moved?: boolean } | { ok: false; code: string; message: string }> {
  assertSafe(actorEmail);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: actorEmail }, select: { id: true, role: true } });
  const actor = { userId: user.id, role: user.role };
  try {
    if (act.act === "stays") {
      await setNoteStays(actor, { kind: act.kind, id: act.id }, act.stays);
      return { ok: true };
    }
    if (act.act === "show") {
      await setNoteMoveHidden(actor, act.moveId, !act.shown);
      return { ok: true };
    }
    const [row] =
      act.kind === "annotation"
        ? await prisma.$queryRaw<{ from: string; fingerprint: string; target: unknown }[]>`
            SELECT file_version_id AS "from", md5((pdf_target - 'textVersion')::text) AS "fingerprint", pdf_target AS "target" FROM annotation WHERE id = ${act.id}`
        : await prisma.$queryRaw<{ from: string; fingerprint: string; target: unknown }[]>`
            SELECT file_version_id AS "from", md5((selector - 'textVersion')::text) AS "fingerprint", selector AS "target" FROM anchored_link_anchor WHERE id = ${act.id}`;
    if (!row) throw new Error(`noteActAs: no ${act.kind} ${act.id}`);
    const { moved } = await moveNote(actor, {
      kind: act.kind,
      id: act.id,
      fromVersionId: row.from,
      fingerprint: row.fingerprint,
      destinationVersionId: act.toVersionId,
      target: act.target ?? row.target,
    });
    return { ok: true, moved };
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

export async function getFileAnnotationFacts(fileId: string): Promise<FileAnnotationFacts[]> {
  const annotations = await prisma.annotation.findMany({
    where: { fileId, status: { not: "DRAFT" } },
    orderBy: { createdAt: "asc" },
    select: { id: true, bodyText: true, quotedText: true, pdfTarget: true, fileVersionId: true },
  });

  return Promise.all(
    annotations.map(async (a) => {
      const target = parsePdfTarget(a.pdfTarget);
      // By the version the row names: page text is a version's, never a file's.
      const pageText =
        target && a.fileVersionId
          ? await prisma.filePageText.findUnique({
              where: {
                fileVersionId_pageIndex_textVersion: {
                  fileVersionId: a.fileVersionId,
                  pageIndex: target.pageIndex,
                  textVersion: target.textVersion,
                },
              },
              select: { text: true },
            })
          : null;

      return {
        id: a.id,
        bodyText: a.bodyText,
        quotedText: a.quotedText,
        pageIndex: target?.pageIndex ?? null,
        quadCount: target?.quads.length ?? 0,
        position: target?.position ?? null,
        textVersion: target?.textVersion ?? null,
        pageTextAtTarget: pageText?.text ?? null,
      };
    }),
  );
}

// The uploader `file.created_by_user_id` names, which the upload route sets
// and nothing in the browser shows.
export async function getFileCreatorEmail(fileId: string): Promise<string | null> {
  const file = await prismaIncludingDeleted.storedFile.findUnique({
    where: { id: fileId },
    select: { createdBy: { select: { email: true } } },
  });
  return file?.createdBy?.email ?? null;
}

export async function deleteTestFile(idOrSlug: string): Promise<void> {
  const file = await prismaIncludingDeleted.storedFile.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: { id: true, title: true, versions: { select: { sha256: true } }, owners: { select: { user: { select: { email: true } } } } },
  });
  if (!file) return;

  const unsafe = file.owners.filter((o) => !SAFE_EMAIL.test(o.user.email));
  if (file.owners.length === 0 || unsafe.length > 0) {
    throw new Error(`Refusing to delete file "${file.title}" — it has a non-throwaway (or missing) owner.`);
  }

  // Captured before the delete cascades the annotation rows away: each one's
  // body ydoc (§13a) has no FK to follow them, as in deleteTestDoc.
  const annotationIds = (
    await prismaIncludingDeleted.annotation.findMany({ where: { fileId: file.id }, select: { id: true } })
  ).map((a) => a.id);

  // Content-addressed storage means another file may share these bytes; only
  // sweep them once nothing points at them — and only under the per-sha lock
  // (withShaLock), or a create in another worker lands between the count and
  // the sweep.
  // Every version's bytes, a file with several included. The locks are taken
  // in sorted order, so two deletes sharing two hashes can't deadlock.
  const hashes = [...new Set(file.versions.map((version) => version.sha256))].sort();
  const underLocks = (remaining: string[], run: () => Promise<void>): Promise<void> =>
    remaining.length === 0 ? run() : withShaLock(remaining[0], () => underLocks(remaining.slice(1), run));
  await underLocks(hashes, async () => {
    await prismaIncludingDeleted.storedFile.delete({ where: { id: file.id } });
    for (const sha256 of hashes) {
      await deleteBytesIfUnreferenced(sha256, await countVersionsHolding(sha256));
    }
  });
  if (annotationIds.length > 0) {
    await prisma.ydoc.deleteMany({ where: { id: { in: annotationIds.map(ydocIdForAnnotation) } } });
  }
}

// prismaIncludingDeleted, as deleteTestFile above: a test that soft-deletes a
// doc and fails before restoring it would otherwise leave the row behind.
export async function deleteTestDoc(idOrSlug: string): Promise<void> {
  const doc = await prismaIncludingDeleted.doc.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: { authors: { include: { user: true } } },
  });
  if (!doc) return;

  const unsafe = doc.authors.filter((a) => !SAFE_EMAIL.test(a.user.email));
  if (doc.authors.length === 0 || unsafe.length > 0) {
    throw new Error(`Refusing to delete doc "${doc.title}" — it has a non-throwaway (or missing) author.`);
  }

  // PLAN.md §13a — captured before the delete cascades the Annotation rows
  // away, same reason scripts/test-doc.ts's own delete does this.
  const annotationIds = (await prisma.annotation.findMany({ where: { docId: doc.id }, select: { id: true } })).map(
    (a) => a.id,
  );

  await prisma.doc.delete({ where: { id: doc.id } });
  await prisma.ydoc.deleteMany({
    where: { id: { in: [ydocIdForDoc(doc.id), ...annotationIds.map(ydocIdForAnnotation)] } },
  });
}

// Landing-page contributor fields (PLAN.md §17) — read back after driving
// the dashboard panel or the /users admin cells through the UI, to assert
// the write actually persisted rather than just repainted. contributorBlurb
// itself is reported only as extracted text (never the raw JSON) — nothing
// here needs to inspect TipTap structure, only what a reader would see.
export type ContributorFields = {
  isListedContributor: boolean;
  contributorOrder: number | null;
  orcid: string | null;
  website: string | null;
  blurbText: string | null;
};

/**
 * A user's stored avatar as facts rather than bytes (PLAN.md §17n) — enough
 * for a spec to assert that an upload was re-encoded and resized, without
 * shipping a blob back through the JSON stdio channel.
 */
export type AvatarFacts = { hash: string; contentType: string; width: number; height: number; byteLength: number };

export async function getAvatarFacts(email: string): Promise<AvatarFacts | null> {
  assertSafe(email);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) return null;
  const avatar = await prisma.userAvatar.findUnique({ where: { userId: user.id } });
  if (!avatar) return null;
  return {
    hash: avatar.hash,
    contentType: avatar.contentType,
    width: avatar.width,
    height: avatar.height,
    byteLength: avatar.bytes.byteLength,
  };
}

export type UserIdentityFields = {
  name: string | null;
  adminInitials: string;
  color: string;
};

// The dashboard Settings card's three self-service fields
// (src/app/actions/account-settings.ts), read back for assertions.
export async function getUserIdentityFields(email: string): Promise<UserIdentityFields | null> {
  assertSafe(email);
  return prisma.user.findUnique({
    where: { email },
    select: { name: true, adminInitials: true, color: true },
  });
}

export async function getContributorFields(email: string): Promise<ContributorFields | null> {
  assertSafe(email);
  const user = await prisma.user.findUnique({
    where: { email },
    select: { isListedContributor: true, contributorOrder: true, orcid: true, website: true, contributorBlurb: true },
  });
  if (!user) return null;
  return {
    isListedContributor: user.isListedContributor,
    contributorOrder: user.contributorOrder,
    orcid: user.orcid,
    website: user.website,
    blurbText: user.contributorBlurb ? extractText(user.contributorBlurb as JSONContent) : null,
  };
}

export type DocState = {
  title: string;
  proseText: string | null;
  visibility: DocVisibility;
  /** Doc.createdBy's email: the account whose create path made the row. */
  createdByEmail: string | null;
  /** Doc.updatedBy's email, or null when nothing has attributed an update yet. */
  updatedByEmail: string | null;
  /** ISO string. Every cache write moves it, including a store with nothing new to store. */
  updatedAt: string;
  /**
   * PLAN.md §13q — the version stamps the same store debounce writes, and
   * whether they agree with the log. `stampsAgree` is the property that
   * matters: `Doc.prose_json_update_id`, `Ydoc.last_update_id` and the log's
   * own tail all describe one instant, so a mismatch means the cache and its
   * stamp came from different moments.
   */
  proseJsonUpdateId: string | null;
  ydocLastUpdateId: string | null;
  ydocMaxUpdateId: string | null;
  stampsAgree: boolean;
};

export async function getDocState(docId: string): Promise<DocState | null> {
  const doc = await prisma.doc.findUnique({
    where: { id: docId },
    include: { createdBy: { select: { email: true } }, updatedBy: { select: { email: true } } },
  });
  if (!doc) return null;

  const ydocId = ydocIdForDoc(docId);
  const [ydoc, tail] = await Promise.all([
    prisma.ydoc.findUnique({ where: { id: ydocId }, select: { lastUpdateId: true } }),
    prisma.ydocUpdate.findFirst({ where: { ydocId }, orderBy: { id: "desc" }, select: { id: true } }),
  ]);

  return {
    title: doc.title,
    proseText: doc.proseJson ? extractText(doc.proseJson) : null,
    visibility: doc.visibility,
    createdByEmail: doc.createdBy?.email ?? null,
    updatedByEmail: doc.updatedBy?.email ?? null,
    updatedAt: doc.updatedAt.toISOString(),
    proseJsonUpdateId: doc.proseJsonUpdateId?.toString() ?? null,
    ydocLastUpdateId: ydoc?.lastUpdateId?.toString() ?? null,
    ydocMaxUpdateId: tail?.id.toString() ?? null,
    stampsAgree:
      doc.proseJsonUpdateId !== null &&
      ydoc?.lastUpdateId !== null &&
      doc.proseJsonUpdateId === ydoc?.lastUpdateId &&
      doc.proseJsonUpdateId === tail?.id,
  };
}

/**
 * Clear a throwaway user's stored admin-table column preferences (§16i).
 *
 * The shared e2e admin is reused by every spec, so a test that exercises
 * "save as my default" has to put it back or it silently changes what every
 * later spec sees on that table.
 */
export async function clearColumnOrder(email: string): Promise<void> {
  assertSafe(email);
  await prisma.user.updateMany({ where: { email }, data: { columnOrder: Prisma.DbNull } });
}

export type TestInvite = {
  id: string;
  token: string | null;
  sentAt: string;
  clickedAt: string | null;
  acceptedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
};

/** Every UserInvite row for this user, most recent first — docs/EMAIL.md's audit-log property. */
export async function getInvites(email: string): Promise<TestInvite[]> {
  assertSafe(email);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) return [];
  const invites = await prisma.userInvite.findMany({ where: { userId: user.id }, orderBy: { sentAt: "desc" } });
  return invites.map((i) => ({
    id: i.id,
    token: i.token,
    sentAt: i.sentAt.toISOString(),
    clickedAt: i.clickedAt?.toISOString() ?? null,
    acceptedAt: i.acceptedAt?.toISOString() ?? null,
    expiresAt: i.expiresAt.toISOString(),
    revokedAt: i.revokedAt?.toISOString() ?? null,
  }));
}

/**
 * Mints a UserInvite row straight in the DB, bypassing sendUserInvite/sendMail
 * — e2e/invite.spec.ts's acceptance and history tests don't need a real send,
 * only a live token to act on (the send path itself is covered by the one
 * test that does drive "Send invite" through the UI).
 */
export async function createTestInvite(email: string, invitedByEmail: string = ADMIN_EMAIL): Promise<{ url: string }> {
  assertSafe(email);
  const [user, invitedBy] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } }),
    prisma.user.findUniqueOrThrow({ where: { email: invitedByEmail }, select: { id: true } }),
  ]);
  const { raw, hash } = generateToken();
  await prisma.userInvite.create({
    data: {
      userId: user.id,
      invitedById: invitedBy.id,
      token: raw,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    },
  });
  return { url: appUrl(`/invite?token=${raw}`) };
}

/**
 * Read and overwrite the site-wide default column order (§16i's
 * `SiteSettings.defaultColumnOrder`, `id: 1`, a real singleton row — not a
 * throwaway one `assertSafe` could scope to).
 *
 * Unlike `columnOrder` above, this isn't a spec-created row: it's live
 * config, editable from `/site-settings` in the real app, so a test that
 * asserts against it (or overwrites it to get a known baseline) has to save
 * whatever was there and put it back — the same "the shared thing is reused,
 * so return it" rule `clearColumnOrder`'s own comment states, but for a
 * value that can be genuine production configuration rather than merely
 * another spec's leftovers.
 */
export async function getSiteDefaultColumnOrder(): Promise<Prisma.JsonValue | null> {
  const row = await prisma.siteSettings.findUnique({ where: { id: 1 } });
  return row?.defaultColumnOrder ?? null;
}

export async function setSiteDefaultColumnOrder(value: Prisma.JsonValue | null): Promise<void> {
  await prisma.siteSettings.upsert({
    where: { id: 1 },
    update: { defaultColumnOrder: value === null ? Prisma.DbNull : value },
    create: { id: 1, defaultColumnOrder: value === null ? Prisma.DbNull : value },
  });
}

/** Row count in ydoc_update for docId's own ydoc — invariant 1 (§11b), the check ydoc-debug.spec.ts makes of a createTestYdoc document. */
export async function countDocYdocUpdates(docId: string): Promise<number> {
  return prisma.ydocUpdate.count({ where: { ydocId: ydocIdForDoc(docId) } });
}

/**
 * Every ydoc_update id for docId's own ydoc, oldest first — the same order
 * and so the same indices GET /api/doc/[id]/replay hands the scrub bar. Lets
 * a spec name the id a slider position must be reporting, rather than
 * asserting that `?at=` merely holds *some* number. Strings, because these
 * are bigints and the URL carries them as text end to end.
 */
export async function getDocYdocUpdateIds(docId: string): Promise<string[]> {
  const rows = await prisma.ydocUpdate.findMany({
    where: { ydocId: ydocIdForDoc(docId) },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  return rows.map((r) => r.id.toString());
}

// ---------------------------------------------------------------------------
// Doc links (PLAN.md §14) — a doc link's anchor is a plain JSON blob computed
// against a doc's body text, not a live-collab mark, so unlike an annotation
// it needs no collab connection to create. `bodyText` here must be exactly
// what createTestDoc's own `bodyText` seeded (docFromText builds the same
// paragraph-split JSON both times), so the anchor this computes matches what
// the reading view actually renders. deleteTestDoc already cascades DocLink
// rows away (onDelete: Cascade on doc_id, §14b) but not their DocLinkGroup —
// deleteTestDocLinkGroup is the explicit cleanup for that.
// ---------------------------------------------------------------------------

export type TestDocLink = { id: string; groupId: string };

export async function createTestDocLink(opts: {
  docId: string;
  authorEmail: string;
  bodyText: string;
  quotedText: string;
  groupId?: string;
  overrideColor?: string;
}): Promise<TestDocLink> {
  const { docId, authorEmail, bodyText, quotedText, groupId, overrideColor } = opts;
  assertSafe(authorEmail);
  const author = await prisma.user.findUniqueOrThrow({ where: { email: authorEmail } });

  const node = pmDocContentSchema.nodeFromJSON(docFromText(bodyText));
  const occurrences = findQuoteOccurrences(node, quotedText);
  if (occurrences.length !== 1) {
    throw new Error(`"${quotedText}" occurs ${occurrences.length} time(s) in the given bodyText — need exactly one.`);
  }
  const mark = captureAnchor(node, occurrences[0].from, occurrences[0].to);

  const group = groupId
    ? await prisma.docLinkGroup.findUniqueOrThrow({ where: { id: groupId } })
    : await prisma.docLinkGroup.create({ data: { name: quotedText.slice(0, 60), userId: author.id } });

  const link = await prisma.docLink.create({
    data: { docId, mark: mark as object, docLinkGroupId: group.id, userId: author.id, overrideColor },
  });

  return { id: link.id, groupId: group.id };
}

export async function deleteTestDocLinkGroup(groupId: string): Promise<void> {
  await prisma.docLink.deleteMany({ where: { docLinkGroupId: groupId } });
  await prisma.docLinkGroup.deleteMany({ where: { id: groupId } });
}

/** Non-deleted doc_link rows for a doc — used to assert the Phase 5 creation flow wrote a real row, not just painted a decoration. */
export async function countDocLinks(docId: string): Promise<number> {
  return prisma.docLink.count({ where: { docId, deletedAt: null } });
}

/** groupId for every non-deleted doc_link on a doc — lets a test clean up the groups it created through the UI, which it has no id for otherwise. */
export async function getDocLinkGroupIds(docId: string): Promise<string[]> {
  const links = await prisma.docLink.findMany({ where: { docId, deletedAt: null }, select: { docLinkGroupId: true } });
  return Array.from(new Set(links.map((l) => l.docLinkGroupId)));
}

/** A single doc_link's editable fields — for asserting the §14j edit-popover flow actually persisted, not just repainted. */
export type DocLinkFields = { text: string | null; overrideColor: string | null };
export async function getDocLinkFields(linkId: string): Promise<DocLinkFields | null> {
  const link = await prisma.docLink.findUnique({ where: { id: linkId }, select: { text: true, overrideColor: true } });
  return link ?? null;
}

export type AnnotationState = {
  id: string;
  parentAnnotationId: string | null;
  /** DRAFT rows are included: a draft carries the anchor it was opened on (docs/ANNOTATIONS.md, Lifecycle). */
  status: "DRAFT" | "LIVE" | "RAISED";
  bodyText: string;
  /**
   * Anchored by *either* mechanism (PLAN.md §13o) — a mark in the doc's ydoc,
   * or stored offsets. Only meaningful for a root (see §12h/§12i).
   *
   * Deliberately not "does it have a mark" any more. That was the same
   * question until the doc editor and the reading views started answering it
   * differently, and a test asserting on the surface-independent fact
   * ("posting an annotation anchors it") should keep passing across that
   * split. Use `marked` below for the surface-specific one.
   */
  anchored: boolean;
  /** Mark-anchored specifically: written from the doc editor, not a reading view. */
  marked: boolean;
  /** Column-anchored specifically, with what the *server* derived as the quote. */
  anchorFrom: number | null;
  anchorTo: number | null;
  quotedText: string;
  /** The entity chips recorded with the anchor (src/lib/anchors/chips.ts), as stored; null for none. */
  anchorChips: unknown;
  /** PLAN.md §13q — the version stamp, stringified (BigInt doesn't cross the RPC). */
  ydocUpdateId: string | null;
  /**
   * Whether replaying the anchor's target ydoc to that stamp and reading the
   * stored offsets gives back the stored quote — the invariant
   * captureAnnotationAnchor establishes and
   * scripts/integrity/check-annotation-anchors.ts checks in bulk. Null when
   * there is no anchor or no stamp to check it against.
   */
  quoteMatchesAtStamp: boolean | null;
  deletedAt: string | null;
};

/**
 * Every annotation on a doc, with each root's anchored/document-level state
 * resolved the same two ways getDocAnnotationsAsThreads does (PLAN.md §13o):
 * stored offsets on the row, or a mark still present in Doc.proseJson (§12h).
 */
export async function getAnnotationStates(docId: string): Promise<AnnotationState[]> {
  const [doc, annotations] = await Promise.all([
    prisma.doc.findUnique({ where: { id: docId }, select: { proseJson: true } }),
    prisma.annotation.findMany({ where: { docId }, orderBy: { createdAt: "asc" } }),
  ]);
  const proseJson = doc?.proseJson as JSONContent | null;
  const markedIds = new Set(proseJson ? collectMarkAttrValues(proseJson, "annotation", "id") : []);

  return Promise.all(
    annotations.map(async (a) => ({
      id: a.id,
      parentAnnotationId: a.parentAnnotationId,
      status: a.status,
      bodyText: a.bodyText,
      anchored: markedIds.has(a.id) || (a.anchorFrom !== null && a.quotedText !== ""),
      marked: markedIds.has(a.id),
      anchorFrom: a.anchorFrom,
      anchorTo: a.anchorTo,
      quotedText: a.quotedText,
      anchorChips: a.anchorChips,
      ydocUpdateId: a.ydocUpdateId?.toString() ?? null,
      // `docId` is re-supplied rather than read off the row: the query above
      // filters on it, so it is non-null here, but Annotation.docId is a
      // nullable column since files became a second container (PLAN.md §19)
      // and the type can't see the where clause.
      quoteMatchesAtStamp: await quoteMatchesAtStamp({ ...a, docId }),
      deletedAt: a.deletedAt?.toISOString() ?? null,
    })),
  );
}

/** The instance ids of a doc's entity chips, in order, as its cache column holds them after a store. */
export async function getDocChipIids(docId: string): Promise<string[]> {
  const doc = await prisma.doc.findUnique({ where: { id: docId }, select: { proseJson: true } });
  const found: string[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === "entityChip") found.push(String(node.attrs?.iid));
    node.content?.forEach(walk);
  };
  if (doc?.proseJson) walk(doc.proseJson as JSONContent);
  return found;
}

/**
 * Removes the references a test made, by key prefix, with their identifiers
 * and key history (which cascade). A reference has no owner to find it by,
 * so a spec gives its keys a prefix of its own.
 */
export async function deleteTestReferences(keyPrefix: string): Promise<number> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(keyPrefix)) throw new Error(`deleteTestReferences: "${keyPrefix}" isn't an e2e key prefix.`);
  const history = await prisma.referenceKeyHistory.findMany({ where: { key: { startsWith: keyPrefix } }, select: { referenceId: true } });
  const removed = await prisma.reference.deleteMany({
    where: { OR: [{ key: { startsWith: keyPrefix } }, { id: { in: history.map((row) => row.referenceId) } }] },
  });
  return removed.count;
}

/** Deletes or restores a test reference by key, as the table's button does, set directly. */
export async function setTestReferenceDeleted(key: string, deleted: boolean): Promise<void> {
  if (!/^e2e[A-Za-z0-9_:.-]{4,}$/.test(key)) throw new Error(`setTestReferenceDeleted: "${key}" isn't an e2e key.`);
  await prisma.reference.update({ where: { key }, data: { deletedAt: deleted ? new Date() : null } });
}

/** A test reference's title as stored, by key; null for no such key. */
export async function getTestReferenceTitle(key: string): Promise<string | null> {
  const row = await prisma.reference.findUnique({ where: { key }, select: { csl: true } });
  const title = (row?.csl as { title?: unknown } | undefined)?.title;
  return typeof title === "string" ? title : null;
}

/** How many references have a key starting with this e2e prefix. */
export async function countTestReferences(keyPrefix: string): Promise<number> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(keyPrefix)) throw new Error(`countTestReferences: "${keyPrefix}" isn't an e2e key prefix.`);
  return prisma.reference.count({ where: { key: { startsWith: keyPrefix } } });
}

/** An import's receipts whose record named this e2e prefix in its key or title: what an import spec leaves behind. */
export async function deleteTestImportReceipts(prefix: string): Promise<void> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(prefix)) throw new Error(`deleteTestImportReceipts: "${prefix}" isn't an e2e prefix.`);
  await prisma.$executeRaw`DELETE FROM reference_import_receipt WHERE key LIKE ${`${prefix}%`} OR detail->>'title' LIKE ${`%${prefix}%`}`;
}

/** Moves back by `days` the receipts whose record named this e2e prefix: an import started that long ago. */
export async function ageTestImportReceipts(prefix: string, days: number): Promise<void> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(prefix)) throw new Error(`ageTestImportReceipts: "${prefix}" isn't an e2e prefix.`);
  await prisma.$executeRaw`UPDATE reference_import_receipt SET created_at = created_at - make_interval(secs => ${days * 86400}) WHERE key LIKE ${`${prefix}%`} OR detail->>'title' LIKE ${`%${prefix}%`}`;
}

/**
 * Makes `alias` answer for the test reference with key `key`, as a key it
 * once had or a source key kept at import does: a row of its key history,
 * which may hold what a library key may not, such as a comma. Removed with
 * the reference, by `deleteTestReferences`.
 */
export async function addTestReferenceAlias(key: string, alias: string): Promise<void> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(key) || !alias.startsWith("e2e")) throw new Error(`addTestReferenceAlias: "${key}" or "${alias}" isn't an e2e key.`);
  const reference = await prisma.reference.findUniqueOrThrow({ where: { key }, select: { id: true } });
  await prisma.referenceKeyHistory.create({ data: { referenceId: reference.id, key: alias, keyFolded: alias.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) } });
}

/**
 * Reads a test PDF's page labels and outline and stores them, as a first
 * read of the file does (pdf-metadata.ts). A test PDF is made with neither
 * stored, where a real one has them once read: `[]` for a PDF with no labels.
 * Of its latest version, or of the one named.
 */
export async function fillTestFileMetadata(fileId: string, versionId?: string): Promise<string[] | null> {
  const owner = await prisma.fileOwner.findFirst({ where: { fileId }, select: { user: { select: { email: true } } } });
  if (!owner) throw new Error(`fillTestFileMetadata: no file ${fileId}.`);
  assertSafe(owner.user.email);
  // The latest unless another of its versions is named: a candidate is read only once someone opens it.
  if (versionId !== undefined && !(await prisma.fileVersion.findFirst({ where: { id: versionId, fileId }, select: { id: true } }))) {
    throw new Error(`fillTestFileMetadata: no version ${versionId} of file ${fileId}.`);
  }
  return (await pdfMetadata(versionId ?? (await latestVersionIdOf(fileId))))?.pageLabels ?? null;
}

/** Ties a test reference to a file, or unties it: the state the reference pickers leave, set directly. */
export async function setTestReferenceFile(key: string, fileId: string | null): Promise<void> {
  if (!/^e2e[a-z0-9-]{4,}$/.test(key)) throw new Error(`setTestReferenceFile: "${key}" isn't an e2e key.`);
  await prisma.reference.update({ where: { key }, data: { fileId } });
}

/** A reference as stored, by key: its identifiers, and whether it is deleted. Null for no such key. */
export async function getTestReference(key: string): Promise<{ key: string; identifiers: string[]; deleted: boolean; short: string | null } | null> {
  const row = await prisma.reference.findUnique({
    where: { key },
    select: { key: true, short: true, deletedAt: true, identifiers: { select: { scheme: true, value: true }, orderBy: { value: "asc" } } },
  });
  return row
    ? { key: row.key, short: row.short, deleted: row.deletedAt !== null, identifiers: row.identifiers.map((id) => `${id.scheme}:${id.value}`) }
    : null;
}

/**
 * Overwrites the label of every chip record on an annotation's anchor: the
 * state a rename leaves until its refresh has run, without racing one.
 */
export async function setAnchorChipLabels(annotationId: string, label: string): Promise<void> {
  const row = await prisma.annotation.findUniqueOrThrow({ where: { id: annotationId }, select: { anchorChips: true } });
  const records = Array.isArray(row.anchorChips) ? row.anchorChips : [];
  if (records.length === 0) throw new Error(`Annotation ${annotationId} has no chip record to relabel.`);
  const relabelled = records.map((record) => ({ ...(record as Record<string, unknown>), label }));
  // Raw, as the refresh writes it: no date on the row moves.
  await prisma.$executeRaw`UPDATE "annotation" SET anchor_chips = ${JSON.stringify(relabelled)}::jsonb WHERE id = ${annotationId}`;
}

/** Whether a posted annotation's search vector holds `word`: its body, and its quoted passage with each chip as its label. */
export async function annotationSearchHolds(annotationId: string, word: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ hit: boolean }[]>`
    SELECT search_vector @@ plainto_tsquery('public.english_unaccent', ${word}) AS hit FROM "annotation" WHERE id = ${annotationId}`;
  return rows[0]?.hit ?? false;
}

/**
 * PLAN.md §13n — replays a doc to an annotation's own stamp and reports
 * whether its mark is there. The mark-anchored counterpart of
 * `quoteMatchesAtStamp` below, and the property `postAnnotation`'s re-stamp
 * exists to establish: "at this revision" has to land on a revision where the
 * annotation is attached.
 */
export async function markPresentAtStamp(docId: string, annotationId: string): Promise<boolean> {
  const a = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: { ydocUpdateId: true },
  });
  if (!a?.ydocUpdateId) return false;
  let ydoc: Y.Doc | null = null;
  try {
    ydoc = await materializeYdocAt(ydocIdForDoc(docId), a.ydocUpdateId);
    const json = TiptapTransformer.extensions(docContentExtensions).fromYdoc(ydoc, "default") as JSONContent;
    return collectMarkAttrValues(json, "annotation", "id").includes(annotationId);
  } catch {
    return false;
  } finally {
    ydoc?.destroy();
  }
}

/**
 * applyAnnotationMark as postAnnotation calls it, for a throwaway user — the
 * hand-made `"mark"` that no UI path sends for someone who can't edit the
 * doc, which a spec can make only from here. Answers whether the mark
 * landed, and whether the doc's log, replayed to its head, now carries a mark
 * with the annotation's id.
 */
export async function applyTestAnnotationMark(opts: {
  docId: string;
  annotationId: string;
  userEmail: string;
  from: number;
  to: number;
  quotedText: string;
}): Promise<{ applied: boolean; markInDoc: boolean }> {
  assertSafe(opts.userEmail);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: opts.userEmail }, select: { id: true, role: true } });
  const { applied } = await applyAnnotationMark({
    docId: opts.docId,
    userId: user.id,
    role: user.role,
    annotationId: opts.annotationId,
    from: opts.from,
    to: opts.to,
    quotedText: opts.quotedText,
  });
  const ydocId = ydocIdForDoc(opts.docId);
  const head = await ydocStore.maxUpdateId(ydocId);
  if (head === null) return { applied, markInDoc: false };
  const ydoc = await materializeYdocAt(ydocId, head);
  try {
    const json = TiptapTransformer.extensions(docContentExtensions).fromYdoc(ydoc, "default") as JSONContent;
    return { applied, markInDoc: collectMarkAttrValues(json, "annotation", "id").includes(opts.annotationId) };
  } finally {
    ydoc.destroy();
  }
}

// The same replay-and-compare check-annotation-anchors.ts does, for one row,
// so a spec can assert the invariant at the exact moment it posted rather
// than trusting a bulk script run later.
async function quoteMatchesAtStamp(a: {
  docId: string;
  parentAnnotationId: string | null;
  anchorFrom: number | null;
  anchorTo: number | null;
  quotedText: string;
  ydocUpdateId: bigint | null;
}): Promise<boolean | null> {
  if (a.anchorFrom === null || a.anchorTo === null || a.quotedText === "" || a.ydocUpdateId === null) return null;
  const isReply = a.parentAnnotationId !== null;
  const ydocId = isReply ? ydocIdForAnnotation(a.parentAnnotationId!) : ydocIdForDoc(a.docId);
  let ydoc: Y.Doc | null = null;
  try {
    ydoc = await materializeYdocAt(ydocId, a.ydocUpdateId);
    const extensions = isReply ? annotationContentExtensions : docContentExtensions;
    const schema = isReply ? pmAnnotationContentSchema : pmDocContentSchema;
    const node = schema.nodeFromJSON(TiptapTransformer.extensions(extensions).fromYdoc(ydoc, "default"));
    if (a.anchorTo > node.content.size) return false;
    return node.textBetween(a.anchorFrom, a.anchorTo, " ") === a.quotedText;
  } catch {
    return false;
  } finally {
    ydoc?.destroy();
  }
}

/**
 * A bare LIVE annotation row, straight into the DB.
 *
 * No mark is applied to the doc's ydoc, so this annotation is document-level
 * rather than anchored (PLAN.md §12i) and `/annotations` renders an empty
 * Quote for it. That is enough for anything asserting on which *rows* that
 * table lists; a test that needs a real anchor wants the UI flow in
 * doc.spec.ts instead, which needs the collab server running.
 */
/**
 * An annotation row, optionally column-anchored (PLAN.md §13o: the reading
 * views' mechanism — stored offsets plus the quote, no mark in the document).
 * `annotationAnchorInputs` needs all three of `anchorFrom`/`anchorTo`/a
 * non-empty `quotedText` before an anchor resolves anywhere, so they are one
 * option rather than three.
 *
 * Writes columns only: there is no ydoc for the annotation's *body*, which is
 * where the rail and the reading list actually render it from. So a row made
 * here shows as a card with an empty body, and `bodyText` is visible only on
 * the surfaces that read the column (`/annotations`). A test that needs to
 * tell two of these apart should key off `data-thread-id`, which is the
 * returned id, rather than off any text.
 */
export async function createTestAnnotation(opts: {
  /** The container: a doc, or (with `fileId` instead) a file. Exactly one. */
  docId?: string;
  fileId?: string;
  authorEmail: string;
  bodyText: string;
  anchor?: { from: number; to: number; quotedText: string };
  /**
   * The version stamp (ANNOTATIONS.md, "The version stamp") — a ydoc_update
   * id from `getDocYdocUpdateIds`. Only the "at this revision" control reads
   * it, so it stays optional; a fixture that wants that control has to say
   * which revision, since the whole point of the control is that the stamp
   * is older than the doc's head.
   */
  ydocUpdateId?: string;
  /**
   * A DRAFT is still being composed, or was kept private (PLAN.md §13d): no
   * `postedAt` and no version 1, which only posting writes. Its body ydoc is
   * still seeded, as composing creates one.
   */
  draft?: boolean;
  /**
   * Makes this a reply, in the same container as its parent — which is also
   * what `docId`/`fileId` must name. Anchorless: a reply's anchor would point
   * into its parent's body rather than the doc, which no caller needs yet.
   */
  parentAnnotationId?: string;
  /**
   * How long before posting its composer was opened: `createdAt` goes back
   * this far and `postedAt` stays now, the shape of a reply someone took a
   * while to write. Ignored for a draft, which has not been posted.
   */
  draftOpenedMsAgo?: number;
  /**
   * A rectangle selection on a file's sheet (docs/PDF.md §13, "Placing each
   * anchor"): a target with no words, its quads the rectangle, on the file's
   * latest version or the one `versionNumber` names. The viewer has no tool
   * that draws one, so a spec's rectangle is made here. `sheet` is 1-based
   * and `rect` is `[x0, y0, x1, y1]` in PDF user space.
   */
  pdfRect?: { sheet: number; rect: [number, number, number, number]; versionNumber?: number };
}): Promise<{ id: string }> {
  const {
    docId,
    fileId,
    authorEmail,
    bodyText,
    anchor,
    ydocUpdateId,
    draft = false,
    parentAnnotationId,
    draftOpenedMsAgo,
    pdfRect,
  } = opts;
  if ((docId === undefined) === (fileId === undefined)) {
    throw new Error("createTestAnnotation: pass exactly one of docId and fileId.");
  }
  assertSafe(authorEmail);
  const author = await prisma.user.findUniqueOrThrow({ where: { email: authorEmail } });
  // PLAN.md §22e — a posted annotation comes with a body ydoc, `postedAt`,
  // and version 1 (a snapshot on that ydoc), so the fixture builds all three.
  // None is decoration:
  //
  //   * Without the **ydoc**, an edit session connects to a document
  //     `ydocOnLoadDocument` helpfully auto-creates *empty*, and the first
  //     Done settles that emptiness — refused, so a fixture that cannot be
  //     edited, failing in a way that looks like the feature is broken.
  //   * Without **version 1**, there is no settled state to cancel back to,
  //     and check-annotation-snapshots.ts reports every leftover row; without
  //     **`postedAt`** the grace window has nothing to measure from.
  //
  // The snapshot's bytes are the seed state itself, which is also update row
  // 1 of the log — so check-ydoc-integrity.ts's replay check holds for it.
  const seed = seedAnnotationYdoc(bodyText);
  const now = new Date();
  let rectangle: { pdfTarget: Prisma.InputJsonValue; fileVersionId: string } | null = null;
  if (pdfRect) {
    if (!fileId) throw new Error("createTestAnnotation: a rectangle is on a file's sheet.");
    const version = pdfRect.versionNumber
      ? await prisma.fileVersion.findUniqueOrThrow({ where: { fileId_number: { fileId, number: pdfRect.versionNumber } }, select: { id: true } })
      : { id: await latestVersionIdOf(fileId) };
    const [x0, y0, x1, y1] = pdfRect.rect;
    rectangle = {
      fileVersionId: version.id,
      pdfTarget: {
        pageIndex: pdfRect.sheet - 1,
        quads: [rectToQuad(x0, y0, x1, y1)],
        quote: { exact: "", prefix: "", suffix: "" },
        position: null,
        textVersion: await currentTextVersion(),
      },
    };
  }
  const annotation = await prisma.annotation.create({
    data: {
      docId,
      fileId,
      ...(rectangle ? { pdfTarget: rectangle.pdfTarget, fileVersionId: rectangle.fileVersionId } : {}),
      userId: author.id,
      bodyText,
      proseJson: seed.proseJson as Prisma.InputJsonValue,
      status: draft ? "DRAFT" : "LIVE",
      postedAt: draft ? null : now,
      ...(!draft && draftOpenedMsAgo ? { createdAt: new Date(now.getTime() - draftOpenedMsAgo) } : {}),
      parentAnnotationId,
      ...(anchor ? { anchorFrom: anchor.from, anchorTo: anchor.to, quotedText: anchor.quotedText } : {}),
      ...(ydocUpdateId ? { ydocUpdateId: BigInt(ydocUpdateId) } : {}),
    },
  });
  const ydocId = ydocIdForAnnotation(annotation.id);
  await ydocStore.createIfAbsent(ydocId, seed.ydoc, seed.stateVector);
  if (draft) return { id: annotation.id };
  const mark = await ydocStore.maxUpdateId(ydocId);
  if (mark === null) throw new Error(`createTestAnnotation: ${ydocId} has no update row 1 to snapshot at.`);
  await prisma.ydocSnapshot.create({
    data: {
      ydocId,
      ydoc: Buffer.from(seed.ydoc),
      stateVector: Buffer.from(seed.stateVector),
      lastYdocUpdateId: mark,
      userId: author.id,
      createdAt: now,
    },
  });
  return { id: annotation.id };
}

export type ReplyAnchorFacts = {
  quotedText: string | null;
  /**
   * The parent body's text at the reply's own stamp, between its stored
   * offsets — what check-annotation-anchors.ts holds a doc reply's quote to.
   * Null when the reply carries no anchor.
   */
  textAtStamp: string | null;
};

/** The first posted reply to `parentId`: its stored quote, and what its stamp says is there. */
export async function getReplyAnchorFacts(parentId: string): Promise<ReplyAnchorFacts | null> {
  const reply = await prisma.annotation.findFirst({
    where: { parentAnnotationId: parentId, status: { not: "DRAFT" } },
    orderBy: { createdAt: "asc" },
    select: { anchorFrom: true, anchorTo: true, quotedText: true, ydocUpdateId: true },
  });
  if (!reply) return null;
  if (reply.anchorFrom === null || reply.anchorTo === null || reply.ydocUpdateId === null) {
    return { quotedText: reply.quotedText, textAtStamp: null };
  }
  const doc = await materializeYdocAt(ydocIdForAnnotation(parentId), reply.ydocUpdateId);
  try {
    const json = TiptapTransformer.extensions(annotationContentExtensions).fromYdoc(doc, "default");
    const node = pmAnnotationContentSchema.nodeFromJSON(json);
    return { quotedText: reply.quotedText, textAtStamp: node.textBetween(reply.anchorFrom, reply.anchorTo, " ") };
  } finally {
    doc.destroy();
  }
}

export type HighlightFacts = {
  id: string;
  ownerEmail: string;
  /** The annotation it is in, or null for the doc's own text. */
  noteId: string | null;
  quotedText: string;
  /** What its offsets hold in its target's ydoc at its stamp. */
  textAtStamp: string;
};

/** Every highlight in a doc and in the notes on it (docs/HIGHLIGHTS.md), oldest first. */
export async function getTestHighlights(docId: string): Promise<HighlightFacts[]> {
  const rows = await prisma.highlightAnchor.findMany({
    where: highlightScopeWhere({ docId }, "all"),
    orderBy: { highlight: { createdAt: "asc" } },
    select: {
      targetAnnotationId: true,
      anchorFrom: true,
      anchorTo: true,
      quotedText: true,
      ydocUpdateId: true,
      highlight: { select: { id: true, owner: { select: { email: true } } } },
    },
  });
  return Promise.all(
    rows.map(async (row) => {
      const note = row.targetAnnotationId;
      const ydoc = await materializeYdocAt(note ? ydocIdForAnnotation(note) : ydocIdForDoc(docId), row.ydocUpdateId!);
      try {
        const json = TiptapTransformer.extensions(note ? annotationContentExtensions : docContentExtensions).fromYdoc(ydoc, "default");
        const node = (note ? pmAnnotationContentSchema : pmDocContentSchema).nodeFromJSON(json);
        return {
          id: row.highlight.id,
          ownerEmail: row.highlight.owner.email,
          noteId: note,
          quotedText: row.quotedText,
          textAtStamp: node.textBetween(row.anchorFrom!, row.anchorTo!, " "),
        };
      } finally {
        ydoc.destroy();
      }
    }),
  );
}

export type AnnotationVersionFacts = {
  revisionNo: number;
  bodyText: string;
  authorEmail: string | null;
  /** The snapshot's mark in the body's own update log, stringified. */
  mark: string;
  createdAt: string;
};

export type AnnotationEditFacts = {
  bodyText: string;
  postedAt: string | null;
  editedAt: string | null;
  editingSince: string | null;
  versions: AnnotationVersionFacts[];
};

/** Everything PLAN.md §22e's invariant is about, for one annotation. */
export async function getAnnotationEditFacts(annotationId: string): Promise<AnnotationEditFacts | null> {
  const annotation = await prisma.annotation.findUnique({
    where: { id: annotationId },
    select: { bodyText: true, postedAt: true, editedAt: true, editingSince: true },
  });
  if (!annotation) return null;
  const snapshots = await prisma.ydocSnapshot.findMany({
    where: { ydocId: ydocIdForAnnotation(annotationId) },
    orderBy: { lastYdocUpdateId: "asc" },
    select: { ydoc: true, lastYdocUpdateId: true, createdAt: true, user: { select: { email: true } } },
  });
  return {
    bodyText: annotation.bodyText,
    postedAt: annotation.postedAt?.toISOString() ?? null,
    editedAt: annotation.editedAt?.toISOString() ?? null,
    editingSince: annotation.editingSince?.toISOString() ?? null,
    versions: await Promise.all(
      snapshots.map(async (s, index) => ({
        revisionNo: index + 1,
        bodyText: (await decodeAnnotationSnapshot(new Uint8Array(s.ydoc))).bodyText,
        authorEmail: s.user?.email ?? null,
        mark: s.lastYdocUpdateId.toString(),
        createdAt: s.createdAt.toISOString(),
      })),
    ),
  };
}

/**
 * Moves an annotation's posting back by `msAgo`, so a later edit falls
 * outside PLAN.md §22b's grace window.
 *
 * The annotation side's counterpart of `backdateComment`, and shaped the same
 * way for the same reason: `postedAt` is what the window is measured from and
 * version 1's `createdAt` is what its successor is compared against, and the
 * settle transaction writes both from one instant — so the two move together
 * here too, or the fixture would create a pair no real row can have.
 * `Annotation.createdAt` is when the draft was opened and nothing measures
 * from it.
 */
export async function backdateAnnotationPosting(annotationId: string, msAgo: number): Promise<void> {
  const annotation = await prisma.annotation.findUniqueOrThrow({
    where: { id: annotationId },
    select: { postedAt: true },
  });
  const first = await prisma.ydocSnapshot.findFirstOrThrow({
    where: { ydocId: ydocIdForAnnotation(annotationId) },
    orderBy: { lastYdocUpdateId: "asc" },
    select: { id: true, createdAt: true },
  });
  const postedAt = annotation.postedAt ?? first.createdAt;
  await prisma.$transaction([
    prisma.annotation.update({ where: { id: annotationId }, data: { postedAt: new Date(postedAt.getTime() - msAgo) } }),
    prisma.ydocSnapshot.update({ where: { id: first.id }, data: { createdAt: new Date(first.createdAt.getTime() - msAgo) } }),
  ]);
}

/**
 * Sets (or clears) `editing_since` directly — how the abandoned-session UI is
 * tested without leaving a test running for an hour.
 */
export async function setAnnotationEditingSince(annotationId: string, msAgo: number | null): Promise<void> {
  await prisma.annotation.update({
    where: { id: annotationId },
    data: { editingSince: msAgo === null ? null : new Date(Date.now() - msAgo) },
  });
}

/**
 * Inserts a comment straight into the DB, skipping submitComment entirely.
 *
 * Deliberate: the real form is rate-limited to 5 comments per IP per 10
 * minutes (src/lib/rate-limit.ts) and every worker shares 127.0.0.1, so a
 * suite that posted its fixtures through the UI would start failing on the
 * sixth one. Tests that need a comment to *exist* use this; the one test
 * that's actually about the form uses the form.
 */
export async function createComment(opts: {
  postId: string;
  anchoredEventId: string;
  email: string;
  displayName: string;
  body: string;
  status?: CommentStatus;
  /** ISO timestamp the comment was posted at, revision 1 with it; default now. */
  createdAt?: string;
  /** A reply to this comment, which must be in the same (general) thread. */
  parentCommentId?: string;
  /** Posted by an anonymous identity even when an account has this email: one the fix found already there (docs/COMMENTS.md, "Identities kept apart"). */
  anonymous?: boolean;
  /** The comment's `ip_address`; default none. */
  ipAddress?: string;
}): Promise<{ id: string; commenterId: string }> {
  const { postId, anchoredEventId, email, displayName, body, status = "PENDING", parentCommentId } = opts;
  const createdAt = opts.createdAt ? new Date(opts.createdAt) : new Date();
  assertSafe(email);

  // Linked to a User when one exists with this email, found by `userId` — the
  // same rule submitComment uses for a signed-in commenter. Without this every
  // fixture comment is anonymous, and "edit your own comment" (PLAN.md §22c,
  // which is `commenter.userId === viewer`) is untestable: the control would
  // never appear for anyone. An email belonging to no user still produces an
  // anonymous commenter, so every existing caller is unaffected.
  const user = opts.anonymous ? null : await prisma.user.findUnique({ where: { email }, select: { id: true } });
  const commenter = user
    ? (await findOrCreateSignedInCommenter(user.id, email, displayName)).commenter
    : await findOrCreateAnonymousCommenter(email, displayName);

  const thread =
    (await prisma.commentThread.findFirst({ where: { postId, quotedText: "" } })) ??
    (await prisma.commentThread.create({
      data: { postId, anchoredEventId, anchorFrom: 0, anchorTo: 0, quotedText: "" },
    }));

  // PLAN.md §22c — revision 1 alongside the row, exactly as submitComment
  // writes it, so a fixture comment has the same history shape a real one
  // does and check-comment-revisions.ts passes over the suite's leftovers.
  const comment = await prisma.comment.create({
    data: {
      threadId: thread.id,
      commenterId: commenter.id,
      parentCommentId,
      body: commentDocFromText(body),
      bodyText: body,
      status,
      createdAt,
      ipAddress: opts.ipAddress ?? null,
      revisions: {
        create: { revisionNo: 1, body: commentDocFromText(body), authorUserId: commenter.userId, createdAt },
      },
    },
  });

  return { id: comment.id, commenterId: commenter.id };
}

/** Soft-deletes a comment as `byEmail`'s user, writing what deleteComment writes. */
export async function softDeleteComment(commentId: string, byEmail: string): Promise<void> {
  assertSafe(byEmail);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: byEmail }, select: { id: true } });
  await prisma.comment.update({
    where: { id: commentId },
    data: { deletedByUserId: user.id, deletedAt: new Date() },
  });
}

/**
 * Edits a comment as at `at` (ISO): the next revision, and the body,
 * body_text and edited_at caches, as editComment writes them in one
 * transaction. For a spec that needs an edit at a *known* moment — a silent
 * one straddling midnight, say — which neither the form nor
 * `backdateComment` can place.
 */
export async function editCommentAt(opts: { commentId: string; body: string; at: string }): Promise<void> {
  const at = new Date(opts.at);
  const comment = await prisma.comment.findUniqueOrThrow({
    where: { id: opts.commentId },
    select: { commenter: { select: { email: true, userId: true } }, _count: { select: { revisions: true } } },
  });
  assertSafe(comment.commenter.email);
  const body = commentDocFromText(opts.body);
  await prisma.$transaction([
    prisma.commentRevision.create({
      data: {
        commentId: opts.commentId,
        revisionNo: comment._count.revisions + 1,
        body,
        authorUserId: comment.commenter.userId,
        createdAt: at,
      },
    }),
    prisma.comment.update({ where: { id: opts.commentId }, data: { body, bodyText: opts.body, editedAt: at } }),
  ]);
}

export type CommentRevisionFacts = {
  revisionNo: number;
  bodyText: string;
  authorEmail: string | null;
  createdAt: string;
};

export type CommentFacts = {
  bodyText: string;
  editedAt: string | null;
  status: CommentStatus;
  revisions: CommentRevisionFacts[];
};

/**
 * Everything §22c's invariant is about, in one round trip: the cached body,
 * the edit stamp, and every stored version.
 *
 * Deliberately returns the whole revision list rather than a count. The
 * interesting assertions are about *which* text survived where — a silent
 * edit still writes a row, so a count alone cannot tell the silent case from
 * the visible one.
 */
export async function getCommentFacts(commentId: string): Promise<CommentFacts | null> {
  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    select: {
      body: true,
      bodyText: true,
      editedAt: true,
      status: true,
      revisions: {
        orderBy: { revisionNo: "asc" },
        select: { revisionNo: true, body: true, createdAt: true, author: { select: { email: true } } },
      },
    },
  });
  if (!comment) return null;
  return {
    bodyText: comment.bodyText,
    editedAt: comment.editedAt?.toISOString() ?? null,
    status: comment.status,
    revisions: comment.revisions.map((r) => ({
      revisionNo: r.revisionNo,
      bodyText: commentBodyTextFromJSON(r.body),
      authorEmail: r.author?.email ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

/**
 * Moves a comment's posting time (and revision 1's, which must agree with it)
 * back by `msAgo`, so a later edit falls outside PLAN.md §22b's grace window.
 *
 * **This is how the visible-edit case is tested, and `page.clock` is not.**
 * The silence rule compares two *stored* timestamps — when a version was
 * superseded against when the comment was posted — and never reads the clock,
 * so moving the browser's time forward changes nothing at all. What decides
 * the outcome is the interval between posting and editing, and backdating the
 * posting is the only way a test can make that interval large without waiting
 * three real minutes.
 *
 * Both timestamps move together deliberately: check-comment-revisions.ts's
 * `posted-at` finding is exactly the two disagreeing.
 */
export async function backdateComment(commentId: string, msAgo: number): Promise<void> {
  const comment = await prisma.comment.findUniqueOrThrow({
    where: { id: commentId },
    select: { createdAt: true, revisions: { orderBy: { revisionNo: "asc" }, take: 1, select: { id: true } } },
  });
  const when = new Date(comment.createdAt.getTime() - msAgo);
  await prisma.$transaction([
    prisma.comment.update({ where: { id: commentId }, data: { createdAt: when } }),
    ...(comment.revisions[0]
      ? [prisma.commentRevision.update({ where: { id: comment.revisions[0].id }, data: { createdAt: when } })]
      : []),
  ]);
}

/**
 * A quote-anchored thread with one APPROVED comment, so it surfaces publicly
 * (`getPostThreadsWithApprovedComments` hides threads with nothing approved).
 *
 * Anchors are passed in as raw ProseMirror positions rather than derived from
 * a text search, because that's exactly what the remap under test operates on
 * — computing them here from the same doc the assertion checks would make the
 * test agree with itself.
 */
export async function createQuoteThread(opts: {
  postId: string;
  anchoredEventId: string;
  anchorFrom: number;
  anchorTo: number;
  quotedText: string;
  email: string;
  displayName: string;
  body: string;
}): Promise<{ threadId: string; commentId: string }> {
  const { postId, anchoredEventId, anchorFrom, anchorTo, quotedText, email, displayName, body } = opts;
  assertSafe(email);

  const commenter = await findOrCreateAnonymousCommenter(email, displayName);
  const thread = await prisma.commentThread.create({
    data: { postId, anchoredEventId, anchorFrom, anchorTo, quotedText },
  });
  const comment = await prisma.comment.create({
    data: {
      threadId: thread.id,
      commenterId: commenter.id,
      body: commentDocFromText(body),
      bodyText: body,
      status: "APPROVED",
      revisions: { create: { revisionNo: 1, body: commentDocFromText(body), authorUserId: commenter.userId } },
    },
  });

  return { threadId: thread.id, commentId: comment.id };
}

/**
 * Inserts a comment the way submitComment would store it — Markdown parsed
 * through the conform pass, every quotation matched and rewritten, the anchor
 * rows written beside it (PLAN.md §23n) — without the form and so without the
 * rate limit. The gestures that *produce* a quotation are what the real form
 * is for in comment-quoting.spec.ts; what this seeds is the server's answer to
 * text that is already in the box.
 */
export async function createCommentWithQuotes(opts: {
  postId: string;
  email: string;
  displayName: string;
  markdown: string;
  parentCommentId?: string;
  /** Unbound hints (PLAN.md §23h, Phase 4) — an off-page target for the matcher to load; a file (Phase 5) is refused. */
  pending?: { id?: string | null; target: { kind: "post" | "comment" | "file"; id: string }; text: string }[];
  /** Default APPROVED; PENDING for a comment awaiting moderation, whose chips are not indexed yet. */
  status?: "APPROVED" | "PENDING";
}): Promise<{ id: string }> {
  const { postId, email, displayName, markdown, parentCommentId } = opts;
  assertSafe(email);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true } });
  const commenter = user
    ? (await findOrCreateSignedInCommenter(user.id, email, displayName)).commenter
    : await findOrCreateAnonymousCommenter(email, displayName);
  const post = await prisma.post.findUniqueOrThrow({ where: { id: postId }, select: { publishEventId: true } });

  let thread: { id: string; anchorFrom: number };
  if (parentCommentId) {
    const parent = await prisma.comment.findUniqueOrThrow({
      where: { id: parentCommentId },
      select: { threadId: true, thread: { select: { anchorFrom: true } } },
    });
    thread = { id: parent.threadId, anchorFrom: parent.thread.anchorFrom };
  } else {
    thread =
      (await prisma.commentThread.findFirst({ where: { postId, quotedText: "" }, select: { id: true, anchorFrom: true } })) ??
      (await prisma.commentThread.create({
        data: { postId, anchoredEventId: post.publishEventId!, anchorFrom: 0, anchorTo: 0, quotedText: "" },
        select: { id: true, anchorFrom: true },
      }));
  }

  // As the account with this email would write it, or a signed-out commenter
  // where none has it: who may be mentioned depends on which.
  const writer = user ? { userId: user.id, role: user.role } : null;
  const parsed = await resolveCommentBody({ format: "markdown", content: markdown }, { writer, postId, held: null });
  if (isCommentBodyError(parsed)) throw new Error(parsed.error);
  const captured = await captureCommentQuotes({
    node: parsed.node,
    host: { postId, parentCommentId: parentCommentId ?? null, threadAnchorFrom: thread.anchorFrom > 0 ? thread.anchorFrom : null },
    hints: (opts.pending ?? []).map((hint) => ({ id: null, ...hint })),
  });
  const comment = await prisma.comment.create({
    data: {
      threadId: thread.id,
      parentCommentId: parentCommentId ?? null,
      commenterId: commenter.id,
      body: captured.json as Prisma.InputJsonValue,
      bodyText: captured.text,
      status: opts.status ?? "APPROVED",
      quoteAnchors: {
        create: captured.anchors.map((anchor) => ({
          id: anchor.id,
          partOrder: anchor.partOrder,
          ...targetToColumns(anchor.target),
          selectorKind: anchor.selectorKind,
          anchorFrom: anchor.anchorFrom,
          anchorTo: anchor.anchorTo,
          quotedText: anchor.quotedText,
          selector: anchor.selector as Prisma.InputJsonValue,
          anchoredEventId: anchor.anchoredEventId,
          quotedRevisionId: anchor.quotedRevisionId,
        })),
      },
      revisions: { create: { revisionNo: 1, body: captured.json as Prisma.InputJsonValue, authorUserId: commenter.userId } },
    },
    select: { id: true },
  });
  return { id: comment.id };
}

export type CommentQuoteFacts = {
  anchorId: string;
  targetKind: string;
  targetId: string;
  quotedText: string;
  anchorFrom: number | null;
  anchorTo: number | null;
  anchoredEventId: string | null;
  quotedRevisionId: string | null;
};

/** Every quote anchor row a comment's body carries, in part order (PLAN.md §23c). */
export async function getCommentQuoteFacts(commentId: string): Promise<CommentQuoteFacts[]> {
  const rows = await prisma.commentQuoteAnchor.findMany({
    where: { commentId },
    orderBy: [{ partOrder: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => {
    const target = targetFromColumns(row);
    return {
      anchorId: row.id,
      targetKind: target?.kind ?? "none",
      targetId: target?.id ?? "",
      quotedText: row.quotedText,
      anchorFrom: row.anchorFrom,
      anchorTo: row.anchorTo,
      anchoredEventId: row.anchoredEventId,
      quotedRevisionId: row.quotedRevisionId,
    };
  });
}

export type ThreadState = {
  status: string;
  anchorFrom: number;
  anchorTo: number;
  anchoredEventId: string;
  quotedText: string;
};

export async function getThread(threadId: string): Promise<ThreadState | null> {
  return prisma.commentThread.findUnique({
    where: { id: threadId },
    select: { status: true, anchorFrom: true, anchorTo: true, anchoredEventId: true, quotedText: true },
  });
}

export type PublicationEventSummary = {
  id: string;
  type: string;
  title: string | null;
  text: string | null;
  createdAt: string;
};

/** A post's publish/schedule/unpublish history — the direct successor to getRevisions (PLAN.md §15). */
export async function getPublicationEvents(postId: string): Promise<PublicationEventSummary[]> {
  const events = await prisma.postPublicationEvent.findMany({
    where: { postId },
    orderBy: { createdAt: "asc" },
  });
  return events.map((e) => ({
    id: e.id,
    type: e.type,
    title: e.title,
    text: e.proseJson ? extractText(e.proseJson) : null,
    createdAt: e.createdAt.toISOString(),
  }));
}

/** Post.proseJson as plain text, or null for a never-published post — what the public page actually renders. */
export async function getPostContentText(postId: string): Promise<string | null> {
  const post = await prisma.post.findUnique({ where: { id: postId }, select: { proseJson: true } });
  return post?.proseJson ? extractText(post.proseJson) : null;
}

/**
 * Where a person is mentioned, per the `mention` index (docs/ENTITY_CHIPS.md,
 * step 1, item 12): one entry per row, naming the kind of source and its id.
 * Sorted, so a test can compare the whole list.
 */
export async function getMentionSources(userId: string): Promise<string[]> {
  const rows = await prisma.mention.findMany({ where: { userId }, select: { docId: true, postId: true, annotationId: true, commentId: true } });
  return rows.map(sourceOf).sort();
}

/** An index row's source, as `kind:<id>`. */
function sourceOf(row: { docId: string | null; postId: string | null; annotationId: string | null; commentId: string | null }): string {
  return row.docId ? `doc:${row.docId}` : row.postId ? `post:${row.postId}` : row.annotationId ? `annotation:${row.annotationId}` : `comment:${row.commentId}`;
}

/** Where a reference is cited, by the trigger-kept `citation` table: `doc:<id>`, `post:<id>`, `annotation:<id>` or `comment:<id>`, sorted. By key. */
export async function getCitationSources(key: string): Promise<string[]> {
  const rows = await prisma.citation.findMany({
    where: { reference: { key } },
    select: { docId: true, postId: true, annotationId: true, commentId: true },
  });
  return rows.map(sourceOf).sort();
}

/** A comment's stored body, as JSON. */
export async function getCommentBody(commentId: string): Promise<JSONContent | null> {
  return ((await prisma.comment.findUnique({ where: { id: commentId }, select: { body: true } }))?.body as JSONContent | undefined) ?? null;
}

/** Sets a comment's status as moderation would, which is what its chips' index rows follow. */
export async function setTestCommentStatus(commentId: string, status: "APPROVED" | "PENDING" | "SPAM"): Promise<void> {
  await prisma.comment.update({ where: { id: commentId }, data: { status } });
}

/** A reference's id, by key. */
export async function getReferenceId(key: string): Promise<string | null> {
  return (await prisma.reference.findUnique({ where: { key }, select: { id: true } }))?.id ?? null;
}

/**
 * A doc's body as full-text search reads it: `prose_text(prose_json)`, the
 * SQL function behind the search vector and its snippets. Null for a doc with
 * no cache yet.
 */
export async function getDocSearchText(docId: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ text: string | null }[]>`
    SELECT CASE WHEN prose_json IS NULL THEN NULL ELSE public.prose_text(prose_json) END AS text FROM "doc" WHERE id = ${docId}
  `;
  return rows[0]?.text ?? null;
}

/** ydoc_snapshot row count for a doc — the "publishing again reuses, doesn't duplicate" assertion (PLAN.md §15b). */
export async function countDocYdocSnapshots(docId: string): Promise<number> {
  return prisma.ydocSnapshot.count({ where: { ydocId: ydocIdForDoc(docId) } });
}

export async function getCommentStatus(commentId: string): Promise<CommentStatus | null> {
  const comment = await prisma.comment.findUnique({ where: { id: commentId }, select: { status: true } });
  return comment?.status ?? null;
}

// ---------------------------------------------------------------------------
// The ydoc stack (PLAN.md §11) — helpers for e2e/ydoc-debug.spec.ts.
// Every id this creates is under the ydoc:test- prefix (src/lib/ydoc-names.ts);
// deleteTestYdoc refuses anything else, the same containment convention
// createTestPost/createTestUser use for @example.com / "E2E " titles.
// ---------------------------------------------------------------------------

export type TestYdoc = { id: string };

/**
 * Creates a bare, empty document the way every ydoc is created — via
 * ydocStore.createIfAbsent, so it's a real invariant-1 document (a `ydoc` row
 * plus exactly one full-state `ydoc_update` row), not a hand-rolled shortcut
 * around the code path under test.
 */
export async function createTestYdoc(): Promise<TestYdoc> {
  const id = newTestYdocId();
  const doc = new Y.Doc();
  const { ydoc, stateVector } = encodeYdocState(doc);
  doc.destroy();
  await ydocStore.createIfAbsent(id, ydoc, stateVector);
  return { id };
}

export async function deleteTestYdoc(id: string): Promise<void> {
  if (!isTestYdocDocument(id)) {
    throw new Error(`Refusing to delete "${id}" — the e2e helpers only touch ydoc:test- documents.`);
  }
  await prisma.ydoc.deleteMany({ where: { id } });
}

export async function countYdocUpdates(ydocId: string): Promise<number> {
  return prisma.ydocUpdate.count({ where: { ydocId } });
}

// id is a global BIGSERIAL, not per-document — a snapshot's high-water mark
// has to be compared against this, not against countYdocUpdates, which is
// only a per-document row count and can be far smaller than the actual id.
export async function getMaxYdocUpdateId(ydocId: string): Promise<string | null> {
  const row = await prisma.ydocUpdate.findFirst({ where: { ydocId }, orderBy: { id: "desc" }, select: { id: true } });
  return row ? row.id.toString() : null;
}

export type TestYdocSnapshot = { id: string; lastYdocUpdateId: string; userId: string | null };

export async function getYdocSnapshots(ydocId: string): Promise<TestYdocSnapshot[]> {
  const rows = await prisma.ydocSnapshot.findMany({ where: { ydocId }, orderBy: { createdAt: "asc" } });
  return rows.map((r) => ({ id: r.id, lastYdocUpdateId: r.lastYdocUpdateId.toString(), userId: r.userId }));
}

export async function getYdocClients(ydocId: string): Promise<Record<string, string>> {
  const row = await prisma.ydoc.findUnique({ where: { id: ydocId } });
  if (!row) return {};
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, row.ydoc);
  const clients: Record<string, string> = {};
  scratch.getMap<string>("clients").forEach((userId, clientId) => {
    clients[clientId] = userId;
  });
  scratch.destroy();
  return clients;
}

/**
 * Replays every ydoc_update row for a document from scratch and extracts its
 * plain text — the duplication check from PLAN.md §11g: content should
 * appear once no matter how many deltas (or full-state resets) produced it.
 */
export async function replayYdocText(ydocId: string): Promise<string> {
  const rows = await prisma.ydocUpdate.findMany({ where: { ydocId }, orderBy: { id: "asc" } });
  const scratch = new Y.Doc();
  for (const row of rows) {
    Y.applyUpdate(scratch, row.update);
  }
  const doc = TiptapTransformer.extensions(contentExtensions).fromYdoc(scratch, "default");
  scratch.destroy();
  return extractText(doc);
}

export async function getUserIdByEmail(email: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  return user?.id ?? null;
}

export async function countAllYdocs(): Promise<number> {
  return prisma.ydoc.count();
}

/**
 * Last-resort cleanup for rows a crashed or Ctrl+C'd run left behind. Scoped
 * to the suite's own naming (`e2e-*@example.com`, "E2E …" titles, `ydoc:test-`
 * ids), so it can never reach a post, account, or document that wasn't
 * created here. Posts and docs go first: deleteTestPost/deleteTestDoc refuse
 * an authorless one, which is what one becomes the moment its only author
 * is deleted.
 */
// PLAN.md §20 — tag fixtures.
//
// Containment differs from every other helper here, and has to. A tag has
// no email column and no author list to gate on, so the rail is the **name**:
// every term this creates is prefixed E2E_TITLE_PREFIX, exactly as a throwaway
// doc's or post's title is, and sweepTestData finds them the same way. That
// works because §20c makes a term's name unique case-insensitively, so an "E2E "
// prefix cannot collide with a real term either.
//
// These write rows directly rather than through src/app/actions/tags.ts,
// like every other fixture here: an action needs a session, and a fixture that
// went through one could only ever set up states the UI can already reach.
export type TestTag = { id: string; slug: string; name: string };

export async function createTestTag(opts: {
  /** The term's creator — an @example.com throwaway account. */
  creatorEmail: string;
  name?: string;
  description?: string;
}): Promise<TestTag> {
  const { creatorEmail, name = uniqueTitle("tag"), description } = opts;
  assertSafe(creatorEmail);

  const creator = await prisma.user.findUnique({ where: { email: creatorEmail } });
  if (!creator) throw new Error(`No such test user: ${creatorEmail}`);

  return prisma.tag.create({
    data: {
      slug: await uniqueTagSlug(name),
      name,
      description: description ?? null,
      createdById: creator.id,
    },
    select: { id: true, slug: true, name: true },
  });
}

/**
 * One act of tagging: an assignment plus its single **whole-object** anchor —
 * the only shape PR 1 writes (§20h), and the shape
 * tag_anchor_selector_columns_check keeps honest.
 */
export async function tagWithTestTag(opts: {
  tagId: string;
  target: AnchorTarget;
  taggerEmail: string;
}): Promise<{ assignmentId: string }> {
  const { tagId, target, taggerEmail } = opts;
  assertSafe(taggerEmail);

  const tagger = await prisma.user.findUnique({ where: { email: taggerEmail } });
  if (!tagger) throw new Error(`No such test user: ${taggerEmail}`);

  const assignment = await prisma.tagAssignment.create({
    data: { tagId, userId: tagger.id },
    select: { id: true },
  });
  await prisma.tagAnchor.create({
    data: { assignmentId: assignment.id, ...targetToColumns(target) },
  });
  return { assignmentId: assignment.id };
}

export type TagFacts = {
  name: string;
  slug: string;
  deleted: boolean;
  /** Live assignments, by tagger email — what a spec asserts a tag/untag against. */
  taggers: string[];
  /** Every live anchor's target, so a spec can check the arc leg that was written. */
  targets: { kind: string; id: string }[];
};

export async function getTagFacts(idOrSlug: string): Promise<TagFacts | null> {
  const tag = await prismaIncludingDeleted.tag.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: {
      name: true,
      slug: true,
      deletedAt: true,
      assignments: {
        where: { deletedAt: null },
        select: {
          user: { select: { email: true } },
          anchors: { select: { docId: true, postId: true, fileId: true, targetAnnotationId: true } },
        },
      },
    },
  });
  if (!tag) return null;

  const targets: { kind: string; id: string }[] = [];
  for (const assignment of tag.assignments) {
    for (const anchor of assignment.anchors) {
      if (anchor.docId) targets.push({ kind: "doc", id: anchor.docId });
      if (anchor.postId) targets.push({ kind: "post", id: anchor.postId });
      if (anchor.fileId) targets.push({ kind: "file", id: anchor.fileId });
      if (anchor.targetAnnotationId) targets.push({ kind: "annotation", id: anchor.targetAnnotationId });
    }
  }

  return {
    name: tag.name,
    slug: tag.slug,
    deleted: tag.deletedAt !== null,
    taggers: tag.assignments.map((a) => a.user.email),
    targets,
  };
}

/**
 * Every part column on every anchor of one term — the tie-off assertion (§20d).
 *
 * PR 1 ships the part columns "present, constrained, and unwritten," which is a
 * claim nothing else checks: the UI has no part-tagging control, so no test that
 * drives the UI can tell an unwritten column from an absent one. This reads them
 * directly so the promise is a red test if it is ever broken by accident.
 */
export async function getTagAnchorPartColumns(tagId: string): Promise<
  { selectorKind: string | null; anchorFrom: number | null; anchorTo: number | null; quotedText: string; hasSelector: boolean }[]
> {
  const anchors = await prismaIncludingDeleted.tagAnchor.findMany({
    where: { assignment: { tagId } },
    select: { selectorKind: true, anchorFrom: true, anchorTo: true, quotedText: true, selector: true },
  });
  return anchors.map((a) => ({
    selectorKind: a.selectorKind,
    anchorFrom: a.anchorFrom,
    anchorTo: a.anchorTo,
    quotedText: a.quotedText,
    hasSelector: a.selector !== null,
  }));
}

export async function deleteTestTag(idOrSlug: string): Promise<void> {
  const tag = await prismaIncludingDeleted.tag.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: { id: true, name: true },
  });
  if (!tag) return;
  if (!tag.name.startsWith(E2E_TITLE_PREFIX)) {
    throw new Error(`Refusing to delete tag "${tag.name}" — not an ${E2E_TITLE_PREFIX}fixture.`);
  }
  // Hard delete: assignments and anchors cascade. A fixture should leave
  // nothing behind, unlike the app's soft delete.
  await prismaIncludingDeleted.tag.delete({ where: { id: tag.id } });
}

// ---------------------------------------------------------------------------
// Anchored links (docs/ANCHORED_LINKS.md) — link-making machinery for specs
// about *following*: creation has its own UI-driven coverage
// (anchored-links.spec.ts's first test), so everything else mints straight
// to the database and gets on with the navigation or visibility it is
// actually testing.
// ---------------------------------------------------------------------------

export type TestAnchoredLink = {
  id: string;
  /** One per part, in part order — the ids the highlight spans carry. */
  anchors: { id: string; quotedText: string }[];
};

/**
 * A minted link over DOC_RANGE parts, written the way the real writer writes
 * them: quoted_text is derived here from the doc's own seeded body — a
 * fixture naming offsets that hold no text fails loudly at creation, not as
 * an integrity finding later — and ydoc_update_id stamps the target doc's
 * own log tail, so the rows satisfy the same quote-at-stamp invariant
 * check-annotation-anchors.ts replays. The selector blob stays null (the
 * §20e backfill shape the constraint probes pin); nothing a spec asserts on
 * reads it. Minted by default, deliberately, so however many links one spec
 * creates none collides with the one-open-draft-per-user partial index;
 * `minted: false` leaves the creator's open draft, and is for a *throwaway*
 * creator only — the shared admin's draft slot belongs to the tray test
 * (anchored-links.spec.ts), and a fixture draft there would be the row its
 * "Add to link" lands parts in.
 */
export async function createTestAnchoredLink(opts: {
  creatorEmail: string;
  parts: { docId: string; from: number; to: number }[];
  minted?: boolean;
  /** A minted link already back in its creator's tray (docs/ANCHORED_LINKS.md, "Editing a minted link"). */
  reopened?: boolean;
  /**
   * A creator-given name (docs/ANCHORED_LINKS.md, "Naming a link"), stored
   * as given — this fixture is not the writer, so pass one already
   * normalised (the CHECK refuses a blank either way).
   */
  name?: string;
}): Promise<TestAnchoredLink> {
  const { creatorEmail, parts, minted = true, reopened = false, name = null } = opts;
  assertSafe(creatorEmail);
  if (reopened && !minted) throw new Error("Only a minted link can be reopened — a draft is open by being unminted.");
  const creator = await prisma.user.findUniqueOrThrow({ where: { email: creatorEmail } });

  // A draft or a reopened link takes the creator's one-open slot
  // (anchored_link_one_open_per_user), so a test wanting either should use
  // a throwaway creator rather than the shared admin.
  const link = await prisma.anchoredLink.create({
    data: {
      createdById: creator.id,
      mintedAt: minted ? new Date() : null,
      reopenedAt: reopened ? new Date() : null,
      name,
    },
    select: { id: true },
  });

  const anchors: TestAnchoredLink["anchors"] = [];
  for (const [index, part] of parts.entries()) {
    const doc = await prisma.doc.findUniqueOrThrow({ where: { id: part.docId }, select: { proseJson: true } });
    if (!doc.proseJson) throw new Error(`Test doc ${part.docId} has no cached body to derive a quote from.`);
    const node = pmDocContentSchema.nodeFromJSON(doc.proseJson as JSONContent);
    const quotedText = node.textBetween(part.from, part.to, " ");
    if (!quotedText.trim()) {
      throw new Error(`[${part.from}, ${part.to}) of test doc ${part.docId} holds no text to anchor.`);
    }
    const stamp = await ydocStore.maxUpdateId(ydocIdForDoc(part.docId));
    if (stamp === null) throw new Error(`Test doc ${part.docId} has no update history to stamp against.`);
    const anchor = await prisma.anchoredLinkAnchor.create({
      data: {
        linkId: link.id,
        docId: part.docId,
        selectorKind: "DOC_RANGE",
        anchorFrom: part.from,
        anchorTo: part.to,
        quotedText,
        ydocUpdateId: stamp,
        partOrder: index,
      },
      select: { id: true },
    });
    anchors.push({ id: anchor.id, quotedText });
  }

  return { id: link.id, anchors };
}

/** Hard-deletes one test link; the FK cascade takes its anchor rows. */
export async function deleteTestAnchoredLink(id: string): Promise<void> {
  const link = await prisma.anchoredLink.findUnique({
    where: { id },
    select: { createdBy: { select: { email: true } } },
  });
  if (!link) return;
  if (!SAFE_EMAIL.test(link.createdBy.email)) {
    throw new Error(`Refusing to delete anchored link ${id} — its creator is not a throwaway account.`);
  }
  await prisma.anchoredLink.delete({ where: { id } });
}

export async function sweepTestData(): Promise<{
  posts: number;
  docs: number;
  files: number;
  tags: number;
  users: number;
  ydocs: number;
}> {
  const stalePosts = await prisma.post.findMany({
    where: {
      title: { startsWith: E2E_TITLE_PREFIX },
      authors: { every: { user: { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } } } },
    },
    select: { id: true, authors: { select: { userId: true } } },
  });
  for (const post of stalePosts) {
    if (post.authors.length > 0) await prisma.post.delete({ where: { id: post.id } });
  }

  // Join batches the suite minted, their cards with them (docs/EMAIL.md §10).
  await prisma.joinBatch.deleteMany({ where: { label: { startsWith: E2E_TITLE_PREFIX } } });

  // A welcome page join-codes.spec.ts made: its title is the held name, not
  // E2E-prefixed, so the doc sweep below would miss it, and a leaked one
  // would have the next run skip the test that needs its own.
  const { key: welcomeKey } = await foldWikiName(prisma, WELCOME_PAGE_NAME);
  const staleWelcome = await prismaIncludingDeleted.doc.findMany({
    where: {
      wikiOwnerUserId: null,
      wikiNameKey: welcomeKey,
      authors: { some: {}, every: { user: { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } } } },
    },
    select: { id: true },
  });
  for (const doc of staleWelcome) await deleteTestDoc(doc.id);

  // A doc's ydoc row is named ydoc:<docId> — not ydoc:test-<uuid> — so it
  // isn't caught by the ydoc:test- sweep below (same trap PLAN.md §12b
  // documents for scripts/test-doc.ts). Delete each one alongside its doc.
  // Soft-deleted ones included, as in deleteTestDoc.
  const staleDocs = await prismaIncludingDeleted.doc.findMany({
    where: {
      title: { startsWith: E2E_TITLE_PREFIX },
      authors: { every: { user: { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } } } },
    },
    select: { id: true, authors: { select: { userId: true } } },
  });
  for (const doc of staleDocs) {
    if (doc.authors.length > 0) {
      const annotationIds = (await prisma.annotation.findMany({ where: { docId: doc.id }, select: { id: true } })).map(
        (a) => a.id,
      );
      await prisma.doc.delete({ where: { id: doc.id } });
      await prisma.ydoc.deleteMany({
        where: { id: { in: [ydocIdForDoc(doc.id), ...annotationIds.map(ydocIdForAnnotation)] } },
      });
    }
  }

  // PLAN.md §19 — files, before users, for exactly the reason posts and docs
  // go first: deleteTestFile refuses an ownerless file, and deleting the only
  // owner is what makes one. Also unlike a doc, a file owns *bytes* on disk,
  // so a missed sweep leaks storage rather than just a row.
  const staleFiles = await prismaIncludingDeleted.storedFile.findMany({
    where: {
      title: { startsWith: E2E_TITLE_PREFIX },
      owners: { every: { user: { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } } } },
    },
    select: { id: true, owners: { select: { userId: true } } },
  });
  for (const file of staleFiles) {
    if (file.owners.length > 0) await deleteTestFile(file.id);
  }

  // PLAN.md §20 — tags, before users, for the same reason posts and docs go
  // first: tag.created_by_id is RESTRICT, so a term outliving its creator
  // makes deleteTestUser fail with a foreign-key violation far away from
  // whatever actually crashed. Named by the E2E_ title prefix rather than by an
  // author email, since a term has neither (createTestTag's header).
  const staleTags = await prismaIncludingDeleted.tag.findMany({
    where: { name: { startsWith: E2E_TITLE_PREFIX } },
    select: { id: true },
  });
  for (const tag of staleTags) {
    await prismaIncludingDeleted.tag.delete({ where: { id: tag.id } });
  }

  // Deleted ones included: a spec soft-deletes accounts, and one a crashed
  // run left deleted is as stale as any other.
  const staleUsers = await prismaIncludingDeleted.user.findMany({
    where: {
      OR: [
        { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } },
        // Bots made through /users' panel (naming.ts's SAFE_BOT_EMAIL).
        { email: { startsWith: E2E_PREFIX, endsWith: "@multiblog.invalid" } },
      ],
    },
    select: { email: true },
  });
  for (const user of staleUsers) await deleteTestUser(user.email);

  // Anonymous commenters the moderation specs invent have no User row.
  //
  // Their *comments* go first. `comment.commenter_id` is RESTRICT, so a
  // commenter whose comment outlived its own spec (a crashed run, a Ctrl+C
  // mid-test) makes this deleteMany fail outright with a foreign-key
  // violation — which then fails the teardown for the whole suite, long after
  // and far away from whatever actually crashed. Deleting the comments first
  // makes the sweep idempotent under exactly the conditions it exists for.
  const staleCommenters = await prisma.commenter.findMany({
    where: { email: { startsWith: E2E_PREFIX, endsWith: "@example.com" } },
    select: { id: true },
  });
  const staleCommenterIds = staleCommenters.map((c) => c.id);
  if (staleCommenterIds.length > 0) {
    await prisma.comment.deleteMany({ where: { commenterId: { in: staleCommenterIds } } });
    await prisma.commenter.deleteMany({ where: { id: { in: staleCommenterIds } } });
  }

  await prisma.$executeRaw`
    DELETE FROM "email_collision"
    WHERE lower(email) LIKE ${`${E2E_PREFIX.toLowerCase()}%`} AND lower(email) LIKE '%@example.com'
  `;

  const staleYdocs = await prisma.ydoc.deleteMany({ where: { id: { startsWith: "ydoc:test-" } } });

  return {
    posts: stalePosts.length,
    docs: staleDocs.length,
    files: staleFiles.length,
    tags: staleTags.length,
    users: staleUsers.length,
    ydocs: staleYdocs.count,
  };
}

// ---------------------------------------------------------------------------
// docs/MCP.md — the MCP server's specs: tokens, an account's deletion and
// restore as /users does them, and a doc changed behind the collab server's
// back for a read of what changed since a version.
// ---------------------------------------------------------------------------

/** A token for `email`, issued by `issuerEmail` — the secret is returned so a spec can send it. */
export async function createTestApiToken(opts: {
  email: string;
  issuerEmail: string;
  scopes: ApiScope[];
  client?: ApiTokenClient;
}): Promise<{ id: string; secret: string }> {
  assertSafe(opts.email);
  assertSafe(opts.issuerEmail);
  const [user, issuer] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email: opts.email }, select: { id: true } }),
    prisma.user.findUniqueOrThrow({ where: { email: opts.issuerEmail }, select: { id: true } }),
  ]);
  return issueApiToken({
    userId: user.id,
    issuerId: issuer.id,
    name: "e2e",
    scopes: opts.scopes,
    client: opts.client ?? "OTHER",
    // A day: every token expires (docs/MCP.md §21), and no spec runs that long.
    expiresAt: new Date(Date.now() + 86_400_000),
  });
}

/**
 * A bot: an account with no password, working for `worksForEmail`
 * (docs/MCP.md §21, "Whose account"). An OAuth connection needs one, since
 * the consent page offers only the bots that work for whoever is signed in,
 * and so does every MCP token for an agent's account (e2e/mcp.ts). Made by
 * `createBot` as the suite's admin, so a test's bot is held to the rules
 * /users holds a real one to: a person with a password who isn't a
 * COMMENTER, and a role no higher than theirs.
 */
export async function createTestBot(opts: { email: string; worksForEmail: string; name?: string; role?: Role; agent?: Agent }): Promise<TestUser> {
  const { email, worksForEmail, name = `E2E Bot ${Math.random().toString(36).slice(2, 7)}`, role = "AUTHOR", agent = null } = opts;
  assertSafe(email);
  assertSafe(worksForEmail);
  // One live bot per agent per person, and nearly every spec's bots work for
  // the suite's admin, across workers: an agent there is state they share
  // (docs/MCP.md §21, "Testing"). A spec that needs one makes its own person.
  if (agent !== null && worksForEmail === ADMIN_EMAIL) {
    throw new Error("createTestBot: no bot of the suite's admin has an agent; make a person of the spec's own.");
  }
  await deleteTestUser(email);
  const [person, admin] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email: worksForEmail }, select: { id: true } }),
    adminActor(),
  ]);
  const bot = await createBot(admin, { name, personId: person.id, role, agent, email });
  return { id: bot.id, email, name, role, slug: bot.slug };
}

/** The suite's admin, as the actor /users' bot actions act as. */
async function adminActor(): Promise<{ userId: string; role: Role }> {
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true, role: true } });
  return { userId: admin.id, role: admin.role };
}

/** Changes the agent a bot is for, or clears it, as /users' Agent cell does, as the suite's admin. */
export async function setTestBotAgent(email: string, agent: Agent | null): Promise<void> {
  assertSafe(email);
  const [bot, admin] = await Promise.all([prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, worksFor: { select: { email: true } } } }), adminActor()]);
  if (agent !== null && bot.worksFor?.email === ADMIN_EMAIL) {
    throw new Error("setTestBotAgent: no bot of the suite's admin has an agent; make a person of the spec's own.");
  }
  await setBotAgent(admin, bot.id, agent);
}

/**
 * Turns connections off or on for an account, as /users' MCP checkbox does
 * (docs/MCP.md §21, "Connections turned off for an account"). Never the
 * suite's admin: its flag would stop every other worker's calls.
 */
export async function setTestMcpAllowed(email: string, allowed: boolean): Promise<void> {
  assertSafe(email);
  if (email === ADMIN_EMAIL) throw new Error("setTestMcpAllowed: never the suite's admin, whose tokens every worker uses.");
  await prismaIncludingDeleted.user.update({ where: { email }, data: { mcpAllowed: allowed } });
}

/**
 * Leaves a bot working for no one by a bare UPDATE, as hard-deleting its
 * person does (`works_for_user_id` is ON DELETE SET NULL), without deleting
 * the person: `deleteTestUser` takes a person's bots with it.
 */
export async function orphanTestBot(email: string): Promise<void> {
  assertSafe(email);
  await prismaIncludingDeleted.user.update({ where: { email }, data: { worksForUserId: null } });
}

/** Sets a password hash in SQL, as nothing in the app can on such an account: for the CHECKs that refuse one. */
export async function setTestPasswordHashInSql(email: string): Promise<void> {
  assertSafe(email);
  await prisma.$executeRaw`UPDATE "user" SET password_hash = 'x' WHERE email = ${email}`;
}

/**
 * The bots that work for a person, deleted ones included, oldest first: what
 * a spec reads after Approve to see which bot was made, or that none was
 * (docs/MCP.md §21, "Making it, at Approve"). `connections` counts every
 * connection ever made as the bot, revoked ones too.
 */
export async function getTestBotsOf(personEmail: string): Promise<
  { id: string; email: string; name: string | null; slug: string; agent: Agent | null; role: Role; initials: string; deleted: boolean; connections: number }[]
> {
  assertSafe(personEmail);
  const person = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: personEmail }, select: { id: true } });
  const bots = await prismaIncludingDeleted.user.findMany({
    where: { worksForUserId: person.id },
    orderBy: { createdAt: "asc" },
    select: { id: true, email: true, name: true, slug: true, agent: true, role: true, adminInitials: true, deletedByUserId: true },
  });
  const connections = await prisma.apiToken.groupBy({
    by: ["userId"],
    where: { userId: { in: bots.map((bot) => bot.id) }, oauthClientId: { not: null } },
    _count: { _all: true },
  });
  const made = new Map(connections.map((group) => [group.userId, group._count._all]));
  return bots.map((bot) => ({
    id: bot.id,
    email: bot.email,
    name: bot.name,
    slug: bot.slug,
    agent: bot.agent,
    role: bot.role,
    initials: bot.adminInitials,
    deleted: bot.deletedByUserId !== null,
    connections: made.get(bot.id) ?? 0,
  }));
}

/** An account as /users shows a bot: its agent, name, initials and slug, whether connections are on, and whether it is deleted. */
export async function getTestAccountFacts(email: string): Promise<{
  agent: Agent | null;
  name: string | null;
  initials: string;
  slug: string;
  mcpAllowed: boolean;
  deleted: boolean;
  invites: number;
}> {
  assertSafe(email);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({
    where: { email },
    select: { agent: true, name: true, adminInitials: true, slug: true, mcpAllowed: true, deletedByUserId: true, _count: { select: { invites: true } } },
  });
  return {
    agent: user.agent,
    name: user.name,
    initials: user.adminInitials,
    slug: user.slug,
    mcpAllowed: user.mcpAllowed,
    deleted: user.deletedByUserId !== null,
    invites: user._count.invites,
  };
}

/** Moves a bot to another person as /users' Works for does, as the suite's admin: the previous person's tokens for it are revoked. */
export async function moveTestBot(botEmail: string, personEmail: string): Promise<{ revoked: number }> {
  assertSafe(botEmail);
  assertSafe(personEmail);
  const [bot, person, admin] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email: botEmail }, select: { id: true, agent: true } }),
    prisma.user.findUniqueOrThrow({ where: { email: personEmail }, select: { id: true } }),
    adminActor(),
  ]);
  if (bot.agent !== null && personEmail === ADMIN_EMAIL) {
    throw new Error("moveTestBot: no bot of the suite's admin has an agent; make a person of the spec's own.");
  }
  return moveBot(admin, bot.id, person.id);
}

/**
 * Points a bot at another person by a bare UPDATE, as a hand-run one would,
 * revoking nothing — so a token its new person didn't issue is left live,
 * for the check to refuse at a call.
 */
export async function repointTestBot(botEmail: string, personEmail: string): Promise<void> {
  assertSafe(botEmail);
  assertSafe(personEmail);
  const person = await prisma.user.findUniqueOrThrow({ where: { email: personEmail }, select: { id: true } });
  await prisma.user.update({ where: { email: botEmail }, data: { worksForUserId: person.id } });
}

/** Sets a role through the bot rule /users' role cell applies first (src/lib/bots.ts's `requireBotRole`). */
export async function setTestUserRoleAsAdmin(email: string, role: Role): Promise<void> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
  await requireBotRole(user.id, role);
  await prisma.user.update({ where: { id: user.id }, data: { role } });
}

/** Who a bot works for (by email), its role, and whether it has a password, which a CHECK forbids. */
export async function getTestBotFacts(email: string): Promise<{ worksForEmail: string | null; role: Role; hasPassword: boolean }> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email },
    select: { role: true, passwordHash: true, worksFor: { select: { email: true } } },
  });
  return { worksForEmail: user.worksFor?.email ?? null, role: user.role, hasPassword: user.passwordHash !== null };
}

/** The check /users' Send invite runs before anything is minted or mailed: it throws for a bot. */
export async function requireTestInvitable(email: string): Promise<void> {
  assertSafe(email);
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
  await requireInvitable(user.id);
}

/** Backdates a token's expiry to a minute ago, for the bearer check's refusal of an expired token. */
export async function expireTestApiToken(id: string): Promise<void> {
  const token = await prisma.apiToken.findUniqueOrThrow({ where: { id }, select: { user: { select: { email: true } } } });
  assertSafe(token.user.email);
  await prisma.apiToken.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
}

/**
 * Moves a refresh token's rotation `msAgo` further into the past, for a
 * replay past the two minutes a rotated token is answered as a retry
 * (docs/MCP.md §21, "A connection"), without waiting them out.
 */
export async function backdateRefreshRotation(refreshToken: string, msAgo: number): Promise<void> {
  const row = await prisma.oauthRefreshToken.findUniqueOrThrow({
    where: { tokenHash: hashRefreshToken(refreshToken) },
    select: { id: true, usedAt: true, apiToken: { select: { user: { select: { email: true } } } } },
  });
  assertSafe(row.apiToken.user.email);
  if (row.usedAt === null) throw new Error("backdateRefreshRotation: the token hasn't been rotated.");
  await prisma.oauthRefreshToken.update({ where: { id: row.id }, data: { usedAt: new Date(row.usedAt.getTime() - msAgo) } });
}

/**
 * Lapses the connection a refresh token belongs to, by moving every one of
 * its refresh tokens' expiries to a minute ago (docs/MCP.md §21, "Seeing and
 * ending a connection"), without waiting 90 days.
 */
export async function lapseTestConnection(refreshToken: string): Promise<void> {
  const row = await prisma.oauthRefreshToken.findUniqueOrThrow({
    where: { tokenHash: hashRefreshToken(refreshToken) },
    select: { apiTokenId: true, apiToken: { select: { user: { select: { email: true } } } } },
  });
  assertSafe(row.apiToken.user.email);
  await prisma.oauthRefreshToken.updateMany({ where: { apiTokenId: row.apiTokenId }, data: { expiresAt: new Date(Date.now() - 60_000) } });
}

/**
 * A client registered by hand (docs/MCP.md §21, "Which clients"), through the
 * function scripts/oauth-client.ts calls, so its redirect URIs are held to
 * the script's rule. Its name starts with the suite's title prefix, which is
 * what `deleteTestOauthClient` deletes by. Returns its client_id.
 */
export async function createTestOauthClient(opts: {
  name: string;
  redirectUris: string[];
  kind: "CLAUDE_AI" | "CHATGPT" | "OTHER";
  /** The script's `--agent`; left out, the client takes its kind's, and an OTHER none. */
  agent?: Agent;
}): Promise<string> {
  if (!opts.name.startsWith(E2E_TITLE_PREFIX)) throw new Error(`createTestOauthClient: a test client's name starts with "${E2E_TITLE_PREFIX}".`);
  return registerClient(opts);
}

/** Revokes a client registered by hand as the script's --revoke does, its connections with it. */
export async function revokeTestOauthClient(clientId: string): Promise<{ connections: number } | null> {
  return revokeClient(clientId);
}

/** Deletes a test client registered by hand. Its connections go with their bots. */
export async function deleteTestOauthClient(clientId: string): Promise<void> {
  await prisma.oauthClient.deleteMany({ where: { id: clientId, name: { startsWith: E2E_TITLE_PREFIX } } });
}

/**
 * A doc's marks as its stored row holds them — after an MCP edit, the collab
 * server stores the doc as its direct connection closes: how many characters
 * each author's mark covers (by email), the text each annotation's mark
 * covers, and the clients map's users (by email).
 */
export async function getDocMarkFacts(docId: string): Promise<{
  text: string;
  authors: Record<string, string>;
  annotations: Record<string, string>;
  clients: string[];
  title: string;
}> {
  const row = await prisma.ydoc.findUniqueOrThrow({ where: { id: ydocIdForDoc(docId) }, select: { ydoc: true } });
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, new Uint8Array(row.ydoc));
  const json = TiptapTransformer.extensions(docContentExtensions).fromYdoc(ydoc, "default") as JSONContent;
  const node = pmDocContentSchema.nodeFromJSON(json);
  const byAuthor = new Map<string, string>();
  const byAnnotation = new Map<string, string>();
  node.descendants((child) => {
    if (!child.isText) return;
    for (const mark of child.marks) {
      if (mark.type.name === "authorHighlight") {
        const id = mark.attrs.authorId as string;
        byAuthor.set(id, (byAuthor.get(id) ?? "") + child.text);
      }
      if (mark.type.name === "annotation") {
        const id = mark.attrs.id as string;
        byAnnotation.set(id, (byAnnotation.get(id) ?? "") + child.text);
      }
    }
  });
  const clientUserIds = [...new Set([...ydoc.getMap<string>("clients").values()])];
  const titleFragment = ydoc.getXmlFragment("title");
  const title = titleFragment.length > 0 ? extractText(TiptapTransformer.extensions(titleAuthorHighlightExtensions).fromYdoc(ydoc, "title")) : "";
  ydoc.destroy();
  const users = await prisma.user.findMany({
    where: { id: { in: [...byAuthor.keys(), ...clientUserIds] } },
    select: { id: true, email: true },
  });
  const emailOf = new Map(users.map((u) => [u.id, u.email]));
  return {
    text: node.textBetween(0, node.content.size, "\n"),
    authors: Object.fromEntries([...byAuthor].map(([id, text]) => [emailOf.get(id) ?? id, text])),
    annotations: Object.fromEntries(byAnnotation),
    clients: clientUserIds.map((id) => emailOf.get(id) ?? id),
    title,
  };
}

/** Marks a test doc a record (docs/MCP.md §6), as the importer marks a chat it imports. */
export async function setTestDocRecord(docId: string, record: boolean): Promise<void> {
  const doc = await prisma.doc.findUniqueOrThrow({ where: { id: docId }, select: { title: true } });
  if (!doc.title.startsWith(E2E_TITLE_PREFIX)) throw new Error("setTestDocRecord: not a test doc.");
  await prisma.doc.update({ where: { id: docId }, data: { record } });
}

/**
 * Soft-deletes a test doc through the body the editor's Delete runs
 * (src/lib/doc-manage.ts): as the suite's admin, or as `byEmail`, for a
 * PRIVATE doc the admin isn't on.
 */
export async function softDeleteTestDoc(docId: string, byEmail?: string): Promise<void> {
  const doc = await prisma.doc.findUniqueOrThrow({ where: { id: docId }, select: { title: true } });
  if (!doc.title.startsWith(E2E_TITLE_PREFIX)) throw new Error("softDeleteTestDoc: not a test doc.");
  if (byEmail) assertSafe(byEmail);
  const by = byEmail ? await prisma.user.findUniqueOrThrow({ where: { email: byEmail }, select: { id: true, role: true } }) : null;
  await setDocDeleted(by ? { userId: by.id, role: by.role } : await adminActor(), docId, true);
}


// docs/WIKI.md — a wiki page as a test needs one, before anything in the app
// can make one: a doc from createTestDoc, given an address by writing its
// columns, as the claims will. The name defaults to a unique `E2E wiki …`,
// so the title it mirrors carries the prefix sweepTestData looks for; the
// title createTestDoc seeded into the fragment is left there, as on a doc
// moved into the wiki, since nothing on a page shows it.
export type TestWikiPage = TestDoc & { wikiName: string; wikiVariant: string; path: string };

export async function createTestWikiPage(opts: {
  /** The byline, and for a person's page its owner. */
  authorEmail: string;
  namespace: "person" | "commons";
  name?: string;
  variant?: string;
  /** Default PRIVATE for a person's page, SHARED for a commons one, as the create dialog's. */
  visibility?: DocVisibility;
  bodyText?: string;
  /** A body as TipTap JSON, in place of `bodyText`. */
  body?: JSONContent;
}): Promise<TestWikiPage> {
  const visibility = opts.visibility ?? (opts.namespace === "person" ? "PRIVATE" : "SHARED");
  const name = opts.name ?? uniqueTitle("wiki");
  const variant = opts.variant ?? "";
  const doc = await createTestDoc({ authorEmail: opts.authorEmail, ...(opts.body ? { body: opts.body } : { bodyText: opts.bodyText }), visibility: "SHARED" });
  const owner = await prisma.user.findUniqueOrThrow({ where: { email: opts.authorEmail }, select: { id: true } });
  const row = await prisma.doc.update({
    where: { id: doc.id },
    // `title` named beside the name, as every write of a name does: the
    // search vector's trigger fires by the columns a statement names.
    data: {
      wikiName: name,
      title: name,
      wikiVariant: variant,
      wikiOwnerUserId: opts.namespace === "person" ? owner.id : null,
      visibility,
    },
    select: { title: true },
  });
  const ownerSlug = opts.namespace === "person" ? (await prisma.user.findUniqueOrThrow({ where: { email: opts.authorEmail }, select: { slug: true } })).slug : null;
  const path = wikiPathOfDoc({ wikiName: name, wikiVariant: variant, ownerSlug })!;
  return { ...doc, title: row.title, wikiName: name, wikiVariant: variant, path };
}

/**
 * Writes a doc's address and visibility columns as given, and says whether
 * the database took them: for the CHECKs, the key's unique indexes and the
 * triggers, which nothing in the app reaches yet. A refusal comes back as
 * the constraint it names, or the raw message.
 */
export async function writeTestWikiColumns(
  docId: string,
  data: { wikiName?: string | null; wikiVariant?: string; owner?: "commons" | string; visibility?: DocVisibility; title?: string; deleted?: boolean },
): Promise<{ ok: true } | { ok: false; refusal: string }> {
  let wikiOwnerUserId: string | null | undefined;
  if (data.owner === "commons") wikiOwnerUserId = null;
  else if (data.owner !== undefined) {
    assertSafe(data.owner);
    wikiOwnerUserId = (await prisma.user.findUniqueOrThrow({ where: { email: data.owner }, select: { id: true } })).id;
  }
  try {
    await prismaIncludingDeleted.doc.update({
      where: { id: docId },
      data: {
        ...(data.wikiName !== undefined ? { wikiName: data.wikiName, title: data.title ?? data.wikiName ?? "" } : {}),
        ...(data.wikiName === undefined && data.title !== undefined ? { title: data.title } : {}),
        ...(data.wikiVariant !== undefined ? { wikiVariant: data.wikiVariant } : {}),
        ...(wikiOwnerUserId !== undefined ? { wikiOwnerUserId } : {}),
        ...(data.visibility !== undefined ? { visibility: data.visibility } : {}),
        ...(data.deleted !== undefined ? { deletedAt: data.deleted ? new Date() : null, deletedByUserId: data.deleted ? (await adminActor()).userId : null } : {}),
      },
    });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const named = /(doc_[a-z_]+|file_[a-z_]+)/.exec(message);
    if ((err as { code?: string }).code === "P2002") return { ok: false, refusal: "unique" };
    return { ok: false, refusal: named?.[1] ?? message };
  }
}

/** Whether a file takes a visibility, for file_not_public. */
export async function writeTestFileVisibility(fileId: string, visibility: DocVisibility): Promise<{ ok: true } | { ok: false; refusal: string }> {
  try {
    await prismaIncludingDeleted.storedFile.update({ where: { id: fileId }, data: { visibility } });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, refusal: /(file_[a-z_]+)/.exec(message)?.[1] ?? message };
  }
}

/** What a wiki doc's row holds, as the triggers left it, and whether its search vector matches `query`. */
export async function getTestWikiFacts(
  docId: string,
  query?: string,
): Promise<{
  title: string;
  slug: string;
  wikiName: string | null;
  wikiNameKey: string | null;
  wikiVariant: string;
  visibility: DocVisibility;
  deleted: boolean;
  bylineEmails: string[];
  searchMatches: boolean | null;
}> {
  const row = await prismaIncludingDeleted.doc.findUniqueOrThrow({
    where: { id: docId },
    select: {
      title: true,
      slug: true,
      wikiName: true,
      wikiNameKey: true,
      wikiVariant: true,
      visibility: true,
      deletedByUserId: true,
      authors: { orderBy: { bylineOrder: "asc" }, select: { user: { select: { email: true } } } },
    },
  });
  const { deletedByUserId, authors, ...rest } = row;
  const doc = { ...rest, deleted: deletedByUserId !== null, bylineEmails: authors.map((a) => a.user.email) };
  let searchMatches: boolean | null = null;
  if (query !== undefined) {
    const rows = await prisma.$queryRaw<{ hit: boolean }[]>`
      SELECT search_vector @@ plainto_tsquery('public.english_unaccent', ${query}) AS hit FROM doc WHERE id = ${docId}`;
    searchMatches = rows[0]?.hit ?? false;
  }
  return { ...doc, searchMatches };
}

/** foldWikiName, the claims' one question to the database about a name. */
export async function foldTestWikiName(name: string): Promise<FoldedWikiName> {
  return foldWikiName(prisma, name);
}

/** The landing page's preamble as text, or null: getFrontPagePreamble, as `/` asks it. */
export async function frontPagePreambleText(): Promise<string | null> {
  const preamble = await getFrontPagePreamble();
  return preamble ? extractText(preamble) : null;
}

/** How many posts, deleted ones included, are made from a doc. */
export async function countPostsForDoc(docId: string): Promise<number> {
  return prismaIncludingDeleted.post.count({ where: { docId } });
}

/**
 * One of a doc's settings changed through src/lib/doc-manage.ts, as an actor
 * the spec names: what the editor's and /docs' actions and MCP's `manage` all
 * reach, without a session or a token. Byline entries are emails. A refusal
 * comes back as its code and message.
 */
export async function changeTestDocSetting(opts: {
  actorEmail: string;
  /** A session signed in with this role, which it keeps whatever the account has become since. */
  sessionRole?: Role;
  docId: string;
  change: { visibility: string } | { deleted: boolean } | { byline: string[] } | { slug: string };
}): Promise<
  | { ok: true; wikiPath?: string | null; renamedFrom?: string | null; removedAddresses?: string[] }
  | { ok: false; code: string; message: string }
> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  const actor = { userId: user.id, role: opts.sessionRole ?? user.role };
  const { change } = opts;
  try {
    if ("visibility" in change) await setDocVisibility(actor, opts.docId, change.visibility as DocVisibility);
    if ("deleted" in change) return { ok: true, ...(await setDocDeleted(actor, opts.docId, change.deleted)) };
    if ("slug" in change) await setDocSlug(actor, opts.docId, change.slug);
    if ("byline" in change) {
      const users = await prismaIncludingDeleted.user.findMany({ where: { email: { in: change.byline } }, select: { id: true, email: true } });
      const ids = change.byline.map((email) => users.find((u) => u.email === email)!.id);
      await setDocByline(actor, opts.docId, ids, { allowRemovals: true });
    }
    return { ok: true };
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err) };
  }
}

/**
 * forkDoc (src/lib/doc-fork.ts) as an actor the spec names: the function the
 * Fork dialog's action wraps, so a spec can ask for what the dialog never
 * sends. `visibility` and `revision` go as the spec gives them, as a server
 * action is sent whatever its caller likes. `sessionRole` stands for a
 * session whose role has since changed.
 */
export async function forkDocAs(opts: {
  actorEmail: string;
  sessionRole?: Role;
  parentId: string;
  revision?: string | null;
  visibility?: string;
  /**
   * docs/WIKI.md "Forking into the wiki": forkIntoWiki in place of forkDoc,
   * into a namespace with a name, and a variant (null or absent for the
   * server's default).
   */
  wiki?: { namespace: "person" | "commons"; name: string; variant?: string | null };
}): Promise<{ ok: true; id: string; slug: string; path: string } | { ok: false; code: string; message: string; path?: string }> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  const actor = { userId: user.id, role: opts.sessionRole ?? user.role };
  try {
    const fork = opts.wiki
      ? await forkIntoWiki(actor, {
          parentId: opts.parentId,
          revision: opts.revision ?? null,
          namespace: opts.wiki.namespace,
          name: opts.wiki.name,
          variant: opts.wiki.variant ?? null,
          visibility: (opts.visibility ?? (opts.wiki.namespace === "commons" ? "SHARED" : "PRIVATE")) as DocVisibility,
        })
      : await forkDoc(actor, { parentId: opts.parentId, revision: opts.revision ?? null, visibility: (opts.visibility ?? "PRIVATE") as DocVisibility });
    const row = await prisma.doc.findUniqueOrThrow({ where: { id: fork.id }, select: { slug: true } });
    return { ok: true, id: fork.id, path: fork.path, slug: row.slug };
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: { path?: unknown } };
    const path = typeof e.details?.path === "string" ? e.details.path : undefined;
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err), ...(path ? { path } : {}) };
  }
}

/** A post soft-deleted, as /posts' Delete leaves it: still counted against moving its doc into the wiki. */
export async function softDeleteTestPost(postId: string, byEmail: string): Promise<void> {
  assertSafe(byEmail);
  const by = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: byEmail }, select: { id: true } });
  await prismaIncludingDeleted.post.update({ where: { id: postId }, data: { deletedByUserId: by.id, deletedAt: new Date() } });
}

/** docs/WIKI.md "Moving a doc into the wiki": moveDocIntoWiki as `actorEmail`, with the session role given (or the account's). */
export async function moveDocAs(opts: {
  actorEmail: string;
  sessionRole?: Role;
  docId: string;
  namespace: "person" | "commons";
  name: string;
  variant?: string | null;
  visibility?: DocVisibility | null;
}): Promise<{ ok: true; path: string } | { ok: false; code: string; message: string; path?: string }> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  try {
    const moved = await moveDocIntoWiki(
      { userId: user.id, role: opts.sessionRole ?? user.role },
      { docId: opts.docId, namespace: opts.namespace, name: opts.name, variant: opts.variant ?? null, visibility: opts.visibility ?? null },
    );
    return { ok: true, path: moved.path };
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: { path?: unknown } };
    const path = typeof e.details?.path === "string" ? e.details.path : undefined;
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err), ...(path ? { path } : {}) };
  }
}

/**
 * docs/WIKI.md "Renaming", "Moving out of the wiki": moveWikiPage as
 * `actorEmail`, with the session role given (or the account's): to another
 * namespace, under a name, or out of the wiki.
 */
export async function moveWikiPageAs(opts: {
  actorEmail: string;
  sessionRole?: Role;
  docId: string;
  to: { namespace: "person" | "commons"; name: string; variant?: string | null } | "out";
  visibility?: DocVisibility | null;
}): Promise<{ ok: true; path: string; movedFrom: string } | { ok: false; code: string; message: string; path?: string }> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  try {
    const moved = await moveWikiPage(
      { userId: user.id, role: opts.sessionRole ?? user.role },
      {
        docId: opts.docId,
        to:
          opts.to === "out"
            ? { kind: "out" }
            : { kind: "namespace", namespace: opts.to.namespace, name: opts.to.name, variant: opts.to.variant ?? null },
        visibility: opts.visibility ?? null,
      },
    );
    return { ok: true, path: moved.path, movedFrom: moved.movedFrom };
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: { path?: unknown } };
    const path = typeof e.details?.path === "string" ? e.details.path : undefined;
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err), ...(path ? { path } : {}) };
  }
}

/**
 * Records `docId` as a fork of `parentId` at the parent's newest update, the
 * two columns forkDoc writes, without seeding the fork from the parent: for
 * a family line, where only the relation is read.
 */
export async function setTestDocForkedFrom(docId: string, parentId: string): Promise<void> {
  const at = await ydocStore.maxUpdateId(ydocIdForDoc(parentId));
  if (at === null) throw new Error(`Test doc ${parentId} has no update history to fork at.`);
  await prismaIncludingDeleted.doc.update({ where: { id: docId }, data: { forkedFromDocId: parentId, forkedFromUpdateId: at } });
}

/** What a fork's row records, and the chip styles its ydoc and its row hold. Its marks are getDocMarkFacts'. */
export async function getTestForkFacts(idOrSlug: string): Promise<{
  id: string;
  slug: string;
  forkedFromDocId: string | null;
  forkedFromUpdateId: string | null;
  visibility: DocVisibility;
  byline: string[];
  createdByEmail: string | null;
  record: boolean;
  importKey: string | null;
  importedUpdateId: string | null;
  chipStylesInRow: unknown;
  chipStylesInYdoc: unknown;
}> {
  const doc = await prismaIncludingDeleted.doc.findFirstOrThrow({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: {
      id: true,
      slug: true,
      forkedFromDocId: true,
      forkedFromUpdateId: true,
      visibility: true,
      record: true,
      importKey: true,
      importedUpdateId: true,
      chipStyles: true,
      createdBy: { select: { email: true } },
      authors: { orderBy: { bylineOrder: "asc" }, select: { user: { select: { email: true } } } },
    },
  });
  const row = await prisma.ydoc.findUniqueOrThrow({ where: { id: ydocIdForDoc(doc.id) }, select: { ydoc: true } });
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, new Uint8Array(row.ydoc));
  const chipStylesInYdoc = chipStylesOf(scratch);
  scratch.destroy();
  return {
    id: doc.id,
    slug: doc.slug,
    forkedFromDocId: doc.forkedFromDocId,
    forkedFromUpdateId: doc.forkedFromUpdateId?.toString() ?? null,
    visibility: doc.visibility,
    byline: doc.authors.map((a) => a.user.email),
    createdByEmail: doc.createdBy?.email ?? null,
    record: doc.record,
    importKey: doc.importKey,
    importedUpdateId: doc.importedUpdateId?.toString() ?? null,
    chipStylesInRow: doc.chipStyles,
    chipStylesInYdoc,
  };
}

/** Drops a throwaway doc's ydoc and its log: a doc with no history, which a failed eager create or a legacy import leaves. */
export async function deleteTestDocYdoc(docId: string): Promise<void> {
  const doc = await prismaIncludingDeleted.doc.findUniqueOrThrow({ where: { id: docId }, select: { title: true } });
  if (!doc.title.startsWith(E2E_TITLE_PREFIX)) throw new Error("deleteTestDocYdoc: not a test doc.");
  await prisma.ydocUpdate.deleteMany({ where: { ydocId: ydocIdForDoc(docId) } });
  await prisma.ydoc.deleteMany({ where: { id: ydocIdForDoc(docId) } });
}

/** Re-slugs a test term through changeTagSlug, so the old slug lands in tag_slug_history as /tags' rename leaves it. */
export async function renameTestTagSlug(tagId: string, slug: string): Promise<string> {
  const tag = await prisma.tag.findUniqueOrThrow({ where: { id: tagId }, select: { createdBy: { select: { email: true } } } });
  assertSafe(tag.createdBy.email);
  return changeTagSlug(tagId, slug);
}

/** Soft-deletes an account through the body /users' Delete runs (src/lib/user-delete.ts). */
export async function softDeleteTestUser(email: string, byEmail: string): Promise<void> {
  assertSafe(email);
  const [user, by] = await Promise.all([
    prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email }, select: { id: true } }),
    prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: byEmail }, select: { id: true } }),
  ]);
  await softDeleteUser(user.id, by.id);
}

/**
 * Restores an account through the body /users' Restore runs (src/lib/bots.ts),
 * as the suite's admin: the row alone, no token comes back, and a bot whose
 * person has made a new one for its agent since is refused.
 */
export async function restoreTestUser(email: string): Promise<void> {
  assertSafe(email);
  const [user, admin] = await Promise.all([prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email }, select: { id: true } }), adminActor()]);
  await restoreAccount(admin, user.id);
}

/**
 * One update to a test doc's body, written straight to its log and its row —
 * safe only while no page has the doc open, as for createTestDoc's seed.
 * `next` is given the body's blocks and returns the blocks it is to have.
 * Returns the update's id.
 */
async function writeTestDocBody(docId: string, helper: string, next: (blocks: JSONContent[]) => JSONContent[]): Promise<string> {
  const ydocId = ydocIdForDoc(docId);
  const row = await prisma.ydoc.findUniqueOrThrow({ where: { id: ydocId }, select: { ydoc: true } });
  const doc = await prisma.doc.findUniqueOrThrow({ where: { id: docId }, select: { authors: { select: { user: { select: { email: true } } } } } });
  if (!doc.authors.some((a) => SAFE_EMAIL.test(a.user.email))) throw new Error(`${helper}: not a test doc.`);

  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, new Uint8Array(row.ydoc));
  const before = Y.encodeStateVector(scratch);
  const json = TiptapTransformer.extensions(docContentExtensions).fromYdoc(scratch, "default") as JSONContent;
  const node = pmDocContentSchema.nodeFromJSON({ ...json, content: next(json.content ?? []) });
  prosemirrorToYXmlFragment(node, scratch.getXmlFragment("default"));
  const update = Y.encodeStateAsUpdate(scratch, before);
  const created = await prisma.ydocUpdate.create({ data: { ydocId, update: Buffer.from(update) }, select: { id: true } });
  const { ydoc, stateVector } = encodeYdocState(scratch);
  const cached = await docCacheFromYdoc(scratch);
  scratch.destroy();
  await prisma.ydoc.update({
    where: { id: ydocId },
    data: { ydoc: Buffer.from(ydoc), stateVector: Buffer.from(stateVector), lastUpdateId: created.id },
  });
  await prisma.doc.update({
    where: { id: docId },
    data: { proseJson: cached.proseJson as Prisma.InputJsonValue, proseJsonUpdateId: created.id },
  });
  return created.id.toString();
}

/**
 * Appends a paragraph to a doc's body, as one update (`writeTestDocBody`).
 * With `authorEmail` the text carries that author's mark, as typing in the
 * editor leaves it. Returns the update's id.
 */
export async function appendTestDocParagraph(opts: { docId: string; text: string; authorEmail?: string }): Promise<string> {
  const authorId = opts.authorEmail
    ? (await prisma.user.findUniqueOrThrow({ where: { email: opts.authorEmail }, select: { id: true } })).id
    : null;
  const paragraph = {
    type: "paragraph",
    content: [
      { type: "text", text: opts.text, ...(authorId ? { marks: [{ type: "authorHighlight", attrs: { authorId } }] } : {}) },
    ],
  };
  return writeTestDocBody(opts.docId, "appendTestDocParagraph", (blocks) => [...blocks, paragraph]);
}

/**
 * Replaces a doc's body with `content`'s blocks, as one update
 * (`writeTestDocBody`): a version that takes something out, or holds a chip.
 * Returns the update's id.
 */
export async function setTestDocBody(opts: { docId: string; content: JSONContent[] }): Promise<string> {
  return writeTestDocBody(opts.docId, "setTestDocBody", () => opts.content);
}

// ---------------------------------------------------------------------------
// stdio dispatch. One JSON request per line in, one JSON response per line
// out; stderr is inherited from the parent so Prisma's own warnings still
// surface. Nothing else may write to stdout from here.
// ---------------------------------------------------------------------------

/** Each posted annotation on a file, with its quads, by the stored body's text — for comparing two captures of one passage. */
export async function getFileAnnotationQuads(fileId: string): Promise<{ bodyText: string; quotedText: string; quads: number[][] }[]> {
  const rows = await prisma.annotation.findMany({
    where: { fileId, status: { not: "DRAFT" } },
    orderBy: { createdAt: "asc" },
    select: { bodyText: true, quotedText: true, pdfTarget: true },
  });
  return rows.map((row) => ({ bodyText: row.bodyText, quotedText: row.quotedText, quads: parsePdfTarget(row.pdfTarget)?.quads ?? [] }));
}

/** What an upload wrote beyond the bytes: who owns and made the file, its visibility, and the page labels stored with it (null until computed). */
export async function getUploadFacts(fileId: string): Promise<{ owners: string[]; creator: string | null; visibility: string; pageLabels: unknown } | null> {
  const file = await prismaIncludingDeleted.storedFile.findUnique({
    where: { id: fileId },
    select: {
      visibility: true,
      currentVersion: { select: { pageLabels: true } },
      createdBy: { select: { email: true } },
      owners: { orderBy: { ownerOrder: "asc" }, select: { user: { select: { email: true } } } },
    },
  });
  return file
    ? { owners: file.owners.map((o) => o.user.email), creator: file.createdBy?.email ?? null, visibility: file.visibility, pageLabels: file.currentVersion?.pageLabels ?? null }
    : null;
}

/** Replaces a file's owners with these accounts, in order — what nothing in the UI does (docs/MCP.md §12). */
export async function setTestFileOwners(fileId: string, emails: string[]): Promise<void> {
  emails.forEach(assertSafe);
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true, email: true } });
  await prisma.$transaction([
    prisma.fileOwner.deleteMany({ where: { fileId } }),
    ...emails.map((email, ownerOrder) =>
      prisma.fileOwner.create({ data: { fileId, userId: users.find((u) => u.email === email)!.id, ownerOrder } }),
    ),
  ]);
}

/** A file's slug, its past ones oldest first, and whether it is deleted — server truth for the manage page's specs. */
export async function getFileSlugFacts(fileId: string): Promise<{ slug: string; past: string[]; deleted: boolean } | null> {
  const file = await prismaIncludingDeleted.storedFile.findUnique({
    where: { id: fileId },
    select: { slug: true, deletedByUserId: true, slugHistory: { orderBy: { createdAt: "asc" }, select: { slug: true } } },
  });
  return file ? { slug: file.slug, past: file.slugHistory.map((row) => row.slug), deleted: file.deletedByUserId !== null } : null;
}

/**
 * createWikiPage (src/lib/wiki-create.ts) as an actor the spec names: what
 * /wiki/new's action wraps, so a spec can ask for what the form never sends.
 * A refusal comes back as its code and message, with the taken address's path.
 */
export async function createWikiPageAs(opts: {
  actorEmail: string;
  /** A session signed in with this role, which it keeps whatever the account has become since. */
  sessionRole?: Role;
  page: { namespace: "person" | "commons"; name: string; variant?: string; visibility: DocVisibility };
}): Promise<{ ok: true; id: string; path: string } | { ok: false; code: string; message: string; path?: string }> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  try {
    const created = await createWikiPage({ userId: user.id, role: opts.sessionRole ?? user.role }, { ...opts.page, variant: opts.page.variant ?? "" });
    return { ok: true, id: created.id, path: created.path };
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: { path?: unknown } };
    const path = typeof e.details?.path === "string" ? e.details.path : undefined;
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err), ...(path ? { path } : {}) };
  }
}

/** The live page at an address, by its name's key as the routes find it; null for none. `ownerEmail` null is the commons. */
export async function findTestWikiPageId(ownerEmail: string | null, name: string, variant = ""): Promise<string | null> {
  const owner = ownerEmail === null ? null : await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: ownerEmail }, select: { id: true } });
  const { key } = await foldWikiName(prisma, name);
  const doc = await prismaIncludingDeleted.doc.findFirst({
    where: { wikiOwnerUserId: owner?.id ?? null, wikiNameKey: key, wikiName: { not: null }, wikiVariant: variant, deletedByUserId: null },
    select: { id: true },
  });
  return doc?.id ?? null;
}

/**
 * docs/WIKI.md "Renaming": renameWikiPage, revertWikiAddress or
 * deleteWikiAddressRow (src/lib/wiki-rename.ts) as an actor the spec names,
 * the functions the editor's name field and /doc/<slug>/slug's actions wrap.
 */
export async function renameWikiPageAs(opts: {
  actorEmail: string;
  sessionRole?: Role;
  docId: string;
  change: { name: string; variant?: string } | { revert: true } | { deleteRow: string };
}): Promise<
  { ok: true; path?: string; renamedFrom?: string | null } | { ok: false; code: string; message: string; path?: string }
> {
  assertSafe(opts.actorEmail);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email: opts.actorEmail }, select: { id: true, role: true } });
  const actor = { userId: user.id, role: opts.sessionRole ?? user.role };
  const { change } = opts;
  try {
    if ("deleteRow" in change) {
      await deleteWikiAddressRow(actor, opts.docId, change.deleteRow);
      return { ok: true };
    }
    const result = "revert" in change ? await revertWikiAddress(actor, opts.docId) : await renameWikiPage(actor, opts.docId, change);
    return { ok: true, path: result.path, renamedFrom: result.renamedFrom };
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: { path?: unknown } };
    const path = typeof e.details?.path === "string" ? e.details.path : undefined;
    return { ok: false, code: e.code ?? "error", message: e.message ?? String(err), ...(path ? { path } : {}) };
  }
}

/** A doc's wiki address history, newest first; `ownerEmail` null for the commons. */
export async function getTestWikiAddressHistory(docId: string): Promise<
  { id: string; ownerEmail: string | null; name: string; nameKey: string | null; variant: string; reserved: boolean; movedByEmail: string | null }[]
> {
  const rows = await prismaIncludingDeleted.wikiAddressHistory.findMany({
    where: { docId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      nameKey: true,
      variant: true,
      reserved: true,
      owner: { select: { email: true } },
      movedBy: { select: { email: true } },
    },
  });
  return rows.map(({ owner, movedBy, ...row }) => ({ ...row, ownerEmail: owner?.email ?? null, movedByEmail: movedBy?.email ?? null }));
}

/** Moves every one of a doc's address history rows `ms` into the past: a rename made an hour ago, for Revert's window. */
export async function ageTestWikiAddressHistory(docId: string, ms: number): Promise<void> {
  await prismaIncludingDeleted.$executeRaw`
    UPDATE wiki_address_history SET created_at = created_at - make_interval(secs => ${ms / 1000}) WHERE doc_id = ${docId}`;
}

/** Renames a throwaway user's slug through changeUserSlug, so the old one is in their history. */
export async function renameTestUserSlug(email: string): Promise<{ oldSlug: string; newSlug: string }> {
  assertSafe(email);
  const user = await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email }, select: { id: true, slug: true } });
  const newSlug = await changeUserSlug(user.id, `${user.slug}-renamed-${Math.random().toString(36).slice(2, 7)}`);
  return { oldSlug: user.slug, newSlug };
}

/** A user's current slug. */
export async function getTestUserSlug(email: string): Promise<string> {
  return (await prismaIncludingDeleted.user.findUniqueOrThrow({ where: { email }, select: { slug: true } })).slug;
}

/** A past slug of a doc's, as a rename would have left it. */
export async function addTestDocSlugHistory(docId: string, slug: string): Promise<void> {
  await prisma.docSlugHistory.create({ data: { docId, slug } });
}

// ---------------------------------------------------------------------------
// docs/COMMENTS.md, "Identities kept apart" — the commenter identities an
// email has, and the email-collision log. Every comparison is raw
// `lower() = lower()`, as the app's is: Prisma's insensitive mode is an
// `ILIKE`, and the spec's `_` case is exactly what it would get wrong.

async function deleteEmailCollisionsFor(email: string): Promise<void> {
  await prisma.$executeRaw`DELETE FROM "email_collision" WHERE lower(email) = lower(${email})`;
}

/** Deletes every email-collision row on this email, in any case. */
export async function deleteTestEmailCollisions(email: string): Promise<void> {
  assertSafe(email.toLowerCase());
  await deleteEmailCollisionsFor(email);
}

/** Logs a meeting through the app's own writer, for a spec about the review page. */
export async function logTestEmailCollision(meeting: EmailCollisionMeeting): Promise<void> {
  assertSafe(meeting.email.toLowerCase());
  await logEmailCollision(meeting);
}

export type EmailCollisionFacts = {
  source: string;
  email: string;
  count: number;
  userId: string | null;
  commenterId: string | null;
  postId: string | null;
  joinCodeId: string | null;
  claimIpAddress: string | null;
  ipAddresses: string[];
  reviewed: boolean;
};

export async function getTestEmailCollisions(email: string): Promise<EmailCollisionFacts[]> {
  assertSafe(email.toLowerCase());
  const rows = await prisma.$queryRaw<
    { source: string; email: string; count: number; user_id: string | null; commenter_id: string | null; post_id: string | null; join_code_id: string | null; claim_ip_address: string | null; ip_addresses: string[]; reviewed_at: Date | null }[]
  >`
    SELECT source::text, email, count, user_id, commenter_id, post_id, join_code_id, claim_ip_address, ip_addresses, reviewed_at
    FROM "email_collision" WHERE lower(email) = lower(${email}) ORDER BY first_seen_at, id
  `;
  return rows.map((row) => ({
    source: row.source,
    email: row.email,
    count: row.count,
    userId: row.user_id,
    commenterId: row.commenter_id,
    postId: row.post_id,
    joinCodeId: row.join_code_id,
    claimIpAddress: row.claim_ip_address,
    ipAddresses: row.ip_addresses,
    reviewed: row.reviewed_at !== null,
  }));
}

/** Every commenter row holding this email, in any case, with its comments' bodies. */
export async function getTestCommenters(
  email: string,
): Promise<{ id: string; userId: string | null; comments: string[] }[]> {
  assertSafe(email.toLowerCase());
  const ids = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "commenter" WHERE lower(email) = lower(${email})`;
  const rows = await prisma.commenter.findMany({
    where: { id: { in: ids.map((row) => row.id) } },
    select: { id: true, userId: true, comments: { select: { bodyText: true }, orderBy: { createdAt: "asc" } } },
    orderBy: { id: "asc" },
  });
  return rows.map((row) => ({ id: row.id, userId: row.userId, comments: row.comments.map((c) => c.bodyText) }));
}


// ─── Join cards (docs/EMAIL.md §10) ────────────────────────────────────────

/**
 * A batch minted through the app's own mintJoinBatch, as the suite's admin,
 * so its codes are derived from the rows under this .env's AUTH_SECRET, as
 * the server derives them. Labelled `E2E join …`.
 */
export async function mintTestJoinBatch(opts: { count: number; expiresInMs?: number }): Promise<{
  batchId: string;
  cards: { serial: number; code: string }[];
}> {
  return mintJoinBatch(await adminActor(), {
    label: uniqueTitle("join"),
    count: opts.count,
    expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 24 * 60 * 60 * 1000)),
  });
}

/** Deletes a batch, its cards with it. Accounts made from them are deleted by their emails. */
export async function deleteTestJoinBatch(batchId: string): Promise<void> {
  const batch = await prisma.joinBatch.findUnique({ where: { id: batchId }, select: { label: true } });
  if (!batch) return;
  if (!batch.label.startsWith(E2E_TITLE_PREFIX)) throw new Error(`Refusing to delete join batch "${batch.label}".`);
  await prisma.joinBatch.delete({ where: { id: batchId } });
}

export type JoinCodeFacts = {
  id: string;
  pendingEmail: string | null;
  pendingName: string | null;
  pendingIpAddress: string | null;
  hasPasswordHash: boolean;
  hasToken: boolean;
  confirmSends: number;
  confirmFailures: number;
  confirmSent: boolean;
  claimed: boolean;
  claimedUserId: string | null;
  revoked: boolean;
};

export async function getTestJoinCode(batchId: string, serial: number): Promise<JoinCodeFacts> {
  const row = await prisma.joinCode.findUniqueOrThrow({ where: { batchId_serial: { batchId, serial } } });
  return {
    id: row.id,
    pendingEmail: row.pendingEmail,
    pendingName: row.pendingName,
    pendingIpAddress: row.pendingIpAddress,
    hasPasswordHash: row.pendingPasswordHash !== null,
    hasToken: row.confirmTokenHash !== null,
    confirmSends: row.confirmSends,
    confirmFailures: row.confirmFailures,
    confirmSent: row.confirmSentAt !== null,
    claimed: row.claimedAt !== null,
    claimedUserId: row.claimedUserId,
    revoked: row.revokedAt !== null,
  };
}

/**
 * Gives a card's pending claim a confirmation token the spec knows, as
 * invite.spec.ts mints its invite: the real one went out in a mail the suite
 * never reads. Returns the link's path.
 */
export async function setTestJoinClaimToken(batchId: string, serial: number): Promise<string> {
  const { raw, hash } = generateToken();
  const updated = await prisma.joinCode.updateMany({
    where: { batchId, serial, confirmTokenHash: { not: null } },
    data: { confirmTokenHash: hash },
  });
  if (updated.count !== 1) throw new Error(`Card ${serial} has no pending claim.`);
  return `/join/confirm?token=${raw}`;
}

/** Moves a card's last send back, past the minute's rule or the link's seven days. */
export async function ageTestJoinSend(batchId: string, serial: number, ms: number): Promise<void> {
  const row = await prisma.joinCode.findUniqueOrThrow({ where: { batchId_serial: { batchId, serial } }, select: { confirmSentAt: true } });
  if (!row.confirmSentAt) throw new Error(`Card ${serial} has no send to age.`);
  await prisma.joinCode.update({
    where: { batchId_serial: { batchId, serial } },
    data: { confirmSentAt: new Date(row.confirmSentAt.getTime() - ms) },
  });
}

/** Sets a card's or its batch's state behind the app's back. */
export async function setTestJoinState(
  batchId: string,
  change: { serial: number; revoked?: boolean; confirmSends?: number } | { batchExpired?: boolean; batchRevoked?: boolean },
): Promise<void> {
  if ("serial" in change) {
    await prisma.joinCode.update({
      where: { batchId_serial: { batchId, serial: change.serial } },
      data: {
        ...(change.revoked !== undefined ? { revokedAt: change.revoked ? new Date() : null } : {}),
        ...(change.confirmSends !== undefined ? { confirmSends: change.confirmSends } : {}),
      },
    });
    return;
  }
  await prisma.joinBatch.update({
    where: { id: batchId },
    data: {
      ...(change.batchExpired !== undefined ? { expiresAt: new Date(Date.now() + (change.batchExpired ? -60_000 : 86_400_000)) } : {}),
      ...(change.batchRevoked !== undefined ? { revokedAt: change.batchRevoked ? new Date() : null } : {}),
    },
  });
}

/** What a card's account looks like, found by its email as typed. */
export async function getTestJoinAccount(email: string): Promise<{
  id: string;
  role: Role;
  name: string | null;
  emailVerified: boolean;
  commenter: { trusted: boolean; displayName: string } | null;
} | null> {
  assertSafe(email.toLowerCase());
  const user = await prismaIncludingDeleted.user.findUnique({
    where: { email },
    select: { id: true, role: true, name: true, emailVerified: true, commenter: { select: { trusted: true, displayName: true } } },
  });
  return user ? { ...user, emailVerified: user.emailVerified !== null } : null;
}

/**
 * The commons page `New Account Welcome`: the instance's own if it has one,
 * live, at the page's address, and otherwise one made here with `text`, as
 * the suite's admin, SHARED. `created` says whether the spec should delete it.
 */
export async function ensureTestWelcomePage(text: string): Promise<{ docId: string; created: boolean }> {
  const { key } = await foldWikiName(prisma, WELCOME_PAGE_NAME);
  const existing = await prisma.doc.findFirst({
    where: { wikiOwnerUserId: null, wikiName: { not: null }, wikiNameKey: key, wikiVariant: "", deletedByUserId: null },
    select: { id: true },
  });
  if (existing) return { docId: existing.id, created: false };
  const page = await createTestWikiPage({
    authorEmail: ADMIN_EMAIL,
    namespace: "commons",
    name: WELCOME_PAGE_NAME,
    visibility: "SHARED",
    bodyText: text,
  });
  return { docId: page.id, created: true };
}

/** The welcome page's text as `/welcome` shows it to this account, or null when it shows none. */
export async function welcomeTextFor(email: string): Promise<string | null> {
  assertSafe(email.toLowerCase());
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, role: true } });
  const body = await heldCommonsPageBody(WELCOME_PAGE_NAME, { id: user.id, role: user.role });
  return body ? extractText(body) : null;
}

/** Whether an account, found by its email as typed, has a live password reset token. */
export async function hasTestResetToken(email: string): Promise<boolean> {
  assertSafe(email.toLowerCase());
  const count = await prisma.passwordResetToken.count({ where: { user: { email } } });
  return count > 0;
}

const handlers = {
  moveDocAs,
  moveWikiPageAs,
  softDeleteTestPost,
  createWikiPageAs,
  findTestWikiPageId,
  renameTestUserSlug,
  renameWikiPageAs,
  getTestWikiAddressHistory,
  ageTestWikiAddressHistory,
  getTestUserSlug,
  addTestDocSlugHistory,
  createTestWikiPage,
  writeTestWikiColumns,
  writeTestFileVisibility,
  getTestWikiFacts,
  foldTestWikiName,
  frontPagePreambleText,
  countPostsForDoc,
  changeTestDocSetting,
  getFileSlugFacts,
  setTestFileOwners,
  getUploadFacts,
  getFileAnnotationQuads,
  createTestUser,
  setTestUserRole,
  deleteTestUser,
  createTestPost,
  deleteTestPost,
  lockCommentThreads,
  deletePostUnderThreadLock,
  getPostPath,
  createTestDoc,
  addTestDocAuthor,
  renameTestDocSlug,
  renameTestFileSlug,
  takeBackOwnOldSlug,
  getDocAuthorEmails,
  addTestPostAuthor,
  deleteTestDoc,
  createTestFile,
  deleteTestFile,
  addTestFileVersion,
  getFileAnchorVersions,
  getFileAnchorRows,
  getFileAnchorMoves,
  undoCarryInSql,
  makeVersionFault,
  carryAcrossChanges,
  previewCarryAs,
  noteActAs,
  getFileVersionFacts,
  promoteTestVersion,
  abandonTestVersion,
  uploadAcrossAbandon,
  raceVersionActs,
  holdFileHashLock,
  promoteTestVersionSlowly,
  createTestTag,
  tagWithTestTag,
  getTagFacts,
  getTagAnchorPartColumns,
  deleteTestTag,
  getFileAnnotationFacts,
  getFileCreatorEmail,
  getDocState,
  getContributorFields,
  getUserIdentityFields,
  getAvatarFacts,
  clearColumnOrder,
  getSiteDefaultColumnOrder,
  setSiteDefaultColumnOrder,
  countDocYdocUpdates,
  getDocYdocUpdateIds,
  createTestDocLink,
  deleteTestDocLinkGroup,
  countDocLinks,
  getDocLinkGroupIds,
  getDocLinkFields,
  getAnnotationStates,
  annotationSearchHolds,
  setAnchorChipLabels,
  deleteTestReferences,
  setTestReferenceDeleted,
  getTestReferenceTitle,
  countTestReferences,
  deleteTestImportReceipts,
  ageTestImportReceipts,
  setTestReferenceFile,
  addTestReferenceAlias,
  fillTestFileMetadata,
  getTestReference,
  getDocChipIids,
  markPresentAtStamp,
  applyTestAnnotationMark,
  createTestAnnotation,
  getReplyAnchorFacts,
  getTestHighlights,
  getAnnotationEditFacts,
  backdateAnnotationPosting,
  setAnnotationEditingSince,
  createComment,
  deleteTestEmailCollisions,
  logTestEmailCollision,
  getTestEmailCollisions,
  getTestCommenters,
  softDeleteComment,
  unpublishTestPost,
  createCommentWithQuotes,
  getCommentQuoteFacts,
  getCommentFacts,
  backdateComment,
  editCommentAt,
  createQuoteThread,
  getThread,
  getPublicationEvents,
  getPostContentText,
  getDocSearchText,
  getMentionSources,
  getCommentBody,
  setTestCommentStatus,
  getCitationSources,
  getReferenceId,
  countDocYdocSnapshots,
  getCommentStatus,
  createTestYdoc,
  deleteTestYdoc,
  countYdocUpdates,
  getMaxYdocUpdateId,
  getYdocSnapshots,
  getYdocClients,
  replayYdocText,
  getUserIdByEmail,
  countAllYdocs,
  sweepTestData,
  getInvites,
  createTestInvite,
  createTestAnchoredLink,
  deleteTestAnchoredLink,
  createTestApiToken,
  expireTestApiToken,
  backdateRefreshRotation,
  lapseTestConnection,
  createTestOauthClient,
  revokeTestOauthClient,
  deleteTestOauthClient,
  createTestBot,
  moveTestBot,
  repointTestBot,
  setTestUserRoleAsAdmin,
  requireTestInvitable,
  setTestBotAgent,
  setTestMcpAllowed,
  orphanTestBot,
  setTestPasswordHashInSql,
  getTestAccountFacts,
  getTestBotsOf,
  getTestBotFacts,
  softDeleteTestUser,
  restoreTestUser,
  appendTestDocParagraph,
  setTestDocBody,
  renameTestTagSlug,
  getDocMarkFacts,
  setTestDocRecord,
  softDeleteTestDoc,
  forkDocAs,
  getTestForkFacts,
  deleteTestDocYdoc,
  setTestDocForkedFrom,
  mintTestJoinBatch,
  deleteTestJoinBatch,
  getTestJoinCode,
  setTestJoinClaimToken,
  ageTestJoinSend,
  setTestJoinState,
  getTestJoinAccount,
  ensureTestWelcomePage,
  welcomeTextFor,
  hasTestResetToken,
};

export type DbHandlers = typeof handlers;

type Request = { id: number; fn: keyof DbHandlers; args: unknown[] };

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const { id, fn, args } = JSON.parse(line) as Request;
  try {
    const handler = handlers[fn] as ((...a: never[]) => Promise<unknown>) | undefined;
    if (!handler) throw new Error(`Unknown db helper: ${String(fn)}`);
    const value = await handler(...(args as never[]));
    process.stdout.write(`${JSON.stringify({ id, ok: true, value })}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(`${JSON.stringify({ id, ok: false, error: message })}\n`);
  }
});
