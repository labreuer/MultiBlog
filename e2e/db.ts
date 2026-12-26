// The Playwright-side face of the DB helpers. Every function here is a thin
// typed wrapper around one JSON round-trip to e2e/db-worker.ts, which is where
// the actual Prisma calls (and the @example.com safety rail) live — see the
// header comment there for why the split exists at all.
//
// One `tsx` child per Playwright worker process, spawned lazily on first use
// and shared by every test that worker runs, so the ~1.5s startup is paid once
// rather than per call. Round trips after that are sub-millisecond.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { JSONContent } from "@tiptap/core";
import type {
  DbHandlers,
  TestUser,
  TestPost,
  ThreadState,
  PublicationEventSummary,
  TestYdoc,
  TestYdocSnapshot,
  TestDoc,
  TestFile,
  TestFileVersion,
  TestTag,
  TagFacts,
  FileAnnotationFacts,
  DocState,
  AnnotationState,
  TestDocLink,
  DocLinkFields,
  ContributorFields,
  UserIdentityFields,
  AvatarFacts,
  TestInvite,
  TestAnchoredLink,
  CommentFacts,
  AnnotationEditFacts,
  ReplyAnchorFacts,
  HighlightFacts,
  CommentQuoteFacts,
} from "./db-worker";

export type {
  TestUser,
  TestPost,
  ThreadState,
  PublicationEventSummary,
  TestYdoc,
  TestYdocSnapshot,
  TestDoc,
  TestWikiPage,
  TestFile,
  TestFileVersion,
  TestTag,
  TagFacts,
  FileAnnotationFacts,
  DocState,
  AnnotationState,
  TestDocLink,
  DocLinkFields,
  ContributorFields,
  UserIdentityFields,
  AvatarFacts,
  TestInvite,
  TestAnchoredLink,
  TestAnchorRow,
  TestAnchorMove,
  CommentFacts,
  CommentRevisionFacts,
  AnnotationEditFacts,
  AnnotationVersionFacts,
  ReplyAnchorFacts,
  HighlightFacts,
  CommentQuoteFacts,
} from "./db-worker";
export { TEST_PASSWORD, ADMIN_EMAIL, uniqueEmail, uniqueTitle, docFromText } from "./naming";

// stdin/stdout are pipes; stderr is inherited, hence the `null` slot.
type DbWorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };

let child: DbWorkerProcess | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function ensureChild(): DbWorkerProcess {
  if (child) return child;

  // `node --import tsx` rather than `npx tsx`: no shell, no .cmd shim, and no
  // dependence on npm's bin resolution — all three of which are where this
  // would otherwise go wrong on Windows.
  const workerPath = path.resolve(__dirname, "db-worker.ts");
  const spawned = spawn(process.execPath, ["--import", "tsx", workerPath], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["pipe", "pipe", "inherit"],
  });

  readline.createInterface({ input: spawned.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    const { id, ok, value, error } = JSON.parse(line);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(value);
    else entry.reject(new Error(error));
  });

  spawned.on("exit", (code) => {
    child = null;
    for (const entry of pending.values()) {
      entry.reject(new Error(`e2e db worker exited (code ${code}) with a request in flight.`));
    }
    pending.clear();
  });

  child = spawned;
  return spawned;
}

function call<K extends keyof DbHandlers>(
  fn: K,
  ...args: Parameters<DbHandlers[K]>
): Promise<Awaited<ReturnType<DbHandlers[K]>>> {
  const proc = ensureChild();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    proc.stdin.write(`${JSON.stringify({ id, fn, args })}\n`);
  });
}

/** Stops the worker. Safe to call when none was ever started. */
export function disconnect(): void {
  child?.stdin.end();
  child?.kill();
  child = null;
}

// Playwright's own teardown doesn't know about this child, so make sure a
// crashed or interrupted run doesn't leave one behind.
process.on("exit", () => {
  child?.kill();
});

export const createTestUser = (...args: Parameters<DbHandlers["createTestUser"]>): Promise<TestUser> =>
  call("createTestUser", ...args);

export const setTestUserRole = (...args: Parameters<DbHandlers["setTestUserRole"]>): Promise<void> =>
  call("setTestUserRole", ...args);

export const deleteTestUser = (...args: Parameters<DbHandlers["deleteTestUser"]>): Promise<void> =>
  call("deleteTestUser", ...args);

export const createTestPost = (...args: Parameters<DbHandlers["createTestPost"]>): Promise<TestPost> =>
  call("createTestPost", ...args);

export const getPostPath = (...args: Parameters<DbHandlers["getPostPath"]>): Promise<string | null> =>
  call("getPostPath", ...args);
export const unpublishTestPost = (...args: Parameters<DbHandlers["unpublishTestPost"]>): Promise<void> =>
  call("unpublishTestPost", ...args);
export const deleteTestPost = (...args: Parameters<DbHandlers["deleteTestPost"]>): Promise<void> =>
  call("deleteTestPost", ...args);
// A hard delete made to land between two statements of a page's read
// (db-worker.ts; docs/DATABASE.md, "A relation is loaded in a statement of its own").
export const lockCommentThreads = (...args: Parameters<DbHandlers["lockCommentThreads"]>): ReturnType<DbHandlers["lockCommentThreads"]> =>
  call("lockCommentThreads", ...args);
export const deletePostUnderThreadLock = (
  ...args: Parameters<DbHandlers["deletePostUnderThreadLock"]>
): ReturnType<DbHandlers["deletePostUnderThreadLock"]> => call("deletePostUnderThreadLock", ...args);

export const createTestDoc = (...args: Parameters<DbHandlers["createTestDoc"]>): Promise<TestDoc> =>
  call("createTestDoc", ...args);

export const renameTestFileSlug = (...args: Parameters<DbHandlers["renameTestFileSlug"]>): Promise<string> =>
  call("renameTestFileSlug", ...args);
export const addTestDocAuthor = (...args: Parameters<DbHandlers["addTestDocAuthor"]>): Promise<void> =>
  call("addTestDocAuthor", ...args);

export const renameTestDocSlug = (...args: Parameters<DbHandlers["renameTestDocSlug"]>): Promise<string> =>
  call("renameTestDocSlug", ...args);

export const takeBackOwnOldSlug = (
  ...args: Parameters<DbHandlers["takeBackOwnOldSlug"]>
): Promise<{ start: string; away: string; final: string; history: string[] }> => call("takeBackOwnOldSlug", ...args);

export const addTestPostAuthor = (...args: Parameters<DbHandlers["addTestPostAuthor"]>): Promise<void> =>
  call("addTestPostAuthor", ...args);

export const deleteTestDoc = (...args: Parameters<DbHandlers["deleteTestDoc"]>): Promise<void> =>
  call("deleteTestDoc", ...args);

export const createTestFile = (...args: Parameters<DbHandlers["createTestFile"]>): Promise<TestFile> =>
  call("createTestFile", ...args);

export const deleteTestFile = (...args: Parameters<DbHandlers["deleteTestFile"]>): Promise<void> =>
  call("deleteTestFile", ...args);

export const addTestFileVersion = (...args: Parameters<DbHandlers["addTestFileVersion"]>): Promise<TestFileVersion> =>
  call("addTestFileVersion", ...args);

export const getFileAnchorRows = (...args: Parameters<DbHandlers["getFileAnchorRows"]>): ReturnType<DbHandlers["getFileAnchorRows"]> =>
  call("getFileAnchorRows", ...args);
export const getFileAnchorMoves = (...args: Parameters<DbHandlers["getFileAnchorMoves"]>): ReturnType<DbHandlers["getFileAnchorMoves"]> =>
  call("getFileAnchorMoves", ...args);
export const undoCarryInSql = (...args: Parameters<DbHandlers["undoCarryInSql"]>): ReturnType<DbHandlers["undoCarryInSql"]> =>
  call("undoCarryInSql", ...args);
export const makeVersionFault = (...args: Parameters<DbHandlers["makeVersionFault"]>): ReturnType<DbHandlers["makeVersionFault"]> =>
  call("makeVersionFault", ...args);
export const carryAcrossChanges = (...args: Parameters<DbHandlers["carryAcrossChanges"]>): ReturnType<DbHandlers["carryAcrossChanges"]> =>
  call("carryAcrossChanges", ...args);
export const previewCarryAs = (...args: Parameters<DbHandlers["previewCarryAs"]>): ReturnType<DbHandlers["previewCarryAs"]> => call("previewCarryAs", ...args);
export const noteActAs = (...args: Parameters<DbHandlers["noteActAs"]>): ReturnType<DbHandlers["noteActAs"]> => call("noteActAs", ...args);
export const getFileAnchorVersions = (
  ...args: Parameters<DbHandlers["getFileAnchorVersions"]>
): ReturnType<DbHandlers["getFileAnchorVersions"]> => call("getFileAnchorVersions", ...args);

// docs/PDF.md §13 — a file's versions as their rows and the disk hold them,
// the two acts on a candidate through the operation both front doors share,
// and the three ways a spec makes a race happen in order (db-worker.ts).
export const getFileVersionFacts = (...args: Parameters<DbHandlers["getFileVersionFacts"]>): ReturnType<DbHandlers["getFileVersionFacts"]> =>
  call("getFileVersionFacts", ...args);
export const promoteTestVersion = (...args: Parameters<DbHandlers["promoteTestVersion"]>): ReturnType<DbHandlers["promoteTestVersion"]> =>
  call("promoteTestVersion", ...args);
export const abandonTestVersion = (...args: Parameters<DbHandlers["abandonTestVersion"]>): ReturnType<DbHandlers["abandonTestVersion"]> =>
  call("abandonTestVersion", ...args);
export const uploadAcrossAbandon = (...args: Parameters<DbHandlers["uploadAcrossAbandon"]>): ReturnType<DbHandlers["uploadAcrossAbandon"]> =>
  call("uploadAcrossAbandon", ...args);
export const raceVersionActs = (...args: Parameters<DbHandlers["raceVersionActs"]>): ReturnType<DbHandlers["raceVersionActs"]> =>
  call("raceVersionActs", ...args);
export const holdFileHashLock = (...args: Parameters<DbHandlers["holdFileHashLock"]>): ReturnType<DbHandlers["holdFileHashLock"]> =>
  call("holdFileHashLock", ...args);
export const promoteTestVersionSlowly = (
  ...args: Parameters<DbHandlers["promoteTestVersionSlowly"]>
): ReturnType<DbHandlers["promoteTestVersionSlowly"]> => call("promoteTestVersionSlowly", ...args);

// PLAN.md §20 — tag fixtures. See db-worker.ts's createTestTag for why
// containment here is by E2E_ title prefix rather than by an author email.
export const createTestTag = (...args: Parameters<DbHandlers["createTestTag"]>): Promise<TestTag> =>
  call("createTestTag", ...args);

export const tagWithTestTag = (
  ...args: Parameters<DbHandlers["tagWithTestTag"]>
): Promise<{ assignmentId: string }> => call("tagWithTestTag", ...args);

export const getTagFacts = (...args: Parameters<DbHandlers["getTagFacts"]>): Promise<TagFacts | null> =>
  call("getTagFacts", ...args);

export const getTagAnchorPartColumns = (
  ...args: Parameters<DbHandlers["getTagAnchorPartColumns"]>
): Promise<Awaited<ReturnType<DbHandlers["getTagAnchorPartColumns"]>>> =>
  call("getTagAnchorPartColumns", ...args);

export const deleteTestTag = (...args: Parameters<DbHandlers["deleteTestTag"]>): Promise<void> =>
  call("deleteTestTag", ...args);

export const getFileCreatorEmail = (...args: Parameters<DbHandlers["getFileCreatorEmail"]>): Promise<string | null> =>
  call("getFileCreatorEmail", ...args);
export const getFileAnnotationFacts = (
  ...args: Parameters<DbHandlers["getFileAnnotationFacts"]>
): Promise<FileAnnotationFacts[]> => call("getFileAnnotationFacts", ...args);

export const clearColumnOrder = (...args: Parameters<DbHandlers["clearColumnOrder"]>): Promise<void> =>
  call("clearColumnOrder", ...args);

export const createTestAnchoredLink = (
  ...args: Parameters<DbHandlers["createTestAnchoredLink"]>
): Promise<TestAnchoredLink> => call("createTestAnchoredLink", ...args);

export const deleteTestAnchoredLink = (...args: Parameters<DbHandlers["deleteTestAnchoredLink"]>): Promise<void> =>
  call("deleteTestAnchoredLink", ...args);

export const getInvites = (...args: Parameters<DbHandlers["getInvites"]>): Promise<TestInvite[]> =>
  call("getInvites", ...args);

export const createTestInvite = (
  ...args: Parameters<DbHandlers["createTestInvite"]>
): Promise<{ url: string }> => call("createTestInvite", ...args);

export const getSiteDefaultColumnOrder = (
  ...args: Parameters<DbHandlers["getSiteDefaultColumnOrder"]>
): Promise<Awaited<ReturnType<DbHandlers["getSiteDefaultColumnOrder"]>>> => call("getSiteDefaultColumnOrder", ...args);

export const setSiteDefaultColumnOrder = (
  ...args: Parameters<DbHandlers["setSiteDefaultColumnOrder"]>
): Promise<void> => call("setSiteDefaultColumnOrder", ...args);

export const getDocState = (...args: Parameters<DbHandlers["getDocState"]>): Promise<DocState | null> =>
  call("getDocState", ...args);

export const getDocAuthorEmails = (...args: Parameters<DbHandlers["getDocAuthorEmails"]>): Promise<string[]> =>
  call("getDocAuthorEmails", ...args);

export const getContributorFields = (
  ...args: Parameters<DbHandlers["getContributorFields"]>
): Promise<ContributorFields | null> => call("getContributorFields", ...args);

export const getUserIdentityFields = (
  ...args: Parameters<DbHandlers["getUserIdentityFields"]>
): Promise<UserIdentityFields | null> => call("getUserIdentityFields", ...args);

export const getAvatarFacts = (...args: Parameters<DbHandlers["getAvatarFacts"]>): Promise<AvatarFacts | null> =>
  call("getAvatarFacts", ...args);

export const createTestDocLink = (...args: Parameters<DbHandlers["createTestDocLink"]>): Promise<TestDocLink> =>
  call("createTestDocLink", ...args);

export const deleteTestDocLinkGroup = (...args: Parameters<DbHandlers["deleteTestDocLinkGroup"]>): Promise<void> =>
  call("deleteTestDocLinkGroup", ...args);

export const countDocLinks = (...args: Parameters<DbHandlers["countDocLinks"]>): Promise<number> =>
  call("countDocLinks", ...args);

export const getDocLinkGroupIds = (...args: Parameters<DbHandlers["getDocLinkGroupIds"]>): Promise<string[]> =>
  call("getDocLinkGroupIds", ...args);

export const getDocLinkFields = (...args: Parameters<DbHandlers["getDocLinkFields"]>): Promise<DocLinkFields | null> =>
  call("getDocLinkFields", ...args);

export const countDocYdocUpdates = (...args: Parameters<DbHandlers["countDocYdocUpdates"]>): Promise<number> =>
  call("countDocYdocUpdates", ...args);

export const getDocYdocUpdateIds = (...args: Parameters<DbHandlers["getDocYdocUpdateIds"]>): Promise<string[]> =>
  call("getDocYdocUpdateIds", ...args);

export const getAnnotationStates = (...args: Parameters<DbHandlers["getAnnotationStates"]>): Promise<AnnotationState[]> =>
  call("getAnnotationStates", ...args);

export const getDocChipIids = (...args: Parameters<DbHandlers["getDocChipIids"]>): Promise<string[]> => call("getDocChipIids", ...args);
export const deleteTestReferences = (...args: Parameters<DbHandlers["deleteTestReferences"]>): Promise<number> =>
  call("deleteTestReferences", ...args);
export const getTestReference = (...args: Parameters<DbHandlers["getTestReference"]>) => call("getTestReference", ...args);
export const setTestReferenceDeleted = (...args: Parameters<DbHandlers["setTestReferenceDeleted"]>): Promise<void> => call("setTestReferenceDeleted", ...args);
export const getTestReferenceTitle = (...args: Parameters<DbHandlers["getTestReferenceTitle"]>): Promise<string | null> => call("getTestReferenceTitle", ...args);
export const countTestReferences = (...args: Parameters<DbHandlers["countTestReferences"]>): Promise<number> => call("countTestReferences", ...args);
export const deleteTestImportReceipts = (...args: Parameters<DbHandlers["deleteTestImportReceipts"]>): Promise<void> => call("deleteTestImportReceipts", ...args);
export const ageTestImportReceipts = (...args: Parameters<DbHandlers["ageTestImportReceipts"]>): Promise<void> => call("ageTestImportReceipts", ...args);
export const setTestReferenceFile = (...args: Parameters<DbHandlers["setTestReferenceFile"]>): Promise<void> =>
  call("setTestReferenceFile", ...args);
export const fillTestFileMetadata = (...args: Parameters<DbHandlers["fillTestFileMetadata"]>): Promise<string[] | null> =>
  call("fillTestFileMetadata", ...args);
export const addTestReferenceAlias = (...args: Parameters<DbHandlers["addTestReferenceAlias"]>): Promise<void> => call("addTestReferenceAlias", ...args);
export const getCitationSources = (...args: Parameters<DbHandlers["getCitationSources"]>): Promise<string[]> =>
  call("getCitationSources", ...args);
export const getReferenceId = (...args: Parameters<DbHandlers["getReferenceId"]>) => call("getReferenceId", ...args);
export const annotationSearchHolds = (...args: Parameters<DbHandlers["annotationSearchHolds"]>): Promise<boolean> =>
  call("annotationSearchHolds", ...args);
export const setAnchorChipLabels = (...args: Parameters<DbHandlers["setAnchorChipLabels"]>): Promise<void> =>
  call("setAnchorChipLabels", ...args);
export const markPresentAtStamp = (...args: Parameters<DbHandlers["markPresentAtStamp"]>): Promise<boolean> =>
  call("markPresentAtStamp", ...args);

export const applyTestAnnotationMark = (
  ...args: Parameters<DbHandlers["applyTestAnnotationMark"]>
): Promise<{ applied: boolean; markInDoc: boolean }> => call("applyTestAnnotationMark", ...args);

// PLAN.md §22e — an annotation body's settled-state history, and the two
// knobs the grace window and the abandoned-session UI are tested with.
export const getAnnotationEditFacts = (
  ...args: Parameters<DbHandlers["getAnnotationEditFacts"]>
): Promise<AnnotationEditFacts | null> => call("getAnnotationEditFacts", ...args);

export const backdateAnnotationPosting = (
  ...args: Parameters<DbHandlers["backdateAnnotationPosting"]>
): Promise<void> => call("backdateAnnotationPosting", ...args);

export const setAnnotationEditingSince = (
  ...args: Parameters<DbHandlers["setAnnotationEditingSince"]>
): Promise<void> => call("setAnnotationEditingSince", ...args);

export const getReplyAnchorFacts = (
  ...args: Parameters<DbHandlers["getReplyAnchorFacts"]>
): Promise<ReplyAnchorFacts | null> => call("getReplyAnchorFacts", ...args);

export const getTestHighlights = (...args: Parameters<DbHandlers["getTestHighlights"]>): Promise<HighlightFacts[]> =>
  call("getTestHighlights", ...args);

export const createTestAnnotation = (
  ...args: Parameters<DbHandlers["createTestAnnotation"]>
): Promise<{ id: string }> => call("createTestAnnotation", ...args);

export const createComment = (...args: Parameters<DbHandlers["createComment"]>) => call("createComment", ...args);
export const deleteTestEmailCollisions = (...args: Parameters<DbHandlers["deleteTestEmailCollisions"]>) =>
  call("deleteTestEmailCollisions", ...args);
export const logTestEmailCollision = (...args: Parameters<DbHandlers["logTestEmailCollision"]>) =>
  call("logTestEmailCollision", ...args);
export const getTestEmailCollisions = (...args: Parameters<DbHandlers["getTestEmailCollisions"]>) =>
  call("getTestEmailCollisions", ...args);
export const getTestCommenters = (...args: Parameters<DbHandlers["getTestCommenters"]>) => call("getTestCommenters", ...args);

export const softDeleteComment = (...args: Parameters<DbHandlers["softDeleteComment"]>): Promise<void> =>
  call("softDeleteComment", ...args);

export const createQuoteThread = (...args: Parameters<DbHandlers["createQuoteThread"]>) =>
  call("createQuoteThread", ...args);

export const getThread = (...args: Parameters<DbHandlers["getThread"]>): Promise<ThreadState | null> =>
  call("getThread", ...args);

export const getPublicationEvents = (
  ...args: Parameters<DbHandlers["getPublicationEvents"]>
): Promise<PublicationEventSummary[]> => call("getPublicationEvents", ...args);

export const getPostContentText = (...args: Parameters<DbHandlers["getPostContentText"]>): Promise<string | null> =>
  call("getPostContentText", ...args);
export const getDocSearchText = (...args: Parameters<DbHandlers["getDocSearchText"]>): Promise<string | null> =>
  call("getDocSearchText", ...args);
export const getMentionSources = (...args: Parameters<DbHandlers["getMentionSources"]>): Promise<string[]> =>
  call("getMentionSources", ...args);
export const getCommentBody = (...args: Parameters<DbHandlers["getCommentBody"]>): Promise<JSONContent | null> =>
  call("getCommentBody", ...args);
export const setTestCommentStatus = (...args: Parameters<DbHandlers["setTestCommentStatus"]>): Promise<void> =>
  call("setTestCommentStatus", ...args);

export const countDocYdocSnapshots = (...args: Parameters<DbHandlers["countDocYdocSnapshots"]>): Promise<number> =>
  call("countDocYdocSnapshots", ...args);

// PLAN.md §22c — the revision history behind one comment, and the knob that
// puts an edit outside the grace window (see backdateComment's own comment for
// why this is not page.clock).
export const getCommentFacts = (...args: Parameters<DbHandlers["getCommentFacts"]>): Promise<CommentFacts | null> =>
  call("getCommentFacts", ...args);
export const createCommentWithQuotes = (
  ...args: Parameters<DbHandlers["createCommentWithQuotes"]>
): Promise<{ id: string }> => call("createCommentWithQuotes", ...args);
export const getCommentQuoteFacts = (...args: Parameters<DbHandlers["getCommentQuoteFacts"]>): Promise<CommentQuoteFacts[]> =>
  call("getCommentQuoteFacts", ...args);

export const backdateComment = (...args: Parameters<DbHandlers["backdateComment"]>): Promise<void> =>
  call("backdateComment", ...args);

export const editCommentAt = (...args: Parameters<DbHandlers["editCommentAt"]>): Promise<void> =>
  call("editCommentAt", ...args);

export const getCommentStatus = (...args: Parameters<DbHandlers["getCommentStatus"]>) =>
  call("getCommentStatus", ...args);

export const createTestYdoc = (...args: Parameters<DbHandlers["createTestYdoc"]>): Promise<TestYdoc> =>
  call("createTestYdoc", ...args);

export const deleteTestYdoc = (...args: Parameters<DbHandlers["deleteTestYdoc"]>): Promise<void> =>
  call("deleteTestYdoc", ...args);

export const countYdocUpdates = (...args: Parameters<DbHandlers["countYdocUpdates"]>): Promise<number> =>
  call("countYdocUpdates", ...args);

export const getMaxYdocUpdateId = (...args: Parameters<DbHandlers["getMaxYdocUpdateId"]>): Promise<string | null> =>
  call("getMaxYdocUpdateId", ...args);

export const getYdocSnapshots = (...args: Parameters<DbHandlers["getYdocSnapshots"]>): Promise<TestYdocSnapshot[]> =>
  call("getYdocSnapshots", ...args);

export const getYdocClients = (...args: Parameters<DbHandlers["getYdocClients"]>): Promise<Record<string, string>> =>
  call("getYdocClients", ...args);

export const replayYdocText = (...args: Parameters<DbHandlers["replayYdocText"]>): Promise<string> =>
  call("replayYdocText", ...args);

export const getUserIdByEmail = (...args: Parameters<DbHandlers["getUserIdByEmail"]>): Promise<string | null> =>
  call("getUserIdByEmail", ...args);

export const countAllYdocs = (...args: Parameters<DbHandlers["countAllYdocs"]>): Promise<number> =>
  call("countAllYdocs", ...args);

export const sweepTestData = (...args: Parameters<DbHandlers["sweepTestData"]>) => call("sweepTestData", ...args);

// docs/MCP.md — tokens and accounts for the MCP server's specs.
export const createTestApiToken = (...args: Parameters<DbHandlers["createTestApiToken"]>) =>
  call("createTestApiToken", ...args);
export const expireTestApiToken = (...args: Parameters<DbHandlers["expireTestApiToken"]>) =>
  call("expireTestApiToken", ...args);
export const backdateRefreshRotation = (...args: Parameters<DbHandlers["backdateRefreshRotation"]>) =>
  call("backdateRefreshRotation", ...args);
export const lapseTestConnection = (...args: Parameters<DbHandlers["lapseTestConnection"]>) => call("lapseTestConnection", ...args);
export const createTestOauthClient = (...args: Parameters<DbHandlers["createTestOauthClient"]>) => call("createTestOauthClient", ...args);
export const revokeTestOauthClient = (...args: Parameters<DbHandlers["revokeTestOauthClient"]>) => call("revokeTestOauthClient", ...args);
export const deleteTestOauthClient = (...args: Parameters<DbHandlers["deleteTestOauthClient"]>) => call("deleteTestOauthClient", ...args);
export const createTestBot = (...args: Parameters<DbHandlers["createTestBot"]>) => call("createTestBot", ...args);
export const moveTestBot = (...args: Parameters<DbHandlers["moveTestBot"]>) => call("moveTestBot", ...args);
export const repointTestBot = (...args: Parameters<DbHandlers["repointTestBot"]>) => call("repointTestBot", ...args);
export const setTestUserRoleAsAdmin = (...args: Parameters<DbHandlers["setTestUserRoleAsAdmin"]>) =>
  call("setTestUserRoleAsAdmin", ...args);
export const requireTestInvitable = (...args: Parameters<DbHandlers["requireTestInvitable"]>) => call("requireTestInvitable", ...args);
export const setTestBotAgent = (...args: Parameters<DbHandlers["setTestBotAgent"]>) => call("setTestBotAgent", ...args);
export const setTestMcpAllowed = (...args: Parameters<DbHandlers["setTestMcpAllowed"]>) => call("setTestMcpAllowed", ...args);
export const orphanTestBot = (...args: Parameters<DbHandlers["orphanTestBot"]>) => call("orphanTestBot", ...args);
export const setTestPasswordHashInSql = (...args: Parameters<DbHandlers["setTestPasswordHashInSql"]>) =>
  call("setTestPasswordHashInSql", ...args);
export const getTestAccountFacts = (...args: Parameters<DbHandlers["getTestAccountFacts"]>) => call("getTestAccountFacts", ...args);
export const getTestBotsOf = (...args: Parameters<DbHandlers["getTestBotsOf"]>) => call("getTestBotsOf", ...args);
export const getTestBotFacts = (...args: Parameters<DbHandlers["getTestBotFacts"]>) => call("getTestBotFacts", ...args);
export const softDeleteTestUser = (...args: Parameters<DbHandlers["softDeleteTestUser"]>) =>
  call("softDeleteTestUser", ...args);
export const restoreTestUser = (...args: Parameters<DbHandlers["restoreTestUser"]>) => call("restoreTestUser", ...args);
export const appendTestDocParagraph = (...args: Parameters<DbHandlers["appendTestDocParagraph"]>) =>
  call("appendTestDocParagraph", ...args);
export const setTestDocBody = (...args: Parameters<DbHandlers["setTestDocBody"]>) => call("setTestDocBody", ...args);
export const renameTestTagSlug = (...args: Parameters<DbHandlers["renameTestTagSlug"]>) =>
  call("renameTestTagSlug", ...args);
export const getDocMarkFacts = (...args: Parameters<DbHandlers["getDocMarkFacts"]>) => call("getDocMarkFacts", ...args);
export const setTestDocRecord = (...args: Parameters<DbHandlers["setTestDocRecord"]>) => call("setTestDocRecord", ...args);
export const softDeleteTestDoc = (...args: Parameters<DbHandlers["softDeleteTestDoc"]>) => call("softDeleteTestDoc", ...args);
export const forkDocAs = (...args: Parameters<DbHandlers["forkDocAs"]>) => call("forkDocAs", ...args);
export const createWikiPageAs = (...args: Parameters<DbHandlers["createWikiPageAs"]>) => call("createWikiPageAs", ...args);
export const moveDocAs = (...args: Parameters<DbHandlers["moveDocAs"]>) => call("moveDocAs", ...args);
export const moveWikiPageAs = (...args: Parameters<DbHandlers["moveWikiPageAs"]>) => call("moveWikiPageAs", ...args);
export const softDeleteTestPost = (...args: Parameters<DbHandlers["softDeleteTestPost"]>) => call("softDeleteTestPost", ...args);
export const findTestWikiPageId = (...args: Parameters<DbHandlers["findTestWikiPageId"]>) => call("findTestWikiPageId", ...args);
export const renameWikiPageAs = (...args: Parameters<DbHandlers["renameWikiPageAs"]>) => call("renameWikiPageAs", ...args);
export const getTestWikiAddressHistory = (...args: Parameters<DbHandlers["getTestWikiAddressHistory"]>) =>
  call("getTestWikiAddressHistory", ...args);
export const ageTestWikiAddressHistory = (...args: Parameters<DbHandlers["ageTestWikiAddressHistory"]>) =>
  call("ageTestWikiAddressHistory", ...args);
export const renameTestUserSlug = (...args: Parameters<DbHandlers["renameTestUserSlug"]>) => call("renameTestUserSlug", ...args);
export const getTestUserSlug = (...args: Parameters<DbHandlers["getTestUserSlug"]>) => call("getTestUserSlug", ...args);
export const addTestDocSlugHistory = (...args: Parameters<DbHandlers["addTestDocSlugHistory"]>) => call("addTestDocSlugHistory", ...args);
export const createTestWikiPage = (...args: Parameters<DbHandlers["createTestWikiPage"]>) => call("createTestWikiPage", ...args);
export const writeTestWikiColumns = (...args: Parameters<DbHandlers["writeTestWikiColumns"]>) => call("writeTestWikiColumns", ...args);
export const writeTestFileVisibility = (...args: Parameters<DbHandlers["writeTestFileVisibility"]>) =>
  call("writeTestFileVisibility", ...args);
export const getTestWikiFacts = (...args: Parameters<DbHandlers["getTestWikiFacts"]>) => call("getTestWikiFacts", ...args);
export const foldTestWikiName = (...args: Parameters<DbHandlers["foldTestWikiName"]>) => call("foldTestWikiName", ...args);
export const frontPagePreambleText = (...args: Parameters<DbHandlers["frontPagePreambleText"]>) => call("frontPagePreambleText", ...args);
export const countPostsForDoc = (...args: Parameters<DbHandlers["countPostsForDoc"]>) => call("countPostsForDoc", ...args);
export const changeTestDocSetting = (...args: Parameters<DbHandlers["changeTestDocSetting"]>) => call("changeTestDocSetting", ...args);
export const getTestForkFacts = (...args: Parameters<DbHandlers["getTestForkFacts"]>) => call("getTestForkFacts", ...args);
export const deleteTestDocYdoc = (...args: Parameters<DbHandlers["deleteTestDocYdoc"]>) => call("deleteTestDocYdoc", ...args);
export const getFileAnnotationQuads = (...args: Parameters<DbHandlers["getFileAnnotationQuads"]>) =>
  call("getFileAnnotationQuads", ...args);
export const getUploadFacts = (...args: Parameters<DbHandlers["getUploadFacts"]>) => call("getUploadFacts", ...args);
export const setTestFileOwners = (...args: Parameters<DbHandlers["setTestFileOwners"]>) => call("setTestFileOwners", ...args);
export const getFileSlugFacts = (...args: Parameters<DbHandlers["getFileSlugFacts"]>) => call("getFileSlugFacts", ...args);
export const setTestDocForkedFrom = (...args: Parameters<DbHandlers["setTestDocForkedFrom"]>) => call("setTestDocForkedFrom", ...args);

// Join cards (docs/EMAIL.md §10).
export const mintTestJoinBatch = (...args: Parameters<DbHandlers["mintTestJoinBatch"]>) => call("mintTestJoinBatch", ...args);
export const deleteTestJoinBatch = (...args: Parameters<DbHandlers["deleteTestJoinBatch"]>) => call("deleteTestJoinBatch", ...args);
export const getTestJoinCode = (...args: Parameters<DbHandlers["getTestJoinCode"]>) => call("getTestJoinCode", ...args);
export const setTestJoinClaimToken = (...args: Parameters<DbHandlers["setTestJoinClaimToken"]>) =>
  call("setTestJoinClaimToken", ...args);
export const ageTestJoinSend = (...args: Parameters<DbHandlers["ageTestJoinSend"]>) => call("ageTestJoinSend", ...args);
export const setTestJoinState = (...args: Parameters<DbHandlers["setTestJoinState"]>) => call("setTestJoinState", ...args);
export const getTestJoinAccount = (...args: Parameters<DbHandlers["getTestJoinAccount"]>) => call("getTestJoinAccount", ...args);
export const ensureTestWelcomePage = (...args: Parameters<DbHandlers["ensureTestWelcomePage"]>) =>
  call("ensureTestWelcomePage", ...args);
export const welcomeTextFor = (...args: Parameters<DbHandlers["welcomeTextFor"]>) => call("welcomeTextFor", ...args);
export const hasTestResetToken = (...args: Parameters<DbHandlers["hasTestResetToken"]>) => call("hasTestResetToken", ...args);
