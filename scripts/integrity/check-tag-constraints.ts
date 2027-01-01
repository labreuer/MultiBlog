// Proves the hand-written DDL in add_tags — and, since
// docs/ANCHORED_LINKS.md, in add_anchored_links, since docs/PDF.md §13 in
// file_versions and file_version_anchor_checks, and since docs/HIGHLIGHTS.md
// in highlights — actually enforces what its comments claim (PLAN.md
// §20b/§20c).
//
// Everything else in this folder verifies *stored data*. This one verifies the
// *schema* — that the two CHECK constraints and the case-insensitive name index
// reject what they are supposed to reject — by attempting each violation and
// asserting Postgres refuses it. That is a different kind of check, and it
// exists because nothing else can reach these:
//
//   - `npx tsc --noEmit` sees TypeScript, and every violation below is
//     well-typed. A `tag_anchor` with two FKs set is a perfectly ordinary
//     Prisma create call.
//   - `npm run e2e` drives the UI, and the UI never attempts a violation — the
//     server actions build valid rows by construction. A suite that only walks
//     the happy path cannot tell a live constraint from a comment describing
//     one.
//   - A migration that silently failed to add a constraint (docs/DATABASE.md's
//     edit-an-applied-migration recipe, a restore from a dump taken before it)
//     leaves a database that behaves correctly right up until something writes
//     a bad row — at which point the bad row is simply there, and the CHECK
//     that was supposed to be impossible to violate never existed.
//
// So this is the acceptance test for the migration itself, worth re-running
// after either of docs/DATABASE.md's two recipes.
//
// **Writes and rolls back.** Everything happens inside one transaction that is
// always aborted, so a successful run leaves the database byte-identical. The
// rows are real ones (a real tag, a real assignment, against a real user
// and doc), which is why it needs some content to exist at all.
//
// Usage:
//   npx tsx scripts/integrity/check-tag-constraints.ts
//   ... --verbose        also print the line of Postgres' error that names the constraint
//
// Exits non-zero if any constraint failed to reject its violation — or if the
// one row PR 1 actually writes turned out not to be insertable.

import "dotenv/config";
import { prismaIncludingDeleted as prisma } from "../../src/lib/prisma";

const verbose = process.argv.includes("--verbose");

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

type Fixtures = {
  userId: string;
  assignmentId: string;
  docId: string;
  postId: string;
  /** The probe tag's exact name, so the case-collision probe can differ from it *only* by case. */
  tagName: string;
  /** An open draft anchored_link, owned by linkUserId (docs/ANCHORED_LINKS.md). */
  linkId: string;
  /**
   * A user created inside the probe transaction, so the one-open-per-user
   * probes run against a creator guaranteed to have exactly the open link
   * this script gave them — the first real user may legitimately have one
   * of their own.
   */
  linkUserId: string;
  /** A second probe user with *nothing* open, for the rows that must go in when the slot is free. */
  linkUser2Id: string;
  /** A comment with one revision, for comment_quote_anchor's rows (PLAN.md §23c). */
  commentId: string;
  commentRevisionId: string;
  /** Two files made in the probe transaction, each with its version 1 as its latest (docs/PDF.md §13). */
  fileId: string;
  fileVersionId: string;
  otherFileId: string;
  otherFileVersionId: string;
  /** A highlight of linkUserId's with no anchor yet, for highlight_anchor's rows (docs/HIGHLIGHTS.md). */
  highlightId: string;
};

type Probe = {
  name: string;
  /** What must reject it, spelled as Postgres names it in the error; for a must-hold probe, what does the thing probed. */
  constraint: string;
  /** Why the rejection matters — the design decision the constraint encodes. */
  why: string;
  attempt: (tx: Tx, f: Fixtures) => Promise<unknown>;
};

const MUST_REJECT: Probe[] = [
  {
    name: "anchor with no target",
    constraint: "tag_anchor_one_target_check",
    why: "an anchor that names nothing is not a degraded anchor — it is a row with no meaning (§20b)",
    attempt: (tx, f) =>
      tx.$executeRaw`INSERT INTO tag_anchor (id, assignment_id) VALUES ('probe-none', ${f.assignmentId})`,
  },
  {
    name: "anchor with two targets",
    constraint: "tag_anchor_one_target_check",
    why:
      "cross-container anchors are structurally ready and semantically deferred (§20i): until PERMISSIONS.md " +
      "decides how visibility combines across mixed-permission targets, one row means exactly one object",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, post_id)
        VALUES ('probe-two', ${f.assignmentId}, ${f.docId}, ${f.postId})`,
  },
  {
    name: "selector_kind with no offsets",
    constraint: "tag_anchor_selector_columns_check",
    why: "a part-anchor naming a mechanism but no range is the half-written state the all-or-nothing CHECK exists for (§20b)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, selector_kind)
        VALUES ('probe-kindonly', ${f.assignmentId}, ${f.docId}, 'DOC_RANGE')`,
  },
  {
    name: "offsets with no selector_kind",
    constraint: "tag_anchor_selector_columns_check",
    why: "the mirror image — offsets expressed in no stated coordinate mechanism (§20b)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, anchor_from, anchor_to, selector)
        VALUES ('probe-offsets', ${f.assignmentId}, ${f.docId}, 3, 9, '{"v":1,"before":"","after":"","blocks":1}'::jsonb)`,
  },
  {
    name: "a second term differing only by case",
    constraint: "tag_name_lower_key",
    why: '"Epistemology" and "epistemology" are one term; slug uniqueness alone would admit both as distinct (§20c)',
    // The name must differ from the fixture tag's by *case alone* — a
    // different string would be rejected by nothing and prove nothing, which
    // is exactly the trap the "rejected, but not by <constraint>" branch below
    // exists to catch. (It caught this one.)
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag (id, slug, name, created_by_id, created_at)
        VALUES ('probe-case', 'probe-case-slug', ${f.tagName.toUpperCase()}, ${f.userId}, now())`,
  },
  // docs/ANCHORED_LINKS.md — the third table on the §20a envelope carries its
  // own copies of both CHECKs; anchored_link itself carries the partial unique
  // index that makes "the viewer's open link" a definite article, the CHECK
  // that keeps reopened_at off drafts, and the one that keeps a name from
  // being blank.
  {
    name: "a blank link name",
    constraint: "anchored_link_name_not_blank_check",
    why:
      "a name is null or a name — the writer stores whitespace-only input as null, and every reader's " +
      'fallback is `?? "Linked passages"` with no second "or blank" check (docs/ANCHORED_LINKS.md, "Naming a link")',
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, minted_at, name)
        VALUES ('probe-link-blank-name', ${f.linkUser2Id}, now(), now(), '   ')`,
  },
  {
    name: "link anchor with no target",
    constraint: "anchored_link_anchor_one_target_check",
    why: "the same §20a arc rule, restated per anchor table by design (a shared CHECK cannot span tables)",
    attempt: (tx, f) =>
      tx.$executeRaw`INSERT INTO anchored_link_anchor (id, link_id) VALUES ('probe-link-none', ${f.linkId})`,
  },
  {
    name: "link anchor with two targets",
    constraint: "anchored_link_anchor_one_target_check",
    why: "one row means exactly one object, in every consumer family (§20a)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, doc_id, post_id)
        VALUES ('probe-link-two', ${f.linkId}, ${f.docId}, ${f.postId})`,
  },
  {
    name: "link anchor selector_kind with no offsets",
    constraint: "anchored_link_anchor_selector_columns_check",
    why: "the same half-written state the tag CHECK rejects — and here every real row is a part, so the gap would be wider",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, doc_id, selector_kind)
        VALUES ('probe-link-kindonly', ${f.linkId}, ${f.docId}, 'DOC_RANGE')`,
  },
  {
    name: "link anchor offsets with no selector_kind",
    constraint: "anchored_link_anchor_selector_columns_check",
    why: "the mirror image — offsets expressed in no stated coordinate mechanism (§20b)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, doc_id, anchor_from, anchor_to, selector)
        VALUES ('probe-link-offsets', ${f.linkId}, ${f.docId}, 3, 9, '{"v":1,"before":"","after":"","blocks":1}'::jsonb)`,
  },
  {
    name: "a second open draft for one user",
    constraint: "anchored_link_one_open_per_user",
    why:
      "loadMyOpenLink is a definite article, and the get-or-create race's loser gets a catchable P2002 " +
      "rather than a twin draft (docs/ANCHORED_LINKS.md)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at)
        VALUES ('probe-draft-two', ${f.linkUserId}, now())`,
  },
  {
    name: "a reopened minted link while a draft is open",
    constraint: "anchored_link_one_open_per_user",
    why:
      "the tray holds one link, draft or reopened — Edit over a draft with passages must refuse, and this is " +
      "what the stale-tab race falls back on (docs/ANCHORED_LINKS.md, \"Editing a minted link\")",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, minted_at, reopened_at)
        VALUES ('probe-reopen-two', ${f.linkUserId}, now(), now(), now())`,
  },
  {
    name: "reopened_at on an unminted link",
    constraint: "anchored_link_reopened_only_when_minted_check",
    why:
      "reopened_at means one thing — a minted link back in the tray — and a draft is open by being unminted; " +
      "a draft carrying it would be a second, disagreeing definition of open",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, reopened_at)
        VALUES ('probe-reopen-draft', ${f.linkUser2Id}, now(), now())`,
  },
];

// PLAN.md §23c — the third anchor table, and the fifth arc column on the
// other two. The first probe is the one that matters most: it proves the
// rewritten one-target CHECK on tag_anchor *counts* target_comment_id, which
// the migration had to DROP and re-ADD to achieve.
MUST_REJECT.push(
  {
    name: "tag_anchor with a doc AND a comment target",
    constraint: "tag_anchor_one_target_check",
    why: "the fifth arc leg is counted by the rewritten CHECK, not merely present as a column (§23c)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, target_comment_id)
        VALUES ('probe-tag-doc-comment', ${f.assignmentId}, ${f.docId}, ${f.commentId})`,
  },
  {
    name: "comment_quote_anchor with no target",
    constraint: "comment_quote_anchor_one_target_check",
    why: "a quotation of nothing is a row with no meaning — the same rule, restated per table",
    attempt: (tx, f) =>
      tx.$executeRaw`INSERT INTO comment_quote_anchor (id, comment_id) VALUES ('probe-q-none', ${f.commentId})`,
  },
  {
    name: "comment_quote_anchor with a post AND a comment target",
    constraint: "comment_quote_anchor_one_target_check",
    why: "one quotation names one thing; two targets is a different construct (docs/research/multi-anchoring.md)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, post_id, target_comment_id)
        VALUES ('probe-q-two', ${f.commentId}, ${f.postId}, ${f.commentId})`,
  },
  {
    name: "comment_quote_anchor with a selector kind and no range",
    constraint: "comment_quote_anchor_selector_columns_check",
    why: "the half-written part state the all-or-nothing CHECK exists for (§20b), on the third table too",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, target_comment_id, selector_kind)
        VALUES ('probe-q-kindonly', ${f.commentId}, ${f.commentId}, 'DOC_RANGE')`,
  },
  {
    name: "comment_quote_anchor with two version stamps",
    constraint: "comment_quote_anchor_one_stamp_check",
    why: "one stamp per substrate (§23d): a row pinned to both an event and a revision names two versions of two things",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, target_comment_id, quoted_revision_id, ydoc_update_id)
        VALUES ('probe-q-stamps', ${f.commentId}, ${f.commentId}, ${f.commentRevisionId}, 1)`,
  },
);

// docs/PDF.md §13, "Versions" — a file's versions and the anchors that name
// one. Every constraint here is hand-written or a pair key Prisma can't be
// asked to prove, and each failure it prevents is silent: a note drawn on
// another file's sheets, or a file whose latest version is someone else's.
MUST_REJECT.push(
  {
    name: "a second candidate version of one file",
    constraint: "file_version_one_candidate_key",
    why: "a file has one candidate at a time, which is what makes the promoted versions a line and 'the candidate' a definite article",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO file_version (id, file_id, number, filename, content_type, byte_size, sha256, uploaded_at_update_id)
        VALUES ('probe-candidate-2', ${f.fileId}, 2, 'p.pdf', 'application/pdf', 1, 'probe', 0),
               ('probe-candidate-3', ${f.fileId}, 3, 'p.pdf', 'application/pdf', 1, 'probe', 0)`,
  },
  {
    name: "a file whose latest version is another file's",
    constraint: "file_current_version_id_id_fkey",
    why: "the pointer's key is on the pair, so the latest is one of the file's own versions",
    attempt: (tx, f) => tx.$executeRaw`UPDATE file SET current_version_id = ${f.otherFileVersionId} WHERE id = ${f.fileId}`,
  },
  {
    name: "an annotation on one file naming a version of another",
    constraint: "annotation_file_version_id_file_id_fkey",
    why: "an anchor's version is one of its own file's, or its quads are other sheets'",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO annotation (id, user_id, file_id, pdf_target, file_version_id)
        VALUES ('probe-note-foreign', ${f.userId}, ${f.fileId}, '{}'::jsonb, ${f.otherFileVersionId})`,
  },
  {
    name: "an annotation with a PDF target and no version",
    constraint: "annotation_file_version_check",
    why: "a target names the version whose sheets its quads were measured on, or nothing says where it may be drawn",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO annotation (id, user_id, file_id, pdf_target)
        VALUES ('probe-note-unversioned', ${f.userId}, ${f.fileId}, '{}'::jsonb)`,
  },
  {
    name: "an annotation with a version and no PDF target",
    constraint: "annotation_file_version_check",
    why: "a note with no target is the file's, listed on every version's page; a version on it would hide it from the others",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO annotation (id, user_id, file_id, file_version_id)
        VALUES ('probe-note-versioned', ${f.userId}, ${f.fileId}, ${f.fileVersionId})`,
  },
  {
    name: "a PDF_TEXT link part with no version",
    constraint: "anchored_link_anchor_file_version_check",
    why: "a link part into a PDF is drawn on one version's sheets, as a note is",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, file_id, selector_kind, selector)
        VALUES ('probe-link-unversioned', ${f.linkId}, ${f.fileId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a PDF_TEXT link part naming a version of another file",
    constraint: "anchored_link_anchor_file_version_id_file_id_fkey",
    why: "the pair key, as on an annotation",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-link-foreign', ${f.linkId}, ${f.fileId}, ${f.otherFileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a whole-file tag_anchor naming a version",
    constraint: "tag_anchor_file_version_check",
    why: "a tag is on the whole file and no version of it; `selector_kind = 'PDF_TEXT'` is NULL here, which a plain equality would let through",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, file_id, file_version_id)
        VALUES ('probe-tag-versioned', ${f.assignmentId}, ${f.fileId}, ${f.fileVersionId})`,
  },
  {
    name: "a PDF_TEXT comment_quote_anchor with no version",
    constraint: "comment_quote_anchor_file_version_check",
    why: "the shared row shape: the fourth anchor table takes the rule before it takes a writer",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, file_id, selector_kind, selector)
        VALUES ('probe-quote-unversioned', ${f.commentId}, ${f.fileId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  // The rest of the grid: each rule on each of the four tables. A table left
  // out here is one whose constraint could be mistyped in a migration with
  // nothing to say so.
  {
    name: "a PDF_TEXT tag_anchor with no version",
    constraint: "tag_anchor_file_version_check",
    why: "a tagged passage of a PDF is drawn on one version's sheets, as a note is",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, file_id, selector_kind, selector)
        VALUES ('probe-tag-unversioned', ${f.assignmentId}, ${f.fileId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a PDF_TEXT tag_anchor naming a version of another file",
    constraint: "tag_anchor_file_version_id_file_id_fkey",
    why: "the pair key, as on an annotation",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-tag-foreign', ${f.assignmentId}, ${f.fileId}, ${f.otherFileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a PDF_TEXT comment_quote_anchor naming a version of another file",
    constraint: "comment_quote_anchor_file_version_id_file_id_fkey",
    why: "the pair key, as on an annotation",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-quote-foreign', ${f.commentId}, ${f.fileId}, ${f.otherFileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a whole-file link part naming a version",
    constraint: "anchored_link_anchor_file_version_check",
    why: "a part with no PDF selector is on the file and no version of it",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, file_id, file_version_id)
        VALUES ('probe-link-versioned', ${f.linkId}, ${f.fileId}, ${f.fileVersionId})`,
  },
  {
    name: "a whole-file comment_quote_anchor naming a version",
    constraint: "comment_quote_anchor_file_version_check",
    why: "a part with no PDF selector is on the file and no version of it",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, file_id, file_version_id)
        VALUES ('probe-quote-versioned', ${f.commentId}, ${f.fileId}, ${f.fileVersionId})`,
  },
  // The CHECK's second half. A pair key with a NULL column is not checked at
  // all, so a version beside a NULL `file_id` would be held by nothing: these
  // rows name a doc and a version of some file.
  {
    name: "an annotation on a doc naming a file's version",
    constraint: "annotation_file_version_check",
    why: "a row with a version has a file, or the pair key never looks at the version",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO annotation (id, user_id, doc_id, pdf_target, file_version_id)
        VALUES ('probe-note-doc-versioned', ${f.userId}, ${f.docId}, '{}'::jsonb, ${f.fileVersionId})`,
  },
  {
    name: "a tag_anchor on a doc naming a file's version",
    constraint: "tag_anchor_file_version_check",
    why: "a row with a version has a file, or the pair key never looks at the version",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, file_version_id, selector_kind, selector)
        VALUES ('probe-tag-doc-versioned', ${f.assignmentId}, ${f.docId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a link part on a doc naming a file's version",
    constraint: "anchored_link_anchor_file_version_check",
    why: "a row with a version has a file, or the pair key never looks at the version",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, doc_id, file_version_id, selector_kind, selector)
        VALUES ('probe-link-doc-versioned', ${f.linkId}, ${f.docId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a comment_quote_anchor on a doc naming a file's version",
    constraint: "comment_quote_anchor_file_version_check",
    why: "a row with a version has a file, or the pair key never looks at the version",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor (id, comment_id, doc_id, file_version_id, selector_kind, selector)
        VALUES ('probe-quote-doc-versioned', ${f.commentId}, ${f.docId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
);

// A constraint set that rejects everything is not a passing test. These are
// what tell the two apart — the shapes the design says are *legal*, which have
// to go in.
const MUST_ACCEPT: Probe[] = [
  {
    name: "whole-object row (one target, four part columns null)",
    constraint: "",
    why: "the only shape PR 1 writes (§20h)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id)
        VALUES ('probe-ok', ${f.assignmentId}, ${f.docId})`,
  },
  {
    name: "DOC_RANGE part row with offsets and no selector blob",
    constraint: "",
    // Worth pinning even though PR 1 never writes it. §20b's CHECK is an
    // equality over the whole group ("the group is empty iff the kind is
    // absent"), NOT a per-kind requirement, and this row is why that is right:
    // it is exactly what §20e step 1's backfill produces, since today's
    // annotation column anchors carry offsets, a quote and a stamp but no
    // before/after context blob at all. A stricter CHECK demanding a selector
    // per part row would reject the migration that has to run in PR 2.
    why: "the shape §20e's annotation backfill writes — offsets, quote and stamp, no context blob",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text)
        VALUES ('probe-docrange', ${f.assignmentId}, ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch')`,
  },
  {
    name: "DOC_RANGE link part — the shape the writer actually produces",
    constraint: "",
    why: "addAnchoredLinkPart's doc row: offsets, quote and context blob together (docs/ANCHORED_LINKS.md)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor
          (id, link_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text, selector)
        VALUES ('probe-link-ok', ${f.linkId}, ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch',
          '{"v":1,"before":"","after":"","blocks":1}'::jsonb)`,
  },
  {
    name: "a quotation of a comment — the shape Phase 3's writer produces",
    constraint: "",
    why: "one target, a DOC_RANGE part with its context blob, and the revision stamp (PLAN.md §23c/§23n)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO comment_quote_anchor
          (id, comment_id, target_comment_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, quoted_revision_id)
        VALUES ('probe-q-ok', ${f.commentId}, ${f.commentId}, 'DOC_RANGE', 1, 5, 'four',
          '{"v":1,"before":"","after":"","blocks":1}'::jsonb, ${f.commentRevisionId})`,
  },
  {
    name: "a whole-object tag_anchor on a comment",
    constraint: "",
    why: "the fifth arc leg is a legal sole target on the existing tables, not just a counted one",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, target_comment_id)
        VALUES ('probe-tag-comment', ${f.assignmentId}, ${f.commentId})`,
  },
  {
    name: "a second link for a user whose first is minted",
    constraint: "",
    // This is what makes the index *partial* rather than one-link-per-user:
    // minting frees the slot, which is the entire lifecycle (mint → new
    // draft accumulates → mint again; Edit reopens, Done frees it again).
    why: "minting frees the one-open slot — the WHERE clause is the feature, not an optimisation",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, minted_at)
        VALUES ('probe-link-minted', ${f.linkUserId}, now(), now())`,
  },
  {
    name: "a reopened minted link when nothing else is open",
    constraint: "",
    why: "the row openAnchoredLinkForEditing writes once the slot is free (docs/ANCHORED_LINKS.md)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, minted_at, reopened_at)
        VALUES ('probe-link-reopened', ${f.linkUser2Id}, now(), now(), now())`,
  },
  {
    name: "a named minted link",
    constraint: "",
    why: 'the row renameAnchoredLink writes — a name that survived normalisation (docs/ANCHORED_LINKS.md, "Naming a link")',
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link (id, created_by_id, created_at, minted_at, name)
        VALUES ('probe-link-named', ${f.linkUser2Id}, now(), now(), 'Probe: a named link')`,
  },
];

// What the specified CHECK deliberately does NOT catch, printed rather than
// left in a comment nobody reads. Recorded here because "which constraint
// covers this?" is the question this script exists to answer, and an honest
// answer includes the gaps.
//
// Not tightened in PR 1: per-kind requirements only become knowable once the
// writers exist (PR 2, §20h steps 7–9), and a CHECK guessed at before them
// could reject the very rows the annotation backfill has to write — the
// DOC_RANGE case above is precisely that trap, met once already. Tightening
// later is an ADD CONSTRAINT plus a DROP, which is cheap; shipping one that
// blocks a migration is not.
const KNOWN_RESIDUALS = [
  "PDF_TEXT with offsets but no `selector` blob is accepted — for a PDF the blob *is* the anchor, " +
    "so such a row anchors nothing. §20b's formula is group-wide, not per-kind; PR 2's writer is " +
    "where the per-kind rule belongs.",
];

MUST_ACCEPT.push(
  {
    name: "an annotation with a PDF target on a version of its own file",
    constraint: "",
    why: "the shape every PDF capture writes (docs/PDF.md §13)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO annotation (id, user_id, file_id, pdf_target, file_version_id)
        VALUES ('probe-note-ok', ${f.userId}, ${f.fileId}, '{}'::jsonb, ${f.fileVersionId})`,
  },
  {
    name: "a PDF_TEXT link part on a version of its own file",
    constraint: "",
    why: "pdfPartRow's shape",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO anchored_link_anchor (id, link_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-link-pdf-ok', ${f.linkId}, ${f.fileId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a whole-file tag_anchor with no version",
    constraint: "",
    why: "a tag on a file, as tagObject writes it",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO tag_anchor (id, assignment_id, file_id)
        VALUES ('probe-tag-file-ok', ${f.assignmentId}, ${f.fileId})`,
  },
  {
    name: "one candidate beside a file's promoted versions",
    constraint: "",
    why: "an upload's row, neither promoted nor abandoned",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO file_version (id, file_id, number, filename, content_type, byte_size, sha256, uploaded_at_update_id)
        VALUES ('probe-candidate-ok', ${f.fileId}, 2, 'p.pdf', 'application/pdf', 1, 'probe', 0)`,
  },
);

// docs/HIGHLIGHTS.md, "Schema" — the fourth anchor table on the §20a
// envelope, and the highlight it anchors. Each row below breaks one constraint and no
// other: Postgres names the first CHECK a row fails, so a row failing two
// proves only one of them.
MUST_REJECT.push(
  {
    name: "highlight_anchor with no target",
    constraint: "highlight_anchor_one_target_check",
    why: "the §20a object arc, on this table as on every anchor table",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-none', ${f.highlightId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`,
  },
  {
    name: "highlight_anchor with two targets",
    constraint: "highlight_anchor_one_target_check",
    why: "one row means exactly one object (§20i)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, post_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-two', ${f.highlightId}, ${f.docId}, ${f.postId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`,
  },
  {
    name: "highlight_anchor with a selector kind and no range",
    constraint: "highlight_anchor_selector_columns_check",
    why: "the part columns are all-or-nothing, as on the other anchor tables (§20b)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, selector_kind, ydoc_update_id)
        VALUES ('probe-h-kindonly', ${f.highlightId}, ${f.docId}, 'DOC_RANGE', 1)`,
  },
  {
    name: "highlight_anchor on a whole object",
    constraint: "highlight_anchor_has_passage_check",
    why: "a highlight is a passage: a row with no selector paints nothing anywhere, and nothing lists it as lost",
    attempt: (tx, f) =>
      tx.$executeRaw`INSERT INTO highlight_anchor (id, highlight_id, doc_id) VALUES ('probe-h-whole', ${f.highlightId}, ${f.docId})`,
  },
  {
    name: "a DOC_RANGE highlight_anchor with no version stamp",
    constraint: "highlight_anchor_doc_range_stamp_check",
    why: "a doc passage's offsets mean something only at the version they were measured at (docs/COLLAB.md §2b)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text, selector)
        VALUES ('probe-h-unstamped', ${f.highlightId}, ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb)`,
  },
  {
    name: "a PDF_TEXT highlight_anchor with no version",
    constraint: "highlight_anchor_file_version_check",
    why: "the shared row shape: this table takes the rule before it takes a PDF writer (docs/PDF.md §13)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, file_id, selector_kind, selector)
        VALUES ('probe-h-unversioned', ${f.highlightId}, ${f.fileId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a PDF_TEXT highlight_anchor naming a version of another file",
    constraint: "highlight_anchor_file_version_id_file_id_fkey",
    why: "an anchor's version is one of its own file's, or its quads are other sheets'",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-h-foreign', ${f.highlightId}, ${f.fileId}, ${f.otherFileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a highlight_anchor on a doc naming a file's version",
    constraint: "highlight_anchor_file_version_check",
    why: "a row with a version has a file, or the pair key never looks at the version",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, file_version_id, selector_kind, selector)
        VALUES ('probe-h-doc-versioned', ${f.highlightId}, ${f.docId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a DOC_RANGE highlight_anchor on a file naming a version",
    constraint: "highlight_anchor_file_version_check",
    why: "the other direction of the same equality: a version is named by a PDF_TEXT row and by no other",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor
          (id, highlight_id, file_id, file_version_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-range-versioned', ${f.highlightId}, ${f.fileId}, ${f.fileVersionId}, 'DOC_RANGE', 3, 9, 'six ch',
          '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`,
  },
  {
    name: "a highlight with a blank note",
    constraint: "highlight_note_not_blank_check",
    why: "a note is null or a note: the writer stores whitespace as null, and this holds any other writer to it",
    attempt: (tx, f) => tx.$executeRaw`INSERT INTO highlight (id, owner_id, note) VALUES ('probe-h-blank', ${f.linkUserId}, '   ')`,
  },
  {
    name: "a highlight colored 'yellow'",
    constraint: "highlight_color_check",
    why: "the yellow is null, so its name would be a second value for one color (src/lib/highlight-color.ts)",
    attempt: (tx, f) => tx.$executeRaw`INSERT INTO highlight (id, owner_id, color) VALUES ('probe-h-yellow', ${f.linkUserId}, 'yellow')`,
  },
  {
    name: "a highlight colored in upper-case hex",
    constraint: "highlight_color_check",
    why: "a picked color is stored in lower case, one spelling per color",
    attempt: (tx, f) => tx.$executeRaw`INSERT INTO highlight (id, owner_id, color) VALUES ('probe-h-upper', ${f.linkUserId}, '#A1B2C3')`,
  },
  {
    name: "a highlight colored by a CSS expression",
    constraint: "highlight_color_check",
    why: "the stored value is a color, never something a style could be given beyond one",
    attempt: (tx, f) => tx.$executeRaw`INSERT INTO highlight (id, owner_id, color) VALUES ('probe-h-css', ${f.linkUserId}, 'var(--text)')`,
  },
);

MUST_ACCEPT.push(
  {
    name: "a DOC_RANGE highlight_anchor on a doc, stamped",
    constraint: "",
    why: "the row createHighlights writes for a passage of a doc (docs/HIGHLIGHTS.md)",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-ok', ${f.highlightId}, ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`,
  },
  {
    name: "a DOC_RANGE highlight_anchor on a note, stamped",
    constraint: "",
    why: "the row createHighlights writes for a passage of a note's body: the annotation leg as the one target",
    attempt: async (tx, f) => {
      await tx.$executeRaw`INSERT INTO annotation (id, user_id, doc_id) VALUES ('probe-h-note', ${f.userId}, ${f.docId})`;
      await tx.$executeRaw`
        INSERT INTO highlight_anchor
          (id, highlight_id, target_annotation_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-note-ok', ${f.highlightId}, 'probe-h-note', 'DOC_RANGE', 3, 9, 'six ch',
          '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`;
    },
  },
  {
    name: "a PDF_TEXT highlight_anchor on a version of its own file",
    constraint: "",
    why: "the shape a PDF highlight would take, which the version rule must leave room for",
    attempt: (tx, f) =>
      tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, file_id, file_version_id, selector_kind, selector)
        VALUES ('probe-h-pdf-ok', ${f.highlightId}, ${f.fileId}, ${f.fileVersionId}, 'PDF_TEXT', '{}'::jsonb)`,
  },
  {
    name: "a highlight with a note and a preset color",
    constraint: "",
    why: "a preset's name other than the yellow's, and a note that says something",
    attempt: (tx, f) =>
      tx.$executeRaw`INSERT INTO highlight (id, owner_id, note, color) VALUES ('probe-h-green', ${f.linkUserId}, 'Probe: why', 'green')`,
  },
  {
    name: "a highlight with a picked color",
    constraint: "",
    why: "#rrggbb in lower case, as parseHighlightColor stores one",
    attempt: (tx, f) => tx.$executeRaw`INSERT INTO highlight (id, owner_id, color) VALUES ('probe-h-picked', ${f.linkUserId}, '#a1b2c3')`,
  },
);

// What a trigger does, which no rejected or accepted insert shows: each
// attempt writes rows, acts, and throws unless the database is left as the
// trigger's comment says.
const MUST_HOLD: Probe[] = [
  {
    name: "deleting a highlight's anchor deletes the highlight",
    constraint: "highlight_anchor_delete_highlight",
    why:
      "the target FKs cascade to highlight_anchor alone, so without the trigger a deleted doc leaves highlights " +
      "with no passage, which no reader is shown and nobody can remove",
    attempt: async (tx, f) => {
      await tx.$executeRaw`INSERT INTO highlight (id, owner_id) VALUES ('probe-h-trigger', ${f.linkUserId})`;
      await tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-trigger-anchor', 'probe-h-trigger', ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`;
      await tx.$executeRaw`DELETE FROM highlight_anchor WHERE id = 'probe-h-trigger-anchor'`;
      const left = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM highlight WHERE id = 'probe-h-trigger'`;
      if (left.length > 0) throw new Error("the highlight outlived its anchor");
    },
  },
  {
    name: "deleting a highlight takes its anchor, and the trigger doesn't object",
    // The cascade is what takes the anchor, and would with no trigger at all:
    // what this shows of the trigger is only that it lets the delete through.
    constraint: "highlight_anchor_highlight_id_fkey, past highlight_anchor_delete_highlight",
    why: "Remove deletes the highlight first, and its cascade fires the trigger on a row whose highlight is already going",
    attempt: async (tx, f) => {
      await tx.$executeRaw`INSERT INTO highlight (id, owner_id) VALUES ('probe-h-parent', ${f.linkUserId})`;
      await tx.$executeRaw`
        INSERT INTO highlight_anchor (id, highlight_id, doc_id, selector_kind, anchor_from, anchor_to, quoted_text, selector, ydoc_update_id)
        VALUES ('probe-h-parent-anchor', 'probe-h-parent', ${f.docId}, 'DOC_RANGE', 3, 9, 'six ch', '{"v":1,"before":"","after":"","blocks":1}'::jsonb, 1)`;
      await tx.$executeRaw`DELETE FROM highlight WHERE id = 'probe-h-parent'`;
      const left = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM highlight_anchor WHERE id = 'probe-h-parent-anchor'`;
      if (left.length > 0) throw new Error("the anchor outlived its highlight");
    },
  },
];

/** Aborts the probe transaction without being mistaken for a real failure. */
class RollbackSignal extends Error {}

/**
 * Runs one attempt inside its own SAVEPOINT and returns Postgres' complaint, or
 * null if the row went in.
 *
 * The savepoint is not optional: a constraint violation aborts the enclosing
 * transaction, so without one every probe after the first would die with
 * "current transaction is aborted" — reporting five faults that are really the
 * first probe's success.
 */
async function attemptInSavepoint(tx: Tx, probe: Probe, fixtures: Fixtures): Promise<string | null> {
  await tx.$executeRawUnsafe("SAVEPOINT probe");
  try {
    await probe.attempt(tx, fixtures);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT probe");
  }
}

async function main() {
  const [user, doc, post] = await Promise.all([
    prisma.user.findFirst({ select: { id: true } }),
    prisma.doc.findFirst({ select: { id: true } }),
    prisma.post.findFirst({ select: { id: true } }),
  ]);
  if (!user || !doc || !post) {
    console.error(
      "Needs at least one user, one doc and one post to build a real row against.\n" +
        "Seed with `npx tsx scripts/seed-sample-data.ts`, or make throwaways with scripts/test-user.ts and friends.",
    );
    await prisma.$disconnect();
    process.exit(1);
  }

  const failures: string[] = [];

  await prisma
    .$transaction(async (tx) => {
      const tagName = `Probe Constraint Term ${Date.now()}`;
      const tag = await tx.tag.create({
        data: { slug: `probe-${Date.now()}`, name: tagName, createdById: user.id },
        select: { id: true },
      });
      const assignment = await tx.tagAssignment.create({
        data: { tagId: tag.id, userId: user.id },
        select: { id: true },
      });
      // The link fixtures get their own user — see Fixtures.linkUserId.
      const linkUser = await tx.user.create({
        data: {
          email: `probe-link-${Date.now()}@probe.invalid`,
          slug: `probe-link-user-${Date.now()}`,
          adminInitials: "PL",
        },
        select: { id: true },
      });
      const linkUser2 = await tx.user.create({
        data: {
          email: `probe-link2-${Date.now()}@probe.invalid`,
          slug: `probe-link-user2-${Date.now()}`,
          adminInitials: "PM",
        },
        select: { id: true },
      });
      const link = await tx.anchoredLink.create({
        data: { createdById: linkUser.id },
        select: { id: true },
      });
      // A comment for the quote-anchor probes, with the thread and
      // commenter it needs and the revision 1 every comment carries (§22c).
      // publish_event_id is nullable on a post but a thread needs an event;
      // a post with none has nothing to anchor a thread against, so the
      // probe builds an UNPUBLISHED-shaped event of its own.
      const probeEvent = await tx.postPublicationEvent.create({
        data: { postId: post.id, type: "UNPUBLISHED", actorId: user.id },
        select: { id: true },
      });
      const probeThread = await tx.commentThread.create({
        data: { postId: post.id, anchoredEventId: probeEvent.id, anchorFrom: 0, anchorTo: 0, quotedText: "probe" },
        select: { id: true },
      });
      const probeCommenter = await tx.commenter.create({
        data: { email: `probe-commenter-${Date.now()}@probe.invalid`, displayName: "Probe Commenter" },
        select: { id: true },
      });
      const probeComment = await tx.comment.create({
        data: {
          threadId: probeThread.id,
          commenterId: probeCommenter.id,
          body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "probe" }] }] },
          bodyText: "probe",
          revisions: {
            create: {
              revisionNo: 1,
              body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "probe" }] }] },
            },
          },
        },
        select: { id: true, revisions: { select: { id: true } } },
      });
      // Two files, each with its version 1, written in the order the upload
      // writes them: the file, the version, then the pointer.
      const probeFile = async (suffix: string) => {
        const fileId = `probe-file-${suffix}-${Date.now()}`;
        const versionId = `probe-version-${suffix}-${Date.now()}`;
        await tx.$executeRaw`INSERT INTO file (id, slug, title, updated_at) VALUES (${fileId}, ${fileId}, 'Probe file', now())`;
        await tx.$executeRaw`
          INSERT INTO file_version (id, file_id, number, filename, content_type, byte_size, sha256, promoted_at, uploaded_at_update_id, promoted_at_update_id)
          VALUES (${versionId}, ${fileId}, 1, 'probe.pdf', 'application/pdf', 1, 'probe', now(), 0, 0)`;
        await tx.$executeRaw`UPDATE file SET current_version_id = ${versionId} WHERE id = ${fileId}`;
        return { fileId, versionId };
      };
      const fileA = await probeFile("a");
      const fileB = await probeFile("b");
      const highlight = await tx.highlight.create({ data: { ownerId: linkUser.id }, select: { id: true } });
      const fixtures: Fixtures = {
        fileId: fileA.fileId,
        fileVersionId: fileA.versionId,
        otherFileId: fileB.fileId,
        otherFileVersionId: fileB.versionId,
        userId: user.id,
        assignmentId: assignment.id,
        docId: doc.id,
        postId: post.id,
        tagName,
        linkId: link.id,
        linkUserId: linkUser.id,
        linkUser2Id: linkUser2.id,
        commentId: probeComment.id,
        commentRevisionId: probeComment.revisions[0].id,
        highlightId: highlight.id,
      };

      for (const probe of MUST_REJECT) {
        const rejection = await attemptInSavepoint(tx, probe, fixtures);
        if (rejection === null) {
          failures.push(`${probe.name}: ACCEPTED — ${probe.constraint} is not enforcing. ${probe.why}`);
        } else if (!rejection.includes(probe.constraint)) {
          // Rejected by something else. Worth failing on: a row refused for an
          // unrelated reason (a typo'd column, a missing FK) would mask the
          // constraint being absent, which is precisely what this script is for.
          failures.push(
            `${probe.name}: rejected, but not by ${probe.constraint} — so this proves nothing about that ` +
              `constraint. Postgres said: ${rejection.split("\n")[0]}`,
          );
        } else {
          console.log(`  ok    ${probe.name}\n          → ${probe.constraint}`);
          if (verbose) {
            const line = rejection.split("\n").find((l) => l.includes(probe.constraint));
            if (line) console.log(`          ${line.trim()}`);
          }
        }
      }

      for (const probe of MUST_ACCEPT) {
        const rejection = await attemptInSavepoint(tx, probe, fixtures);
        if (rejection !== null) {
          failures.push(
            `${probe.name}: REJECTED — this is ${probe.why}, and it could not be written. ` +
              `Postgres said: ${rejection.split("\n")[0]}`,
          );
        } else {
          console.log(`  ok    ${probe.name}\n          → accepted (${probe.why})`);
        }
      }

      for (const probe of MUST_HOLD) {
        const fault = await attemptInSavepoint(tx, probe, fixtures);
        if (fault !== null) {
          failures.push(`${probe.name}: FAILED (${probe.constraint}). ${probe.why}. Said: ${fault.split("\n")[0]}`);
        } else {
          console.log(`  ok    ${probe.name}\n          → ${probe.constraint}`);
        }
      }

      // Always. Nothing above is meant to survive.
      throw new RollbackSignal();
    })
    .catch((err) => {
      if (!(err instanceof RollbackSignal)) throw err;
    });

  console.log(
    `\n${MUST_REJECT.length + MUST_ACCEPT.length + MUST_HOLD.length} constraint probe(s) — ` +
      `${MUST_REJECT.length} must reject, ${MUST_ACCEPT.length} must accept, ${MUST_HOLD.length} must hold — ${failures.length} failure(s)`,
  );
  for (const f of failures) console.log(`  FAIL  ${f}`);
  for (const r of KNOWN_RESIDUALS) console.log(`  NOTE  not covered: ${r}`);

  await prisma.$disconnect();
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
