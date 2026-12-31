# Annotations — remarks on docs and PDFs, each with a body of its own

**Status: built.** The mark and the first doc-side annotations date from 2026-07-28
(PLAN.md §12i); the body became its own ydoc the next day (§13); the reading-view column
anchor, anchored replies and the version stamp followed in August (§13o, §13p, §13q); the
margin rails (§18), the doc editor's composing surface (§18f) and the PDF viewer (§19) in
August; editing a posted body on 2026-09-16 (§22e). This file is the as-built account, per
the house convention: the plans keep their reasoning about alternatives in PLAN.md, and
this file says what the code does and why, so that a reader can work on annotations
without reading §13's 815 lines first. "Deviations from the plan" below is where the two
disagree. The theory of *anchoring* — every strategy, the rejected ones, how to choose — is
docs/COLLAB.md and is not repeated here; the PDF viewer's own mechanics are docs/PDF.md.
The comment side, which shares two modules with this one, is docs/COMMENTS.md.

## What an annotation is

An `annotation` is a remark by a signed-in user on a **container** — a doc or an uploaded
file, exactly one (`docId` or `fileId`, a hand-written CHECK). A root annotation *is* the
thread: replies hang off it through `parentAnnotationId`, and there is no thread row because
nothing is left for one to own. Every annotator is a known account, since reading a doc
already requires `canViewDocs`; nothing in the commenter, spam or moderation machinery is
involved, and **an annotation is never moderated**. `userId` is `ON DELETE RESTRICT`: users
are only ever soft-deleted, so it is inert in production, and the test cleanup removes a user's
annotations before the user.

The row carries:

- **A body that is its own Yjs document**, `ydoc:annotation:<id>`, with `proseJson`,
  `bodyText` and `proseJsonUpdateId` as a cache of it ("The body is a ydoc").
- **`status`** — `DRAFT` (the author's alone, no inline mark, no presence), `LIVE` (posted),
  or `RAISED` (posted and marked for the container's authors, `raisedAt` stamped, and no mail
  sent: "Raising sends no mail"). One direction of travel; nothing about visibility differs
  between the last two.
- **An anchor**, in one of three forms picked by the surface that wrote it ("Anchoring"):
  an `annotation` mark inside the doc's ydoc and no columns; `anchorFrom`/`anchorTo`/
  `quotedText` into a document that keeps moving; or `pdfTarget`, a renderer-neutral blob
  into immutable bytes. A reply anchors into its *parent's body* with the column form.
- **`ydocUpdateId`**, the version stamp the column anchor is measured against and the
  scrub bar's "at this revision" target ("The version stamp").
- **`postedAt`**, the DRAFT → LIVE moment; **`editingSince`** and `editedAt` for a posted body
  under or after an edit. Its **versions** are `ydoc_snapshot` rows on its own ydoc, not a
  table ("Editing after posting"); `resolvedAt`, declared and never written.
- Soft-delete columns. Deleting is the writer's, or an ADMIN's for a posted annotation, and
  also removes the mark (`setAnnotationDeleted`, `src/lib/annotation-manage.ts`); a
  reading view's annotation has none, so its highlight is dropped with its card instead.

## Surfaces

- **`/doc/[slug]`**, the reading view: selecting text opens a two-stage popover — a small
  "Annotate / Move to bottom / Cancel" prompt over the selection, then the live composer,
  a box no taller than what is in view, keyboard included, whose editor scrolls inside
  itself so a long body can't push the buttons off a box that doesn't scroll with the page
  — and `AnnotationSection` below the article holds the bottom composer, the reader's own
  drafts (`OwnDraftsList`), a sort control, a presence line, and every card that has no
  live anchor. Above 1180px the anchored cards are portalled into the margin rail beside
  their passages (docs/MARGIN_NOTES.md). Highlights are painted in each author's colour.
- **`/doc/[slug]/edit`**: `EditorAnnotationRail` shows the presently-anchored cards beside
  the editor, interactive (Reply, Edit, Delete), and nothing else — no general bucket, no
  list below. In phone-landscape focus mode the same rail is a queue in document order with
  an on-screen marker instead of alignment. Composing from here is a gutter marker beside
  the selection that opens the composer on click ("Composing from the doc editor").
- **`/pdf/[slug]`**: a side panel with an Annotations tab that is the rail — "Rail" shows
  cards level with passages on screen, "All" lists everything in page order — and
  highlights drawn on an `.annoLayer` per page. The composer speaks the file's vocabulary
  (PRIVATE / SHARED, a Save button) and offers no "notify" option, and the reader's own
  drafts are listed under it (`OwnDraftsList`, fed by `loadPdfAnnotationEntries` alongside
  the entries); the panel has no sort control, since above the breakpoint it *is* the rail.
  The panel opens on its Contents tab for a PDF with an outline, so the rail is not on
  screen on arrival there (docs/PDF.md §10a).
- **`/annotations`**, the admin browse table: Doc / File, Author, Body, Quote, Status,
  Created, Edited, Deleted, Raised at; gated `canManageDocs`, scoped to the containers the
  viewer may *read*, and excluding `DRAFT` outright. Doc / File links to the row's own card,
  through its permalink fragment, which opens it if this browser has it collapsed.
  `?earlier=mine` narrows it to the viewer's own notes on a PDF's earlier versions, and
  those of the bots that work for them: the worklist of notes to move forward or mark as
  staying ([PDF.md](PDF.md) §13, "Moving a note forward").
- **A note on a PDF is on one version of its file**, and its card says so where it was
  moved there (`PdfNoteStanding`): "Moved from version 1", with who moved it where that is
  not its author. Its author's own card on an earlier version marks it as staying. PDF.md
  §13 holds all of it.

## The body is a ydoc

**One ydoc per annotation, never one per doc**, because Yjs has no per-fragment ACL and
Hocuspocus's per-connection `readOnly` flag is the only enforcement point there is: "who
may edit this annotation's live text" has to be answerable per annotation. The name is
`ydocIdForAnnotation` / `annotationIdFromYdocId` in `src/lib/ydoc-names.ts`, with no foreign
key in either direction, and two guards keep the namespace from corrupting a doc's cache —
`docIdFromYdocId` returns null for an annotation's name, and `doc-cache.ts` and
`annotation-cache.ts` each branch on their own prefix.

**Readers render from a cache.** `server/annotation-cache.ts` is the store-debounce twin of
`doc-cache.ts`: it writes `proseJson`, `bodyText` and `proseJsonUpdateId` (which update of
the annotation's own log the cache is the content of) a couple of seconds after the last
keystroke; a settle (post, Done) writes the same three columns from the decoded document it
snapshots, through one shared decoder (`src/lib/annotation-body.ts`). Every list, rail and admin table renders from those columns through
`renderToReactElement` on the server (`annotation-entries.ts`, `AnnotationVersionBody`),
and a live `HocuspocusProvider` opens only for an annotation actually open in an editor. A
doc with fifty annotations opens no annotation connections until one is clicked into — and
the one it then opens is a further *document* on the page's existing websocket, not a socket
of its own (docs/YDOC.md "One socket per page"); read-only or writable is still this
annotation's token's call, whatever the doc connection beside it was granted.

**But a posted body is also a real editing surface**, `AnnotationBodyReader`: an
`editable: false` editor mounted behind the SSR copy, because a browser selection over a
static tree gives DOM offsets that would have to be converted back into document positions
by hand, and a static tree cannot carry the decorations that highlight a reply's quote inside
its parent. The cost is one editor per rendered annotation, taken deliberately over a lazy
mount whose failure mode — mounting mid selection-gesture, which cancels the gesture — is
worse.

**The schema** is `annotationContentExtensions`, which is `authorHighlightExtensions` and
nothing more: a body cannot carry the `annotation` mark, so a reply cannot anchor onto
another annotation by mark, and decoding a body with the doc schema (or the reverse) is a
real error rather than a cosmetic one. The editor's toolbar is a reduced tool list, hidden by
default behind an `Aa` toggle remembered in `localStorage`.

**The token** is `POST /api/annotation/[id]/token`, which asks two questions.
`canUserAccessAnnotationYdoc` decides whether a connection is allowed at all: a `DRAFT` is its
owner's alone, with no `ADMIN` override; anything else is readable by whoever may read the
container. `canUserEditAnnotationBody` decides `readOnly`: author or `ADMIN`, the same pair
that may delete, so an `EDITOR` who can read the doc gets a read-only connection.
`server/ydoc-hooks.ts` honours the flag, and `e2e/annotation-readonly.spec.ts` proves from
Node that a plain reader's writes are dropped. Until 2026-09-16 the route minted a writable token
for every reader — unexploited only because no UI opened one.

**The route is not the only way to get one.** Minting lives in
`src/lib/annotation-connection.ts` (the token, the lineage, the `documentName` and the
`readOnly` flag, as one bundle), and `createDraftAnnotation` and `beginAnnotationEdit` return
it alongside their own answer. The socket is already shared, so what opening an editor costs
is HTTP — and it used to cost two serial round trips: the action, then the client's fetch of
this bundle. The second asked a question the first had already answered with more certainty,
having just written the row. `useAnnotationProvider` takes the bundle as an optional second
argument and then awaits nothing at all before attaching the document. A composer mounted on a row this client did
*not* just act on still fetches: a moved draft, `OwnDraftsList`, the editor's rail. So does
every reconnect, since a token lives two minutes and a bundle is only ever used for the first
attempt. The mint is best-effort inside the actions — a signing failure costs the round trip
back, never the draft row or the edit session. **`readOnly` is decided inside the helper and
never passed in**: a caller supplies the fact of whose annotation it is, and the helper asks
the policy question, because the answer is signed into a token that the collab process then
trusts.

**Server-authored writes go through the collab process**, never to the stored blob behind
its back: `/admin/annotation-mark`, `-unmark`, `-flush` and `-replace`, plus
`/admin/ydoc-snapshot`, served over plain HTTP on the collab port. The Next side reaches them
through `src/lib/collab-http-origin.ts`, which resolves `COLLAB_INTERNAL_URL` or the loopback
port and **never `NEXT_PUBLIC_COLLAB_URL`** — a `NEXT_PUBLIC_` variable names how the browser
reaches something, and using it server-to-server sent every admin call through nginx to a
Hocuspocus that answered "Welcome to Hocuspocus!" with a 200 (docs/YDOC.md, "The
server→collab HTTP origin"). Every caller logs a non-`ok` response.

**Co-authoring and presence.** `AuthorHighlight` turns on inside a body once its ydoc has seen
two distinct user ids, and the collab server backfills the first author's mark over the
existing text in the same transaction that records the second (`attributeUpdate`). Presence
is one ambient line — "X is writing an annotation…" — wherever `AnnotationSection` sits,
sourced from `DocPresenceProvider` over the doc's own read-only awareness (awareness is not
gated by `readOnly`, verified in Hocuspocus's source), and published only while a composer is
open and not set to Keep private.

## Anchoring — three mechanisms, picked by surface

The rule is **the surface, never the permission**: an author reading `/doc/[slug]` gets the
same anchor kind as a reader, and `postAnnotation` takes an explicit `anchorMode` rather than
inferring one. A row has one form or none, never two. The surface that decides is the one that
*posts*: a `DRAFT` carries the column form whichever surface opened it (Lifecycle, "A draft
carries the anchor it was opened on"), the doc editor's post clears it as it writes the mark,
and a draft reopened on a reading view posts by the columns it has.

| Written from | Anchor | Stored where | Can drift? |
|---|---|---|---|
| The doc editor | an `annotation` mark carrying the root's id, `excludes: ""` so several can overlap, rendered as `data-annotation-id` | the doc's ydoc; no columns | moves with its text; lost with it |
| A reading view (`/doc/[slug]`) | `anchorFrom`/`anchorTo`/`quotedText`, verified and derived server-side against the stamped state | columns, plus `ydocUpdateId` | yes — tracked and re-found at read time |
| The PDF viewer | `pdfTarget`: quads (primary), a quote with prefix/suffix (check), a position (hint), `textVersion` | one JSON column | no — the file's `sha256` is its identity |
| A reply, from anywhere | the column form, into the **parent annotation's body** | columns, plus the parent's stamp | as the reading view's |

**The mark is applied by the collab server**, asked by `postAnnotation` after the row exists
(row first, mark second: a mark that never lands leaves a document-level annotation, which is
a state the system already renders, where the reverse would leave a mark naming no row). The
editor captures the range as Yjs relative positions (`src/lib/yjs-relative-anchor.ts`) and
resolves them at *submit*, so the anchor reflects whatever a collaborator typed while the
composer sat open. Deleting the annotation, or moving it back to `DRAFT`, removes the mark.

**Why the reading views stopped writing marks**: a mark is an edit, and a
reader making one is a reader mutating a document they were denied write access to — through
a privileged path, unattributed in the update log, unbounded in volume, and keeping the mark
endpoint on the hot path for everyone. So a reading view writes three columns and touches the
document never. And the server writes a mark only for someone who may edit the doc:
`applyAnnotationMark` asks `canUserEditDoc` where it mints the writable token, so a hand-made
`"mark"` from a reader posts document-level and writes nothing. `captureAnnotationAnchor`
materializes the stamped state, uses the client's text only to verify and if need be re-find the offsets, and stores *its own* `textBetween` —
so replay to `ydocUpdateId` and `textBetween(anchorFrom, anchorTo)` is `quotedText` by
construction, forever, and nothing a client says is stored verbatim. `resolveAnchorInDoc`
(`src/lib/annotation-anchors.ts`) is that verify-then-re-find step, shared with the mark
endpoint's `handleApplyAnnotationMark` so the two mechanisms cannot disagree about what "this
quote is still here" means; its fallback search is `findQuoteOccurrences`, which reads its
candidates off the document's flattened text, verifies each with `textBetween`, and
matches a quote spanning a block boundary only when told the width in positions to look for,
which `resolveAnchorInDoc` takes from the range it was given.

**Resolution at read time** is `AnnotationHighlight` (`annotation-highlight-extension.ts`),
three tiers per transaction: map the range through the transaction and verify against the
quote; search a window sized by the document's size delta; search the whole document with
`findQuoteOccurrences`, after which a miss is detached. The doc editor leaves it so until the
next anchor push. A doc's reading view and a note's body set `retryDetached`, and there every
later content change looks for it again from its stored columns, as that push would, beginning
with the change that detached it. A quote
spanning a block boundary covers more positions than it has characters, so both searches also
slide a window of the range's own *width* (`to - from`), which finds the passage anywhere for as
long as its own blocks are unchanged; matches are tightened past edge block tokens and deduped
before the exactly-one rule counts them. After a `setContent`, whose mapping is meaningless, the
search starts from the previous range rather than the mapped one; an anchor push starts each
already-tracked anchor from where it is rather than from its stored columns. Before these
(2026-09-22), such an anchor detached on the first push after sync with no edit anywhere, on page
load once earlier blocks had been edited, and on any push after that. An edit *inside* a
multi-block passage still detaches it — the quote no longer matches. `resolveAnnotationRanges` (`src/lib/annotation-marks.ts`) merges the mark scan
and the tracked ranges into one id → range map, and every consumer — both rails,
`AnnotationClick`, the quote header's jump — goes through it without knowing there are two
mechanisms. The doc editor runs the decoration too, so an author rewriting an annotated
passage can see it was annotated. **No reading view writes a repair back**: it is a tap at
least one update behind, and N readers correcting one field would be last-writer-wins on the
one value whose job is precision.

**A passage holding an entity chip** (a mention, [ENTITY_CHIPS.md](ENTITY_CHIPS.md)) needs
more than its text, because every chip reads U+FFFC in a quote and a mark can't sit on one.
`annotation.anchor_chips` holds a record per chip (`src/lib/anchors/chips.ts`): where its
U+FFFC is in the quote, its chip kind, instance id and fields, and its label as of the write.

- **A column anchor** records every chip in its range. `resolveAnchorInDoc` takes the records
  and accepts a candidate only if its chips stand for the same people in the same order, so a
  passage whose mention was swapped for another person's reads as lost though its text is
  unchanged, and a rename moves nothing. Several candidates that pass are told apart by
  instance id. A quote that is chips and nothing else resolves by instance alone: it has no
  words to be re-found by, and another mention of the same person is not what was annotated.
- **A mark anchor** records only its *edge* chips, the ones outside the passage's text: before
  its first character, after its last, or all of them when the passage is a chip alone (which
  has no mark at all). The collab server returns them from the mark endpoint and
  `postAnnotation` stores them; the row still has no offsets and no quote. `AnnotationHighlight`
  takes such a row as an `edge` anchor, finds each chip by instance id on every transaction,
  and paints it; `resolveAnnotationRanges` gives the mark's hull stretched over them. An edge
  chip counts only in the textblock the hull's nearer end is in, so a chip cut and pasted
  elsewhere, which keeps its id, doesn't stretch the passage after it. A chip *between* marked
  runs is inside the hull and needs no record.
- **A stored quote is shown through `quoteWithChipLabels`** (a card's quote line,
  `/annotations`, search hits, MCP), and a marked passage through `markAnchoredQuote`, which
  adds its edge chips' labels. Neither opens a ydoc. The record's label is rewritten when its
  person is renamed, when the doc is stored, and, for a reply, when its parent's body is
  settled (the kit's items 10 and 11). The cards beside a doc pass the labels the page's own
  editor is drawing (`useLiveChipLabels`), so a card's quote never names someone differently
  from the passage next to it.

**Degradation differs on purpose.** A lost mark leaves nothing behind, so the annotation
becomes a document-level remark in the general discussion, derived per render from the marks
present in `proseJson` — no stored status, so nothing can get stuck detached. A marked passage
that was a chip alone goes the same way when its chip is deleted. A detached
column anchor keeps its blockquote, because it was derived against a reconstructible state.

**PDF anchors** resolve quote-first (searching outward from the position hint), then quads,
then orphaned if the text under the quads fails the check; the quads always resolve, so the
viewer is correct without the fuzzy tier. `quotedText` is sliced server-side from
`file_page_text`, extracted once at upload by the same normaliser the browser uses. The only
thing that can invalidate a stored anchor is that normaliser, hence `NORMALISER_VERSION`
(docs/PDF.md §3, §4). A rectangle-only annotation stores an empty quote.

### Replies anchor into their parent

Selecting inside a posted body opens a popover over the passage (`NoteSelectionPopover`,
`use-note-selection.ts`), in the doc popover's box and on its gesture, with **Reply** and, in
a doc's reading view, **Highlight** (docs/HIGHLIGHTS.md, "In a note"). Reply opens a composer
under the card, anchored to the passage; until it is pressed there is no `DRAFT` row, so a
selection made to copy leaves nothing behind. The target is chosen
from `parentAnnotationId`, never taken as an argument, so a reply cannot quote the document
and a root cannot quote another annotation.

A selection with a reply already open — or still being created, which on a slow server is a
few hundred milliseconds after the click — re-points it rather than opening a second draft.
The popover, above the passage so as to clear the composer under the card, then says what the
reply quotes now and offers **Highlight instead**, which gives
the reply back the passage it had when the selection began; where there is no highlighting no
popover opens. An empty selection closes the popover and leaves the reply's passage alone,
since clicking into the sibling composer collapses the body's selection. The pending
decoration follows the selection at once and returns to the reply's passage when the popover
goes. Each write of the reply's anchor to its row (`updateDraftAnchor`) waits about 300ms for
the selection to settle (a timer rather than `pointerup`, so shift+arrows settle the same
way), except the one that gives a passage back, which is stored at once. Direct replies are drawn inside
the parent in each replier's colour, clickable to flash the reply's card.

### The version stamp

`ydocUpdateId` means **the earliest revision at which this annotation is locatable**, and
names the log of whichever document the anchor is measured against:

- A column anchor from a reading view: the version the author was *looking at*. The client
  captures a `Y.snapshot` in the same tick it reads the offsets (`src/lib/ydoc-version-client.ts`;
  a state vector alone cannot distinguish states that differ by a deletion — 9.5% of update
  rows carry no structs), and `src/lib/ydoc-version.ts` converts it to an update id, walking
  back from the rolling checkpoint `Ydoc.lastUpdateId` that the store debounce writes after
  draining the per-document append queue (`drainAppends`), so the checkpoint never names an id
  older than the content it stamps. About 2ms on the common path.
- A mark anchor: the update that *carries the mark*, which is after what the author saw,
  because the collab server applies the mark as its own update. `postAnnotation` re-stamps
  after a successful apply; stamping the earlier state scrubbed to a document where the
  annotation provably was not attached.
- An anchored reply: the mark of the parent's newest snapshot, i.e. its last settled version
  (`parentSettledMark`) — exactly what the replier read, since a reader of a body sees settled
  text and a client has no live connection to a parent body to snapshot from; the parent
  log's tail is the fallback for a body with no snapshot. Not `proseJsonUpdateId`, the cache's
  own checkpoint, which can trail a Done.
- An anchorless annotation: the doc log's tail. A PDF root: null, since a file has no log.

"At this revision" on a card is an `<a>` to `?at=<stamp>#<the card's own anchor>`
(`scrubHref`, docs/DOCS.md "The reading view") whose click is handled in place when it can
be: seeking the slider keeps the live tap, the rail and any open draft where they are,
where following the href is a full page load. `preventDefault` is conditional on the seek
having actually landed, so the two cases it cannot cover fall through to the navigation —
the bar not loaded yet, and an id the loaded replay has no row for. It renders on the
strength of the page *having* a scrub bar (`useHasDocScrub`, i.e. page.tsx's `canEdit`)
rather than of one having loaded, which is what makes it available on arrival instead of
only after the reader has touched the slider; a viewer who may read but not edit gets no
bar and so no control. For an anchored reply it names a position in a different log — an
accepted cost, retired by PLAN.md §20e when anchor rows arrive.
`scripts/integrity/check-annotation-anchors.ts` pins the triple invariant and, for marks,
that the mark is present at the stamp.

### Composing from the doc editor

The editor's rail could show what had been said; composing there needed an anchor that
survives a collaborator editing *inside* the range while the composer sits open, which the
reading view's selection cannot. That is a Yjs relative position, and the editor is the one
surface that can convert one, because it has a `ySyncPlugin` binding
(`src/lib/yjs-relative-anchor.ts`: `captureRelativeRange` / `resolveRelativeRange`, never
serialized — `gc: true` rules a persisted one out). `use-editor-annotation-widget.ts` is the
editor's counterpart to `useSelectionPopover`, minus the text-search fallback: the captured
range either still resolves or the content is gone. It resolves at *submit*, so the final
anchor reflects whatever concurrent typing happened while the composer was open.

**Two stages, because selecting text while editing is not a request to annotate.** On a
reading view a selection is a strong signal; in an editor it is how you bold a word or read
with the mouse, and a panel over the text on every one of those is noise. So stage one is a
28px outline marker in the gutter, level with the start of the selection, costing no row, no
connection and no layout change; stage two is the composer, opened where the marker was, on
click, with `AnnotationPopover`'s `autoOpen` so the surface does not ask twice. The pending
decoration is applied at stage two only: with the editor focused the native selection already
shows the range, and a dashed underline on every selection made while editing is the noise
the marker exists to avoid — so on every surface `.pending-annotation` means "a composer is
open on this range".

**The width floor is derived, not chosen.** The text column is centred at `max-width: 800px`,
so its right edge sits at `(W + 800) / 2 − 16`, and the marker needs 44px clear to its right:
no gutter exists below **W ≥ 856**, and the floor is 900px, STYLE.md's nearest documented
width. Below it the marker is not offered at all rather than clamped back over the text; a
doc's annotations are still composed from its reading view, which has no floor.
`e2e/text-selection.spec.ts` asserts the clearance at 1280, 960 and 900 and its absence at
700, so the arithmetic cannot go stale if the column's width or padding changes. The
*expanded* panel is best-effort about staying clear of the text (above about 1200px it does;
below, it overlaps), and that ~1200 is the panel's own width against the column, unrelated to
the rail's 1180 — worth naming, because two unrelated ~1200s is how one gets "corrected" into
the other.

**A reentrancy bug, found by e2e.** `CollabEditorBody`'s `onUpdate`/`onSelectionUpdate`
originally fired synchronously from inside tiptap's `dispatchTransaction`, and the widget's
`reresolve`/`clear` can themselves update state and dispatch a further transaction on the
same view: typing at the very start of a document under `page.keyboard.type` landed the
string mid-word in about 35% of runs. Two fixes, both kept: `clear` is a true no-op when
nothing is pending (it runs on every keystroke's empty selection here), and both callbacks are
deferred with `setTimeout(fn, 0)` — not `queueMicrotask`, which can still run before the
browser finishes dispatching the next queued input event. Together they cut the rate to
roughly 1 in 10 to 14 runs, and the residual reproduces identically with both callbacks
registered as empty functions, so it is tiptap/prosemirror-view's own pipeline under
keystroke rates no human produces. Accepted rather than chased.

**And a silent one.** `yjs-relative-anchor.ts` imported `ySyncPluginKey` from `y-prosemirror`,
but Tiptap v3's `Collaboration` binds through `@tiptap/y-tiptap`, a separate package with its
own `PluginKey`; `getState()` matches by identity, so the wrong key resolved to `undefined`
without an error and the widget never appeared on any real selection. It imports from
`@tiptap/y-tiptap` now, an explicit direct dependency (docs/TIPTAP.md).

**Not built:** presence for a selection or a marker before a draft row exists.

## Lifecycle: DRAFT → LIVE → RAISED

A freshly opened composer **is** a `DRAFT` row with a ydoc, created eagerly
(`createDraftAnnotation`) so the editor has something to connect to before a keystroke lands,
and discarded if closed empty. The reading view's popover asks first, so a selection still
being dragged does not spin up a row per pixel. "Move to bottom" re-targets which composer
slot renders the id — same row, same ydoc — rather than copying content between two Yjs
lineages.

**A draft carries the anchor it was opened on.** The composer holds its selection in React
state, which a reload discards, so the row gets a copy, through the same capture posting runs
— what is stored is the server's reading, never the client's. Posting takes the client's
anchor when it sends one and the row's when it sends none, which is what a draft reopened from
`OwnDraftsList` does; the composer shows the stored quote so the reader knows it will post
anchored. On a PDF, `createDraftAnnotation` stores `pdfTarget` and its quote as it makes the
row; they need nothing redone at post, since a file's bytes don't move. On a doc, and for a
reply on either, the composer sends the range to `updateDraftAnchor` once the row exists and
doesn't wait for it: the capture materializes the document at its stamp, 150–200ms on a doc of
150,000 characters, which "Annotate" would otherwise spend before the editor opened. It stores
the trio and its `ydocUpdateId` from `stampRangeAnchor`, the function posting itself stamps and
captures with, so a reopened draft posts the anchor it would have posted when it was opened —
true at its stamp by construction, and re-found in the live document at read time, like any
other. A reply's composer sends it again on every settled re-point in its parent's body, and
sends null when the reply is given back "no passage". Its post says so too (`noAnchor`), so
that a reply whose passage was taken away never falls back to the one on its row. A
client's server actions run one at a time (Next's action queue), so these writes land in order
and before that client's Post. The doc editor sends no anchor only when its passage is gone,
so a mark-mode post never falls back to the row's, and a client anchor that fails to resolve
clears the row's rather than letting it stand in.

**Posting** (`postAnnotation`, `postFileAnnotation`) *settles* the body first
(`settleAnnotationBody`): asks `/admin/annotation-flush` for the drained tail of the body's
own log without a cache write, with a bounded retry (a keystroke immediately followed by a
click can outrace the websocket), materialises the body at that mark and validates it as
non-empty; a body has no length limit, as a doc has none. Then it captures the anchor for the
chosen mode and, in one transaction, writes **version 1** — a `ydoc_snapshot` at that mark — the cache columns
from the same decoded document, `postedAt`, and the status. "Post" is `LIVE`; "Keep private" stays `DRAFT` (`saveDraftAnnotation`,
reachable again through `OwnDraftsList`, as is a draft whose composer a reload took away);
"Post & raise" is `RAISED`: `LIVE` with `raisedAt` stamped, which `/annotations` shows and
sorts, and nothing sent ("Raising sends no mail", below). Any `DRAFT` can be posted later, any
`LIVE` raised later; a `RAISED` annotation notifies nobody on edit.

**Deleting** stamps the soft-delete columns and removes the mark. It is the writer's, or an
ADMIN's once the annotation is posted — a `DRAFT` is its writer's alone, here as when reading
(`setAnnotationDeleted`, `src/lib/annotation-manage.ts`, which `deleteAnnotation` and the MCP
server's `manage` share). Nothing is notified. Restoring is the reverse without a re-mark.

An annotation written from a reading view has no mark to remove: its highlight is a decoration
drawn from the thread list, and the deleted row is still in that list. So every surface that
shows a thread filters it through one predicate, `entryHasVisibleContent`
(`src/lib/annotation-visibility.ts`): the card and the doc's highlight, and on a PDF the page
badge and the strip's tick as well. A deleted root whose replies survive keeps all of them.

**`/annotations` excludes `DRAFT` rows outright** rather than scoping them, because "keep
private" means private from an `ADMIN` too.

## Raising sends no mail

Raising an annotation marks it for the authors on the doc's byline, or the owners of the file,
and mails no one. Whether, and how, `RAISED` should mail anyone is undecided. A raise could
mail each of them once per raise, with no limit, and any account that can annotate a `SHARED`
doc can raise, so until the question is settled it mails no one.

- **`RAISED` stays a status.** Posting as `RAISED` stamps `raisedAt`, and `/annotations` shows
  and sorts it. Only the mail is gone.
- **Both mail paths are kept, and one constant turns them off**: `RAISE_SENDS_MAIL` in
  `src/app/actions/annotations.ts`, a `false` typed `boolean` so the code behind it still
  typechecks. The doc's path writes to its byline's authors and the file's to its owners, one
  `sendMail` each, never to the poster nor to a soft-deleted account still listed
  (`raiseRecipientWhere`, applied in the query). It is not exported, since a `"use server"`
  file exports only async functions.
- **The composer promises none.** The doc composer's choice is "Post & raise"
  (`src/components/annotation/LiveAnnotationComposer.tsx`), and the option and the submit
  button carry a title saying it marks the note for the authors on `/annotations` and sends no
  email.
- **MCP never raises** (`src/lib/mcp/tools/annotations.ts`, `src/lib/annotation-post.ts`):
  what a raise should do is undecided, so a machine client isn't given it.
- **Tested** by `e2e/annotation-composer.spec.ts`'s "Post & raise" case, which raises a note and finds
  it `RAISED` on `/annotations`.

## Editing after posting

Built 2026-09-16, planned as PLAN.md §22e. An annotation body is already a collaborative
document with a never-truncated log and a materializer, so "every version is kept" means a
**boundary**, not a copy: a version is a `ydoc_snapshot` on the body's own ydoc — one at
DRAFT → LIVE, one per Done that changed anything — recording where a settled state began, who
settled it (`userId`) and when (`createdAt`). There is no text copy anywhere. The history
decodes each version from its snapshot bytes on demand (`decodeAnnotationSnapshot`,
`src/lib/annotation-body.ts`), and a snapshot is a full state, so that is a decode per version
rather than a replay per version. Why not a revision table with the text in it: "Decisions".

**`editingSince` is the whole trick.** While it is set, the store debounce skips its write,
so `proseJson` means "the last settled body" and every reader path — rails, lists,
`/annotations`, the history — kept reading it unchanged; nobody sees anybody else's
keystrokes, and the awareness-mounted live editors docs/COLLAB.md's 2026-08-13 entry weighed
were not needed. This is why CLAUDE.md's rule against positioning off `Doc.proseJson` does
*not* transfer to this column. The flush endpoint ignores the guard on purpose: a flush is an
explicit "write it now", and `saveDraftAnnotation` is what asks; a settle asks it only for the
mark (`writeCache: false`) and writes the cache itself.

**The session.** Edit on `AnnotationNode` (author or `ADMIN`) calls `beginAnnotationEdit`,
which stamps `editingSince`; the card mounts `AnnotationEditSession` — the composer minus
everything about posting, sharing the connect/destroy/token-refresh lifecycle through
`useAnnotationProvider`. Done calls `finishAnnotationEdit`, which settles the body
(`settleAnnotationBody`): the drained mark from the flush, the body materialised *at* that
mark, decoded with the same function the cache writer uses, and validated — an emptied or
over-long body is refused with nothing written, so readers keep the settled text and the
session stays open for the author to fix it. Then one transaction (`writeSettledBody`) creates
the snapshot at the mark, writes `proseJson`/`bodyText`/`proseJsonUpdateId` from that same
decoded document, stamps `editedAt` and clears the flag; the cache and the newest version agree
by construction, and `postedAt` and version 1's timestamp are one instant. A session that
changed nothing writes nothing, so opening and closing the editor cannot close the grace
window. Cancel calls `cancelAnnotationEdit`, which decodes the newest snapshot and asks the
collab process (`/admin/annotation-replace`) to write it back — Yjs has no un-apply, so a
cancel is new log rows that restore the old text, and the versions stay a strictly increasing
sequence of marks. A session left open is settled on the author's next visit, and *who* is
visiting decides how: the author gets **Resume editing** immediately, because
`beginAnnotationEdit` only ever makes a *stranger* wait — its freshness check is skipped when
`Annotation.userId` is the caller, so a reload mid-edit costs nothing, and the card says "You
have an edit open since …" rather than reporting the author to themselves. Anyone else — an
`ADMIN`, or the author's session seen by the author's own admin colleague — reads "Being edited
since …" and waits until `editingSince` is older than `STALE_EDIT_SESSION_MS` (an hour), at
which point the card offers Resume or Discard. Staleness is decided by the loader rather than in
render. There is no column recording *which user* holds a session, so the two questions the UI
can ask are the two the server asks: "is this viewer the annotation's author" and "has an hour
passed" — which is why an `ADMIN` who reloads mid-edit on someone else's annotation waits out
the hour like any other stranger, and why the author's own Discard arrives only by way of
Resume then Cancel.

**The grace window** is docs/COMMENTS.md's, from `src/lib/edit-grace.ts`, with `posted` =
`Annotation.postedAt` and "something quotes this version" = an anchored, undeleted reply whose
stamp falls in the span that version settled — `isVersionQuoted`: a stamp in `(m[i-1], m[i]]`
names version *i*, the first version owning everything up to its own mark — so a quoted
version stays visible inside the window. The "edited" marker (`EditHistory`, the island shared
with comments) is parenthesized at the end of the meta line, directly after "at this revision"
— `placement="meta"`, the same mode a comment uses, which drops the edit time from the marker
into its tooltip rather than letting two timestamps sit side by side reading as a pair. It cost
this line some length, which was the reason it kept its own line until 2026-09-19 and was
accepted then in exchange for mirroring the comment side. Two things follow from the placement,
both of them already true of `CommentNode`: the meta line is a `div` and not a `p`, since the
panel that opens inside it is full of blocks, and `.meta` is a plain block and not a flex row,
since the panel is a block inside the marker's inline wrapper and a flex item would size it
into the line instead of under it. The body is hidden while the panel is actually *listing*
versions (`onVersionsShown`) — the current version is its first entry, so leaving both up would
show the same text twice — and not merely while it is open, because a panel that is loading,
failed, or showing nothing the viewer may see stands in for nothing. Opening it calls
`getAnnotationHistory`, which lists the body's snapshots in mark order, applies the silence
rule server-side and decodes each visible version for `AnnotationVersionBody`. The thread
loaders fetch a whole page's snapshot marks and timestamps in **one** query keyed by the
derived ydoc id — there is no Prisma relation from `annotation` to `ydoc`, by design — never
one per annotation, and take the reply stamps from the rows already in hand. `editedAt` is
stamped on every edit, silent or not, and `/annotations` shows it.

**Replies under a moving parent.** A reply's stored triple is resolved against the settled
`proseJson` at render — the three tiers run once per load — and a body's reader sets
`retryDetached`: its content changes only when a new settled version arrives, and a reply
detached at one version is looked for again at each later one. A
reply whose quote no longer resolves shows a "quoting an earlier version" link:
`getQuotedParentVersion` materializes the parent body at the reply's own stamp — a snapshot
mark, so a snapshot load with zero deltas — which is docs/COLLAB.md §7's materialize half,
built for the one case where it is affordable.

**Only the settle paths write a snapshot on an annotation ydoc.** `/ydoc-debug`'s Snapshot
button (`/api/ydoc/[id]/snapshot`) and the collab endpoint behind it (`/admin/ydoc-snapshot`)
refuse the namespace with a 409, because a snapshot there would be listed as a version nobody
settled.

**Permissions** are docs/PERMISSIONS.md, "Editing what is already posted": rewording and
removing are the same act on the same person's work, so both are author-or-`ADMIN`.

**A settled body has to be pushed into the card's editor; a refreshed prop is not enough.**
`AnnotationBodyReader` is a read-only ProseMirror editor, and `useEditor`'s `content` is a
construction-time option — @tiptap/react's re-render path calls `setOptions`, which never
re-parses it (docs/TIPTAP.md, "`useEditor`'s `content` is construction-time only"). Clicking
Done sets `editing` false and calls `router.refresh()` in one batch, so the reader remounts
with the *pre-edit* prop and then ignores the new one when it arrives: the card showed the
text as it read before the edit until a full page load. Fixed 2026-09-19 with a value-compared
`setContent(next, { emitUpdate: false })` effect, the same delivery `use-live-doc-content.ts`
uses for a doc.

The shape worth recognising is **a prop-fed ProseMirror editor on data that has become
mutable**: the freeze is silent, and it arrived here not by changing this component but by
giving a posted body an editor (§22e) that §13p had built on the assumption it never changed.
The `staticBody` copy kept updating correctly the whole time — it was just behind
`display: none`, which is also why nothing looked broken in the DOM.

## Rendering, rails and delivery

`annotation-entries.ts` turns loaded threads into rendered entries on the server, quote-
anchored threads first and every general one after (a doc can have many, one per annotation
whose mark is gone). `AnnotationList` and `AnnotationNode` render them; `AnnotationNode`
renders itself for replies. `/doc/[slug]` fetches its threads once and hands the same list to
the body and to `AnnotationSection`, since two fetches would be two snapshots that could
disagree about which annotations exist. The margin rails are `src/components/margin-notes/` and
`src/lib/margin-notes-layout.ts`, and CLAUDE.md's invariant holds: only the cards move, CSS
owns the two-column grid, JS owns the vertical alignment, and which ids are anchored is seeded
from data (`quotedText !== ""`) and then overridden by the live scan. The PDF rail keeps
out-of-view cards as `display: none`, never unmounted, because a card can hold an open reply
composer — a live connection and a `DRAFT` row.

**Delivery after a write** is `annotationRevalidationPaths` plus a `router.refresh()`, and on
`/doc/[slug]` that is the whole story: the surface renders annotations from the server tree.
`/pdf/[slug]` cannot rely on it — its viewer sits behind `next/dynamic({ ssr: false })`, and a
refresh there is a transition that can silently fail to commit — so that surface fetches its
own list (`loadPdfAnnotationEntries`) through `AnnotationReloadContext`, whose default is a
no-op. Don't wire the context into the doc surface for symmetry.

**Colours** are `User.color`, one per person (`src/lib/author-colors.ts`), painted through
`AnnotationColorStyles` (rendered by `AnnotationSection`, so on the reading views only — the
editor's highlights keep the neutral fallback) and `authorHighlightBackground`; docs/DASHBOARD.md lists the four
places a colour is cached and how stale each can be.

## Collapsing a card

Every annotation card — a thread's first and each reply, on all four surfaces — has a ▾/▸
toggle at the start of its meta line. Collapsed, a card keeps that line and one line of its
body, adds its live reply count, and drops the body, its buttons, the revision link, the
history marker and its replies. A thread's quote header shrinks to one line, since it still
says which passage the card is about. When replies arrived since the collapse, an **"N new"
pill** follows the count. It is a button: it opens the card, scrolls to the first new reply
and flashes each in its author's colour — the only place the reader learns *which* were new,
since opening the card deletes the entry that knew. It also reveals any card on the way to a
new reply (`replyCounts`' `through`), since one can sit under a reply collapsed separately.
**Collapse all** closes each thread's first card; **Expand all** forgets every card in those
threads, so nothing stays closed further down. They sit beside the sort control under a doc
and the rail/list toggle in the PDF panel; the editor's rail has no chrome for them.

**Per browser, not per account.** `src/lib/collapsed-annotations.ts` keeps one `localStorage`
key, `multiblog.collapsedAnnotations`, mapping a collapsed card's id to `seen`: the newest
`postedAt` in its subtree at the collapse. Ids are unique across docs and PDFs, so there is no
key per container, and expanding deletes the entry. The map keeps insertion order, oldest
first, and so does its JSON, since a cuid is never an integer-like key; past 2,000 the front
goes, which is also the only way an entry for a deleted annotation does. The parse drops
anything malformed rather than throwing. "New" is a reply whose `postedAt` is after `seen`,
server time against server time. `postedAt` and not `createdAt`, because a reply's row is
created when its composer opens, so one begun before the collapse and posted after would
otherwise count as seen; a row from before `postedAt` existed falls back to `createdAt`. Edits
don't count.

**The server renders every card open.** It cannot read `localStorage`, so the store is read
through `useSyncExternalStore` with "nothing collapsed" as the server snapshot, and collapsed
cards below the article close just after hydration. The rail is placed after mount anyway, and
the PDF surface is not server-rendered. A cookie would avoid the jump by sending the set with
every request. A write re-reads storage first, merging another tab's collapses, and the
`storage` event carries it to the other tabs; where storage throws, collapsing lasts the page.

**Revealed is not expanded.** A permalink naming a card or anything under it, a click on a
card's highlight in the doc or PDF, and a click on a reply's quoted range open a collapsed card
without writing anything, so it is collapsed again next visit. A permalink is answered by the
list that owns the threads (`useRevealForFragment`), which reveals the whole path down to the
named card, once per fragment per mount of the list. A mount is an arrival: a full load or a
client-side navigation back to the page, each of which must open the card again. The list
stays mounted while its cards re-render or move between the rail and the list below, when a
card the reader closed again must not reopen. Deduplicating per page load would miss
every arrival after a session's first. The jumps go
through `revealThen`, which waits a frame when it opened something, so a scroll measures the
card at its new height.

**Never over a mounted editor.** A card with an edit session or a reply composer open ignores
its collapsed state and disables the toggle: collapsing unmounts the body and replies, and
either editor is a live connection with unsent words in it. Collapse all still records such a
card, which closes when its editor does. The rails needed nothing (docs/MARGIN_NOTES.md,
"Collapsed cards").

## Clamping a long body

A body more than 16 lines tall shows its first 12, faded at the cut, with a button under it
naming its length: "Show all 2,300 words". When a reply's highlighted passage starts below the
cut, the button says so too ("· 2 replies quote the hidden part"), since a reply card shows no
quote of its own and that highlight is the only context it has. Opened, the button reads "Show
less"; closing from far down, with the body's top above the screen, keeps the button under the
pointer rather than leaving the reader below the card. Every card has it, a thread's first and
each reply, on all four surfaces, and so does every comment card (docs/COMMENTS.md, "A long
body is clamped"): `ClampedBody` (`src/components/ClampedBody.tsx`) wraps the body's slot in
`AnnotationNode`.

**Measured, not counted.** The length is the rendered height, because the same body is about
twice as tall in a 340px rail as in the list below. A line is 1.5em of the body's own size,
`.prose`'s line-height, and the four lines of slack between 12 and 16 are there because a
button that reveals two lines costs more than they do. A `ResizeObserver` on the content
re-measures as its size changes — the server's copy swapped for the editor's, a newly settled
version pushed in, the rail's width — and a `MutationObserver` as the reply highlights
change, which can move one across the cut without changing any size.

**A default, not a preference.** Nothing is stored. A remount clamps again, and so does a card
collapsed and reopened, since collapsing unmounts the body. Collapsing is the remembered
choice and the two are independent: Collapse all and Expand all don't touch a clamp. The edit
session and the history panel take the body's slot unclamped, inside the same wrapper, so a
body opened before Edit is still open after Done.

**From the first paint.** The max-height applies before the measure, so a long body is cut from
the server render on rather than drawn tall and shortened after hydration; only the fade and
the button wait for the measure. The one change a reader can see is a body between 12 and 16
lines, cut at first paint and released once measured. The rule sits under `@media (scripting:
enabled)`, since only a script can open the body again: a reader with no JS gets every body
whole.

**Find in page opens it.** The box clips with `overflow: hidden`, not `clip`, so it is still a
scroll container, and a browser bringing hidden text into view scrolls it — find in page, Tab
into a link below the cut, a `#:~:text=` link. Nothing else scrolls it, so any scroll opens the
body and scrolls its scroller (the window, or the PDF panel) by the same distance, which leaves
what the reader was looking for where the browser put it. `hidden="until-found"` would need the
hidden part in an element of its own, and ProseMirror owns this DOM. The text is clipped, never
removed, so a screen reader reads it all.

## Verification

- **Integrity** (`scripts/integrity/README.md`): `check-annotation-anchors.ts` (the triple
  reproduces at the stamp; a mark is present at its stamp; a reply's stamp names its parent's
  log), `check-annotation-snapshots.ts` (`posted-snapshot`, `monotone`, `settled-cache`,
  `stale-session` — run after `check-ydoc-integrity.ts`, whose check 4 already holds every
  snapshot's bytes to a replay), `check-pdf-anchors.ts` (the quote is the server's own slice
  of the page text).
- **e2e**: `doc.spec.ts`'s five annotation tests (column anchor with no mark written, the
  degraded state, the stamp is what the author saw, anchored replies, the editor's rail),
  `annotation-editing.spec.ts`, `annotation-readonly.spec.ts` (from Node, with real cookies —
  the only way to test a rule no page exercises), `pdf-annotations.spec.ts`,
  `margin-rail-widths.spec.ts`, `text-selection.spec.ts` (the popovers and the editor's gutter
  marker, including the 900px floor), `annotation-collapse.spec.ts` (a reload keeps it, another
  browser doesn't share it, the "new" count, including a reply begun before the collapse and
  posted after it, the pill opening its card through a separately collapsed reply without
  writing that reveal, a permalink's reveal, Collapse all/Expand all), `annotation-length.spec.ts`
  (a body taller than the screen posts from the selection popover with its buttons and the box
  on screen, in a desktop window and on a phone whose keyboard comes up, and through
  `add_note`/`edit_note`).
- **Unit**: `src/lib/collapsed-annotations.test.ts` — the stored map's parse and eviction, and
  the reply counts.
- **Fixtures**: `createTestAnnotation()` seeds the body's ydoc, sets `postedAt` and writes
  version 1 as a snapshot of the seed — without the ydoc an edit session connects to a document
  Hocuspocus auto-creates empty, and the first Done would settle that emptiness (refused).
  `parentAnnotationId` makes it an anchorless reply, and `draftOpenedMsAgo` backdates its
  `createdAt` while leaving `postedAt` now.
  `getAnnotationEditFacts()` decodes the versions; `backdateAnnotationPosting()` moves
  `postedAt` and version 1's timestamp together, and `setAnnotationEditingSince()` the session,
  producing the intervals the grace and staleness rules compare, since neither reads a clock.
  `annotation-editing.spec.ts` also covers Done on an emptied body (refused, readers untouched)
  and a quoting reply closing the window. The cleanup worker deletes each test annotation's own
  `ydoc` row by name, which cascades its snapshots, since the row cascade cannot reach it.
- **Scripts**: `scripts/test-annotation.ts` and `test-annotated-doc.ts` (docs/TEST_DATA.md);
  `backfill-mark-annotation-stamps.ts`, the one-shot that fixed mark stamps written before the
  re-stamp existed; `backfill-annotation-snapshots.ts`, the one-shot that gave every body
  posted before versions existed its version 1.

## Decisions, and the alternatives rejected

The reasoning behind what the sections above describe, where the plan weighed something
else. One entry per decision; the measurements are the plan's own.

- **The formatting bar is hidden by default, and a bubble menu was set aside.** Zero idle
  chrome, but a bubble menu inside a popover that is itself absolutely positioned over the
  document is a z-index and flip-placement fight for a marginal gain over a toggle. Worth
  revisiting once the popover is stable.
- **A draft moves between composers by re-targeting, never by copying.** Merging two Y.Doc
  lineages is not a sound operation, and copying JSON discards the draft's history and
  attribution. A bottom slot already holding a different draft commits it first — posted
  `LIVE`, document-level, no notify — unconditionally quiet, because posting as a side effect
  of moving something else must never notify anyone.
- **Author highlighting is backfilled, not left uncoloured.** Text typed before the second
  author arrived would otherwise carry no mark once highlighting turned on, which reads as a
  bug rather than a boundary. The backfill runs server-side in `attributeUpdate`, exactly
  once, in the transaction that records the second author, so it depends on no client staying
  connected.
- **Two awareness channels, not one.** Discovery rides the doc's own provider, which every
  reader already holds (`annotationEditing: { annotationId, user }`, deliberately not named
  `cursor`); carets ride each annotation's own provider, one `CollaborationCaret` per editor,
  so the shared-provider awareness-key clash never arises. Whether awareness flows over a
  `readOnly` doc connection was verified in Hocuspocus's source rather than assumed. A
  `DRAFT` never publishes presence, or a private note would announce itself to every reader.
- **Draft rows are eager, with discard on close-while-empty.** Staying local until the first
  keystroke would produce no garbage but adds a promotion step to the editor's lifecycle. The
  two-stage popover is what keeps eagerness from creating a row per selection adjustment.
- **A draft stores its anchor in the same columns a posted annotation uses, with no separate
  column for it.** A dedicated pending-anchor column would have needed a migration, a
  conversion into the real columns at post time, and an integrity check of its own. The posted
  columns already mean "true at this stamped version", and `check-annotation-anchors.ts` and
  `check-pdf-anchors.ts` already verify every row of them, drafts included. The cost: a
  `DRAFT` opened in the doc editor holds column values until it posts there, when they're
  cleared for the mark. That's why the "one form or none" rule is stated of posted rows.
- **The mark is applied row-first, and the client never mints the id.** Mark-first would
  leave a mark naming no row; row-first leaves a document-level annotation if the mark never
  lands, a state already rendered. Because the server chooses the id, a client cannot mark
  text with another's annotation id. `excludes: ""` lets marks with different ids coexist over
  one span; ProseMirror splits the runs itself.
- **`/annotations` is scoped by readability, not manageability.** Its Quote column reads out
  of the doc's body, so a scope any wider would show an excerpt of a `PRIVATE` doc to someone
  `/doc/[slug]` refuses outright. Deep-link filters apply after that scope, never instead of
  it, and `DRAFT` is excluded outright because private means private from an `ADMIN`.
- **The mark stamp names the update that carries the mark, measured.** At update 64951, an
  annotation's own stamp, the document carried four annotation marks and not that one's; its
  own first appears at 65049. Stamping the earlier state scrubbed "at this revision" to a
  document where the annotation provably was not attached, and the card dropped out of the
  rail on click. `backfill-mark-annotation-stamps.ts` fixed the older rows; `mark-at-stamp`
  in `check-annotation-anchors.ts` guards it.
- **A snapshot, not a state vector, and this cost a wrong implementation.** A state vector
  summarises insertions only, so two states differing by a deletion encode identically; on a
  real corpus 9.5% of `ydoc_update` rows carry no structs, in runs of up to 22, so a vector
  alone is ambiguous across a whole run. `Y.snapshot` pairs the vector with the delete set —
  verified 4/4 exact inside a real deletion run. `Y.encodeStateVectorFromUpdate` is the wrong
  primitive and fails silently: it answers for a document built from that update alone, so it
  returns empty for every row after the first (1,350 of 1,353 on the document tested), and
  the walk then resolved completely different states to one id, which read as corrupt data
  and was not. `decodeUpdate().structs` is what it gets mistaken for.
- **Broadcasting the id was rejected.** The collab server could `broadcastStateless` the
  current id after every append and let clients stamp what they last heard: one extra
  message per Yjs update, permanently, on the busiest path there is, to serve an event that
  happens a few times a day. The snapshot puts all of its cost at post time.
- **The checkpoint retired opportunistic snapshotting.** Before `Ydoc.lastUpdateId` the walk
  began at the newest `ydoc_snapshot` the client covered, and snapshots are created
  deliberately, never implicitly — so a doc that has never been published had none and the
  walk covered its whole lifetime: 1,219 rows on a real document, 15ms, against 2ms on the
  head fast path once the checkpoint existed. The alternative was to snapshot opportunistically
  and reverse the invariant that a snapshot is a deliberate act. The two writes sit on
  different paths: `appendUpdate` records its id as a side effect nothing awaits, and the
  debounce drains the queue (`drainAppends`) before writing the checkpoint, or it would stamp
  content with an id older than itself.
- **Capture is in the same synchronous tick as reading the offsets.** From the moment a
  selection exists the surface is frozen while `useLiveDocContent` keeps applying updates to
  the Y.Doc, so a version captured any later names something the reader was never shown.
  `reresolve` re-versions as well as re-positions.
- **Older rows keep a null stamp** rather than a backfilled guess: the honest value is
  "unknown", and a guess is indistinguishable from a real stamp while sending the walk
  somewhere wrong.
- **A version is a snapshot, not a row in a revision table.** A table holding a text copy per
  settled state was the obvious shape, and it was rejected because the copy is redundant and
  the boundary is not. `getQuotedParentVersion` already materialises a body at an arbitrary
  mark in a few milliseconds, and the update log is never
  truncated — so the text is reconstructible, while *where an edit session ended* is the one
  thing the log cannot say: annotation readers see a step function of settled states, never
  keystrokes, so for a body the log is not what anyone saw, and every feature phrased in
  versions (the marker, the history, a window that hides a whole session, Cancel) needs the
  step positions. `ydoc_snapshot` already records exactly that kind of boundary for a doc (a
  publication), `loadReplaySlice` already uses one as its replay base, and
  `check-ydoc-integrity.ts` already verifies every snapshot's bytes against a replay — so a
  table would have been a second, unverified copy of a record that existed. Two consequences
  settled it. Writing the cache **from** the snapshot, in its transaction, means a Done cannot
  dirty the cache with a body that then fails validation, which a flush-then-validate design
  does. And a reply's stamp is the parent's newest snapshot mark rather than the cache
  checkpoint `proseJsonUpdateId`, which can trail a Done (the flush writes content without an
  id; the debounce skips a body under edit) and so name a state the reply's quote does not
  reproduce. The reader-facing model stays settled versions, not a key-by-key scrub: the log
  starts at draft creation and Cancel writes restore rows, so a scrub would show the drafting
  before Post, every mid-session keystroke and every abandoned attempt — the deal doc authors
  accept and the one annotators were explicitly not given — and it would half-hide a session
  straddling the three-minute mark. If that premise ever changes, the replay machinery is
  generic already and these snapshots are its rebuild points; it would mean dropping the
  annotation grace window, not amending it.

## Deviations from the plan

From the original design (PLAN.md §12i and §13, now stubs):

- **Reading views stopped writing marks** (§13o) — §12i's "a reader can annotate without a
  writable connection" turned out to describe a reader mutating a document they were denied.
- **`DRAFT` and its three actions shipped with the editor, not with the lifecycle phase**: a
  live editor for unposted content needs a row to attach to.
- **The inline popover is two-stage**, so a selection still being dragged creates nothing.
- **`OwnDraftsList` exists** because "Keep private" needed a way back in.
- **The flush endpoint exists** because a just-posted annotation could render empty from a
  cache the debounce had not yet written.
- **Presence is one ambient line**, not a marker on the anchored text: a not-yet-posted
  annotation has no stable anchor to hang one on.
- **The old textarea composer and `submitAnnotation` were deleted**, not deprecated.
- **The writable connection every reader had** — recorded as a gap with no UI on it —
  closed the other way: since 2026-09-16 only the author or an `ADMIN` gets one.

From §13q: **replies stamp the parent's cache checkpoint** rather than the tail, once editing
made bodies mutable.

From §18 (the rails, docs/MARGIN_NOTES.md): **the editor's cards are interactive**, not
read-only; **phone landscape is a queue**; the anchorless pre-filter moved from the page into
the rail; the composing surface's
**width floor is 900px**, measured, not the 428px it was specced against; the pending
decoration is applied at stage two only; and `yjs-relative-anchor.ts` imports its plugin key
from `@tiptap/y-tiptap`, not `y-prosemirror`, because the wrong package's key resolves to
`undefined` without an error.

From §19: the annotation panel is a **tabbed side panel** with an icon toggle, not a button;
it speaks the file's vocabulary; **`RAISED` is unreachable from the PDF UI**, though the action
still raises a file's note when asked; `PdfAnnotationList` is `PdfAnnotationPanel` with `use-pdf-margin-notes.ts`.

From §22e: **the reply stamp is the parent's newest settled version, not a client snapshot**
(a client reading a body has no `Y.Doc`); **staleness is a loader field**, since reading the
clock in render is impure and differs across hydration; `/admin/annotation-replace`,
`useAnnotationProvider` and the shared decoder `src/lib/annotation-body.ts` were not named by
the plan; the flush endpoint's `writeCache` flag was chosen over restoring the cache from the
newest snapshot when validation fails, because it makes the invalid write impossible rather
than repaired.

From §20: **`annotation_anchor` rows (PR 2) are not built**; an annotation's own anchor stays
in its columns or `pdfTarget`, and the stamp keeps its overload ("The version stamp").

## Not built, deferred

- **Resolve / unresolve.** `resolvedAt` is schema-only; nothing writes or reads it.
- **Anchor rows for annotations** (PLAN.md §20e), which would also un-overload the stamp.
- **The repair half of docs/COLLAB.md §7.** The stamp makes materialize-and-diff buildable;
  nothing consumes it as a resolution input. The doc editor's rail is the honest place to
  persist a correction, and does not yet.
- **Anchors on the scrub view** resolve against the live document, not the scrubbed state.
- **A cross-paragraph column anchor loses its highlight on the first live sync** (TODO.md):
  a paragraph break costs two positions but renders as one space, so no text search can
  reproduce the range, and only the exact offsets ever resolve it.
- **The in-progress selection's anchor is weak** (docs/COLLAB.md §4, §5): offsets plus a
  re-resolve on the reading view; relative positions wait on decoupling the scrub preview.
- **Presence for a selection or a gutter marker** before a draft row exists.
- **Live co-editing of a posted body.** Readers see the settled text until Done; the
  awareness-mounted editor design stays available.
- **No diff between versions**; the history lists them whole.
- **Collapsing is annotations only.** `CommentNode` could use the same store, keyed by comment
  id. A resolved thread would want to start collapsed, which needs an explicit "expanded"
  entry so that a reader's choice still wins; the stored entry is an object so it can carry one.
- **PDF fuzzy matching and lazy re-anchoring after a `textVersion` bump** (docs/PDF.md §3,
  §4); the quads carry every annotation meanwhile.
- **`/annotations`**: the "Quoted text position" sort ties for mark-anchored rows; the
  deep-link filters have no UI; the Quote column cannot say what a reply's quote is a quote of.
- **The rails' own gaps** are docs/MARGIN_NOTES.md, "Known gaps".
- **The append-queue drain has no test**, and rows from before the stamp existed stay null.

## History

- **2026-07-28** — §12i: an annotation is a mark in the doc's ydoc, applied by the collab
  server; comments and annotations share one `Comment*` component set.
- **2026-07-29** — §13: the body becomes its own ydoc with a live editor; `DRAFT`/`LIVE`/
  `RAISED`; the components un-share.
- **2026-08-11** — §13m: the production-only admin-endpoint bug, and `collab-http-origin.ts`.
- **2026-08-12** — §18: the margin rails; §13n: the version stamp.
- **2026-08-13** — §13o: reading views anchor by columns and stop writing marks; §13p: replies
  anchor into their parent; §13q: the stamp is what the author saw.
- **2026-08-24** — §19: annotations on PDFs.
- **2026-08-30** — §18f: composing from the doc editor, with relative-position anchors.
- **2026-09-16** — §22e: editing a posted body, with versions as snapshots on the body's own
  ydoc; read-only tokens for everyone but the author.
- **2026-09-17** — the rail grows with the window.

Migrations, in order: the 2026-08-01 baseline carries §12's and §13's columns;
`add_annotation_ydoc_update_id` (2026-08-12); `add_annotation_anchor_columns` and
`add_ydoc_version_stamps` (2026-08-13); `add_pdf_annotations` (2026-08-24);
`add_annotation_edit_sessions` (2026-09-16), followed by the one-shot
`scripts/backfill-annotation-snapshots.ts` for version 1 of every body posted before it.
