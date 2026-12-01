# The PDF viewer — external annotations, file storage, and pdfjs

Reference for work on the in-browser PDF viewer (`/pdf/[slug]`, `src/components/pdf/`,
`src/lib/pdf-*.ts`): annotations stored **outside** the PDF, the file's bytes and who may
read them, multi-client viewport sync, and pdfjs's many non-obvious failures.

**How to read this file.** It began as the design PLAN.md §19 adopted and is now the account
of what is built: every statement is current unless it says otherwise, and where the
implementation settled differently from the original design, the section concerned says so
in place rather than in an appendix. The split with PLAN.md §19 is deliberate — PLAN records
*why* the feature is shaped this way and in what order it was built; this file records *how
the surface behaves and what will bite you*. The renderer choice (PDF.js) and the
"annotations live outside the file" constraint are settled. Treat everything else as a strong
default — if you find a concrete reason it's wrong, say so rather than silently working
around it.

---

## 0. Invariants — do not violate without an explicit decision

1. **The PDF file is read-only.** Never write annotations into the PDF. No PDF mutation, no
   `pdf-lib` round-trips, no flattening.
2. **Anchors never reference the DOM.** No span indices, div indices, node paths, client
   rects, `scrollTop`, or CSS pixel values in stored data. These change with viewer
   version, zoom, window size, and device.
3. **The annotation schema is renderer-neutral.** Nothing PDF.js-specific in stored records.
   Swapping to another renderer must be a rendering change, not a data migration.
4. **Never mutate PDF.js's `.textLayer` or `.annotationLayer` DOM.** PDF.js owns and rebuilds
   them. Put our content in our own sibling layer.
5. **Viewport state is ephemeral.** It goes in Yjs *awareness*, never into the ydoc.
6. **Pin `pdfjs-dist` to an exact version.** `PDFViewerApplication` and `PDFViewer` internals
   are not a public API and break across releases.

### Mistakes that fail no check

Read these before changing code that takes a file's id, reads `file`, `file_version` or
`file_page_text`, links to `/pdf/…`, writes an anchor with a PDF target, or writes browser
history on a PDF's page. That is search, MCP, anchored links, tags and the listings as much
as the viewer. Each mistake compiles, lints and works on every file that has one version.
CLAUDE.md points here and holds none of it, so this list is the whole of the warning.

- **A PDF's bytes, page text, labels and anchors are a version's, never the file's** (§13,
  "Versions"). A file's id and a version's are both strings, and a migrated version 1 has its
  file's id, so passing one for the other works on every file uploaded before versions
  existed. A file uploaded since has a version with an id of its own, and shows the mistake.
  Every e2e fixture file is one, made through the upload's own writer, so the suite catches
  it where a look at old data does not.
- **A link to a note, a card or a link part on a PDF is built by `pdfPath` from the version
  the note is on** (`noteVersions`; a reply's is its root's), never from a template string
  (§13, "Addresses"). One written as `/pdf/${slug}` lands on the note's entry in the list of
  notes on other versions, and not on its card.
- **A surface draws only the notes and link parts of the version it shows.** Notes are
  narrowed on the server. A followed link's parts and the open link's are another table's
  rows and are filtered in the browser, so a new source of drawn targets needs its own
  filter. A part drawn on another version's sheets sits over other ink.
- **A capture's version is checked inside the transaction that inserts its row**
  (`assertCaptureVersion`), never before it. A promotion between an earlier check and the
  insert puts the row on a version its page didn't show.

- **A row that holds a hash is inserted under the lock on that hash, with the blob checked
  to be on disk there, and a blob is removed under the same lock** (`lockFileHash`; §13, "The
  upload"). `storeUploadStream` finds bytes already on disk and stores nothing, seconds
  before its row is written. Without the lock an abandoning of the candidate that held them
  removes the blob in between, and a version is left with no bytes.
- **Promoting and abandoning name the version they mean**, and check under the file row's
  lock that it is still the file's candidate (`lockCandidate`). "The file's candidate" would
  do for one manager; with two it is a click that lands on a version the one who clicked
  never saw.
- **A link the app writes is stamped with the version its writer read** (§13, "Links into
  the file"). The compiler names a writer that calls `formatPageName` without a stamp. It
  does not name a link built from a template string, which on a file with a second version
  is read as the first version's.

- **An anchor is put on another version by `writeAnchorMoves` and by nothing else**
  (`src/lib/file-anchor-move.ts`; §13, "Writing a move"). It writes the row and its history
  in one statement. An update that sets a target or `file_version_id` beside it leaves no
  row in `file_anchor_move`, so nothing can undo it, and no check tells the anchor from one
  captured where it now is.
- **A page map is read through `parsePageMap`, a sheet carried by `carrySheet` and a link
  read by `readPage`** (§13, "Matching the pages", "Links into the file"). The viewer, the
  cited-page route, MCP and the checks share them, so a reader that indexes the JSON or
  carries a sheet for itself lands a link where the others would not. A map is stored by
  `writePageMapIfNone`, once.

- **A client navigation to a PDF's address never carries a fragment**: a `<Link>` or a
  `router.replace` to `/pdf/…#sheet=…` leaves that fragment on the path for every later
  client navigation to it, and the reader then arrives by a link they never followed, read
  as whichever version it names (§13, "Links into the file"). Such a link is a plain `<a>`,
  and the viewer's own going is `location.replace`.
- **A history entry the viewer writes carries state and no URL, and nothing is written on
  or pushed from an entry whose state is null until it has Next's fields** (§10d). Next
  reloads the page on a Back to an entry whose state lacks them, so an entry a fragment
  navigation made is given the ones the entry before it held, and only then a view. A move
  meant to leave an entry goes through the link service (`goToDestination`, `goToPage`),
  and a scroll straight through `viewer` leaves none.

`e2e/pdf-versions.spec.ts` guards the first three. `e2e/pdf-better-copy.spec.ts` guards the
move and the maps: it undoes a carry from `file_anchor_move` alone and compares every row,
and reads the same links through the viewer, MCP and the check.
`e2e/pdf-history.spec.ts` guards the last.
`e2e/pdf-version-upload.spec.ts` guards the rest, the races by making each happen: it holds
a promotion open and starts five of the capture's six writers beside it (a draft's insert,
a post's settle and the tray's add from three browser tabs, and MCP's `add_note` and
`create_link`; `extend_link` shares the last one's check), which is what tells a check
inside the capture's transaction from one just before it; it records an upload while the
lock on its hash is held; and it begins a promotion and an abandoning of one candidate
together. Removing the check under the hash lock, or the file row's lock from the two acts,
turns its test red.

---

## 1. Why PDF.js

Chosen over EmbedPDF (PDFium/WASM) primarily because PDF.js renders a **DOM text layer**,
which gives real `Range` objects. That buys two independent anchoring paths — geometric
(quads) and textual (quote search over the DOM) — where a geometry-only engine gives one.
It also makes Hypothesis's tested anchoring libraries directly usable.

Accepted costs: no stable public API for viewer internals; text-layer spans do not
correspond to visual lines; only rendered pages have a text layer.

EmbedPDF remains a viable future swap *if and only if* invariant 3 holds. Note that PDFium
and PDF.js extract text differently (whitespace insertion, ligatures, reading order), so
text selectors computed under one will not reliably match under the other — which is why
quads are the primary anchor, not the quote.

---

## 2. Data model

```ts
/** Stable identity for the document itself — content hash of the PDF bytes, not a URL. */
type DocId = string;

interface Annotation {
  id: string;
  docId: DocId;
  target: Target;
  body: unknown;          // app-specific: comment, tag, link, whatever
  createdBy: string;
  createdAt: string;      // ISO 8601
  updatedAt: string;
}

interface Target {
  pageIndex: number;      // 0-based

  /** PRIMARY anchor. PDF user space: points, origin bottom-left, y increases upward.
   *  One quad per visual line fragment. Same convention as a real PDF /QuadPoints. */
  quads: Quad[];

  /** CHECK. Used to verify a resolved location is still the right text. */
  quote: { exact: string; prefix: string; suffix: string };   // prefix/suffix ~32 chars

  /** HINT ONLY. Character offsets into the normalised page text. Never authoritative. */
  position: { start: number; end: number };

  /** Identifies the extractor + normaliser that produced `quote` and `position`.
   *  Format: `${pdfjsVersion}/${normaliserVersion}`. Bump on any normaliser change. */
  textVersion: string;
}

/** [x1,y1, x2,y2, x3,y3, x4,y4] in PDF user space, PDF /QuadPoints ordering. */
type Quad = [number, number, number, number, number, number, number, number];
```

**Resolution status is derived, never stored.** Compute `anchored | shifted | orphaned` at
load time and hold it in client state.

As built, `DocId` is a file version's hash, `FileVersion.sha256` (§13: a file's bytes are
its versions', and every file has a version 1), and `Target` is stored verbatim in
`Annotation.pdfTarget` — one jsonb column rather than seven (invariant 3; PLAN.md §19
Phase 1) — on a row that is otherwise an ordinary `Annotation` with `fileId` set instead of
`docId`, and `fileVersionId` naming the version whose sheets the quads were measured on. Only roots carry a target: a reply anchors into its parent's body exactly as on the
doc side (PLAN.md §13p). The `Annotation` type above is the shape the reasoning is about,
not the Prisma model.

---

## 2a. The file's bytes — on disk, not a `bytea`

An uploaded PDF is bytes on the filesystem (PLAN.md §19), content-addressed at
`FILE_STORAGE_DIR/<sha256[0:2]>/<sha256>` and served from `/api/files/<id>/<hash>` with
`Range` support, so PDF.js can render page 1 of a large scan without transferring all of it.
The route serves the hash its URL names when a version of the file that is not abandoned
holds those bytes, and 404 otherwise (§13, "Addresses").

**A file's bytes are its versions'.** A blob never changes, since its path is its hash. A
file can be given other bytes, which become its next version (§13), and each version keeps
its own blob for as long as its row is not abandoned.

**Prisma cannot stream a `Bytes` column, which is the whole argument**: a 50MB file would
land in Node's heap on upload *and* on every one of pdfjs's range requests. `UserAvatar`'s
in-Postgres bytes are not a counter-precedent — those are ~10KB and served whole.

Consequences worth remembering:

- **`FILE_STORAGE_DIR` is a second backup surface `pg_dump` does not cover** (DEPLOY.md).
- **Never delete a file's bytes without counting references first.** Content addressing means
  two `file_version` rows, of two files or of one, can legitimately share one blob;
  `deleteBytesIfUnreferenced` takes the surviving count as an argument for exactly that
  reason, and `countVersionsHolding` is the count: the rows holding the hash that are not
  abandoned.
- **Count and remove under the lock on the hash, and insert a row that holds a hash under
  it** (`lockFileHash`; §13, "The upload"). Two things remove a blob: the abandoning of a
  candidate, and an upload that fails after storing its bytes. An upload's row is written
  seconds after the store found its bytes on disk, so without the lock either removal can
  fall between the two.
- The Prisma model is **`StoredFile`**, `@@map("file")`. The table is `file`; the generated TS
  type must not be `File`, which is a DOM/Node global the upload path uses.
- Upload is a **Route Handler taking a raw body** — not a Server Action and not multipart.
  Actions carry a 1MB `bodySizeLimit` that raising would raise site-wide, and
  `request.formData()` buffers the whole upload before user code sees it. nginx needs
  `client_max_body_size` raised to match (`deploy/nginx-app.conf.sample`); the uploader names
  the proxy explicitly on a 413 or a severed connection, since neither mentions nginx.
  There are two: `POST /api/files/upload` for a new file, and `PUT /api/files/<id>` for a
  new version of one (§13, "The upload"), sent by one sender (`src/lib/upload-client.ts`).
- **Access is docs' PRIVATE/SHARED model** (`src/lib/file-authz.ts`, docs/PERMISSIONS.md),
  and an annotation on a file is an ordinary `Annotation` row, so it inherits DRAFT privacy,
  soft delete and `requireOwnOrAdmin` unchanged.

### A file's listed users are `FileOwner`s, not authors

Nobody on that list wrote the PDF. The list is seeded with the uploader, is editable
afterwards, and grants `/files`' Owner(s) line, the right to rename / re-slug / re-own /
delete, and read access to a `PRIVATE` file.

The uploader is recorded apart from it, in `file.created_by_user_id`. That column is set once
at upload and never edited, and it grants nothing. It stays correct after the owner list drops
the uploader. A file older than the column holds its first owner by `owner_order`, filled by the
`add_doc_file_created_by` migration, or NULL if it had no owner left.

`DocAuthor`/`PostAuthor` are "author" because a doc's or post's listed users really did write
it, and the shared filter kit (`AuthorFilterPanel`, `authorFilterWhere`, `AuthorMode`) is
named for those two surfaces. `/files` reaches it through the
`ownerFilterWhere`/`listOwnerFilterOptions` wrappers and an aliased import, and every option
it added defaults to what `/docs` and `/posts` pass — which is what keeps those two tables out
of it.

**Don't "unify" the two vocabularies in either direction.**

---

## 3. Text normalisation

Anchoring correctness depends entirely on this being **deterministic and versioned**.

Pipeline, applied per page to `page.getTextContent()`:

1. Join `items` in order. PDF.js frequently omits inter-item spaces — insert a space when
   the gap between item bounding boxes exceeds a fraction of the font size, and a newline
   when `item.hasEOL` is set.
2. Unicode NFKC — **per character, not over the joined string**. Whole-string NFKC can merge
   or reorder across characters, which is incompatible with the exact offset map below;
   per-character keeps the map exact and the function deterministic.
3. Decompose ligatures (ﬁ, ﬂ, ﬀ, ﬃ, ﬄ, ﬅ, ﬆ).
4. Strip soft hyphens (U+00AD) and zero-width characters, and control characters: C0 other
   than the whitespace ones step 6 folds, and DEL. An unmapped glyph can extract as U+0000
   (JSTOR's stamped download footer does), and Postgres `text` cannot store it at all.
5. Normalise dashes and quote characters to ASCII.
6. Collapse runs of whitespace to a single space; trim.

While joining, build an **offset map**: normalised char index → `{ itemIndex, charOffset }`.
This is what makes `position` → `quads` recoverable without a rendered text layer, and it is
the reason normalisation must be a pure function of `getTextContent()` output.

The normalised text of every page is **stored** — `file_page_text`, extracted once at upload
(PLAN.md §19 Phase 1), a row per sheet of each *file* version (§13), since a new version of
a file is other bytes with other text — and the browser caches text + offset map per page
of the document it has open, which is expensive to build and completely stable for a given
text version of given bytes. Storing it is what makes `quotedText`'s server-side derivation (§4) a string
slice rather than a re-parse of the PDF per post; search over it is a free consequence, not
the reason. Both sides that matter — upload extraction and selection capture — call the same
function (`src/lib/pdf-text.ts`), so they agree by construction.

"Version" in the rest of this section is the *text* version, the extractor's and
normaliser's stamp. A file's own versions are §13's, and everything below happens within
one of them: its page text, and the anchors on it.

When `textVersion` changes, a file version's **page text** is re-extracted lazily: the first
capture that asks for it at the version this server produces, and finds no rows there,
extracts the whole of that file version and stores the new rows beside the old ones
(`src/lib/pdf-page-text.ts`).
Without that, every new anchor on every older file would be stored with an empty quote,
silently, since the server-side derivation (§4) slices text *at the client's version*. The
lazy path never touches the old rows: every stored anchor names its own `textVersion`, and
the integrity check verifies it against exactly that extraction.

`scripts/upgrade-pdf-text-version.ts` does the same for every version of every file at once
(an abandoned one has no bytes, and is skipped), and adds the cleanup the lazy path doesn't: an anchor whose page reads identically at both versions has
its stamp moved to the new one (its offsets and quote are then true there by construction),
and an old version is deleted once no anchor names it. An anchor on a page whose text
changed keeps its version, and so keeps that version's rows alive. Dry run by default; the
script's header has the details.

Re-anchoring the stored **anchors** themselves is meant to be lazy as well, on next open,
rewriting `quote`/`position` if resolution succeeds — never a batch migration. **Not built
yet**: it is deferred together with §4's fuzzy match, and the quads carry every annotation
meanwhile.

---

## 4. Anchoring algorithm

Resolve order, per annotation:

1. **Exact quote match** in normalised page text, searching outward from `position.start`.
   Cheap, and correct in the overwhelming majority of cases.
2. **Fuzzy quote match** — bounded edit distance, within a window around `position.start`.
   Only if step 1 misses. **Not built**: it matters only after a `textVersion` bump, and
   doing it properly needs a worker (below); steps 1, 3 and 4 make the viewer correct
   without it, because the quads always resolve.
3. **Quads fallback** — use `target.quads` directly. Always available; correct on the bytes
   they were measured on, which are the anchor's own version's (below).
4. **Orphaned** — if the text under the resolved quads fails the quote check, mark orphaned
   and surface it in the UI rather than rendering a highlight in the wrong place.

**Do not run step 2 synchronously on the main thread.** Hypothesis shipped a bug where serial
fuzzy resolution of many short, generic quotes blocked page execution for over ten seconds.
Batch fuzzy resolution into a worker, or yield between annotations, and render steps 1 and 3
immediately so the page is usable while stragglers resolve.

Because `docId` is a content hash, the bytes an anchor was measured on cannot have changed
underneath it. Steps 1–2 exist to survive *our own* extractor/normaliser changes, not
document edits.

**A file can be given other bytes, and an anchor is not on the file: it is on one version
of it** (§13). Each version's bytes are fixed for good, and an anchor names the version
whose sheets its quads were measured on (`file_version_id`). A new version changes nothing
under an anchor on an earlier one: it stays there, is drawn there, and is resolved against
that version's bytes and page text. It reaches another version only by being *moved*, a
deliberate write that gives it a new target (§13, "Moving a note forward").

**So a PDF anchor cannot drift, and its implementation is far smaller than a text
document's.** No tracking plugin, no per-transaction re-resolution, and no stamp of a
moment in a text's history — a ydoc update id is meaningless for a file. What an anchor
names instead is which bytes: the file version. Three obligations replace the rest:

- **Draw and resolve an anchor on its own version only.** A surface shows one version and
  narrows what it draws to it (§0, "Mistakes that fail no check"). Quads drawn on another
  version's sheets sit over other ink, and a rectangle selection can never report itself
  orphaned.
- **Bump the normaliser's version on *any* behavioural change, however small**
  (`NORMALISER_VERSION`, `src/lib/pdf-text.ts`). It is the only thing that can invalidate a
  stored `position`, and steps 1–2 above are the only recovery.
- **Keep deriving `quotedText` server-side** from the page text extracted at upload, so §12i's
  "the selected text is a request field only, never a column" holds here too. That is a claim
  written down once rather than a value anything recomputes, so nothing would notice it
  breaking — `scripts/integrity/check-pdf-anchors.ts` exists to be the thing that does.

**Fragment links are the one reader that finds a passage again on every open**
([PDF_FRAGMENT_LINKS.md](PDF_FRAGMENT_LINKS.md)): a URL naming a passage by its words, with no
stored quads, whose viewer measures quads from `getTextContent()` through the `offsets` map
above (`src/lib/pdf-quads.ts`, [PDF_QUADS.md](PDF_QUADS.md)). It names the version whose
sheets it counts with `v=`, and is carried from there to the version shown through the page
maps between them, or opens the version it names (§13, "Links into the file"). It matches
by skeleton, letters and digits only, which no step
of the normaliser changes, so a `NORMALISER_VERSION` bump can't break one. A pdfjs bump that
extracts different letters, or the same ones in another order, can, and
`scripts/integrity/check-pdf-fragment-links.ts` is what notices.

---

## 5. Coordinates

The only conversion API to use:

```ts
const viewport = page.getViewport({ scale, rotation });
viewport.convertToPdfPoint(x, y);         // page-relative CSS px -> PDF user space
viewport.convertToViewportPoint(x, y);    // PDF user space -> page-relative CSS px
```

There is no rectangle conversion in pdfjs 6 — `convertToViewportRectangle` exists in neither
the types nor the shipped `pdf.mjs`. Convert a box's two opposite corners as points and take
min/max; for an axis-aligned rectangle, which is all a quad's bounding box ever is here, that
is exactly equivalent (`src/lib/pdf-anchor-resolve.ts`).

Rules:

- `x`/`y` passed to `convertToPdfPoint` must be relative to the page element's **content**
  box — and `getBoundingClientRect()` returns its **border** box, which is not the same
  origin. pdfjs draws a `--page-border` (9px a side as of 6.2.108) and every layer we add is
  `inset: 0`, so it positions from the padding box while the rect starts a border-width
  earlier. Add the border widths back when converting client coordinates
  (`pageContentOrigin`, `src/lib/pdf-anchor-capture.ts`). The resulting error is constant in
  CSS pixels and independent of zoom, which makes it read as a rounding artefact.
- **The page element must be `content-box`.** pdfjs's stylesheet sets `.page`'s width and
  height to the scaled page size and then adds that border *outside* it. A global
  `* { box-sizing: border-box }` reset makes the border eat into the declared size instead,
  so the rendered content ends up ~18px narrower than the viewport transform believes — a
  ~2% **scale** error that grows with the length of whatever is being measured, not the
  layout error a box-sizing bug sounds like. Restore `content-box` for the viewer subtree.
- Test these two by asserting **alignment within a couple of pixels at several zooms**, not
  by asserting overlap. Both shipped together here and every test passed, because an overlap
  assertion tolerated 4.5px of error — and they failed differently: the border offset was
  constant in CSS pixels, the box-sizing error scaled.
- Use CSS pixels from `getBoundingClientRect()`, never canvas backing-store pixels. The
  canvas is scaled by `devicePixelRatio`; the viewport transform is not.
- Always pass the page's **current** `rotation` into `getViewport`. Rotation changes invalidate
  every cached viewport rect.
- `range.getClientRects()` returns one rect per rendered line fragment, not per selection.
  Store all of them as separate quads — that is what makes a multi-line highlight render
  correctly.
- **`viewer.currentScale` is not the conversion scale.** A page viewport is built at
  `currentScale * PixelsPerInch.PDF_TO_CSS_UNITS` — the 96/72 converting PDF's 72dpi points
  to CSS pixels — and it is that *product* which maps a point to a screen position. Anything
  deriving a length or an offset in PDF space from the bare zoom level is out by exactly 4/3.
  Prefer `pageView.viewport`, which is already the product; reach for `currentScale` only
  when the page you need has not been built, and multiply. 4/3 is small enough to read as a
  chosen value rather than a unit error, and that is how it once cost a release cycle:
  "scroll a jumped-to passage 25% down the viewport" computed its offset from `currentScale`
  and landed the passage at 0.333. Nothing threw, no test could see it, and a third of the
  way down looks exactly like a value somebody chose; it was found by measuring the rendered
  position against the container, which is the only thing that would have found it.

Selection → stored anchor:

```
window.getSelection().getRangeAt(0)
  -> split by page (walk from startContainer's page to endContainer's page)
  -> per page: getClientRects()
  -> subtract page div rect
  -> convertToPdfPoint each corner
  -> quads
  -> plus quote/position from the normalised page text
```

### Navigating to a point

```ts
viewer.scrollPageIntoView({
  pageNumber,                                     // 1-based, unlike destArray[0]
  destArray: [pageIndex, { name: "XYZ" }, left, top, zoom],
});                                               // zoom null preserves the reader's own
```

- `top` names the point pdfjs puts at the **top edge of the view**, not the centre.
- **Landing a passage flush against that edge is usually wrong.** It leaves no context above
  it, so a quote beginning mid-sentence arrives with its lead-in off screen; and on a layout
  carrying a rail or an overlay along the top, it puts the passage's own card out of sight.
  Offset by a fraction of the viewport height instead.
- PDF user space has y increasing **upward**, so moving the view's top edge *higher up the
  page* means a **larger** `top`: the offset is **added**. The wrong sign scrolls the same
  distance the wrong way, which reads as a tuning problem rather than a reversal.
- Convert the offset with the combined scale from the rules above —
  `viewportHeightPx * fraction / (currentScale * PDF_TO_CSS_UNITS)`.
- A `top` above the page's own top edge needs **no clamp**. pdfjs scrolls into the inter-page
  gap and the page before it, which is the context the offset exists to show.

---

## 6. Layer structure

Per page, inside PDF.js's `.page` element:

```
.page
  .canvasWrapper       (PDF.js)
  .annoLayer           OURS — position:absolute; inset:0; pointer-events:none; z-index below textLayer
  .textLayer           (PDF.js) — native selection must keep working
  .annotationLayer     (PDF.js) — link annotations
```

- Individual highlight rects inside `.annoLayer` get `pointer-events: auto` only if they need
  hover affordances. Otherwise leave the whole layer inert and hit-test on click (§7).
- Build `.annoLayer` on the `textlayerrendered` event (it implies the canvas is up). Tear it
  down when PDF.js evicts the page — PDF.js virtualises, so pages outside the buffer have no
  DOM at all.
- Highlights are re-derived from quads on every render at the current scale/rotation. Never
  cache positioned DOM across a scale change.

**CSS Custom Highlight API** (`new Highlight(range)` + `CSS.highlights.set()` + `::highlight()`)
is available as an *optional* second pass for non-interactive emphasis, e.g. search results.
It is cheap and does not touch the DOM. It cannot be used for clickable annotations: custom
highlights receive no pointer events, and the workaround `CSS.highlights.highlightsFromPoint()`
is Chromium-only (shipped Chrome 140, absent in Firefox and Safari).

---

## 7. Click handling

One delegated listener on the viewer container. Not per-rect listeners — there can be
thousands of rects.

```ts
container.addEventListener('click', (e) => {
  if (dragDistanceExceeded) return;        // don't fire when the user was selecting text
  if (e.defaultPrevented || e.target.closest('a')) return;  // a link the document draws took the click
  const page = e.target.closest('.page');  // the click lands on the text layer, inside the page
  if (!page) return;
  const hits = [...page.querySelectorAll('[data-anno-id]')]
    .reverse()                             // later siblings paint on top: topmost first
    .filter(el => contains(el.getBoundingClientRect(), e.clientX, e.clientY));
  if (!hits.length) return;
  // topmost wins; if hits.length > 1, offer a disambiguation menu for overlapping annotations
});
```

Track pointer movement between `pointerdown` and `click` and suppress the handler past a small
threshold (~4px). Otherwise every text selection that starts on a highlight fires a click.

**By geometry, never `elementsFromPoint`.** The highlight layer is `pointer-events: none`,
which is what lets a selection start over a highlight, and `elementsFromPoint` hit-tests the
way a click does, so every browser leaves those boxes out of its answer: it never returns a
highlight. Measuring the rects of the one page under the click costs a handful of
`getBoundingClientRect` calls per click. Overlapping annotations are normal and expected, and
the measurement finds every one of them, topmost first.

**Only a note's rect counts.** Other readers' live selections are drawn in the same layer
with ids of their own (`remote-<clientId>`), over every note. The surface takes the topmost
id that is a note's, so a click on a passage another reader has selected still shows the
note beneath it (`PdfAnnotationSurface`). Link regions carry no id and are never hit.

**A link the document draws keeps its click.** pdfjs's link layer sits above the text layer,
so a link over a highlighted passage is the click's target, and the reader meant the link.
pdfjs follows one of its own from the `<a>`'s `onclick`, which returns false, so the event
reaches the container already cancelled; one that leaves the document is the browser's to
follow and is not. The hit test stands down for both, or the jump would also turn the side
panel to the note.

---

## 8. Viewport observation

```ts
eventBus.on('updateviewarea', ({ location }) => { /* pageNumber, scale, top, left, rotation */ });
eventBus.on('pagechanging', ...);
eventBus.on('scalechanging', ...);
eventBus.on('rotationchanging', ...);
```

`updateviewarea` fires extremely often — Mozilla's own tracker notes over a thousand fires
while scrolling a short document. **Coalesce to one rAF tick before anything reads it**, and
throttle again before anything network-facing.

If visible-*fraction* per page is needed (not just "which page"), use an `IntersectionObserver`
per page element with a threshold array; `intersectionRect` gives the visible slab, which
converts to PDF space via §5.

---

## 9. Multi-client sync

### Wire format

```ts
type PdfPresence = {                                  // src/lib/pdf-presence.ts
  user: { id, name, color },                          // author palette — a remote cursor is attributable
  viewport: {
    pageIndex: number;
    pdfPoint: [left: number, top: number];            // PDF user space, top-left of visible region
    zoomMode: 'page-fit' | 'page-width' | number;
    t: number;                                        // monotonic, for staleness
  } | null,
  selection: { pageIndex, quads: Quad[] } | null,     // in progress — visible before it becomes an annotation
  leading: boolean,                                   // "I'm presenting — come join me"
  following: string | null,                           // clientId being followed
};
```

`viewport` is the part the rules below are about. `user`, `selection` and the
`leading`/`following` pair are what presence needs beyond following a scroll — the original
design's `ViewportState` was the `viewport` field alone, and PLAN.md §19 Phase 4 records the
widening.

Never broadcast `scrollTop`, `scrollLeft`, pixel offsets, or a raw scale — they are meaningless
on a different window size, zoom level, or DPR.

`viewport` maps 1:1 onto a PDF destination array, which is also what PDF.js consumes:

```ts
pdfViewer.scrollPageIntoView({
  pageNumber: pageIndex + 1,
  destArray: [pageIndex, { name: 'XYZ' }, left, top, null],
});
```

Passing `null` for zoom preserves the local user's zoom, which is almost always what you want —
followers should see the same *content*, not be forced into the leader's zoom level.

**Two pdfjs details make the round trip lossy at a page boundary, and they compose into a snap
that reads as a network problem.** Both are fixed in `use-pdf-presence.ts`; re-check them on any
`pdfjs-dist` bump.

- **`viewer.currentPageNumber` is the *most-visible* page, not the topmost one.** `update()`
  asks `_getVisiblePages()` with `sortByVisibility: true` and takes `visiblePages[0].id`; the
  `stillFullyVisible` shortcut that would hold the number steady needs `percent === 100`, which
  page-width on a phone never reaches. So it flips to page N+1 at the *area* crossover — about
  half a screen before the container's top edge reaches page N+1 — and measuring the visible
  region against that page produces a `pdfPoint` above its own top edge. Derive the page from
  geometry instead (`topmostVisiblePageIndex`). pdfjs does the same thing internally for
  `_updateLocation`, using `visible.first`, which is captured *before* the visibility sort.
- **`scrollPageIntoView` clamps with `Math.max(…, 0)` unless you pass `allowNegativeOffset`.** A
  destination above its page's top edge therefore becomes "put this page's top edge at the top of
  the viewport". Combined with the above that is a jump forward of up to half a screen, then a
  dead zone while every further broadcast clamps to the same 0 — jumpy at every page boundary,
  tight everywhere else. A point outside the page is not malformed: it is what "the visible
  region starts in the previous page" looks like.

One more sign error to not repeat: **CSS px per PDF point is `currentScale * PDF_TO_CSS_UNITS`,
never `currentScale`** (§5). The tolerance compare below is in PDF points and got this wrong for
as long as it existed, which made it ~33% looser than the 2% it claims.

### Transport

- **Annotations → Postgres rows**, not a `Y.Map` in the per-file ydoc. The ydoc
  `ydoc:pdf:<file version id>` exists and stays empty, carrying awareness only: one channel
  per version of a file (§13, "Addresses"). A `Y.Map` would have
  bought CRDT merge and offline creation, and lost five things specific to this codebase —
  chiefly that Hocuspocus authorizes the connection rather than the keys (every DRAFT
  readable, every entry deletable, unattributed) and that `/annotations` could not see them.
  PLAN.md §19, *Decisions taken*, has the full comparison.
- **Viewport → awareness.** Ephemeral and unpersisted by design. Putting viewport updates in
  the ydoc would bloat the update log badly, which matters given the `gc: false` work.
- **The presence connection is the page's socket.** Every annotation opened on the file
  attaches to it as another document rather than opening a socket of its own, the same
  arrangement `/doc/[slug]` has with its live tap (docs/YDOC.md "One socket per page"). That
  is why `DocPresenceProvider` sits in `PdfSurfaceClient`, above the surface whose hook
  needs it.

### Echo suppression

Applying a remote viewport fires the local scroll handler, which broadcasts, which the peer
applies, which fires theirs. Guard with all three:

1. An `applyingRemote` flag set before `scrollPageIntoView` and cleared on the next rAF after
   the resulting `updateviewarea`.
2. A tolerance compare — skip the broadcast if the new state is within ~2% of viewport height
   of the last state received.
3. A timestamp guard — ignore inbound states older than the last one applied.

Throttle outbound to ~10 Hz and drop intermediate states. Awareness already coalesces, so do
not queue.

### Follow semantics

Default to **passive presence**: render remote viewports as scrollbar ticks or edge markers.
Snapping is opt-in and one-directional ("follow Alice"), with any local scroll gesture
immediately dropping the follow. Symmetric mutual following is unusable in practice.

A tick strip beside the scroller has a coordinate problem the ticks themselves don't hint
at: a platform scrollbar insets its track by an arrow button at each end, no API reports
that inset, and a strip drawn over the full height therefore disagrees with the scrollbar
worst at both ends and not at all in the middle. STYLE.md's "Custom scrollbars, and anything
positioned beside one" has the measurements and the fix.

---

## 10. Version coupling

The viewer is built on **`PDFViewer` + `EventBus` + `PDFLinkService` from
`pdfjs-dist/web/pdf_viewer.mjs`** — not `PDFViewerApplication`, which is the bundled
`web/viewer.html` *application* rather than an importable library entry. Those classes,
`pageView.div`, and the `eventBus` event names are all internals with no stability promise.
`pdfjs-dist` is pinned exactly (invariant 6), every browser-side import of it goes through
`src/lib/pdfjs-client.ts` so the internals we depend on are named in one place, and the
first test in `e2e/pdf-viewer.spec.ts` asserts they still exist — so an upgrade fails loudly
there rather than silently at runtime.

Hypothesis — who have done exactly this integration for over a decade — ship a standing warning
that new PDF.js releases may be incompatible with their client. Budget for upgrade work; do not
float the version.

### Traps verified against 6.2.108

Each of these fails in a way that does not look like its cause. Re-check them on any bump.

- **Turbopack rewrites `require.resolve("pdfjs-dist/…")` to a virtual module id**, even under
  `serverExternalPackages`. pdfjs then reports `Invalid factory url: … must include trailing
  slash`, which reads like a malformed URL of ours. Anchor `createRequire` at the project
  root *and* build the specifier from a variable so it is not statically analysable
  (`src/lib/pdf-extract.ts`). This fails **only through Next** — the same code under `npx
  tsx` is fine.
- **`workerSrc`, never `workerPort`.** A supplied port is shared, so destroying one loading
  task marks that PDFWorker destroyed and the *second* mount dies with `PDFWorker.create -
  the worker is being destroyed` — which reads like a missing `await` in our own teardown.
  React StrictMode trips it on every dev page load.
- **`workerSrc` wants a `file://` URL; `standardFontDataUrl` wants a bare path.** Same
  library, opposite spellings, because one goes through Node's ESM loader and the other
  through pdfjs's own filesystem read.
- **`PDFDocumentProxy.destroy()` is gone in 6.x.** It has `cleanup()`, which drops cached
  fonts and leaves the worker alive. Destroy the *loading task* instead.
  `convertToViewportRectangle` is gone in 6.x too (§5).
- **`PDFLinkService.goToDestination` leaves a focus pending, and a focus scrolls.** After it
  scrolls, it adds a listener that focuses the destination page's text layer when that
  layer is next drawn. That is at once for a page on screen. For a page already drawn when
  the jump was made, it is whenever pdfjs next draws it: after a change of scale, or when
  the reader comes back near it. A browser scrolls a focused element into view, so a reader
  who has gone on from the jump (a Back, a fragment, a scroll) is pulled to the middle of
  the page it went to, which reads like a history or a scroll bug of ours. The viewer's
  event bus hands that one listener a layer whose focus doesn't scroll, and that focuses
  nothing while its page is out of view (`src/components/pdf/pdf-event-bus.ts`). It tells
  the listener by the `internal` option pdfjs adds its own listeners with. pdfjs asks for
  one value there, a string it doesn't export; the bus takes any value for the mark, and
  nothing of ours passes the option. `goToDestination` is the only listener of pdfjs's for
  `textlayerrendered` in this version: a second one would be handed the same stand-in.
  `e2e/pdf-history.spec.ts` leaves a jump before its page is drawn and then comes near it.
- **There are FOUR runtime asset directories, not two**, all fetched by URLs pdfjs builds by
  concatenation, so no bundler can see them: `standard_fonts/`, `cmaps/`, **`wasm/`** (the
  JBIG2 and JPEG 2000 decoders) and `iccs/`. Copy all four into `public/` from a `prebuild`/
  `predev` step so it cannot be skipped (`scripts/copy-pdfjs-assets.ts`). Miss `wasm/` and a
  **scanned** PDF renders as blank pages with a working text layer floating over them —
  which reads as "the viewer is broken", not as a decoder problem. An unset URL concatenates
  onto `null`, so the tell is `Failed to resolve module specifier
  'nullopenjpeg_nowasm_fallback.js'`. **Generated fixtures cannot catch this**: a text-only
  PDF exercises no image decoder at all, so the guard has to be a test that each directory is
  actually served (`e2e/pdf-assets.spec.ts`).

### Engine coupling — the built-ins pdfjs assumes

Pinning `pdfjs-dist` fixes the API you call. It does nothing about the second coupling, which
is to the *JavaScript runtime* pdfjs assumes underneath it — and pdfjs tracks new built-ins
closely, while WebKit ships them late or not at all. **Baseline: Safari 26 / iPadOS 18.4+.**

**Three built-ins are patched**, all in `src/lib/pdfjs-webkit-polyfills.ts`. They fail for
different reasons, and the difference decides when each may be removed:

- **`ReadableStream.prototype[Symbol.asyncIterator]`** — WebKit has *never* implemented it, in
  either realm, and does not at Safari 26.6.1. `getTextContent` iterates its stream with
  `for await (const value of readableStream)`, so without the patch **every text extraction
  throws** — which on this surface means a selection is captured and then dies before it can
  be published or become an annotation. This one does not age out.
- **`Map.prototype.getOrInsert` / `.getOrInsertComputed`** — absent below **Safari 26.2**
  ([MDN compatibility data](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Map/getOrInsert#browser_compatibility):
  Safari 26.2, Safari on iOS mirroring it, Chrome 145, Firefox 144, Node 26 — Baseline "newly
  available" since February 2026), which is *inside* the baseline's own range, so every
  supported engine below that lacks them. pdfjs calls `.getOrInsertComputed` 68 times and
  `.getOrInsert` twice, across `pdf.mjs`, `pdf.worker.mjs` and `pdf.sandbox.mjs`, and guards
  none of them — so the first `Map` either realm touches throws
  (`this.#methodPromises.getOrInsertComputed is not a function`), which is why the symptom is
  a viewer that mounts its toolbar and renders **no document at all** rather than one that
  fails partway. This patch may be deleted once the baseline's floor rises past 26.2 —
  measured, per the rule below, not assumed.
- **`Math.sumPrecise`** — also Safari 26.2, and also unguarded: 16 calls in the worker, one
  in `pdf.mjs`. The one that bites is the worker's `createNameTable`, which runs when a
  TrueType font being repaired has no `name` table or one pdfjs rebuilds — fonts subset by
  macOS's Quartz (a PDF saved or printed from Preview) are the common case. pdfjs catches the
  `TypeError` inside font translation and falls back to a standard font drawing the PDF's raw
  character codes, and a subset numbers its glyphs from `0x21`: **the page renders as
  `!"#$%&'()*+` in Times**, with the text layer (built from `ToUnicode`) still correct and no
  error anywhere but a pdfjs warning. Only some PDFs hit it, so a viewer that works on most
  files and garbles one is this, not that file. Delete on the same terms as the `Map` patch.

One more gap, the **`Iterator` global**, needs no patch: it shipped in Safari 18.4, the
baseline's floor. Its shape is worth keeping in mind anyway, because it is the one that
defeats a `typeof` guard. pdfjs polyfills `Iterator.prototype.join` itself, guarded by
`typeof Iterator.prototype.join !== "function"` — and that guard dereferences the *global*.
On an engine without it the failure is a `ReferenceError` out of pdfjs's top-level module body
before a line of its own logic runs: the viewer never mounts, and the stack points at our
`import * as pdfjs`. **A `typeof` guard protects the property, not the object it hangs off.**

**Measure the floor, not the ceiling.** `npx tsx scripts/probe-engine.ts` runs the checks on
the main thread *and* inside a module worker of whatever browser is on this machine, and
prints both columns. `npx tsx scripts/remote-console.ts` runs the same list on a **real
phone** over the LAN, which is the only way to reach the bottom of the supported range —
Playwright's WebKit will not launch on macOS 14, and Appium needs an Xcode newer than macOS
14 accepts, so neither fence moves without a newer Mac (docs/ENV.md).

So the rule has two halves, and the second is the one that is easy to miss: **add a patch on a
failure, remove one on a measurement — and take that measurement on the oldest engine the
baseline claims to support, not the newest one to hand.** A measurement from a single current
desktop Safari says nothing about an 18.x device, and is blind to this class in exactly the way
a chromium-only suite is. Delete a patch on the strength of one and the viewer breaks
completely — toolbar, no document — for every reader on an in-baseline iPhone or iPad.

Two columns below are measured, on the dates given. The *shipped in* column is orientation and
not evidence — prefer MDN's compatibility data, which is where the 26.2 above comes from.

| built-in | Safari 26.6.1 (2026-08-22) | iOS 18.6.2 (2026-08-25) | shipped in |
| --- | --- | --- | --- |
| `ReadableStream.prototype[Symbol.asyncIterator]` (and `.values`) | **absent** | **absent** | never |
| `Map.prototype.getOrInsert` / `.getOrInsertComputed` | present | **absent** | 26.2 |
| `Math.sumPrecise` | not probed | not probed | 26.2 |
| `Iterator` global | present | present | 18.4 |
| `Iterator.prototype.join` | absent | absent | — (pdfjs polyfills it itself) |
| `URL.parse` / `URL.canParse` | present | present | 18.0 / 17.0 |
| `Response.prototype.bytes`, `Uint8Array.fromBase64` / `.toBase64` / `.toHex` | present | present | 18.0 / 26 |
| `Float16Array`, `Promise.withResolvers`, `AbortSignal.any`, `Set.prototype.intersection` | present | present | 26 / 17.4 |
| `DecompressionStream` | present | present | — |

iPhone 13 Pro, iOS 18.6.2, Safari 18.6, both realms — every absence above is absent in the
worker too, which is what makes the source-string arrangement load-bearing rather than
tidy. Note what the iOS column settles in the *other* direction: `Float16Array` and
`Uint8Array.fromBase64` were the rows to suspect if the baseline ever moved backwards, and
they are present at 18.6.2. The row that broke was the one already believed settled.

`Iterator.prototype.join` is absent in both measured columns, and that is fine: pdfjs's own
polyfill for it fires and works, now that the global its guard dereferences exists. The guard
was the bug, never the method. Of the rest, `Float16Array` is feature-detected by pdfjs
(`FeatureTest.isFloat16ArraySupported`, falling back to `Float32Array`), while
`Uint8Array.fromBase64` is **not** guarded — it is used for XFA images and signature
decompression, a narrow path, and the one to watch if the baseline's floor ever drops below
Safari 18.

Four things generalise beyond the specific patches:

1. **A patch has to reach both realms, and may need to land before pdfjs's module body rather
   than merely before its first call.** pdfjs runs a worker, which is its own realm and
   inherits nothing from the main thread's prototypes — and both surviving gaps are used on
   both sides (the worker iterates a `DecompressionStream`'s readable side the same way, and
   was measured missing the `Map` upsert methods too). There is
   no hook to run code before the vendor worker's own top-level body, so `ensurePdfWorker`
   builds the worker script as a Blob, which is why the polyfill is exported as a *source
   string* and not merely executed. **The obvious spelling of that Blob is wrong.**
   `<polyfill source>` followed by `import "<vendor>"` puts the patches in the module's *own
   body*, and static imports are hoisted, so the vendor worker script runs before them. The
   surviving patches tolerate that (each is needed before pdfjs's first call, and lands in
   the gap); the deleted `Iterator` one did not, because it was dereferenced during evaluation.
   The polyfill is therefore its own Blob module imported ahead of the vendor's — kept that
   way after `Iterator` left, because the inlined form was right by luck rather than design.
2. **The failure never names the missing built-in.** WebKit reports the async-iterator gap as
   `undefined is not a function (near '...value of readableStream...')` — it names the loop
   variable. It reads as a pdfjs bug, and every stack frame in it belongs to pdfjs.
3. **A chromium-only test suite is structurally blind to this class.** Chromium has all of it;
   the bug can only exist where the tests do not run. `e2e/pdf-webkit-gaps.spec.ts` closes that
   by *deleting* the built-in in chromium and asserting the viewer still works — which also
   sidesteps the fact that Playwright's WebKit will not launch on every developer machine
   (`playwright.config.ts` records the macOS 14 pin that stops it). Its reach stops at the
   page: `addInitScript` does not touch workers, so the worker half of the patch is asserted
   by nothing, and `scripts/probe-engine.ts` is what covers that realm instead. Since
   `Math.sumPrecise` bites only in the worker, it has no case in that spec; a unit test
   (`src/lib/pdfjs-webkit-polyfills.test.ts`) runs the patch in a fresh realm without the
   built-in instead.
4. **A polyfill is a claim about an engine, and claims expire.** Nothing in this repo notices
   when one goes stale, and that is structural rather than an oversight:
   `pdf-webkit-gaps.spec.ts` verifies by *deleting* the built-in, so it keeps passing whether
   or not any real engine still lacks it — the right design for a regression guard, and
   useless as an expiry check. `scripts/probe-engine.ts` is the counterpart, asking what the
   engine actually has. So **add a patch on a failure and remove one on a measurement**, never
   on an assumption about who has updated.

**So: when bumping `pdfjs-dist`, re-run `scripts/probe-engine.ts` and open a PDF in a real
Safari** — not only the smoke test in §10 above. The smoke test asserts pdfjs's API surface,
which is the coupling that pinning already protects; this is the one it doesn't. The probe
answers "what does the engine have", the real Safari answers "does the viewer work", and
neither substitutes for the other: a bump can start using a built-in the probe has never
heard of.

**And after the bump, run `scripts/upgrade-pdf-text-version.ts`, then
`scripts/integrity/check-pdf-fragment-links.ts`.** A fragment link finds its passage in freshly
extracted text on every open (§4), so a change in what pdfjs extracts shows up there first, as
a passage no longer on its page.

The same asymmetry applies to input. Anything reading `window.getSelection()` must settle on
`selectionchange` (debounced) as well as `pointerup`, and the reason is **shift+arrow
selection, which emits no pointer event on any platform.**

Touch does *not* need that fallback, which is worth stating plainly because the opposite is
widely believed and was written here once. Measured 2026-08-25 with
`scripts/remote-console.ts`, instrumenting 18 event types in the page:

| gesture | iPhone 13 Pro, iOS 18.6.2 | iPad, iPadOS 18.6 |
| --- | --- | --- |
| long-press to select | `pointerdown` → `selectionchange` (+660ms) → **`pointerup`** (+1375ms) | `pointerdown` → `selectionchange` (+741ms) → **`pointerup`** (+1155ms) |
| dragging a selection handle | 74 `pointermove` over 113px, 36 `selectionchange`, **`pointerup`** | 76 `pointermove` over 290px, 36 `selectionchange`, **`pointerup`** |
| `pointercancel` in either | **0** | **0** |

The selection handles are not opaque to the page: every `pointermove` carries live coordinates
and targets the text-layer element under the touch.

`pointercancel` belongs to **scrolling**, not selection — 5 of 5 scroll gestures produce one,
pointer events stopping at the cancel while `touchmove` keeps flowing. That is ordinary
behaviour on every touch platform, and it is the thing to expect when a gesture turns out to
be a scroll rather than a drag.

So both triggers are live on touch, and both earn their place. **`pointerup` fires on every
touch selection** — do not remove that branch as desktop-only; it is what settles a selection
promptly instead of after the debounce. **`selectionchange` fires long before it** (~660-740ms
into a long-press, against ~1.2-1.4s to `pointerup`) and is the only signal that reports a
selection *growing* mid-drag, which is what the keyboard case needs and what makes overlapping
async runs reachable — see the note just below on the generation counter.

Having two triggers instead of one has a consequence worth stating before you write the
handler: **overlapping async runs become reachable**, which a lone `pointerup` never made
them. Dragging an iOS selection handle emits a `selectionchange` per pixel while a capture
is still in flight, so the handler needs a generation counter to drop superseded results,
and must `cloneRange()` — `getRangeAt` returns the *live* range, which otherwise mutates
under the await. Anything awaited in there also needs its own `catch`: behind the capture
is a worker round trip and a parse of an untrusted PDF, and an unhandled rejection presents
as a selection captured and silently dropped, indistinguishable from the trigger never
firing. See `PdfAnnotationSurface`'s trigger comment for the implemented form.

---

## 10a. The outline (table of contents)

What `pdf.getOutline()` gives back, and what it takes to turn it into a position. Written
down because three of the four steps have a silent failure mode.

**The shape.** An array of `{ title, dest, url, count, items[] }`, nested. Two things about
the shipped types matter: `items` is typed `Array<any>`, so the generated `.d.ts` cannot
describe a tree at all (we declare `PdfOutlineItem` in `src/lib/pdf-outline.ts` instead — a
real pdfjs node satisfies it structurally), and `count` is present only for a parent, where
**its sign is the author's open/closed choice** (PDF 32000-1 §12.3.3) rather than a
count of anything we display — we carry it and do not obey it, opening two levels by depth
instead (PLAN.md §19b).

**`dest` is one of three things**, and conflating any two of them costs every entry its
position without throwing:

1. **A string** — a *named* destination, looked up in the catalog. Fetch the whole
   dictionary once with `pdf.getDestinations()`, not `getDestination(name)` per entry.
   Verified against 6.2.108 it comes back as a **`Map`** (`Catalog.destinations` builds one,
   and it survives the structured clone out of the worker); older pdfjs returned a plain
   object, so check the shape rather than assuming it.
2. **An array leading with an integer** — a page index outright.
3. **An array leading with a `{num, gen}` ref** — a page *object*, which only the worker can
   turn into an index (`pdf.getPageIndex(ref)`, one round trip each; dedupe by `num/gen`,
   since sibling entries on one page are the norm). A named destination's array almost always
   takes this form, so a resolver that only handles case 2 quietly sends everything to page 1.

**The y is in a different slot per destination type**, and there isn't always one: `XYZ` →
`dest[3]` (which may be `null`, meaning "keep the current position"), `FitH`/`FitBH` →
`dest[2]`, `FitR` → `dest[5]` (the rectangle's *top*), and `Fit`/`FitB`/`FitV`/`FitBV` carry
no vertical position at all. Missing or unusable means the page's top — which is where pdfjs
scrolls to as well, so the highlight and the jump agree rather than differing by a screenful.
It is then PDF user space (y up from the page's bottom) and has to be flipped against the
page height like every other §5 conversion.

**Don't re-implement the jump.** `PDFLinkService.goToDestination(dest)` takes any of the
three forms above and every `Fit` variant, and keeps the reader's zoom where the destination
doesn't set one. It is on `PdfViewerHandle` for this, and it is also what leaves the
history entry Back returns by (§10d). The anchoring machinery (`jumpDestinationY`) stays
for annotations, whose quads are ours rather than the document's.

**Most PDFs have no outline**, and `getOutline()` resolves to `null` for them — an ordinary
answer, not an error. The pane says so. `scripts/make-test-pdf.ts` can write one (an inline
array, a named destination, and a closed-by-default subtree) because nothing else in the repo
has one to test against.

**The side panel opens on Contents** for a document with an outline. It opens on
Annotations for a document with none, or one whose outline failed to load, since a pane
saying there is nothing to show is no place to land. The tab is derived during render
(`PdfAnnotationSurface`'s `activePane`), not set from an effect, so a reader who has picked
a tab is never moved off it when the outline arrives.

**The server's stored outline answers until the document's own does.** `getOutline()`
answers only once the document has loaded, which can take seconds, and a panel that waited
on Contents for it would hide a document's notes for that long and then change tab, on most
PDFs. The page reads whether the version has an outline from `file_version.outline`
(`hasStoredOutline`, docs/MCP.md §8) and hands it to the surface as `hasOutline`, so the
panel is on the right tab from its first paint. A version with nothing stored waits on
Contents, as it would with no hint, and the page has it read once its response is sent
(`after()`, into `pdfMetadata`). That stores the answer, so it happens once for a version
whose PDF can be read. One that can't be read stores nothing, and is tried again on every
view (TODO.md, "A PDF's stored outline").

**Four things pick Annotations for the reader**, because each needs something in that pane
on screen, and the browser can't scroll to a card in a pane that isn't displayed:

- arriving by a note's permalink, a bare-name fragment;
- arriving by a fragment that names a note on another version of the file, which lands on
  the note's entry in the list of notes on other versions (`useArrivedEntry`);
- clicking a highlight, which shows its card a frame later, once the pane is displayed;
- the selection's Annotate button, whose composer is in that pane.

The second and the last open the panel as well, where it is closed. The first and the
third change the tab and leave the panel as it is. For a highlight that is deliberate: on
a phone the panel is an overlay, and a tap on the document mustn't cover it.

On a wide screen this means a document with an outline opens without its notes in the
rail beside it until the reader picks Annotations (docs/MARGIN_NOTES.md, "The PDF rail").

**A title can hold NULs**, as a page label can, in a literal string or a UTF-16 one alike.
The stored copy drops them, for §10b's reason.

---

## 10b. Page labels

`pdf.getPageLabels()` returns what the document prints on its pages — `["i","ii","iii","1",…]`
— or `null`. Five things about it are worth knowing before touching it:

- **The array is always full length or absent.** pdfjs builds an entry per page (a page
  outside any labelling range gets `""`), so there are no holes to iterate around — but there
  *are* empty strings, and a blank page box is worse than a number.
- **Labels are not unique.** Front matter numbered 1–12 followed by a body restarting at 1
  gives two pages called "1". Resolving a label back to a page takes the first match
  (`PDFViewer.pageLabelToPageNumber`, and our page box through it).
- **Many files carry labels that are just `1…N`.** Using them changes nothing on screen, so
  `usablePageLabels` (`src/lib/pdf-page-labels.ts`) treats that set, and an all-empty set, as
  absent.
- **`setPageLabels` has to be called after `pagesinit`.** It walks `PDFViewer._pages` to put
  `data-page-label` on each page div, and that list doesn't exist until the pages are laid out
  — call it earlier and it stores the labels while labelling nothing, with no error. Same
  ordering trap as `currentScaleValue`; both are done in `completeReady`.
- **A label can hold NULs.** pdfjs passes them through from the PDF's strings, and a prefix
  padded with them puts one *mid*-label: `/P (A-\0)` gives `"A-\u00001"`. The copy stored on
  `file_version` (docs/MCP.md §8) can't keep them, because `jsonb` refuses U+0000 and one NUL fails
  the whole upload, so `extractPdfMetadata` drops every NUL rather than trimming a trailing
  run. The viewer uses its own copy as pdfjs returns it.

Anchoring, presence and geometry all keep counting **sheets** (1-based indices). A label
never enters a computation — only a rendering, and the lookup that finds the sheets a printed
page names, for a `p=` link or a citation's page ([PDF_FRAGMENT_LINKS.md](PDF_FRAGMENT_LINKS.md)
§2, "Which sheet"). PLAN.md §19c.

---

## 10c. Zoom gestures, and who gets to handle them

Pinch and ctrl-wheel resize the **document**, not the page (PLAN.md §19d). Capturing them is
per-engine, and the parts that are settled are worth separating from the part that is not.

**A trackpad pinch is not a touch event anywhere.** Chrome and Firefox report it as a `wheel`
with `ctrlKey` set — the same shape as a held ctrl — so one handler serves both, and a handler
that looks for touches will never see a MacBook or a Windows precision trackpad at all (Safari
sends its `gesture*` events instead, and no wheel at all; both measured below). Treat
`metaKey` the same way: Cmd-scroll is macOS's own page zoom, and the document takes it for the
same reason it takes the pinch.

**A wheel notch has no cross-browser size, so don't measure it — count it.** Chrome and Safari
report pixels (`deltaMode` 0): a notch is **100 on Windows at the default three-lines setting**
— measured below, at two display scalings, and *not* the 100-times-the-setting this file claimed
before anyone had measured Windows — moving with the *page* zoom and with that setting (about
33.3 px per line) but not with the display scaling, about 53 on Linux, and a few accelerated
pixels for a macOS mouse. Set to scroll by screens, Windows sends `deltaMode` **2** carrying a
*fraction* of a page rather than a pixel count at all — 1/`devicePixelRatio`, measured below. Firefox reports lines (`1`): a notch is 3 on Linux and
Windows whatever the OS setting, and **1 on macOS** (measured, below) — so even the line count
is not a constant, only the *unit* is. Any pixels-per-tick divisor therefore makes one notch worth one, three or thirty steps
depending on the machine — the shape of mozilla/pdf.js#16325, which pdf.js has left open for
Chrome since 2023 (its own viewer counts one tick per event in line mode and divides by 30 in
pixel mode). `readWheel` (`src/lib/pdf-zoom.ts`) instead treats any pixel delta of 40 or more,
any page event whatever its magnitude, and any line event of a whole line or more, as **one
notch = one tick = ×1.1**, pdfjs's own step. Below about 5
pixels with no `deltaX` is a trackpad pinch and takes the exponential; the band between is
fractional ticks, carried forward by `createTickAccumulator`. That band holds for a *slow*
pinch; a quick one sends frames of 12–72 px (measured below), so the band is only how a pinch
*opens*: `createWheelReader` keeps every pixel-mode, `deltaX`-free frame within
`PINCH_FOLLOW_MS` of a pinch frame on the exponential, whatever its size.

**Read `deltaMode` before `deltaX`/`deltaY`, always.** Since Firefox 88, a wheel event whose
deltas are read first silently switches itself to pixel mode with the lines converted — a
compatibility shim for pages that assume pixels (Bugzilla 1392460). Reading the deltas inside a
single call's argument list (`f(event.deltaY, event.deltaMode)`) is enough to trigger it, which is
why `readWheel` takes the event and reads the mode first, and why a unit test asserts the order
with getters. pdf.js hit this exact regression in Firefox 96 (mozilla/pdf.js#14476). **Measured
real on Firefox 155.0.1** (2026-09-14, macOS): a capture listener on `window` that read `deltaY`
first turned a 1-line notch into mode 0, `deltaY` −17 for every listener after it, ours
included — and 17 px is inside the fractional band, so the notch banked 0.57 of a tick and
**zoomed nothing**. On Linux or Windows the same shim yields about −51 px, which still clears
`NOTCH_MIN_PIXELS`; a Mac is where a delta-first reader anywhere on the page costs a whole
notch. Any wheel listener registered earlier in the capture chain than ours is a suspect.

**What Playwright actually delivers, measured** (2026-09-14, Playwright 1.62 on Fedora 44:
chromium 1234, firefox 1538, webkit 2336; one `mouse.wheel` per row, read on
`[data-pdf-container]` with `deltaMode` first). All three engines agreed on every row:

| sent | arrives as | document scale | page zoom |
|---|---|---|---|
| `mouse.wheel(0, -240)`, Control held | mode 0, `deltaY` −240, `ctrlKey` | ×1.10 | unchanged |
| `mouse.wheel(0, -100)` / `(0, -53)`, Control held | mode 0, −100 / −53 | ×1.10 | unchanged |
| `mouse.wheel(0, -3)`, Control held | mode 0, −3 | ×1.016 (pinch curve, at the then `WHEEL_SOFTNESS` of 200; today exp(3 × `TRACKPAD_PINCH_GAIN` / 100)) | unchanged |
| `mouse.wheel(0, -240)`, Meta held | mode 0, −240, `metaKey` | ×1.10 | unchanged |
| dispatched `WheelEvent` 3 lines / 1 page / 53 px, `ctrlKey` | as sent | ×1.10 per event | n/a (untrusted) |
| dispatched −15 px twice, `ctrlKey` | mode 0 | ×1, then ×1.10 | n/a |

The finding in that table is the first column: **Playwright's Firefox sends pixels too**, so no
run of the suite exercises Gecko's line-mode notch or the read-order shim — the line branch is
covered by dispatched events in `e2e/pdf-zoom.spec.ts` and the read order by the getter unit test.
The ratios read ×1.096–1.102 rather than 1.1 exactly because pdfjs rounds the scale to a
hundredth.

**What a real Gecko mouse delivers, measured** (2026-09-14, Firefox 155.0.1 on macOS 14.8.9,
Retina; native events posted with `scripts/macos/native-wheel.c`, read on the app's own page through
`scripts/remote-console.ts` — recipe in e2e/MACOS.md). Every row is `isTrusted`, and Firefox's
own zoom never fired: `devicePixelRatio` stayed 2, `innerWidth` stayed 966, `visualViewport.scale`
stayed 1.

| posted | arrives as | `defaultPrevented` | document scale |
|---|---|---|---|
| 1 line up, ctrl | mode 1, `deltaY` −1, `ctrlKey` | yes | ×1.10 |
| 1 line down, ctrl | mode 1, +1 | yes | ×0.91 |
| 1 line up, ⌘ | mode 1, −1, `metaKey` | yes | ×1.10 |
| 3 lines up, ctrl (the Linux/Windows shape) | mode 1, −3 | yes | ×1.10 |
| 2 px up, ctrl | mode 0, −2 | yes | ×1.013 (pinch curve, at the then `WHEEL_SOFTNESS` of 200; today exp(2 × `TRACKPAD_PINCH_GAIN` / 100)) |
| 60 px up, ctrl | mode 0, −60 | yes | ×1.10 |
| 1 line up, no modifier | mode 1, −1 | no | ×1, container scrolled |
| 1 line up, ctrl, after a delta-first listener | mode **0**, −17 | yes | ×1 (0.57 tick carried) |

So a macOS Firefox notch is **one line, not three**, and the read-order trap is not
theoretical there. Still unmeasured: a Chrome or Safari *mouse* on real Mac hardware, and
Windows with lines-per-notch changed. (The trackpad pinch in Firefox and Chromium is measured
two tables down; a magnify gesture is something no public CGEvent creates, so it took a hand on
the trackpad.)

**What a real trackpad pinch delivers in Safari, measured** (2026-09-14, Safari 26.6.1 on
macOS 14.8.9, MacBook trackpad; a capture-phase listener on `window` installed through
`scripts/remote-console.ts`, recording every `wheel` with ctrl or ⌘ and every `gesture*` event
with the viewer's `--scale-factor` beside it). A slow spread and a quick pinch, by hand:

| gesture | events | ctrl-wheel events | document scale |
|---|---|---|---|
| slow spread, ~2.4 s | `gesturestart` (scale 1.001), 60 × `gesturechange` at 27–50 ms, `gestureend` (2.058) | **0** | 1.72 → 3.52, ratio 2.04 |
| quick pinch, ~0.5 s | `gesturestart` (0.999), 3 × `gesturechange`, `gestureend` (0.836) | **0** | 3.52 → 2.95, ratio 0.84 |
| tail of the quick pinch | a **second `gesturestart`** carrying 0.836, then `gestureend` **twice**, all within 2 ms | — | unchanged |

Three findings. **Safari's trackpad pinch is `gesture*` only** — not one ctrl-wheel in 75
events — so on Safari the whole of `readWheel`, `WHEEL_SOFTNESS` included, is never on the
path; the user had set the constant to 30 and felt nothing, which is how this was found. The
scale tracks the cumulative `scale` to within pdfjs's hundredth-rounding, so before the gain
the gesture path was an exact finger-follow. And the doubled `gesturestart` in the tail is
why `onGestureStart` now takes its baseline from the event's own `scale` rather than 1:
with a baseline of 1 and a `gesturechange` after it, the 0.836 would have replayed as one more
full step out. `navigator.maxTouchPoints` is 0 on this Mac and `(pointer: coarse)` is false,
which is the discriminator `TRACKPAD_PINCH_GAIN` is gated on.

**What a real trackpad pinch delivers in Firefox and Chromium, measured** (2026-09-14, evening;
Firefox 155.0.1 and Playwright's Chromium 151 bundle — Chrome itself is not installed on this
Mac, and the bundle is the same headed Blink with the same macOS input path — on macOS 14.8.9,
MacBook trackpad, Retina; the Safari run's window-level capture recorder, `deltaMode` read first,
routed to each tab by user agent — e2e/MACOS.md). One slow spread and one quick pinch by hand in
each, pointer over the document. The browser's own zoom never fired: `devicePixelRatio` stayed 2,
`innerWidth` 966 (Firefox) and 1200 (Chromium), `visualViewport.scale` 1.

| browser | gesture | events | per-frame `deltaY` | Σ `deltaY` | fingers, exp(−Σ/100) | document scale |
|---|---|---|---|---|---|---|
| Firefox | slow spread, 1.37 s | 78 × `wheel`, mode 0, `ctrlKey`, `deltaX` 0, 5–36 ms apart | −0.10 … −2.96, every one under 5 | −71.3 | 2.04 | 0.87 → 7.43, **×8.58** (2.04³ = 8.48) |
| Firefox | quick pinch, 0.18 s | 10 × the same | +0.1, +3.4, then **+12 … +38** | +143 | 0.24 | 7.43 → 4.57, **×0.62** |
| Chromium | slow spread, 1.38 s | 73 × `wheel`, mode 0, `ctrlKey`, `deltaX` 0, 5–43 ms apart | −0.20 … −2.51, every one under 5 | −64.8 | 1.91 | 1.23 → 8.60, **×6.98** (1.91³ = 6.99) |
| Chromium | quick pinch, 0.11 s | 4 × the same | +2.1, +15, **+72**, +12 | +101 | 0.36 | 8.60 → 7.33, **×0.85** |

Not one `gesture*`, touch or non-mouse pointer event in either browser, never a non-zero
`deltaX`, and every event `isTrusted` and `defaultPrevented`. Replaying each log through
`readWheel` and `createTickAccumulator` reproduces all four ratios to three decimals
(8.48, 0.615, 6.99, 0.853), so what follows is the code's arithmetic, not a model of it.

Two findings. **For a slow pinch the wheel branch is at parity with Safari's gesture path.**
Both browsers encode the pinch as ctrl-wheel pixels whose exponential is the finger
magnification — Gecko's `−100·M` and Blink's `−100·ln(1 + M)` for Apple's per-event
magnification `M`, the same to first order (sources and the measurement against the OS's own
stream, next section) — every frame fell inside the pinch band, and the document moved by
fingers^`TRACKPAD_PINCH_GAIN`. So the gain is real on this path, not only on Safari's.
**A quick pinch overshoots the pinch band.** Frames still arrive at about 60 Hz, so a fast
gesture packs its magnification into a few large frames — 12–38 px in Firefox, one of 72 px in
Chromium — and `readWheel` reads those as fractional or whole *mouse notches*: Chromium's 72 px
frame became one ×0.91 tick, and the 12–17 px frames half a tick each, paid out on alternate
frames by the accumulator's carry. The fingers said ×0.24 and ×0.36; the document did ×0.62 and
×0.85. A quick pinch therefore zooms **less** than a slow one, and the gain never touches it.
Nothing in a large frame's shape separates it from a mouse notch except its timing — a notch
does not arrive 17 ms after a sub-pixel frame — so the fix is temporal rather than a wider band,
which would hand every accelerated mouse to the exponential: `createWheelReader` remembers when
the last pinch frame was, and a pixel-mode frame with no `deltaX` inside `PINCH_FOLLOW_MS` of
it is a pinch frame at any size, clamped per frame like every other. Every measured pinch opened
with a sub-5 px frame, and within a gesture frames were 5–79 ms apart against 1.9 s between
gestures, which is where the window's value comes from. Replayed through the fixed reader, the
two quick pinches become ×0.15 (Firefox) and ×0.48 (Chromium) against the fingers' ×0.24 and
×0.36 — the per-frame clamp now the only thing between the fingers and the document.

**What each engine makes of the OS's magnification, measured against the OS itself**
(2026-09-15, macOS 14.8.9). The fix above made Firefox "zoom a lot more than Safari", which
could have been an encoding difference or a frame-rate one. It was neither. The measurement
put the OS's own event stream beside each browser's: `scripts/macos/magnify-tap.m` logs every
magnify event's `magnification` `M` as AppKit reads it, the app's recorder logged what the
page saw, and once the two clocks were lined up every browser gesture could be checked
against the exact frames the OS delivered. Then `scripts/macos/native-magnify.c` — private CGEvent
fields found by probing, e2e/MACOS.md — posted one *identical* 20-frame pinch of `M` 0.02
(fingers ×1.486, so fingers³ = ×3.28) into all three browsers, at 16 ms and at 100 ms per
frame.

The encodings, from source. **Gecko**: `PinchGestureInput::ComputeDeltaY` (widget/InputData.cpp)
sends `deltaY = −100·M` — multiplied by the backing scale in the widget event and divided back
in `WheelEvent::DeltaY`, so the DOM value is `−100·M` on Retina too; the code comment calls
Chrome's log formula "unfortunately incorrect" because Apple's `M` is already a relative
change. **Blink**: `components/input/touchpad_pinch_event_queue.cc` sends
`deltaY = −100·ln(scale)` with `scale = M + 1` from `web_input_event_builders_mac.mm`; the
comment gives the design goal, deltas that add across frames (`f(s1·s2) = f(s1) + f(s2)`).
**WebKit**: `NativeWebGestureEventMac.mm` puts the per-event `M` on the gesture event, and the
accumulation into the DOM `scale` is in `<WebKitAdditions/EventHandlerMacGesture.cpp>`, which is
closed — so Safari's rule had to be measured.

| | sent by the OS | arrives as | measured against `M` |
|---|---|---|---|
| Firefox 155.0.1 | 129, 129, 14, 9 frames (four hand gestures) | 112, 121, 13, 8 ctrl-wheels | Σ`deltaY` = −100·Σ`M` to **four decimals**, every gesture — frames coalesced by *summing* |
| Chromium 151 | 116 frames (the one gesture not muddled by a focus fumble) | 91 ctrl-wheels | Σ`deltaY` = −100·Σln(1+`M`) within 0.7% |
| Safari 26.6.1 | 169, 60, 174, 19 frames | **28, 4, 10, 6** `gesturechange`s | `scale` = Π(1+`M`) over the *delivered* frames only: 21%, 9%, ~0%, 22% of Σ`M` kept |

The synthetic pinch, same 20 frames everywhere, on the real `/pdf/[slug]` page:

| cadence | Safari | Firefox | Chromium |
|---|---|---|---|
| 16 ms/frame | 5 frames delivered, document **×1.35** | 20, ×3.28 | 20, ×3.31 |
| 100 ms/frame | 9 frames delivered, document **×1.70** | 20, ×3.34 | 20, ×3.28 |

And on `scripts/macos/pinch-test.html`, a page with nothing on it but the recorder, to separate a
delivery policy from page load:

| handler | Safari, 16 ms | Safari, 100 ms | Firefox, 16 ms | Chromium, 16 ms |
|---|---|---|---|---|
| cheap, preventDefault | **20 of 20**, scale 1.4859 (= 1.02²⁰) | 20 of 20 | — | — |
| 60 ms of synchronous work per event | **6 of 20**, scale 1.126 | 20 of 20 | 17 wheels, Σ exact (exp(0.4) = 1.4918) | 7 wheels, Σ exact (1.4859) |
| passive, no preventDefault | 1 frame, then Safari's page zoom took it (×1.486) | | | |

Three findings. **Safari drops gesture frames a busy page can't take, and the dropped
magnification is gone.** Each delivered `gesturechange` multiplies `scale` by its own frame's
1+`M` (1.02 per delivered frame in the synthetic run, 1.02⁵ for five delivered) — nothing is
carried over from the frames WebKit discarded while the main thread was busy. An idle page gets
every frame; a page doing 60 ms of work per event gets a third of them at trackpad cadence and
all of them at 100 ms. pdfjs's `updateScale`, even with `drawingDelay`, is that busy page on a
2-core Mac at any real zoom. **Gecko and Blink coalesce by summing**, so the same load costs
them nothing: 20 frames arrived as 17 and 7 wheels whose deltas summed to the finger ratio
exactly. **So the gain was tuned on a lossy path.** `TRACKPAD_PINCH_GAIN` was set by feel in
Safari, where a busy pdfjs was delivering a fraction of each pinch; the fix above then gave
Firefox and Chromium the same gain on a path that loses nothing, and one identical gesture
moved the document ×3.3 there against ×1.35–1.7 in Safari. Nothing in the wheel branch is
wrong; Safari's gesture branch under-delivers, by an amount that depends on how busy the page
is. PLAN.md §19d records the decision to leave it. Two side findings: Firefox's own page
zoom crept to 1.084 under the 60 ms handler — Gecko stops waiting for a slow `preventDefault`
— which the app's fast handler never triggers; and Safari stops sending `gesture*` events
after the first one a page fails to prevent.

**What Windows delivers, measured** (2026-09-15, Windows 11 26200 on a Dell XPS 15 9510 with
both a precision touchpad and a touchscreen; recorded on the app's own `/pdf/[slug]` through
`scripts/remote-console.ts`, `deltaMode` read first, every listener passive so the app's own
handler saw an unaltered event). Two browsers and three `devicePixelRatio`s, which is what let
the notch rule be separated from the machine: **Vivaldi** on Chromium 152 — see the warning at
the end — on the laptop's 250%-scaled panel at **110% page zoom** (dpr 2.75), and **Chrome
152.0.7977.84** at 100% zoom on that panel (dpr 2.5) and on a 150%-scaled external monitor
(dpr 1.5). The browser's own zoom never fired in any row: `visualViewport.scale` stayed 1 and
`innerWidth` never moved.

| gesture | browser | events | per-frame `deltaY` | Σ `deltaY` | fingers, exp(−Σ/100) | document |
|---|---|---|---|---|---|---|
| trackpad, slow spread, 1.93 s | Vivaldi | 87 × `wheel`, mode 0, `ctrlKey`, `deltaX` 0, 7–38 ms apart | −0.16 … −3.61, every one under 5 | −94.26 | 2.5666 | 1.502 → 3.813, **×2.5395** |
| trackpad, slow spread, 2.88 s | Chrome | 137 × the same, 4–35 ms apart | −0.02 … −2.54 | −128.99 | 3.6326 | 1.800 → 6.547, **×3.6370** |
| trackpad, quick pinch, 0.375 s | Vivaldi | 17 × the same | +0.14 … **+24.21** | +117.54 | 0.3087 | 3.813 → 1.187, **×0.3112** |
| touchscreen, slow spread, 1.80 s | Vivaldi | 84 × `touchmove` (2 touches), **0 `wheel`, 0 `gesture*`** | — | — | — | 1.187 → 5.00 |
| touchscreen, quick pinch, 0.56 s | Vivaldi | 24 × the same | — | — | — | 5.00 → 0.893 |

One ctrl + wheel notch, up and down, at each of the three settings Windows offers:

| OS setting | browser, dpr | arrives as | × dpr | read as | document |
|---|---|---|---|---|---|
| 3 lines (the default) | Chrome, 2.5 | mode 0, ∓**100.000** | 250 | notch (≥ `NOTCH_MIN_PIXELS`) | ×1.1013 / ×0.9060 |
| 3 lines | Chrome, 1.5 | mode 0, ∓**100.000** | 150 | notch | ×1.1000 / ×0.9091 |
| 3 lines | Vivaldi, 2.75 (110% zoom) | mode 0, ∓**90.909** | 250 | notch | ×1.1045 / ×0.9054 |
| 1 line | Vivaldi, 2.75 (110% zoom) | mode 0, ∓**30.303** | 83.33 | **1.0101 fractional ticks** | ×1.1045 / ×0.9054 |
| one screen at a time | Vivaldi, 2.75 | mode **2**, ∓**0.364** = 1/2.75 | — | **0.364 ticks — nothing** | **×1, ×1, ×1, ×1, ×1** |
| one screen at a time | Vivaldi, 2.625 (105% zoom) | mode 2, ∓**0.381** = 1/2.625 | — | — | — |
| one screen at a time | Chrome, 1.5 | mode 2, ∓**0.667** = 1/1.5 | — | one notch, *after the fix* | ×1.1000 / ×0.9091 |

Four findings, and the third was a live bug.

**The trackpad gain is off on Windows, because the discriminator means something else here.**
`TRACKPAD_PINCH_GAIN` is gated on `navigator.maxTouchPoints === 0` — true on a Mac, where it
reads as "no touchscreen, so these frames are a trackpad". This machine reports `maxTouchPoints`
**10** and `(pointer: coarse)` **false**, so the two discriminators disagree and the trackpad
took the touch branch: **fingers¹, not fingers³**, in both browsers (×2.5395 against fingers of
×2.5666, and ×3.6370 against ×3.6326). Blink encodes the pinch exactly as it does on the Mac —
sub-5 px ctrl-wheel frames at ~60 Hz, no `deltaX`, no `gesture*` — so the encoding is not what
differs; only the gate is. `(pointer: coarse)` is the discriminator that would get both
platforms right, and PLAN.md §19d records why the gain was nonetheless left alone.

**The quick-pinch follow window holds on a third platform.** Frames of up to 24.21 px sit above
`PINCH_MAX_PIXELS` and below `NOTCH_MIN_PIXELS`; without `PINCH_FOLLOW_MS` they would have gone
through the `PIXELS_PER_TICK` band as 117.54/30 ≈ 3.9 ticks and zoomed ×0.69 against fingers of
×0.3087. Measured ×0.3112 — 0.8% off the fingers, inside pdfjs's hundredth-rounding.

**"One screen at a time" sends a *fractional page*, and the document did not move at all.**
Windows' third wheel setting switches Blink to `deltaMode` 2, and the delta is not 1 page but
**1/`devicePixelRatio`** — measured at three of them, 0.364, 0.381 and 0.667, each exactly the
reciprocal. `readWheel` treated a sub-1 line-or-page delta as a fraction to accumulate, on the
reasoning that "a fractional line is nothing any device is known to send", so one 10% step cost
three notches; and since `createTickAccumulator` drops its carry on a reversal, a reader
alternating in and out never reached 1.0 and the scale did not change once in five notches.
Fixed by reading a page-mode event as one notch at any magnitude — a fraction of a screenful is
still one wheel click — while a fractional *line* keeps accumulating, since Gecko is the only
engine that reports lines and does not divide by the backing scale (the Retina table above).
Verified after the fix in both browsers and at two DPRs: one notch, one 10% step, both
directions. The zoomed rows are why the fix cannot be "round 0.364 up": the magnitude is the
reciprocal of a number that moves with the monitor and the page zoom, not a constant to
special-case.

**A notch is ~100 CSS px at the default setting, and display scaling has nothing to do with it.**
100.000 at dpr 2.5 and 100.000 at dpr 1.5: the *device*-pixel count tracks the display scale
(250 and 150) and the CSS value that reaches the page does not. What does move it is **page
zoom** — 90.909 at Vivaldi's 110%, which is 100/1.1 — and the lines-per-notch setting, which is
a plain multiplier of about 33.3 CSS px per line (30.303 measured at 1 line and 110% zoom, ×1.1
= 33.33). So this file's original "100 px on Windows" was right and its "*multiplied by* the
lines setting" was not: the default *is* the multiplied value. Only that default clears
`NOTCH_MIN_PIXELS`. At 1 line a notch is 33.3 px and reaches one whole step through the
`PIXELS_PER_TICK` band instead (1.11 ticks at 100% zoom), which is the same outcome by a
different rule — and it survives only while the number stays above 30. **At 1 line and 125% page
zoom a notch is 26.7 px, 0.89 of a tick: the first notch would bank a fraction and zoom
nothing**, and the second would spend it. Unmeasured, two keystrokes away, and the reason
`PIXELS_PER_TICK` must not be raised.

> **The browser cannot be identified from inside the page.** The first pass of all of the above
> was recorded believing it was Chrome: `navigator.userAgent` says `Chrome/152.0.0.0` and
> `navigator.userAgentData.brands` lists `Google Chrome 152` and `Chromium 152`, with nothing
> naming Vivaldi. Only the user's own remark — that ctrl-minus steps by 5%, which Chrome does
> not do — revealed it, and a second pass in real Chrome then showed that Vivaldi had also been
> sitting at 110% page zoom, which had made a notch look like 90.909 px rather than 100. Every
> row above is labelled with the browser it came from, and **a browser name taken from a UA
> string is a guess wherever this file states one**.

**`preventDefault` needs a non-passive listener.** `{ passive: true }` (or the default, for
`wheel`/`touchmove`, in every current engine) silently ignores the call, so the document zooms
*and* the page does. Nothing throws; it just looks broken on a machine that isn't yours.

**`touch-action` is how the engine is told, and `none` is the wrong value here.** The container
takes `pan-x pan-y`: one-finger scrolling, momentum and the scrollbars stay native while pinch
and double-tap zoom come to us. `none` would take the scrolling with it and freeze the document
on a phone — a far worse bug than the one being fixed.

**A named scale is computed once, not maintained.** `currentScaleValue = "page-width"` resolves
to a number there and then; `PDFViewer` has no resize handling of its own (that lives in
Mozilla's viewer application, which is not what we build on — §10). Assigning the same string
back is what recomputes it, which reads as a no-op and is not. PLAN.md §19e.

**Zoom around a point, not around the scale.** `PDFViewer.updateScale({ scaleFactor, origin })`
takes `origin` as a client-space `[x, y]` and adjusts `scrollLeft`/`scrollTop` around it, which
is the whole difference between a gesture and a lurch. Pass `drawingDelay` (< 1000) during a
gesture so it restyles now and re-renders once the fingers stop.

### The part that is not settled: iOS

Safari fires its own non-standard `gesturestart` / `gesturechange` / `gestureend` alongside (or
instead of) two-finger `touchmove`, carrying a cumulative `scale`. The implementation prefers
them and stands the touch path down as soon as one arrives, or the two would compose and square
the zoom.

**Whether `touch-action: pan-x pan-y` alone stops iOS's own pinch zoom is a measurement, not a
fact to be looked up** — CLAUDE.md's standing rule, and this file already records two claims
about iOS touch behaviour that were measured false. To take it, with the phone on the LAN:

```
npx tsx scripts/remote-console.ts          # terminal A; open the printed URL on the phone,
                                           # then navigate it to a /pdf/[slug]
curl -s --data-binary '
  window.__pinch = { gesture: 0, touchmove: 0, scaleAtStart: visualViewport.scale };
  const c = document.querySelector("[data-pdf-container]");
  c.addEventListener("gesturechange", () => window.__pinch.gesture++, true);
  c.addEventListener("touchmove", (e) => { if (e.touches.length === 2) window.__pinch.touchmove++; }, true);
  "armed"' localhost:4322/eval
# …pinch the document on the phone, then:
curl -s --data-binary '({ ...window.__pinch, pageScaleNow: visualViewport.scale,
  docScale: getComputedStyle(document.querySelector(".pdfViewer")).getPropertyValue("--scale-factor") })' localhost:4322/eval
```

`pageScaleNow` still `1` is the answer that matters: the page did not zoom. A rising
`docScale` says ours did. Which counter moved says which path the engine took.

---

## 10d. History: what Back returns to

Three moves leave a browser history entry, so Back puts the view where the reader was
before them: a link the document draws, an entry in the Contents pane, and the page box.
Back and Forward between the entries put the view back to the point, at the reader's
current zoom, not just to the page. Coming back to the PDF from another page, and
reloading it, open it at the point as well. `src/components/pdf/pdf-history.ts` holds it;
`e2e/pdf-history.spec.ts` covers it.

**Which moves.** Each of the three goes through pdfjs's link service: the link layer and
the Contents pane call `goToDestination`, and the page box calls `goToPage`. Both call the
history the service was given by `setHistory` before they scroll, so those call sites know
nothing about history. `goToDestination` also leaves a focus pending on the page it went
to, which the viewer's event bus keeps from moving the view once the reader has gone on
(§10, "Traps verified against 6.2.108"). Anything that scrolls `viewer` directly leaves no
entry, and that is deliberate:

- **‹ ›** step like a scroll. An entry per click would bury every other one, which is why
  pdfjs's own viewer and the browsers' viewers leave them out too.
- A note's card, a tick on the strip, a fragment's passage, following another reader, and
  the jump on arrival by `?sel=` are all positioning, not reading moves. So are the jumps
  the banners offer: to a followed link's part, and to a fragment's passage or its sheet
  (`jumpToPage`).
- **The viewer's own opening at a `#sheet=` or `#p=` pushes nothing**, and neither does
  its jump when a fragment followed later names another sheet. The first is the arrival's
  own entry. The second is on an entry the browser made for the fragment, which the
  history takes on as below.
- **Typing in the page box the page already shown leaves no entry**, because the box
  submits on every blur.
- **The same jump twice adds one entry**, as long as the view hasn't moved from where the
  first one landed. Where it landed is measured a microtask after the entry is pushed, by
  asking pdfjs (`viewer.update()`): the link service scrolls in the same task as it
  pushes, so the view is the landing then and nothing else has moved it. pdfjs's own
  report comes on the scroll event, by when a reader who scrolls straight on has moved the
  view, and not at all for a jump that moved nothing.

**An entry is state on the page's own address; its URL never changes.** The state is one
field, `history.state.pdfView`, beside Next's own:

- `key` says which viewer wrote it: the bytes' URL and the page's address. An entry is
  put back only onto the sheets it was measured on.
- `index` is its place among this viewer's entries, from 0. A document's GoBack and
  GoForward actions read it, so neither leaves the page.
- `page`, `left` and `top` are the view: the sheet, and the view's top-left in PDF user
  space as `updateviewarea` reports it (`location.left`/`top`). An entry the browser made
  holds none of the three until it is first told where the view is.
- `dest` is the destination the jump went to, for an entry reached before its view is
  measured.
- `landed` is where that jump left the view, which is what tells the same jump made twice.

A view is put back with an `XYZ` destination with a null zoom and `allowNegativeOffset`.
That is the destination `PDFViewer` builds for itself to keep its place across a change of
scale, so the point comes back at whatever zoom the reader now has. pdfjs's own history
restores a position with the zoom it had. The entry is told where the view is three
times: as a jump lands on it, when the reader leaves it by a jump, and a second after the
view stops moving. The last is how Forward returns to where the reader scrolled to.

**A history call the browser refuses costs the entry, not the jump.** Safari throws past
about a hundred history calls in thirty seconds (`src/lib/scrub-url.ts`), and pdfjs calls
the history before it scrolls, so a throw there would leave the reader where they were. A
jump makes three calls (the entry left is told its view, the new one is pushed, and it is
told where the jump landed), each caught on its own: the view still moves, and the entry
that wasn't written is simply not there to come back to. The debounce on the settled view
is for the same limit. A view is also written only to an entry whose state holds Next's
`__NA`, and pushed only from one, so the history writes nothing Next would reload on
(below).

Writing no URL is what keeps the history out of everything else that reads the fragment:

- Going between our entries fires no `hashchange`. `PdfSurfaceClient` reads the fragment to
  decide which version to show, `use-pdf-fragment` resolves passages from it, and the
  viewer opens a sheet from it.
- An entry the history pushes puts no fragment into Next's router, which is §0's last
  mistake: it passes no URL, and Next's patched `pushState` tells the router nothing
  without one. The router does take the fragment of an entry it replays. A Back or a
  Forward onto an entry whose address has one sets its `canonicalUrl` from that address
  (`completeTraverseNavigation`), and an entry a fragment navigation made is replayed
  like any other once it holds Next's fields (below). A page loaded at a fragment's
  address starts out the same way (`createInitialRouterState`). Read from Next's source,
  that fragment goes back onto the address it came from (`HistoryUpdater`) and into no
  route's stored address: a refresh learns no route, and a server action that
  revalidates offers its address to a route already known, which keeps the one it has
  (`discoverKnownRoute`).
- No question arises of which version a `v=` should name.

**An entry the browser made is given Next's fields before anything else.** A fragment
followed inside the page makes an entry whose state is null, which Next never hears of: a
note's permalink (the time on its card), a passage link in the banner or in a note's body,
a fragment typed into the address bar. Next 16.2.11 reloads the whole page on a `popstate`
to an entry whose state is an object without its `__NA` (`onPopState` in `app-router.js`),
and its patched `pushState` copies its fields from the current entry, where a null one has
none. A view written to such an entry as it stands, or an entry pushed from it, would cost
the reader the page when they come back to it. So when the page arrives on one (`popstate`
or `hashchange`), the history writes it the fields the entry before it held, and its own
index, one past that entry's (`adopt` in `pdf-history.ts`). A fragment navigation stays on
the route, so those are the right fields, and they are what Next's own restore assumes of
an entry without them (`restore-reducer.js`). From then on it is an entry like any other:
a jump from it leaves an entry, and Back and Forward onto it put its view back.

- **It is given no view as it is made.** The fragment's own jump comes after, on the
  `hashchange`, so the view at that moment is still the one the reader left. The entry is
  told where the view is once it has rested, as any entry is, and a Forward onto it before
  then moves as its address says.
- **Only where `__NA` is among the fields the history has seen**, since that is the field
  Next's reload test reads. Otherwise nothing is written, and from that entry the viewer
  jumps as it would with no history.

**A Back or a Forward onto an entry that holds a view is restored before the `hashchange`
comes.** An entry keeps the fragment the page had when it was written, so Back across a
fragment entry changes the fragment as well. The viewer's own sheet jump and the surface's
passage jump both ask `history.restored()` and stand down. The passages are still drawn.
The answer is set as the page arrives on the entry, not read from the entry afterwards: a
passage's jump waits on its text, and by then an entry a fragment navigation made has been
told its view.

**An entry that holds a view opens there.** Coming back to the PDF from another page
remounts the viewer, and so does a reload; the entry still holds the view in both, since
Next keeps an entry's state through a history step and through its first render. So once
the pages are laid out the viewer asks the history first (`open()`), and an entry with a
view is opened at it. A fresh arrival's entry holds none, and opens as its address says.
Three jumps an arrival makes stand down for an entry opened this way: the viewer's own
opening at a `#sheet=` or `#p=`, the jump to a fragment's first passage, and the jump to a
followed `?sel=` link's first part. The passages and the parts are still drawn. The last
two ask `history.restored()`, which `open()` answers as a Back does, and which the next
arrival on an entry answers anew. So a passage link followed in the page after a reload is
jumped to like any other: what stands down is the arrival's own jump, told by the hook
that resolves the fragment (`arrival`, `use-pdf-fragment.ts`), not the first jump the
mounted viewer happens to make.

- **No view is written before `open()`.** While a document loads, pdfjs reports the view
  as the top of the first sheet. Written to the entry, that would replace the position the
  viewer is about to open at. A link followed in that moment moves the view and leaves no
  entry.
- **The view kept is the last one written**, so a reader who leaves within a second of
  scrolling comes back to where the view last rested.

**What Next does on the way.** Next's own `popstate` handler runs first, and replays a
history step on the same URL. That step keeps the entry's state
(`preserveCustomHistoryState: true`). A refresh and a soft navigation don't: each rewrites
the current entry with Next's fields only. Whether that same-URL history step fetches page
data is asserted in the spec's first test.

**All of this is read from Next 16.2.11's source, and none of it is an API**, so a bump of
`next` means reading these again (TODO.md, "The PDF viewer's history"). In
`client/components/app-router.js`:

- `onPopState` returns on a null state, reloads the page on an object without `__NA`, and
  otherwise replays the step from the entry's tree.
- The patched `pushState` and `replaceState` copy `__NA` and the tree from the current
  entry onto a state that lacks them, and tell the router nothing when no URL is passed.
- `HistoryUpdater` rewrites the current entry on every change of router state, in a
  `useInsertionEffect`, with the URL the router knows. It keeps the page's own fields only
  for a history step and the first render (`preserveCustomHistoryState`). Where the change
  is a navigation that pushes and the bar's address is not the one the router knows, it
  pushes a new entry in place of the rewrite.

And in `router-reducer/reducers/restore-reducer.js`, a step onto an entry with no tree
keeps the tree the router has, which its comment says is for a fragment followed by an
ordinary link. The history gives such an entry the tree of the entry before it on the
same reasoning: a fragment navigation stays on the route.

Three more places decide what a fragment in the router's address can do.
`completeTraverseNavigation` (`segment-cache/navigation.js`) and
`createInitialRouterState` both set `canonicalUrl` from an address with its fragment. In
`router-reducer/reducers/server-action-reducer.js`, an action that revalidates is a
navigation to the address the router knows, and one that pushes (`navigateType`); it
offers that address to `discoverKnownRoute` (`segment-cache/optimistic-routes.js`), which
returns the pattern a route already has and stores an address only for a route it is
meeting for the first time.

**A refresh costs the entry its view, and the history writes it back.** Posting a note,
editing one and tagging all end in `router.refresh()`. The history keeps a copy in memory
of the view of the entry the page is on, with the entry's index, destination and landing,
which the entry alone remembers. The copy is brought up to date by every way of changing
entry (a push here, a `popstate`, a `hashchange`), so it is only ever the current entry's.
`PdfAnnotationSurface` calls `history.keep()` when its server props change, which is how
the island learns a refresh has landed, and the view is written back from the copy then.
Left to the next time the view moves, a Back and a Forward with no scroll between would
find the entry without one and leave the view where Back put it.

**pdfjs's `PDFHistory` is not used**, for four reasons, each verified against 6.2.108:

1. With `updateUrl: true` it writes `#page=N&zoom=…` hashes. These carry no `v=`, so they
   are read as version 1 on a file with more than one. Going back and forth between them
   fires `hashchange`, so the version decision above runs again, and it can send the reader
   to another version's address. Next's `pushState` patch also copies the hashed URL into
   the router.
2. With `updateUrl: false` it restores an entry that holds no destination through
   `linkService.setHash`. That reads pdfjs's own parameters (`page=`, `zoom=`,
   `nameddest=`, `search=` with `phrase=`, `pagemode=`), or takes a fragment with no `=`
   for a destination's name or array, and reads none of ours. Back to an entry opened by
   `#sheet=` or `#p=` then does nothing. The position on such an entry is not recorded
   either, until more than fifty view updates have come (`POSITION_UPDATED_THRESHOLD`).
3. Its `reset()` writes history from its page-hide path, wherever the entry the reader is
   on is a position's and not a jump's, or there is none yet. When the viewer unmounts on
   a client navigation, Next has already written the next page's entry (in a
   `useInsertionEffect`), so the write lands on that page's entry: the PDF's position in
   its state, and with `updateUrl` a `#page=…` on its address.
4. A second after a scroll that takes the view off the sheet a jump went to, it pushes an
   entry for the position, and keeps that one up to date from then on. It does so after
   following another reader or a note's jump as much as after reading.

The replacement implements just what the link service calls (`pushCurrentPosition`, `push`,
`pushPage`, `back`, `forward`; nothing else in pdfjs reads it), and writes nothing on
unmount.

**Not covered.**

- A link pdfjs draws has an `href` like `#%5B…%5D` (`getDestinationHash`), a fragment our
  grammar doesn't read. Opening one in a new tab opens the PDF at its first sheet.
- A refresh that never reaches the surface's props leaves the entry without its view until
  the view next moves.
- **A note written on an entry a fragment navigation made, before any history step has
  come back onto it, leaves that entry behind.** Read from Next's source and not seen in a
  browser. Next's router has not heard of the fragment, so the address it knows differs
  from the one in the bar. Saving a note, finishing an edit, deleting and tagging are
  server actions that revalidate, and Next treats one as a navigation that pushes
  (`server-action-reducer.js`); `HistoryUpdater` then pushes a new entry at the address
  without the fragment, with Next's fields alone and no `hashchange`, and the
  `router.refresh()` that follows rewrites that one. The reader is a step further on than
  they know, and the first Back returns to the fragment's entry. The new entry holds no
  view and no index, because the history's copy is kept by fragment and no longer
  matches. It is told a view when the view next moves, with index 0, so a
  document's GoBack does nothing from there. An entry the history pushed from a
  fragment's entry has the fragment's address too, and goes the same way. A `router.refresh()`
  alone, with no action before it, takes the fragment off the entry's address in place.
- An entry the browser made before the viewer was listening (a fragment followed while
  the viewer's code was still loading) is taken on when a Back or a Forward first comes
  onto it, and is counted then as a navigation from the entry the reader left. Its index
  is one past that entry's whichever side it lies on, so a document's GoForward does
  nothing from it.

---

## 11. Prior art worth reading before reimplementing

- `hypothesis/client` — `src/annotator/anchoring/pdf.js` is the reference implementation of
  everything in §3–§4.
- `hypothesis/dom-anchor-text-quote`, `hypothesis/dom-anchor-text-position` — usable directly.
- `hypothesis/anchoring-test-tools` — harness for regression-testing anchoring against real
  annotated PDFs. Worth adopting the pattern even if not the tool.
- W3C Web Annotation Data Model — `TextQuoteSelector` / `TextPositionSelector` are the
  standardised versions of §2's `quote` and `position`. Staying compatible costs nothing and
  buys interoperability.

Known trap from Hypothesis's tracker: they attach highlights to a placeholder element on
un-rendered pages, and quote selectors ended up capturing the placeholder's own text
("Loading annotations…") in prefix/suffix. Never compute selectors from DOM that isn't the
real text layer — compute them from normalised `getTextContent()` output (§3), which is
available without rendering.

---

## 12. Open

- **Behaviour when the same logical document arrives with different bytes** — a new edition,
  a re-export, a copy with its embedded annotations stripped: re-anchor across editions, or
  treat as unrelated. Content-addressed storage makes the two *share* bytes when they are
  identical and stay wholly separate when they are not; nothing bridges editions today, and
  every anchor is keyed on one edition's `sha256` by construction (§4). §13 is versions of a
  file, with notes moved forward from one to the next; whether a different edition should
  be a version of its predecessor's file stays open.
- **The Contents pane's expansion default, and remembering what a reader opened** — TODO.md,
  "The PDF Contents pane forgets its expansion state". An item with enough design in it to
  act on, so it lives there rather than here.

---

## 13. Versions of a file

A file takes a new version: whoever may manage it uploads new bytes, which wait as a
candidate at their own address, and promotes or abandons them. The parts of this section, in
the order a version meets them:

- **Versions** and **Addresses**: every version has its own row and its own address, and
  what is drawn, listed, titled and linked goes by version. Every anchor into a PDF names its
  version, and a capture's write checks the version its viewer loaded.
- **The upload** and **Promotion**: the two stages of a new version.
- **Matching the pages**: a version has a page map from the version it was uploaded over,
  once a manager asks for one.
- **Placing each anchor** and **Moving a note forward**: a bulk carry moves forward every
  posted note and minted link part that places itself, and a note's author moves one at a
  time, or marks it as staying. **How the numbers were measured** is what the thresholds of
  both rest on.
- **Links into the file**: a link names the version whose sheets it counts with `v=`, and is
  carried through the page maps between that version and the version shown.
- **Earlier versions**, **Rejected designs**, **Open**, and **Checks and tests**.

Who may do each act is also in PERMISSIONS.md, "A file's versions".

Whoever may manage a file (`canUserManageFile`) may give it new bytes, which become its next
**version**. Versions are numbered from 1 and kept for good. Each stays readable, at an address
of its own, by whoever may read the file. One of them is the **latest**: the one `/pdf/<slug>`
shows, search ranks and a citation resolves on. A new note goes on whichever version its writer
is reading, the latest or an earlier one. New bytes are not writing into a PDF, so §0's
invariant 1 holds.

**Two words for a page.** A **sheet** is one of a version's pages, counted from 1. A **page**
is the one printed on it, its label. A link names a sheet with `sheet=` and a page with `p=`
(Links into the file). "Page text" and "page map" keep their names, and each is by sheet.

**Two kinds of new version.**

- **A better copy** of the same text: a new scan, or the same scan with a corrected text layer.
  The new bytes may have a different number of sheets and put the same words in different
  places. Whether a note carries is a mechanical question. Where its words are found, it
  applies.
- **A revised text**: a later draft of a paper. A sentence that survives doesn't mean a note on
  it still applies, since the author may have answered it elsewhere. Moving the note asserts
  that it does, so nothing moves without a person's judgement, and a note that no longer
  applies stays on the version it was made on.

**One operation serves both: moving a note forward.** An anchor on an earlier version is given
a target on the latest, and the latest becomes its version (Moving a note forward). A better
copy runs that in bulk, for everything that places itself. A revised text runs nothing, and
each note is moved, or not, one at a time and at any later date.

**A new version has two stages.** Moving notes is apart from both, though a promotion may
run the bulk carry:

1. **Upload**: the new bytes become the file's next version, a *candidate*, readable at once
   at its own address. Until it is promoted `/pdf/<slug>` shows what it always did.
2. **Promote**: one transaction makes the candidate the latest. Nothing holds it up. An anchor
   nobody moved stays on the version it is on, where it is still drawn, and the latest's page
   lists it under that version.

Three rules hold throughout:

- **The uploader's choice decides only what runs, and nothing stores it as a mode.** No reader
  branches on it. A reader looks at data: which version an anchor is on, and whether a page map
  has a counterpart for a sheet. Otherwise every read path gains a second behaviour that can
  fail with nothing to show it.
- **A selective move is as available after a better copy** as after a revised text, for the
  notes the bulk carry couldn't place.
- **Only decisions are stored**: the moves, the "stays here" marks, and the answers about a
  page map's runs of sheets. Where a note would go is worked out when it is asked for. So there
  is no stored proposal per anchor, nothing to rerun when an anchor or the text version
  changes, and nothing for a promotion to check under its lock.

### Versions

- **`file_version`** has one row per version of a file. It holds:
  - `file_id` and `number`;
  - what the bytes decide: `sha256`, `byte_size`, `content_type`, `page_count`,
    `page_labels`, `outline` and `filename`;
  - who uploaded it and who promoted it, with when;
  - `base_version_id`, the version that was the latest when it was uploaded. The base is
    stored, since it can't be worked out from the numbers once a version between two others
    has been abandoned;
  - `page_map`, the page map from that base, once one is stored (Matching the pages), with
    `page_map_stored_at`, `page_map_stored_by_user_id` and `page_map_carry_id`: when it was
    stored, by whom, and the bulk carry that stored it, where one did. A CHECK holds the map
    and its time together (`file_version_page_map_stored_check`);
  - `uploaded_at_update_id` and `promoted_at_update_id`, the highest `ydoc_update.id` when
    the row was made and when it was promoted: a clock for dating links (Links into the
    file). The first is never NULL, and is 0 where the log held nothing by then. The second
    is NULL until the version is promoted;
  - `abandoned_at`.

  Every file has a version 1, a file that is not a PDF included. It is made promoted, by its
  uploader at its upload, so it is never a candidate, and both its update ids come from one
  read of the highest `ydoc_update.id` in `recordUpload`'s transaction. The migration
  (`file_versions`) made one for each file that existed, from the file's own `created_*`
  values, with both update ids the highest `ydoc_update.id` whose `created_at` is no later
  than the file's.
  - **A migrated version 1 has its file's id as its own.** So `file_page_text` was re-keyed
    by renaming its column, and an anchor's version was filled from its `file_id`, with no row
    of page text rewritten.
  - **A version made since has an id of its own**, and no fixture shares the two: the e2e
    fixture makes a file through the upload's own writer. Code that passes one id for the
    other works on every migrated file, so the suite is what catches it. The compiler does
    not: both are strings.
- **`file.current_version_id` names the latest.** A version's state is read from its row: a
  *candidate* is neither promoted nor abandoned, and an *earlier* version is promoted and not
  the latest. *Promoted* means `promoted_at` is set. Who promoted it can be NULL: a migrated
  version 1 has no uploader where its file has no `created_by_user_id`, and a deleted user's
  id is set to NULL.
  - **The promoted versions are a line.** A file has one candidate at a time, so a promoted
    version's base is the promoted version before it. An abandoned version hangs off the
    line at its base.
- **A file and its first version are made in one transaction, in a fixed order**: the file
  with `current_version_id` NULL, then the version, then the pointer. The two rows name each
  other, so one of them has to be written before the other exists. One function writes them
  (`createFileWithFirstVersion`, `src/lib/file-version-data.ts`), for the upload, for
  `scripts/test-file.ts` and for the e2e fixture.
  - **The column is nullable for that step alone.** `scripts/integrity/check-file-versions.ts`
    reports a file without a latest version. Prisma types the relation as optional, so the
    readers go through one helper that throws on such a file (`latestVersionOf`,
    `src/lib/file-version.ts`), and none handles NULL for itself.
  - **The pointer is set with raw SQL**, so the file's `updatedAt` stays the one its insert
    stamped: a Prisma update would move it, and it is the date a search hit shows.
  - **The order is the search trigger's.** It runs before the file's insert, when the file
    has no version, so the update that sets the pointer is what puts the filename in the
    vector (below). A deferred foreign key, with the pointer filled at the insert, would
    leave the filename out and nothing would fire later.
  - **The pointer's foreign key is on the pair** `(current_version_id, id)`, as an anchor's
    is, so the latest is one of the file's own versions. Prisma takes a pair as a one-to-one
    relation only where the pair is unique on the side that holds it, so `file` has
    `@@unique([currentVersionId, id])`.
  - **Every pair key is `NO ACTION` on delete and on update**, the pointer's and each
    anchor's. A version's row goes only with its file, whose own cascade takes the anchors.
- **What the bytes decide is not on the `file` row.** `sha256`, `byte_size`, `content_type`,
  `page_count`, `page_labels`, `outline` and `filename` are a version's alone, and a reader
  that means the latest selects them through `current_version_id`. The compiler names a
  reader of a column that is gone. It does not find raw SQL, which breaks only when run:
  - `scripts/integrity/check-search-index.ts` builds `file_search_vector(title, filename)`
    with the latest version's filename, and keys `file_page_text` on `file_version_id`, for
    its check and its `--repair`;
  - search's two queries over `file_page_text` reach it through `file.current_version_id`
    (`src/lib/search/pdfs.ts`).
  - **A select handed to a generic helper is not checked either**, unless the helper takes
    Prisma's `SelectSubset`: `resolveFileParam` does, since a bare `T extends
    Prisma.StoredFileSelect` let a removed column through to fail at the first query.
  - `/files` sorts by size, pages and filename through that to-one relation.
  - The file's search vector holds its filename (FULLTEXT.md §3), from a trigger on
    `UPDATE OF title, current_version_id`. It reads the latest version's filename, so a
    promotion refreshes it, and so does the update that ends a file's creation.
  - `fill` (`src/lib/pdf-metadata.ts`) writes labels and an outline to the version it parsed,
    through Prisma: a `file_version` row has no `updatedAt` for the write to move.
- **Page text is keyed by version**: `file_page_text`'s key is `(file_version_id,
  page_index, text_version)`. Its functions take a version's id, as the labels' do
  (`pdfMetadata`), and one that means the latest passes `current_version_id`
  (`latestVersionIdOf`).
  - Search ranks the latest version's pages alone (`src/lib/search/pdfs.ts`), or a hit would
    come from text that `/pdf/<slug>` doesn't show.
  - The two lazy writers (`extract` in `src/lib/pdf-page-text.ts`, and `fill`) write under
    the version whose bytes they parsed, so text can't land on other bytes.
- **An anchor names its version.** `annotation` and the anchor tables have
  `file_version_id` beside `file_id`, set exactly when the row holds a PDF target (a
  `pdfTarget`, a `PDF_TEXT` selector), with a foreign key on the pair so the version is one of
  that file's. It is the version whose sheets the quads were measured on.
  - **A CHECK on each table holds "exactly when"** (`*_file_version_check`), and that a row
    with a version has a `file_id`: a pair key with a NULL column is not checked at all. Its
    selector half is `IS NOT DISTINCT FROM 'PDF_TEXT'`, since a plain equality is NULL for a
    whole-object row and a CHECK passes on NULL. `check-tag-constraints.ts` proves each, the
    pair keys and the one-candidate index by attempting the violation.
  - **The capture hands back the version with the target** (`capturePdfTextAnchor`), so a
    writer stores the pair and can't stamp another version beside those quads.
  - Each anchor table has an index on the column.
  - The column is part of the row shape the anchor tables share (`src/lib/anchors/`), beside
    the selector and outside it: a `PdfTarget` stays what the viewer measured. It is not in
    the target arc either, since a tag's target is a file and no version of it.
  - A reply has no target and so no version. It is on its root's version, is shown with its
    root, and travels with it when the root is moved. Replies nest, and `/annotations`,
    search, a reference's cited-by, mentions and a link's groups each list single rows. So
    one helper answers which version a note is on, its own or its root's at any depth
    (`noteVersions`, `src/lib/file-version-data.ts`), and every such listing goes through
    it.
  - **A root with no target is the file's, and has no version.** The panel's "Write an
    annotation..." makes one, and so does MCP's `add_note` without a quote. It is listed on
    every version's page, a candidate's included, and may be written from any of them, since
    no sheet of it was measured. No move touches it. A stored target that no longer parses
    is listed the same way.
  - A tag is on the whole file and has none.
  - A reference has none. It names the work, and a citation's page is resolved on the
    latest version's labels and text at every click (Links into the file).
- **A number is never reused.** An abandoned version keeps its row, without its bytes or its
  page text. The next number is one more than the file's rows. So version 3 of a file never
  comes to mean other bytes. An address is only as lasting as its slug: a deleted file's slug
  is free, and whatever takes it answers at `/pdf/<slug>/v/1` too.
- **One candidate per file**, held by a partial unique index on `file_id` where the row is
  neither promoted nor abandoned. An upload while one stands is refused, naming it, until it
  is promoted or abandoned. A soft-deleted file takes none, and neither does a file that is
  not a PDF.
- **Whoever may read the file may read every version of it**: the candidate, the latest and
  the earlier ones. A version has no visibility, owners or deletion of its own, so there is
  no second read rule to keep in step with the file's. Uploading a version, promoting or
  abandoning it, building its page map, answering a run of sheets and running the bulk carry
  take `canUserManageFile`. Uploading a version is also open to a bot whose person manages
  the file (`canUserUploadFileVersion`, The upload). Moving one note is its author's alone
  (Moving a note forward).
- **A new note or link part goes on the version it was made on**: the latest, or an earlier
  version from its own address.
  - **A candidate takes none**, since abandoning it removes the sheets the anchor was
    measured on. Nothing is kept against a candidate but its page map.
  - **A note on an earlier version stays there until it is moved.** It is drawn at its
    version's address and listed wherever a note is (Addresses), and every other version's
    page lists it under its version.
  - **A capture names the version its viewer loaded and the address it loaded it from**, and
    the write checks them inside the transaction that inserts, with the file row locked: a
    posted note, a draft opened on a selection, a part added to a link, and MCP's
    `anchorPdfQuote`.
    - **From `/pdf/<slug>`, the version must still be `current_version_id`.** A viewer left
      open there across a promotion still shows the old bytes and isn't told, and its writer
      means the latest. Its capture is refused with a reload message, as the schema gate
      refuses a stale tab, rather than landing on an earlier version unseen.
    - **From `/pdf/<slug>/v/<n>`, the version must be promoted.** Its page names its version
      in its title, whatever the version's state (Addresses). A candidate isn't promoted,
      and neither is an abandoned one, so a tab left open on a candidate across its
      abandoning is refused too. Its page text is gone, and the capture would otherwise keep
      the quads and drop the quote.
    - **A target given to a note being moved is not a capture.** It takes the checks of a
      move (Moving a note forward, "Writing a move").
    - **One function makes the check** (`assertCaptureVersion`,
      `src/lib/file-version-data.ts`), and each writer calls it in its own transaction:
      the draft's insert, the post's settle (`writeSettledBody`'s `before`), the tray's
      insert, and `mintLinks` and `addLinkParts` for MCP.
    - **The lock is `FOR SHARE`.** It conflicts with the update a promotion makes to
      `current_version_id`, which then waits for the capture, and not with another
      capture's, so two readers annotating one file don't queue behind each other.
    - **The PDF surface gives its composers the origin through a context**
      (`pdf-capture-context.tsx`), since they are the doc side's too and take no PDF props.
      A capture that names none is refused with the reload message: a tab whose bundle
      predates the check can't say which version it shows.
    - **A reopened draft keeps the version it was opened on**, and is posted from that
      version's page and no other: the post names the page's version, and one that differs
      from the draft's is refused. "Your private notes" links such a draft to its version
      in place of offering Edit.
    - **A draft moved while its composer stood open is not posted back where it was.** A
      draft is in its author's worklist, so another tab can move it to a later version
      while the tab that opened it still holds its selection. A post writes the draft's
      target and version with its body, so in the post's transaction, behind the capture's
      lock, the draft must still be on the version the post names
      (`assertDraftOnVersion`). Otherwise it is refused, naming the version the note is
      now on, and the draft is left whole. Unchecked, the post would put the row back on
      the version it left with its history saying it had reached another.
    - **A post refused for its version leaves the draft whole**, and says so in its answer
      (`captureRefused`, `PostAnnotationResult`). One caller discards a draft it could not
      post: the composer, when another draft is reopened over the one it holds, on the
      grounds that only an empty draft fails. A refusal over the version is not that, so
      the draft is kept there, listed under "Your private notes".
    - **MCP's claim is the address it was given**: a version's own, or the bare one, which
      means the latest and is refused once it no longer is. A candidate is refused before
      anything is measured, and again by the check.
    - **A comment's quotation of a PDF stamps the latest** and makes no claim: its gate is
      shut (`canQuoteTargetInto`), and it joins the others when it gains a writer.

### Addresses

- **`/pdf/<slug>` shows the latest version. `/pdf/<slug>/v/<n>` shows version n, whatever
  its state**: a candidate, the latest or an earlier one. It never redirects to the bare
  address, so a link to version 2 still shows version 2 after version 3 is promoted.
  `/pdf/<slug>/v<n>` redirects to it.
- **The page of a version that is not the latest says so in a banner**: which version it is,
  when it and the latest were uploaded, and the time between them in the largest unit that
  fits (years, months, days, hours, minutes or seconds), rounded to the nearest, with a link
  to the latest. A candidate's banner says it is not yet the latest (`PdfVersionBanner`).
  - **An earlier version's banner says where a note made there is, and what moves it**: "A
    note made here is on version 1 until it is moved to version 2: by its author, from that
    version's page, or by a manager's carry of the notes that place themselves there. Its
    author can mark it here as staying."
  - **A candidate's banner says it takes no notes and no link parts until it is the
    latest**, and shows whoever may manage the file what a promotion would do, with the two
    acts that end its waiting (The upload).
- **`/files/<slug>/v/<n>`** is a version's download page, and `…/download` its download. A
  download is saved under the version's own `filename`, so two versions uploaded as
  `book.pdf` both save as `book.pdf`. The download redirects to the byte URL with `&v=<n>`,
  and the route takes the filename from that version once it has checked that the version
  holds the hash. Without `v`, the newest version holding the hash names the download. So
  the same bytes uploaded twice under two names each save under their own.
- **The byte route serves the hash its URL names** (`/api/files/<id>/<sha256>`) when a
  version of the file that is not abandoned holds those bytes, `immutable`. Any other hash
  answers 404, never the current bytes. So a viewer open on one version reads that version's
  bytes for as long as it is open, never splicing another's in by range.
- **A version has no slug.** A renamed file's old slug redirects, and the
  redirect keeps the rest of the address: `/pdf/book/v/1` goes to `/pdf/barfield/v/1`. A file
  restored as `book-2` has `/pdf/book-2/v/1`.
- **An abandoned version's address answers with a page that says so**, to whoever may read
  the file (`PdfAbandonedVersion`): which version it was, that it was abandoned and when,
  and a link to the latest. Nothing of the viewer is mounted there, since the version has no
  bytes. A number the file never had answers 404.
  - **The link carries the fragment over.** `/pdf/book/v/2#sheet=49` offers
    `/pdf/book#sheet=49&v=2`, which the latest's viewer resolves as it does any link that
    names an abandoned version (Links into the file). The server never sees a fragment, so a
    client component completes the link, stamping each page that has no stamp of its own
    (`stampFragment`). A fragment that names no page, a card's name, goes over as it is.
  - MCP's `read` of such an address answers the same: the version is gone, and where the
    latest is.
  - **It has no download.** `/files/<slug>/v/<n>` and its `…/download` answer 404 for an
    abandoned version, and the byte route serves no hash that only an abandoned version
    held.
- **The viewer is mounted per version.** `PdfSurfaceClient`'s `key` is the version's id. A
  client navigation between two versions of one file (the banner's
  link to the latest, the version list, a link's parts on two versions, a link sent to the
  version it names) then mounts a new surface. Keyed on the file, the old surface would stay,
  with one version's viewer, ready flag and once-only jump on the other's page.
- **A version that is not the latest is called `<title>, version <n>`**, on its page and
  wherever a note on it is listed: `/annotations`, search, a reference's cited-by, mentions,
  MCP's threads and a link's groups. Each links the note at `/pdf/<slug>/v/<n>`, and so does
  the email a raise would send, a path switched off (docs/ANNOTATIONS.md, "Raising sends no
  mail"). The compiler finds no link built from a template string, so
  each goes through one helper that takes the version: `pdfPath` for the address
  (`src/lib/file-version.ts`), with `pdfNoteContainer` for a listing's title and address
  together. One that is missed lands on the note's entry and not its card (below).
  - **A link's group names the versions its parts are on wherever one of them is not the
    latest**, the latest included: "Book, versions 1 and 2". Naming only the earlier one
    would read as though every part were on it. A file whose parts are all on the latest
    keeps its bare title. `linkPartsVersions` is the one rule for that title and for where
    the link lands, for the landing route, `/links` and MCP.
  - **The raise email, while switched off, links the version's address with no card
    fragment**, as it linked the file's.
- **A version's own address always names its version**, the latest's included. The page at
  `/pdf/<slug>/v/<n>` is titled `<title>, version <n>` whatever the version's state, and
  says "the latest" beside it, in the viewer's toolbar, while it is. A tab left open there across a promotion writes
  its notes on the version it shows (Versions), and its title has said which. The bare
  address names none, which is why a capture from it is refused instead.
- **A `/link/<id>` landing on a PDF part goes to the part's version.** Where a link's parts in
  one file are on several versions, it goes to the newest of those, the latest wherever a
  part is on it, and the viewer's banner names the parts on the others, each linked at its
  own version (`/pdf/<slug>/v/<n>?sel=`). The file stays one group, so a link that went
  straight into the PDF before a promotion still does after it.
- **What is drawn on a page is one version's.** Three sources of stored targets are drawn,
  and each is narrowed to the version shown:
  - **the notes**, which reach the surface by two paths (the page's `pdfAnnotationEntriesFor`
    and the `loadPdfAnnotationEntries` action), both through one query that takes the
    version;
  - **a followed link's parts**, which the surface picks out of the link by file id, in the
    browser;
  - **the open link's parts**, from the client store, picked the same way.

  The last two are another table's rows, filtered in the browser, so `AnchoredLinkPart` and
  `OpenLinkPart` carry `fileVersionId` and the surface compares it with the version it shows.
  This is the read where a missed filter fails silently, drawing a note or a part over other
  ink. No integrity check can see a filter in the browser, so the e2e covers each of the
  three (Checks and tests).
- **An anchor nobody moved is never drawn over the wrong ink.** It keeps its target and its
  version, and is drawn on that version's sheets, where its quads are still right. That
  matters most for a rectangle selection, which the viewer can never report as orphaned (§4:
  it has no quote to check).
- **What is listed is the file's.** Every version's page lists the file's notes that are on
  other versions, under the version each is on. Each entry links the note at its own version
  (`/pdf/<slug>/v/<n>#<card>`), and carries its card's fragment id and its replies'.
  - **A card's link finds its note from any address of the file.** `/pdf/<slug>#<card>` is
    what `/annotations`, MCP's answers and every body written before a second version hold,
    and `/pdf/<slug>/v/<n>#<card>` what an email sent before a note was moved holds. Either
    lands on the card where the note is on the version shown, and on its entry otherwise.
    MCP's `read` of a card's URL answers the thread on whichever version holds it, and names
    that version.
  - **The viewer's own drafts** ("Your private notes") are listed on every version's page,
    each naming the version it is on and linking there, so a draft on an earlier version is
    on the page its author opens.
  - **The viewer's own notes on earlier versions are their worklist**, with what moves them
    (Moving a note forward). On the latest's page it is the first part of this list, inside
    the same box, and a note listed there is not listed again below it.
  - **An entry says what is known of its note** (`noteStandings`,
    `src/lib/file-note-move.ts`; `EntryStanding`): "Moved to version n" where the note left
    this version by a shown move, and, to the note's author alone, that they marked it as
    staying, with the control that takes the mark off.
  - **MCP's threads on the bare address** answer the latest version's and then those on other
    versions, each naming its version, as the page does. Filtered to the latest alone, a
    RAISED note on version 1 would leave the reply queue. On a version's own address they
    answer that version's, with the notes that have no target.
    - **The parts of links into a file are listed the same way** (`include: ["links"]`), and
      a thread's or a part's page and label are its own version's.
    - **`read` of `/annotations` keeps one head per file**, and a thread on a version other
      than the latest names it in its group.
- **`PdfMetadataPanel` lists the versions**, once a file has a second, each with its state,
  who uploaded it and when, who promoted it and when, a download link and a link to its page
  (`PdfVersionList`). It is the same list for every reader, a manager included. Versions are
  in no listing of files, since they are not files.
  - **What a manager does with versions is on the file's manage page** (§14, "What the page
    holds", item 6), which the pane links at its top for a manager alone: the upload
    (`PdfVersionUploader`), a candidate's promotion and abandoning (`PdfCandidateActions`),
    and, for each earlier version:
    - the number of posted notes and of minted link parts still on it (`postedNotesByVersion`
      and `mintedPartsByVersion`), with the bulk carry where it has either (`PdfCarryActions`;
      Moving a note forward);
    - a link to its map page, with the number of questions open on its map;
    - each carry that moved notes to it, under the version it moved them to: when it ran, how
      many it moved, and whether its moves are shown, with the control that shows or hides
      them together (`PdfCarryRecord`, from `carriesOf`).
  - **The viewer computes none of it.** Each version's base and its map's numbers are left
    out of the summaries a page sends anyone who may not manage the file. The map itself is in
    every reader's page, since the viewer carries links with it (Links into the file).
- **MCP's `read` takes `/pdf/<slug>/v/<n>`**, and the latest without it. Its byte route
  (`/api/mcp/files/<id>`) takes no hash. It serves the latest version's bytes, and with
  `?v=<n>` that version's.
  - **A fragment in the URL is read by the viewer's rules** (Links into the file): an
    unstamped `#sheet=50` on the bare address is the first version's sheet. The tool's own
    `sheet` argument is a sheet of the version read. The two can be the same number and
    different sheets, so once a file has a second version each sheet a read answers by
    sheet (`sheet`, `sheets`, `page`, an outline entry's pages, a page link) carries `link`,
    its stamped form. A quote's occurrences (`around`) and a fragment link's passages name
    their sheets without one, beside the `url` of the version read. A fragment the page maps
    carry is answered where it lands: each carried passage says the version it was read from
    (`carriedFrom`), and the answer's `note` says so where the sheet's number changed. One
    that can't be carried is answered on the version it names, and the `note` says why: no
    page map joins the two, or its sheet has no counterpart and its words don't occur
    exactly once in the version read (`readPdf`, `src/lib/mcp/read/pdf.ts`).
    - **The fragment decides the version only where it decides what is read.** A read that
      passes `sheet`, `sheets`, `page`, `entry` or `around` is of the version its address
      names, whatever its fragment says.
    - **A link whose passages name different versions is refused**, to be read one version
      at a time. One whose version is abandoned, or was never the file's, is looked for by
      its words alone in the version read, and each passage found says so (`foundBy`).
  - **`add_note`, `create_link` and search's `within` take a version's address** as `read`
    does. A note or a part on a candidate is refused, as from the viewer.
- **The presence channel is per version**, so a reader following a presenter is never led to
  a sheet of other bytes. It is named by the version's id (`ydocIdForFileVersion`:
  `ydoc:pdf:<version id>`), so a migrated version 1 keeps the name its file's channel had,
  and the token route takes `?v=<version id>`.
- **A passage a fragment link misses is looked for in the version shown**
  (`locateFragmentMisses`), whose sheets the viewer has already looked on.

### The upload

`PUT /api/files/<id>?filename=…` (`src/app/api/files/[id]/route.ts`), a Route Handler for
the upload's reasons (§2a), sent through /files' own sender with its 413 and
severed-connection messages (`sendFile`, `src/lib/upload-client.ts`, which `FileUploader`
and `PdfVersionUploader` share). It runs `stageUpload`, extracts as any upload does, and
makes the version row with its page text (`recordVersionUpload`). It refuses anything but
a PDF. `stageUpload` checks only the uploader's role, so the file's own checks come before
the body is stored (`assertMayUploadVersion`): whoever uploads may manage the file, it is a
live PDF, and no candidate stands. Each is made again under the file row's lock when the
row is written, since the body can take a minute to arrive: an owner taken off the file
meanwhile uploads nothing.

- **A body refused by those checks is received and dropped, never left unread**
  (`discardRefusedBody`). A response sent over a request nobody read closes the connection
  under it, and the sender gets a reset where the refusal should be: a severed connection
  in the browser, which the uploader blames on a proxy. Nothing is written or parsed, so a
  refusal costs the transfer, up to the upload limit, and no disk.
- **A file the uploader can't read answers as one that doesn't exist** (404), and one they
  can read and not manage answers 403.
- **The file row is locked `FOR UPDATE` for the write** (`lockFileRow`), as it is for a
  promotion and an abandoning, so two of the three on one file run one after the other: a
  version's number is one more than the file's rows, and "no candidate stands" is true for
  one of two uploads. The partial unique index still refuses a second candidate, and the
  upload answers that as a conflict.
  - **Each of these transactions may wait a minute for its locks**, where Prisma's default
    gives up after five seconds: another upload's insert of a large book's page text holds
    the file row, or the hash, for longer than that.

**MCP uploads a version through its own byte route**, `POST
/api/mcp/files?versionOf=<file id>&filename=…`. The `upload` tool answers that URL when it is
given the file's address (`versionOf`). Both routes are wrappers around one function in
`src/lib/file-ingest.ts` that takes an `Actor` (CLAUDE.md, "A write the UI and the MCP server
share"), so the checks are the same ones.

- **A bot may upload a version of a file the person it works for manages**, as well as of one
  it manages itself (`canUserUploadFileVersion`, `src/lib/file-authz.ts`).
  `canUserManageFile` is asked a second time with the person's id and the bot's own role
  (`user.works_for_user_id`, PERMISSIONS.md "Bots"). So the bot borrows its person's place
  among the file's owners and not their role, and a bot's token still acts with the bot's
  role: `stageUpload`'s role check is the bot's own, and a bot never outranks its person.
  Otherwise a file its person uploaded in the browser would refuse the bot that corrected
  its text. The rule is this upload's alone, and nothing else a manager does passes to a bot
  by it: a bot can't promote the candidate it uploaded.
  - **The bot may so name a PRIVATE file it can't read.** A file only its person owns is
    not the bot's to read, and the upload's rule is what answers for it: the `upload` tool
    and the route take the file by that rule, and its other tools still answer `not_found`
    for the candidate's address it is given back.
- **It answers the candidate's address and number**, or "unchanged".
- **`title`, `issuerOnly` and `duplicate` are a new file's**, and are refused beside
  `versionOf`.
- **A repeat is keyed as any upload's is**, on the bytes' hash and the parameters
  (MCP.md §5). A retry answers the candidate the first request made, where it would otherwise
  be refused for the candidate standing: `already_done`, with that answer as its `result`.
  - **So this route leaves "no candidate stands" to the write.** Refused before the body is
    read, a retry would never reach its key, which is the bytes' hash. The other checks are
    still made first.
  - **The key also holds which version was the latest and how many had been abandoned when
    the upload began** (`uploadGeneration`). A retry sees what the first request saw, since
    an upload changes neither. The same bytes sent again after the candidate was abandoned,
    which is how a wrong choice at the upload is put right, or after another version was
    promoted, which is how an earlier version is restored, are a new upload. Keyed on the
    bytes alone they would be answered for a day with a candidate that is gone.
- **It makes a candidate and nothing more.** It builds no map and promotes nothing. Saying
  that two versions hold the same text, and making one the latest, stay a person's acts on
  the file's manage page (Open).

What follows holds through either route, but for the first, which is the manage page's
alone: MCP's upload is asked for no kind and asks for no map.

- **The uploader says which kind of new version it is**, by which of two boxes on the file's
  manage page it is chosen in or dropped on: "A better copy" or "A revised text"
  (`PdfVersionUploader`; §14, item 6). For a better copy the page asks for the page map as
  soon as the upload has answered (`POST /api/files/versions/<id>/map`; Matching the pages),
  so the candidate's card can show what would carry. For a revised text nothing more runs.
  The answer itself is not stored. What is there afterwards is a candidate with a page map
  or one without, and a manager may ask for the map later, on the candidate's card or its
  map page. The map is a request of its own either way, since building one can take longer
  than an upload should wait.
  - **The upload answers the candidate's id** (`versionId`) beside its number, which is what
    the map's request names.
  - **A map that fails to build is said on the candidate's card**, which offers to build one
    again. The candidate is there whatever became of its map.
  - **A success stays on the manage page**, which refreshes and shows the candidate's card.
- **Bytes identical to the latest version's** answer "unchanged" and write nothing. That is
  asked under the file row's lock, so bytes a promotion has just made the latest are
  unchanged too.
- **Bytes identical to an earlier version's, or to another file's,** make a version as any
  others do, sharing the blob on disk. Going back to an earlier scan is therefore an ordinary
  new version.
- **MCP's upload of bytes a readable file already holds** (`recordUpload`'s `reuseReadable`)
  answers with that file only where its latest version holds them. Bytes that only an earlier
  version holds make a new file, since the file found would show other bytes.
- **Whether bytes are still referenced** is counted over the `file_version` rows that hold
  them and are not abandoned, a deleted file's included.
- **The candidate's card on the manage page shows its managers what a promotion would do**
  (`PdfCandidateActions`; `candidateFactsFor`, `src/lib/file-version-candidate.ts`). The
  candidate's own page in the viewer, where it is looked at first, says in its banner that
  it is not yet the latest, and links its managers to the card:
  - **the page map**, where it has one, in numbers: sheets paired, removed and unmapped, and
    the runs of sheets with a question open, with the map itself under the card, sheet by
    sheet, where they are answered (§14, "A version's page map, sheet by sheet");
  - **what would carry**, where it has a map, worked out when it is asked for and not
    stored: how many posted notes and link parts place themselves, from which versions, and
    which would stay. Without a map the card offers to build one;
  - **a warning when the candidate has no usable labels**: every citation of the file takes
    its page as a sheet number of the latest version (Links into the file). A scan from a
    pipeline that can write `/PageLabels` is better given them before it is uploaded;
  - **a warning when either version has no usable labels and citations already name a page
    of the file.** A version that moves the sheets misdirects them. It counts the citations
    in bodies the manager may read: the citation chips of docs, notes and comments that
    cite one of the file's works at a page, and a post's frozen links to
    `/references/<key>/p/<page>`, each kind through its own read rule and found by the
    `citation` table, so only the citing bodies are read;
  - **Promote** and **Abandon**, and **Promote with the carry** where the candidate has a
    page map and something would move. Without a map the carry is not offered: whoever said
    "a revised text" at the upload is then two deliberate acts from moving everyone's notes,
    not one click.

  And of how it does so:

  - **What would carry is asked for after the card mounts**, of a Route Handler (`GET
    /api/files/versions/<id>/promotion-carry`), since working it out reads sheets and takes
    seconds. It is asked again whenever the map changes: built, or a run of it answered or
    un-paired (§14, item 6).
  - **A refusal comes back as an answer, not a throw** (`promoteVersion`, `abandonVersion`,
    `src/app/actions/files.ts`): a production build hides a thrown error's message from the
    browser, and "that version was abandoned" is what the manager needs to read.
  - **A success refreshes the manage page**, which is server-rendered behind no `ssr: false`
    boundary, so the refresh shows the file's versions as they now are.
- **Abandoning** a candidate (`abandonFileVersion`, `src/lib/file-manage.ts`) marks its row,
  and deletes its page text and its bytes, unless another row holds them. The row keeps its
  labels and its page map, so a link written against it can still find its sheet (Links into
  the file), and its address says where the latest is (Addresses).
  - **The delete and an upload take one lock on the hash**, an advisory lock held to the end
    of its transaction, as a slug's claim is (`lockFileHash`, `src/lib/file-version-data.ts`,
    in a key space of its own beside `lockFileSlug`'s). An upload that finds its bytes
    on disk keeps them and stores nothing (`storeUploadStream`'s `deduped`). So the same file
    uploaded again beside the abandoning, which is how a wrong choice at the upload is put
    right, could otherwise make a row whose bytes the abandoning has just removed.
    - **An upload takes it in the transaction that inserts its row**, a file's first version
      or a later one, and checks there that the blob is on disk (`assertBlobStored`).
      `storeUploadStream` decides `deduped` with no database, seconds before the row is
      written, so the lock can't be held from that decision. An upload whose blob is gone by
      then is refused, to be sent again (409).
      - **Bytes gone before the parse are refused the same way**, and never as a damaged
        PDF: the parse reads the blob too, ahead of the transaction (`readStaged`).
      - **A file row is locked before a hash** wherever a transaction takes both, so no two
        of them wait on each other.
    - **The abandoning counts the other rows holding the hash and removes the blob before it
      commits**, still holding the lock. Removed after the commit, the blob could go from
      under a row an upload has just written. A commit that fails after the removal leaves a
      candidate without bytes, which the integrity check reports (Checks and tests) and a second
      abandoning clears.
    - **`discardStagedUpload` counts and removes under the same lock.**
  - **Promoting and abandoning name the version**, and check under the file row's lock that
    it is still the candidate (`lockCandidate`). Otherwise a manager's click lands on a
    candidate another manager uploaded since, which they never saw.
- **A candidate waits with its file.** Deleting the file leaves the candidate as it is.
  Promoting and abandoning are refused while the file is deleted.

### Matching the pages

A **page map** is between a version and its base. It gives each sheet of the base a sheet of
the version, or none. One sheet pairs with one sheet: no two sheets of the base share a
counterpart. The map is one JSON value on the version's row, and is read in both directions.
The row records who stored it and when, and the carry that did, where one did (Versions).

**Three modules hold it**, split by what each may import:

- `src/lib/pdf-page-map.ts` is the map's shape and its readers, and is safe in a browser:
  `parsePageMap`, a sheet's counterpart in either direction (`counterpartOf`,
  `counterpartBack`), the carrying of a sheet through the maps between two versions
  (`mapsJoin`, `carrySheet`), the answer to a run of sheets (`answerRun`), the numbers a
  candidate's card shows (`pageMapNumbers`) and what the integrity check reports
  (`pageMapFaults`).
- `src/lib/pdf-page-map-pairing.ts` is the rules that pair the sheets (`pairSheets`), pure.
- `src/lib/pdf-page-map-build.ts` is the server's half: what reads a version's sheets
  (`sheetFactsOf`), works a map out and stores nothing (`workOutPageMap`), and stores one
  (`storePageMap`, `storeRunAnswer`).

What draws a map on its page (`pdf-page-map-rows.ts`, `pdf-page-map-view.ts`) is §14's, "A
version's page map, sheet by sheet".

**The value is `{ from, to, sheets, runs, blank }`** (`PageMap`): how many sheets the base
and the version have; for each sheet of the base, the sheet of the version it is, or that it
is removed or unmapped; the questions asked about runs of sheets, each with its answer; and
which sheets of each side are blank.

- **Every reader takes a stored value through `parsePageMap`**, which checks its shape and
  that no sheet it names is past either version's last. A value that fails is read as no
  map, and the integrity check reports it.
- **No constraint says a version with a map has a base.** The base's foreign key is set to
  NULL as a file's rows are deleted, which such a constraint would refuse. The integrity
  check reports a map without a base (Checks and tests).

**A map is stored by a deliberate act, and once**:

- the upload of a better copy;
- a manager's asking for it, on a candidate's card or on the map page of any version that
  has none (`buildFileVersionMap`, `src/lib/file-manage.ts`, through `POST
  /api/files/versions/<id>/map`);
- a bulk carry that is run, for each version on its way that has none (Moving a note
  forward).

A version uploaded as a revised text has no map until one of the last two happens. A look at
what a carry would do stores none: it works on maps it builds and throws away
(`workOutPageMap` writes nothing).

- **Storing a map says the two versions hold the same text.** It moves no note. What it
  changes at once is where links land: a link that names one of the two versions is carried
  to the other from then on, and no longer opens the version it names (Links into the file).
  The page that offers to build one says so.
- **It is written only where the version has none**, with the file row locked
  (`writePageMapIfNone`), so two requests can't each store one. A later carry reads the map
  as it stands, with the answers its runs have been given. Nothing rebuilds one or takes one
  away (Open).
  - **A stored value that can't be read is not "none".** Every reader takes it for no map,
    and a write over it would be a second map, with whatever answers the first held lost.
    So building one there, and a carry that would, are refused, and the integrity check
    names the version (`map-unreadable`).
- **A deleted file takes none**, and no answer to a run, as it takes no promotion.
- **An abandoned version takes none.** The working-out refuses one (`workOutPageMap`), and
  `storePageMap` checks again under the file row's lock, which abandoning holds: the first
  check can pass a moment before the abandoning deletes the version's page text, and the map
  would then be worked out from no text and stored on a version that links stamped with it
  are carried through.

**The map's page is `/pdf/<slug>/v/<n>/map`**, for whoever may manage the file. A reader
who may read the file and not manage it is shown "Forbidden" there
(`pageMapViewFor`, `src/lib/pdf-page-map-view.ts`). It shows:

- **a link back to the file's manage page**, which is where it is reached from;
- **where there is no map**, what building one means, and the button that builds it
  (`PdfMapActions`);
- **the map in numbers**, with who stored it and when, and whether a carry did;
- **the bulk carry**, below a promoted version's numbers, started on the map's base. A
  candidate's map page says that its promotion carries, from the manage page;
- **every sheet of the base in rows**, each run of sheets one row with its question's card:
  the sheets proposed beside what they would replace, and its answer or the two buttons
  that give one (A run of sheets, below; §14, "A version's page map, sheet by sheet").

An act there refreshes the page, which is server-rendered: the rows and the numbers change
in place. The bulk carry is keyed on the map's answers, so after an answer it offers its
first step again, since what it showed was worked out through the map as it stood.

It is built from each version's stored page text, at the current text version where the
version has it and at the greatest it has otherwise, as the fragment check reads (a skeleton
barely depends on the text version). Only a sheet without text has its document opened, for
rules 4 and 5. It is built in order of trust:

1. **By label**, where both versions have usable labels (`usablePageLabels`). Each sheet maps
   to the sheet with the same label, each version's own labels read as a `p=` reads them
   (`sheetsLabelled`). A label on several sheets maps the k-th sheet carrying it in the base
   to the k-th in the version, when both have the same number of sheets with that label.
   **A sheet the labels give no one counterpart goes on to rules 3 to 5**: one whose own
   label is empty, which has none to match by, as for `p=` (PDF_FRAGMENT_LINKS.md §2, "Which
   sheet"); one whose label no sheet of the version carries; and one whose label the two
   versions carry on different numbers of sheets. The labels say nothing there, so the text's
   answer is taken without a question.
2. **Checked by text.** Where both sheets have text, a label's answer stands only if the two
   sheets' skeletons (PDF_FRAGMENT_LINKS.md §4) largely agree. Where they disagree neither
   answer is taken, since the new version may exist to correct the labels: the sheet is left
   unmapped, and rule 3's alignment proposes its counterpart for a person to accept (A run of
   sheets, below).
   - **A sheet without text is checked by its neighbours**, and so is a pair of which only
     one sheet has text. It keeps its label's answer where the nearest sheets before it and
     after it whose label's answer the text checked both kept theirs. A neighbour with text
     and no answer from its label says nothing, and is passed over. Where either lost its
     answer, the sheet joins that run, and the alignment proposes its place by rule 5, even
     where the sheet's own label gave it no counterpart. Otherwise one plate in a stretch of
     shifted labels would keep a wrong answer and split the run in two.
3. **By text**, where labels can't decide: a version without them, with them on one side
   only, or a sheet rule 1 passes on. The two sequences of sheets are aligned as a diff
   aligns lines, on the similarity of their skeletons. A sheet takes the alignment's
   counterpart unless a label has already given that sheet to another.
   - **The alignment is a diff over the sheets, not every sheet against every sheet**
     (`alignInOrder`: Myers's O(ND), with each sheet's runs of letters counted once). A book
     of 450 sheets is otherwise 200,000 comparisons. It asks the same question of two sheets
     as `sheetsAlike` does and gets the same answers, which a unit test holds.
4. **Blank sheets** have no text and draw nothing, so a blank sheet added is a known insertion
   and a blank sheet removed a known deletion. "Draws nothing" is read from pdfjs's operator
   list, which holds no painting operator for such a sheet (`readSheetsInk`,
   `src/lib/pdf-extract.ts`). A blank sheet in a scan usually still paints the scan's image,
   so it is a sheet with ink and no text, under rule 5.
   - **The read opens the document with `wasmUrl`**, as no other read on the server does.
     Without it JBIG2 and JPEG 2000 images fail to decode on the server ("JBig2 failed to
     initialize", measured on two scans). pdfjs adds an image *mask*'s operator only once
     the mask has decoded, and drops one that fails with a warning. So a sheet whose only ink
     is a JBIG2 mask would read as drawing nothing, and be taken for a blank one.
   - **A sheet with an image that failed to decode counts as ink**, whatever its operator
     list holds. One operator list can't say an image failed: pdfjs (6.2.108) resolves a
     list that an error cut short, and drops a failed mask by default. So each sheet is
     read with `stopAtErrors`, and one whose list then holds no painting operator is read
     again without it, from the document opened a second time, since the option is the
     document's. A longer second list means the first was cut short, and the sheet is ink.
   - **A document that can't be read at all leaves every sheet without text as ink**, so
     none is taken for blank.
   - **Text is not ink.** A scan's text layer is drawn in rendering mode 3, which paints
     nothing, so `showText` is left out of the painting operators. They are the image and
     image-mask operators, `shadingFill`, and a path that carries a stroke or a fill
     (`constructPath`, or a `rawFillPath`). An annotation's appearance counts as the sheet's
     ink, since pdfjs puts its operators in the list. Read so, with `wasmUrl`, every sheet
     of four scans reads as it should (How the numbers were measured).
5. **Sheets with ink but no text**, such as plates, figures and image-only scans, are placed
   between their aligned neighbours when the run between them has the same length in both
   versions. Otherwise they are left unmapped.
   - **Rules 4 and 5 work on one gap at a time**: the sheets of each version between two
     paired sheets. Where both sides of a gap are the same length and blank faces blank
     throughout, the gap pairs one for one. Otherwise the blank sheets are taken out, and
     what is left pairs one for one if it is the same length.
   - **A pair so placed is taken unasked wherever either sheet lacks text.** So an
     image-only sheet whose better copy gained a text layer pairs with it, and a sheet of
     text facing a plate does too. Two sheets that both have text, too unlike to be alike,
     are a question (rule 6). So is a sheet whose place rests on a neighbour that is itself
     only proposed: it joins that neighbour's run, its place being no surer.
   - **A gap whose two ends cross, or that holds another sheet's counterpart, is left
     unmapped**: the sheets around it are not in one order in both versions, and "between
     its neighbours" names no place.
6. **By position, for a person to accept.** A sheet with text that no rule above pairs is
   proposed the sheet at its place, where rule 5 would put a sheet without text: between its
   aligned neighbours, the run between them the same length in both versions. Its text is too
   unlike that sheet's for the map to pair them unasked: a sheet whose text layer was rebuilt
   from nothing in a corrected scan, or a page rewritten in a draft that kept its pagination.
   The proposal is a question (A run of sheets, below), and without it such a sheet could
   never be mapped.

**A sheet without a counterpart is removed or unmapped**, and the map records which.

- **Removed** is what the alignment decides when nothing stands in the sheet's place: the
  nearest paired sheets before and after it have counterparts that are neighbours in the
  version, or that have only added blank sheets between them. At either end of the base, the
  paired sheet on its one side has its counterpart at that end of the version. A blank sheet
  with no counterpart is removed wherever it stood (rule 4).
  - **It is stored for each sheet, and worked out again whenever a run is answered**
    (`classifyUnpaired`), from the lists of blank sheets the map keeps: an accepted run
    gives new neighbours to the sheets beside it.
- **Unmapped** is every other sheet no rule could place, and every sheet with a proposal
  nobody has accepted: sheets of the version stand where it stood, and none of them is known
  to be it. A sheet of a revised text whose words now run over two
  sheets is unmapped, since neither is its counterpart (Open).
- **Only the map's page and a candidate's numbers say which a sheet is.** A reader whose link
  couldn't be carried is not told.
- **Either costs the same two things**, and holds up nothing. A link to the sheet is not
  carried, unless it has words that are found elsewhere (Links into the file). And no anchor
  on it is placed by its sheet (Placing each anchor).

Nothing pairs such a sheet by hand (Open).

**A run of sheets** is what a person is asked about, never one sheet. There are two
questions, and consecutive sheets with the same one are one run:

- **whether to pair the sheets as the text does, where the labels pair them otherwise**
  (rule 2). Whenever rule 2 finds a disagreement, rule 3's alignment is made over the whole
  of both versions, and it gives each sheet of the run the counterpart proposed for it;
- **whether to pair the sheets by their place, where their text is too unlike to say**
  (rule 6). The page shows each sheet's text beside the one proposed, and says where a label
  agrees with the place.

What follows holds for both:

- **For example**, a scan whose labels start one sheet late has printed page 1 on sheet 11
  and the label `1` on sheet 12. Its better copy is the same 311 sheets with the labels
  corrected. By label, sheet 12 goes to sheet 11 and every numbered sheet after it goes back
  one, and each pair's text disagrees. The alignment pairs every sheet with itself. Sheets 12
  to 311 are one run, accepted in one act where sheet by sheet would take three hundred.
- **The question is asked of whoever may manage the file.** It is on the version's map page,
  which shows the run once, as one row: for the first question, the sheets the alignment
  gives, each with the sheet its label gives under it. A candidate's is also under its card
  on the file's manage page, and the manage page links each version's map page with the
  count of its questions open.
- **Any manager may answer at any time**: while the version is a candidate, and after its
  promotion, which closes nothing. An answer that paired the sheets can be taken back
  (below).
- **Until one accepts, the run's sheets are unmapped.** The proposal is kept in the map beside
  each sheet, marked as not accepted, and the map's readers treat such a sheet as unmapped.
  Declining leaves them so and takes the question off the list of open ones. A declined run
  may still be accepted later.
- **Accepting writes the proposed sheets into the map.** A sheet inside a stretch of shifted
  labels that the alignment gives no counterpart is asked about by its place, as a run of
  the second kind, or stays unmapped where rule 6 proposes nothing.
- **An accepted run can be un-paired**, by any manager, while the version is a candidate or
  after its promotion (`unpairFileVersionMapRun`, through `storeRunUnpairing`; `unpairRun`
  is the rule). Its sheets are unmapped again, its answer is gone, and it is an open
  question, asked as it was before anyone answered. It is not declined: a declined run is
  an answer, and un-pairing takes the answer back.
  - **It moves nothing back.** A note or a link part a carry moved through the run's pairs
    is on the later version by its own target, which no map is read for, and stays where it
    was moved. Undoing those moves is a move back, which nothing in the app makes (Open).
  - **What changes is where a link is carried**: one written against the base to those
    sheets is carried from then on only where its words are found (Links into the file),
    and the next carry places the notes on them by their quotes alone.
  - **The confirmation counts what stays**: the notes and link parts a bulk carry moved
    through the run's pairs, read from the history of moves (`carriedThroughRuns`,
    `src/lib/pdf-page-map-view.ts`). A move counts where it reached this version or one
    uploaded over it, from a version before it, and its sheet, carried to the map's base,
    is one of the run's. A move one person made of one note is that person's judgment and
    isn't counted.
  - **Nothing records the un-pairing**: the map keeps no answer for the run, so who paired
    it and who took that back are both gone from it. The history of moves still says who
    carried what through it.
- **An answer is written with the file row locked**, onto the map as it then reads
  (`answerFileVersionMapRun`, through `storeRunAnswer`; `answerRun` is the rule). The map is
  one value, so two managers answering two runs would otherwise each write the whole of it,
  and one answer would be lost. The run keeps who answered and when.
- **Accepting moves no note.** Where the version is promoted, the page offers the bulk carry
  below the map, started on the map's base: it shows what would now place itself, the notes
  on the accepted sheets among them, and the manager runs that carry or leaves it. Run, it
  is written as any bulk carry is. On a candidate there is nothing to carry yet, and its
  promotion's carry reads the map as answered.

**How alike two sheets must be** is one test, which rules 2 and 3 share (`sheetsAlike`,
`src/lib/pdf-sheet-alike.ts`). Two sheets are alike when each holds the other's words, not
when one holds the other's among more. So a sheet of a reflowed draft is not paired with the
sheet that took most of its words.

The test is two numbers over the two sheets' skeletons, each taken both ways round. One
number can't do it: a page read badly in one scan and a page that lost three lines to its
neighbours share the same amount of text with their counterparts (How the numbers were
measured).

- **Share** says whether the two sheets are the same page. Of the runs of four letters in a
  sheet's skeleton, it is the share the other sheet holds. A run counts as often as it
  occurs, and each of the other sheet's answers for one of this sheet's. Order plays no
  part, so a page whose columns are read in another order keeps its share. **Each sheet
  holds at least 0.55 of the other's.**
- **Moved** says whether the page kept its place. It is the share of a sheet's letters that
  lie in a run of 16 letters which the sheet before or after the other one holds, and in no
  run of 16 which the other one holds. Words a bad reading lost are on no sheet, and words a
  reflow moved are on the neighbour. **No more than 0.05 of either sheet's letters moved.**
- **A sheet whose skeleton is shorter than four letters** has no run to compare. It counts
  as a sheet without text, under rule 5.

Rule 3's alignment takes two sheets as equal when they are alike. Across every pair
measured, no sheet is alike to a sheet that is not its counterpart, but for plates whose
captions differ by a digit.

A map stays on its version's row for good, an abandoned version's included: links are resolved
through it (Links into the file). The answers given about an abandoned candidate's runs are
that map's own, and the next candidate's map asks again (Open).

### Placing each anchor

Two kinds of row point into a file with a `PdfTarget` today:

- an annotation's `pdfTarget`, with its `quotedText`;
- an `anchored_link_anchor`'s `PDF_TEXT` selector, with its `quoted_text`.

`tag_anchor` and `comment_quote_anchor` have the same row shape and no such row. A tag is on a
whole file (TAGS.md), by the file's id, and needs nothing. A comment's quotation of a file is
refused (`canQuoteTargetInto`). Each joins the two above when it gains a writer. Until then a
`PDF_TEXT` row in either would stay on its version with nothing to move it, and the integrity
check reports one (Checks and tests). `scripts/upgrade-pdf-text-version.ts` already reads all
four tables.

**The placing rules answer one question**: where an anchor on one version would go on a later
one. They start from where the anchor is now, its version and the target it has there, so a
note placed by hand on one version is looked for on the next by the quote and the sheet it
was given. The *mapped sheet* is its sheet's counterpart through every page map between the
two versions. It has none where a map on the way is missing, or leaves the sheet removed or
unmapped. The answer is one of three, and it is used twice: the bulk carry acts on the first
alone, and a suggestion shows whichever came out (Moving a note forward).

**Two modules hold them.** `src/lib/pdf-placing.ts` is the rules, pure: `placeQuote` for a
target with words and `placeQuads` for one without, over text and measured sheets it is
handed. `src/lib/file-anchor-placements.ts` is the server's half (`workOutPlacements`): it
reads what the rules take and measures the target each placement gives.

- **Each version's document is opened once, and each sheet read once.** Opening a document
  costs far more than reading a sheet of it, and a carry places hundreds of notes. So every
  placement is first decided from stored page text alone, which names the sheets that have
  to be measured. Those are then read together, the destination's in one open and each
  earlier version's in one (`extractSheetsItems`, `src/lib/pdf-extract.ts`, which reads many
  sheets of one open document with each sheet's page box and rotation; `extractPageItems`
  is that for one sheet).
  - **A carry that first builds maps reads each version's sheets once for all of them**
    (`SheetFactsRead`, handed to each `workOutPageMap`): a version between two others is
    the version of one map and the base of the next. Building a map opens a document only
    for its sheets without text, and that is a read apart from the placing's.
- **It writes no anchor and locks nothing.** The work takes seconds, so it comes before the
  transaction that writes a move, whose own condition is what holds against a note that
  changed meanwhile (Moving a note forward, "Writing a move"). The one thing it may write
  is the later version's page text at the current text version, where that version has none
  yet: every new target names it, and it is extracted as a capture extracts it
  (`storedPageText`).

**It places itself** by the first of these that holds, tried in this order:

- **the quote is found once on the mapped sheet**, by skeleton.
  - **A quote is found as a fragment link's passage is** (`resolveAll`,
    PDF_FRAGMENT_LINKS.md §4): by skeleton, on a word boundary at each end. A selection that
    began or ended inside a word is therefore found nowhere by this rule or the next, and
    goes to the third, whose diff keeps its place inside a word both sheets share.
  - **A tie is broken by its `prefix` and `suffix`.** An occurrence *agrees* with them when
    the text before it ends in the prefix's skeleton and the text after it begins with the
    suffix's, an empty one agreeing with anything. Neither is held to a word boundary: a
    stored prefix is 32 characters, cut wherever they fall. One occurrence on the sheet is
    found once, whatever stands around it. Of several, the one that agrees is the quote,
    where exactly one does. No occurrence agreeing, or more than one, is "found more than
    once".
- **the quote is found exactly once in the whole version, and that occurrence agrees** with
  its `prefix` and `suffix`. This holds on whatever sheet, mapped or not, and so for an
  anchor on a removed or unmapped sheet. An anchor whose `prefix` and `suffix` are both
  empty, a quote that was the whole of its sheet's text, has nothing to agree with here, and
  gets a proposal.
- **its words were corrected on the mapped sheet.** The quote is not there, and its old range is
  carried through a diff of the two sheets' text (`diffText` over `tokenizeFine`'s tokens,
  `src/lib/diff.ts`). The earlier sheet is read at the text version the anchor names, which its
  offsets are into and which the text-version script keeps for it. It places itself where both
  ends of the range come through at a word boundary: each end in a word the two sheets share,
  or in a run the diff replaces word for word. The quote is then derived anew from the later
  version's text, so "modem" becomes "modern" (`carryRange`, `src/lib/pdf-quote-carry.ts`).
  - **It is tried only where the earlier sheet's stored text still holds the quote at the
    anchor's offsets.** Where that extraction is gone, or the offsets are not into it, there
    is no range to carry.
  - **Past the word diff's cap the diff aligns nothing** (MCP.md §6, "Size guards": 4M
    cells, about 2,000 tokens a side, once the two sheets' shared start and end are
    trimmed), so no range is carried, and no fit is made for the rule after this one. A
    read's answer there is the changed middle removed and added whole, which would carry a
    quote onto all of it.
  - **A run is what stands between two shared words.** The diff also matches the space or the
    comma between two changed words. Cut there, a run pairs "empiricafphenomenon" with
    "empirical" and the range loses "phenomenon".
  - **No more than a third of the quote's letters changed.** The old quote's skeleton and the
    new one's are compared letter by letter: the letters outside the longest run, in order,
    that both hold are at most a third of the two skeletons together. "modem" to "modern" is
    0.27. Past a third the carried range is too often another passage, and it is a proposal
    (How the numbers were measured).
  - **The range goes by the words it touches.** It keeps the punctuation and space it began
    and ended with where the later sheet has the same beside those words, and its place
    inside a shared word it began or ended within.
- **it has no words, and the ink has not moved.** A rectangle selection is a target whose
  `position` is null. A text selection whose quote the capture dropped
  (`capturePdfTextAnchor`, on a mismatch) has a position and an empty quote, and is carried as
  a rectangle is, written with its `position` null: its offsets were into the earlier
  version's page text. Either places itself, its quads unchanged, when the mapped sheet has
  the same page box and rotation and a transform fitted to the words the two sheets share is
  the identity: it moves no corner of the page box by more than 3 points (`fitSheets` and
  `fitIsIdentity`, `src/lib/pdf-sheet-fit.ts`). A text layer that was corrected moves its
  words a little and the ink not at all.
  - **The transform is a shift, a turn and a scale**, fitted by least squares to the two ends
    of each shared word's box. The words are those of three letters or more that the diff
    above finds in both sheets, each measured as `quadsForRange` measures a range. A fit
    with a skew in it runs wild on a sheet of a few lines, whose points are nearly on one
    line.
  - **The fit drops what it fits worst, twice**: every end farther from its counterpart than
    three times the median, or than half a point where that is more. A word the diff paired
    with the same word elsewhere on the sheet would otherwise pull it.
  - **Words, not text items**: a correction cuts a line's items anew, and an item that was
    cut has no counterpart to compare.
  - **The same page box is each edge within a hundredth of a point**, and the same rotation.
  - **The identity is the whole test.** A fit that moves no corner by 3 points is not also
    asked to be close.

The new target is measured on the later version's sheet as MCP measures one (MCP.md §8,
`anchorPdfQuote`'s pipeline):

- quads from `quadsForRange` over that sheet's text items;
- `position` and quote as `capturePdfTextAnchor` derives them, from the destination's stored
  page text at the range. The function itself is not called for each anchor, since it reads
  the page text from the database on every call, and a carry measures hundreds of anchors;
- `textVersion` the current one.

Where the server can't measure it, the anchor has no place: the sheet's text items don't
reproduce its stored page text, or the range covers no glyph, which is where `anchorPdfQuote`
refuses.

**It has a proposal**, which only a person's acceptance makes a move. Where several hold,
the one offered is the first of these, in this order:

- the quote's words changed on the mapped sheet, and the diff carries the range less cleanly
  than above, or more than a third of its letters changed. The suggestion shows the old
  quote beside the new;
- the quote found once in the version, where its `prefix` and `suffix` don't agree or are
  both empty;
- the quote found several times in the version, where exactly one occurrence agrees with
  them;
- a rectangle selection whose sheet moved: its quads are carried by the fitted transform,
  when the fit is close. It is close when what it leaves of the shared words' ends, as a
  root mean square, is no more than 2.5 points;
- a rectangle selection on a sheet with no text, a plate or an image-only scan: its quads
  unchanged, when the page box and rotation agree. Nothing on such a sheet says whether
  the ink sits where it did. A sheet has no text when its text holds no letter or digit, and
  the rule holds where either of the two sheets is such a one: a sheet read as text in one
  version and not in the other gives a fit nothing to work on.

**It has no place**: the quote isn't found, is found more than once, or now crosses a break
between sheets, which one target can't hold; or a rectangle has no mapped sheet, its transform
doesn't fit, or its sheet has no text and a different box. Two sheets with text that share
fewer than two words give no transform, which is "doesn't fit". A person places such a note
by hand, or leaves it. A suggestion says which of these it was (`noPlaceWords`,
`src/lib/file-note-words.ts`).

**In a revised text these answers are suggestions and nothing more.** No rule above is
switched off for one, since no reader branches on the kind of version. What differs is that
no bulk carry is run, so each answer goes to the note's author, and a match of the words is
never more than a suggestion to them. Without a page map there is no mapped sheet either, so
a suggestion there comes from the quote being found in the whole version.

### How the numbers were measured

Measured with pdfjs 6.2.108, each file opened as `openPdf` opens one, on pairs of an earlier
and a later copy of one text. None is in the repository. Each is named here by its sheets:

- **two scans whose text layer was corrected** in one pass, the page images byte for byte the
  same: 247 sheets, and 351;
- **four books scanned or built twice**: 446 sheets, the earlier copy's OCR poor and seven of
  its sheets plates; 225 sheets to 224; 245 to 250, where the later keeps five blank versos;
  and a later edition with the same pagination, 232 to 246;
- **a publisher's PDF against a scan** of the same 13 pages, where the publisher's PDF
  gives its digits as private-use characters, which a skeleton drops;
- **drafts**: a paper as submitted (34 sheets), as a preprint (33) and as published (23), no
  sheet keeping its place; a working paper's two drafts, 8 and 9 sheets, converted from
  `.docx`; an article's early-online and issue versions, 11 sheets with the same pagination;
  and an article with and without two cover sheets, 13 and 15;
- **a slide deck**, 13 slides to 18, for very short sheets;
- **four scans for the blank-sheet read**, below.

**How alike.** 1,760 pairs of sheets are the same page in the same place: every sheet with
text of the scans, the editions, and the two articles that kept their pagination. 42 are a
draft's sheet and the sheet of the next draft that holds most of it: 34 of the paper's, 8 of
the working paper's.

| | pairs | alike | lowest share | most moved |
|---|---|---|---|---|
| corrected scan, 247 sheets | 247 | 247 | 0.929 | 0.006 |
| corrected scan, 351 sheets | 342 | 340 | 0.958 | 0.004 |
| two scans, 446 sheets, less its plates | 434 | 433 | 0.650 | 0.270 |
| two scans, 225 to 224 | 223 | 223 | 0.908 | 0.006 |
| two builds, 245 to 250 | 245 | 245 | 0.577 | 0.033 |
| two editions, 232 to 246 | 232 | 232 | 0.865 | 0.002 |
| publisher's PDF and scan | 13 | 13 | 0.777 | 0.000 |
| article, two versions | 11 | 11 | 0.947 | 0.014 |
| article, with cover sheets | 13 | 13 | 0.981 | 0.012 |
| paper's draft and preprint | 34 | 0 | | |
| working paper's drafts | 8 | 0 | | |

- **No one number separates them.** By share, the least alike full pages of the 446-sheet
  scan are 0.818 and 0.822, and the draft sheet that reflowed least is 0.828. By the letters
  two sheets have in common in order, the same sheets are 0.899 and 0.905 against 0.845,
  which a threshold would separate by 0.027 on each side. But that measure puts a
  two-column index whose columns were read in another order at 0.67, and a bibliography
  sheet of the publisher's PDF at 0.837.
- **Share: the same page or another.** Of 530,000 pairs of different pages of one text, each
  of 50 letters or more, the most alike is 0.476, two plates, and 23 are over 0.4. Of the
  same pages, 1,718 are 0.9 or more and 8 are under 0.8. With runs of three letters
  different pages reach 0.63, and with five the index below falls to 0.49. Nearest the line:
  - 0.577: a part title of 28 letters, read with four letters different;
  - 0.598: a Scripture index, 1,703 letters, most of them digits read in another order;
  - 0.650 and 0.702: a title page and a frontispiece's caption, 83 to 154 letters, where
    the earlier reading missed a line;
  - 0.777: a bibliography's last sheet, which has no digits in the publisher's PDF;
  - 0.509, and not alike: a plate the earlier copy reads as garbage and a caption and the
    later as the caption alone. Rule 6 proposes it;
  - the two sheets not alike of the 351 have one letter of text each.
- **Moved: the same place or not.** It is 0 on 1,473 of the 1,760 and 0.02 or less on 1,754.
  Where it is not 0, a phrase that one reading garbled stands again on the next sheet. It is
  0.033 at most, but for one sheet. Of the drafts' 28 sheets with a share of 0.55 or more,
  the least are 0.076, 0.098 and 0.115. Nearest the line:
  - 0.270, and so not alike: the 446-sheet scan's title page, 126 letters, whose imprint line
    only the later reading has. The earlier has those words on the next sheet, the copyright
    page. It is left to rule 6;
  - 0.076: the draft sheet that reflowed least. A line went to the sheet before and a line
    and a half to the sheet after, 176 of its 2,314 letters;
  - 0.098: the working paper's last sheet, which took three headings, 87 letters, from the
    sheet before. Its share is 0.90. It comes out unmapped, as a sheet that took lines from
    its neighbour.
- **Sheet against sheet**, every sheet of each earlier copy against every sheet of the
  later: the only pairs alike that are not counterparts are the 446-sheet scan's plates,
  whose captions are 16 letters and differ by a digit ("FIGURE 2. Continued"). No sheet of
  the paper is alike to any sheet of its preprint or of the published chapter.
- **The slides**: four of 13 are alike to a slide of the later deck, at 0.79 and over. The
  rest are 0.64 and under.

**How much of a quote may change.** These files have no notes, so the ranges are made: on
each sheet, every run of 1, 2, 3, 5, 8, 13, 21 and 34 consecutive words, from every word of
the corrected scans and every second word of two rebuilt ones, kept when its skeleton is no
longer on the later sheet, which is when the rule is reached. Each is carried through
`diffText` over `tokenizeFine`'s tokens, and judged by the ink: the range's quads on the
earlier sheet, taken through the fitted transform below where the scan is another, against
the carried range's quads. It is **right** when both its ends are within one text size of
the ink's.

| ranges, and the share right, by letters changed | corrected, 247 | corrected, 351 | rebuilt, 225 | rebuilt, 446 |
|---|---|---|---|---|
| under 0.1 | 48,477, 99.8% | 24,195, 99.8% | 21,229, 99.6% | 67,230, 99.4% |
| 0.1 to 0.2 | 3,666, 99.1% | 770, 99.9% | 1,065, 98.9% | 4,061, 97.3% |
| 0.2 to a third | 1,236, 98.3% | 154, 100% | 278, 98.2% | 811, 94.3% |
| a third to 0.5 | 240, 96.2% | 24, 100% | 46, 97.8% | 199, 85.9% |
| 0.5 to 0.75 | 181, 95.0% | 11, 100% | 29, 93.1% | 121, 72.7% |
| 0.75 and over | 53, 96.2% | 7, 100% | 10, 100% | 40, 25.0% |
| **placed at a third** | 99.1%, right 99.75% | 99.8%, right 99.83% | 99.6%, right 99.58% | 99.5%, right 99.19% |
| held back, and right all the same | 474, 95.8% | 42, 100% | 85, 96.5% | 360, 74.7% |

- **The table is of ranges both of whose ends come through**, in a shared word or a run
  replaced word for word. An end is lost for 1% to 4% of the ranges of three of the pairs,
  and for 59% of the 446-sheet scan's, whose earlier reading breaks and joins words
  throughout. Those are proposals.
- **Only the poor scan sets the limit.** A corrected scan's ranges are right however much of
  them changed, since a correction changes letters and leaves the words where they were.
  Nearest the line on the 446-sheet scan, placed and right: "UJords" to "words" (0.27),
  "a granunar" to "a grammar" (0.29), "lJ1other" to "another" (0.33). Placed and wrong:
  "I tain" to "cer- tain" (0.33), whose start is off the ink. Held back and wrong:
  "th usiaSI" to "out with" (0.73).
- **Counted in words, the same ranges give no limit**: a one-word quote that changed is
  wholly changed, and is right 94.0% to 99.6% of the time.
- **Runs.** With a run ended at any shared token, as the diff comes, an end in a run
  replaced word for word is right 70.1% of the time on the 446-sheet scan and 91.6% on the
  351-sheet one. Ended only at a shared word, 95.2% and 99.6%.
- **An end on the first or last word of a run that is not word for word**, in 4% to 7% of
  the ranges, is right 96.7% to 98.4% of the time, about as often as an end in a run that
  is. The rule above leaves it a proposal.
- **The corrections' own list**, kept for the 247-sheet scan, names its changes as its
  Markdown extraction has them. Its old words stand on an earlier sheet, and no longer on
  the later, in 75 places. The carried range is the list's new words in 58. Several of the
  rest end at a character the earlier reading had as a symbol, "%" for "8", which no word
  boundary reaches.

**The transform.** The fit is made for each pair of counterpart sheets, and read as how far
it moves the page box's corners, in points.

| | sheets | same box | median | largest | smallest |
|---|---|---|---|---|---|
| corrected scan, 247 sheets | 246 | all | 0.000 | 0.010 | |
| corrected scan, 351 sheets | 340 | all | 0.010 | 1.41, then 0.31, 0.14 | |
| article, with cover sheets | 13 | all | 0.001 | 0.010 | |
| article, two versions | 11 | all | 6.80 | 7.35 | 6.80 |
| two scans, 446 sheets | 441 | none | 1.76 | 70.3 | 0.62 |
| two scans, 225 to 224 | 223 | none | 5.95 | 20.6 | 1.90 |
| two builds, 245 to 250 | 245 | none | 12.8 | 175 | 2.40 |
| two editions, 232 to 246 | 232 | none | 41.3 | 123 | 6.01 |

- **The ink has not moved in the first three**, and the fit says so within 0.31 points on
  598 of 599 sheets. The one at 1.41 is four lines of notes, 24 shared words, whose items
  the correction cut anew. A fit with a skew in it puts that sheet at 13.5.
- **The far side is the article's two versions**: one page box, and its text 6.80 points to
  the left on even sheets and to the right on odd.
- **The page box is the first test, and it is needed.** No rebuilt book kept its box. Had
  the 446-sheet scan kept it, 408 of its 441 sheets would pass at 3 points and 16 at 1.
- **A correction leaves most items as they were**: 98.1% of the 247-sheet scan's and 93.7%
  of the 351-sheet one's are in the later copy with the same string, matrix and width.
- **How close a fit is**, for a proposal: of the 1,154 sheets of the five pairs whose ink
  moved to another box, the fit leaves 1.94 points or less on 1,150, and a median of 0.94.
  The other four leave 3.4, 4.6, 8.2 and 98: two title pages, a sheet of 11 shared words,
  and an index whose columns were read in another order, so that the diff pairs names
  across them. Where the ink did not move the most is 0.82.

**The blank-sheet read.** Each scan's operator lists are compared with what its own objects
say each sheet paints, read by MuPDF.

| | sheets | what they paint | without `wasmUrl` | with it |
|---|---|---|---|---|
| no text layer | 1,218 | 777 a JBIG2 mask alone, 430 a JPEG and a mask, 1 a JPEG, 10 nothing | 787 draw nothing | the 10 draw nothing |
| with text | 598 | 491 a mask alone, 75 a JPEG and a mask, 32 nothing | the 491 hold `showText` alone | the 32 draw nothing |
| with text | 21 | 18 a mask alone, 3 a JPEG and a mask | the 18 hold `showText` alone | none draws nothing |
| with text | 280 | each a JPEG 2000 image with a JBIG2 soft mask | none draws nothing | none draws nothing |

- **A mask that fails leaves no operator**, only a warning on the console: "JBig2 failed to
  initialize". An image that is not a mask keeps its `paintImageXObject` whether or not it
  decodes, which is why the last scan reads right both ways.
- **The three text layers are all in rendering mode 3.** No sheet holds `showText` and has
  no text.
- **Decoding costs time**: the 1,218 sheets take 11 seconds with `wasmUrl` and 3 without, and
  the 280 JPEG 2000 sheets 14 against 1. The read is asked of sheets without text alone.

### Moving a note forward

A move gives an anchor on an earlier version a target on a later one and makes that version
its own. "Note" below stands for both kinds of row that hold a PDF target: an annotation, and a
part of an anchored link, whose author is the link's creator. A reply has no target and
travels with its root.

| Act | Who may |
|---|---|
| Run the bulk carry, and show or hide a carry's moves together | Whoever may manage the file |
| Move one note, mark it as staying or take the mark off, and show or hide any move of it | The note's author. For a note a bot wrote, also the person the bot works for (`user.works_for_user_id`; a bot works for exactly one person, PERMISSIONS.md "Bots") |

A bot given to another person takes its notes to them. A manager of the file who is neither
moves nobody's note one at a time, and neither does an ADMIN: no role curates other people's
notes (Open). Whoever moves a note must be able to read the file. So a note whose author is
gone, or can no longer read the file, is moved by a carry or not at all, and so is a bot's
note once the person it worked for is deleted.

- **A bot's DRAFT is not its person's to move**, and neither is a part of a link the bot has
  open: a DRAFT is its writer's alone (ANNOTATIONS.md). MCP posts a note as it writes it, so
  a bot has no drafts in practice.

**Two modules hold the moves**, each function taking an `Actor` and asking its gate itself
(CLAUDE.md, "A write the UI and the MCP server share"). `src/lib/file-anchor-move.ts` is the
write every move goes through (`writeAnchorMoves`) and the bulk carry. `src/lib/file-note-move.ts`
is one note's: its gate (`requireOwnNote`), `moveNote`, `setNoteStays`, `setNoteMoveHidden`,
the worklist and what a card says of its note. The server actions are wrappers
(`src/app/actions/files.ts` for a carry, `src/app/actions/note-moves.ts` for a note).

**Forward only, and to the latest version only.** Nothing moves a note to an earlier version,
and nothing offers a destination but the latest.

**The bulk carry** moves forward everything that places itself.

- **It is an action.** A candidate with a page map offers it, and its promotion runs it when
  asked to (Promotion). It stays available afterwards on the file's manage page, under each
  earlier version, and below a promoted version's map, for what is still on an earlier
  version (`PdfCarryActions`).
- **Whoever may manage the file runs it**, and it moves everyone's posted notes and the parts
  of everyone's minted links. Otherwise a corrected scan would leave every other author's
  notes behind until each of them acted.
- **It moves nothing else.** Each of these stays on its version, and its author moves it as
  any other note, a deleted one once it is restored:
  - a DRAFT, its runner's own included;
  - a soft-deleted note, and a part of a deleted link. A deleted root with a reply that is
    not deleted counts as posted and is moved, since its thread is still listed and nobody
    else could move the replies. The reply may be at any depth below it, and a draft reply
    is not one (`NOTE_STANDS`);
  - a part of a link that is open in its creator's tray, not yet minted or reopened for
    editing, since the tray holds its parts as it loaded them;
  - a note its author has marked "stays here".
- **It takes the notes on every earlier version that page maps join to the latest without a
  break** (`lineOf`, `mapsOfLine`). A version followed by one without a map ends the chain:
  a revised text followed it, and what is on it or before it waits for its authors.
  - **At a promotion** it is offered only where the candidate has a map, and builds none
    (`previewCarryAtPromotion`).
  - **From the manage page** a manager starts it on one earlier version, and it first builds
    the map of every version from there forward that has none (`previewCarryFromVersion`,
    `carryFromVersion`). Starting it on a version that a revised text followed is that
    manager's judgement that the two hold the same text after all. It shows what would carry
    before it stores a map or moves a note, as a candidate's card does, since nothing in the
    app undoes either (The history of moves, below).
    - **It is refused where a map it meant to store was stored by someone else meanwhile.**
      Its placements went through the map it worked out, which is not the one that stands.
      Nothing is written, and run again it reads the standing map.
  - **A deleted file takes no carry.**
- **What it moves is what places itself** (Placing each anchor), each to the place those
  rules give. Everything else stays where it is, for its author's worklist.
- **Its moves are hidden by default** (The history of moves, below).
- **Run again, it moves what places itself by then**: a note posted on an earlier version
  since, one that a run of sheets accepted since now reaches, one whose author took the mark
  off, and one an earlier carry skipped.
- **It says what it would do, and then what it did** (`carryPreviewWords`, `carryResultWords`,
  `src/lib/file-carry-words.ts`). Before: how many posted notes and how many link parts
  place themselves, from which versions, how many would stay, and the maps it would store.
  After: how many it moved, how many stayed on each version, and how many it skipped, notes
  and parts counted together.
  - **From the manage page or a map's page the answer stays where it was asked for**, with a
    button that refreshes the page to show what is where now. The refresh can take the
    carry's own control away, with the notes it counted, so it waits for that click.
  - **At a promotion the answer is held by the manage page's versions section**, which stays
    mounted across the refresh that takes the candidate's card away, and is shown there
    until it is dismissed. The latest's page in the viewer reports nothing.
- **It changes nothing else on a row**: not a note's `editedAt`, and not a link's.

**A selective move** is one note, moved by a person who judges that it still applies.

- **Where a note would go is worked out when it is asked for**, by one click for the whole
  worklist, "Suggest where each could go" (`openNoteWorklist`, through `openWorklist`). The
  notes themselves are on the page from its first render. The placing rules read sheets,
  which takes seconds, and most visits to the page are not about moving a note. They run for
  the viewer's notes against the latest version, each starting from where the note is now.
  Their answer is a suggestion, whether the rules say the note places itself or has a
  proposal. It shows the passage on the note's version beside the one on the latest, and how
  it was found: on the matching sheet, once elsewhere, with its words changed
  (`suggestionWords`). Where the rules give no place it says why.
- **The author does one of three things**:
  - **accepts** the suggestion;
  - **places** the note by selecting its passage on the latest, where there is no suggestion
    or it is wrong;
  - **marks the note as staying.**
- **Accepting hands the suggestion's own target back**, and the server checks it as it
  checks a capture: the quote is derived from the destination's page text. The placement is
  not worked out a second time, so what is written is what the person saw. The write's
  condition is the version and the target the suggestion was made from, and a note that had
  changed since is not moved: the list is worked out again and says so.
- **Placing by hand is a text selection.** "Place it myself" puts the page in a placing
  state, with a banner naming the note (`PdfPlacingBanner`), and the selection popover then
  offers "Move the note here" ahead of its usual acts.
  - **The viewer has no tool that draws a rectangle**, so a rectangle note placed by hand
    becomes a note on text (Open).
  - **It is written to the version the page loaded**, the latest when it loaded ("Writing a
    move", below).
- **A move whose words don't check against the destination's page text is refused.** A
  capture in the same case keeps its quads and drops its quote (§4). A note being moved has
  a quote now, and loses nothing by staying where it is.
- **A destination that is not promoted, or not later than the version the note is on, is
  refused before anything is read**, and again by the write under its lock.
- **Its move is shown by default.**
- **The page then loads its notes again**, through `loadPdfAnnotationEntries` or a full
  reload. A `router.refresh()` alone is lost behind the viewer's `ssr: false` (CLAUDE.md).
- **A moved part of the open link reloads the tray's store too.** The store holds its parts
  as it loaded them, each with its version, and the surface draws a part by that version.
  Left as it was, the store would keep the part off the latest's sheets until a reload.
  - **On a page opened on that link** (`?sel=`) the page reloads in full: the link arrived
    as a prop of the page, and nothing else replaces it.

**The worklist** is "my notes on earlier versions" (`worklistFor`; `PdfNoteWorklist`): the
viewer's notes and link parts, and those of the bots that work for them, on any version but
the latest, less the ones marked as staying. Drafts and the parts of an open link are in it,
and replies are not, since each travels with its root. Nothing is emailed.

- **It is on the latest version's page, as the first part of the list of notes on other
  versions** (Addresses), inside that list's own box and under the same "On version n"
  headings. A note in it is not listed again in the rest, which follows under "Other notes
  on other versions". So a card's link from the latest's address lands on the note's line
  in the worklist, which carries the card's fragment id and its replies'.
- **A line says what kind of thing it is** (`worklistKindWords`): a note, a private note, a
  part of a named link, or a part of the link in the viewer's tray.
- **A deleted note is in no worklist**, and neither is a part of a deleted link: each is
  moved once it is restored, and a move of one is refused until then. A deleted root with a
  reply still standing is in it, as a carry takes it.
- **It is a filter in `/annotations`**, `?earlier=mine`, linked from the worklist and listed
  in the table's filter help. It lists posted notes alone: that table lists no draft, and a
  link's part is not an annotation.

**"Stays here" is the author's mark on their own note**: it has been looked at, and it belongs
on its version. Without the mark, a note kept on a first draft on purpose looks the same as
one nobody has looked at, and no worklist ever empties.

- **It is offered only on a note that has a later version to go to**: in the worklist, and
  on the author's own card on an earlier version's page (`PdfNoteStanding`), so a note
  posted from an earlier version's address can be marked as soon as it is posted. A note on
  the latest has nothing to stay behind from, and takes no mark in advance.
- **The mark holds when a later version arrives**, so the note is not asked about again, and
  no bulk carry moves it.
- **Its author may take it off**, which puts the note back in their worklist and in a carry's
  reach. Moving the note takes it off too, and the move's row records that it was marked.
- **Only whoever may take it off is told of it.** A marked note of the viewer's own is in
  the rest of the list on the latest's page, with "You marked it as staying on version n"
  and "Take the mark off", and its card on its own version says the same. Any other reader
  sees the note listed as any note on that version is.
  - **A marked draft or link part is listed at the end of the worklist**, under "Marked as
    staying", with the same control. Neither has a card or an entry in that list, so
    without it a mark on one could not be taken back (`WorklistItem.stays`).
- **It is written with the file row locked**, on the version the note is then on, and
  refused where that is the latest (`setNoteStays`). A carry's write refuses a marked row
  (below), so a mark made while a carry was working out its placements holds.

**Writing a move** is one transaction with the file row locked, for one note or for a carry's
hundreds. Working out where each note goes comes first and outside it, since that reads a
version's sheets and takes seconds: each version's document is opened once and each sheet read
once.

- **Three checks are the file's, and are made once**: the destination is a promoted version
  later than every version the notes are on; the mover may make the move; and the destination
  has page text at the text version the new targets name.
- **The fourth is each note's, and is the write's own condition** (`writeAnchorMoves`). One
  statement for each anchor table takes a batch as one parameter. It sets a row's target,
  quote and version where the row is still on the version, and at the target, its placement
  was worked out from, and writes the history of exactly the rows it changed. For a
  selective move one `DELETE` then takes their "stays here" marks. All are raw SQL: Prisma
  has no update that sets different values on different rows.
  - **The update and the history's insert are one statement**, a data-modifying CTE: the
    `UPDATE`'s `RETURNING` feeds the `INSERT`, and the values the row had are read by joining
    the table to itself, since a `RETURNING` gives the new ones. So no row is changed
    without its history, and none has a history it was not changed for.
  - **"At the target" is a digest Postgres makes**: `md5` of the target as text, less its
    `textVersion`, made in SQL when the placement is read and again in the write's
    condition, so no number passes through JavaScript between the two. A difference in text
    version alone passes, since the text-version script restamps only a sheet that reads
    the same.
  - **A carry's condition adds two things**: that the row has no "stays here" mark, and that
    it is still one a carry takes, a posted note that stands or a part of a minted link that
    is not deleted or reopened. So a link reopened in its tray while the carry was working
    is not moved under it.
  - **A batch is 500 anchors.** A carry of any size is a handful of statements, and one of
    several thousand notes splits its parameter inside the one transaction.
  - **A carry's rows share an id**, a random UUID made when it is run, and the page maps it
    stores carry the same one.
- **The quote is derived on the server**, from the destination's page text, for a note placed
  by hand as for any other (§4).
- **A row not returned was skipped**: moved from another tab, or by a carry that got there
  first. A bulk carry counts it, and the next carry takes it. A selective move shows a fresh
  suggestion.
- **The destination need not still be the latest.** A person's decision made against a version
  that was the latest when they made it is written to that version, where a refusal would
  discard their work. The note is then on an earlier version again, and its next suggestion
  starts from where they put it. So a target given by hand is checked as a move is, and not
  as a capture from `/pdf/<slug>` is (Versions).
  - **So the write layer takes any promoted version later than the one the note is on**
    (`moveNote`). The page offers the latest alone.
- **Nothing is staged.** Each decision is written as it is made, and a placement the app worked
  out and couldn't write is worked out again. So nothing is decided against a candidate
  (Open).

**The history of moves.** A note has one location, the newest version it was moved to. Each
move is a row of `file_anchor_move`:

- the row moved: one nullable foreign key per kind, two today, with a CHECK that exactly one
  is set, the anchor tables' own pattern (CLAUDE.md, "One anchor row shape"). The row goes
  with its anchor, by cascade;
- the version it left and the target it had there, with its quote;
- the version it reached. The target it reached is not kept: the note holds it, and a later
  move's row records it as the one left;
- who moved it, and when. A deleted user's id is set to NULL, and the row stays;
- the carry it was part of, an id its rows share, or none for a selective move;
- whether the note was marked "stays here" when it was moved, which only a selective move
  can find;
- whether the move is hidden.

A row's id is from a sequence, and "an anchor's newest move" is by that id, never by time.

**A "stays here" mark is a row of the same table that reaches no version**: the anchor, the
version it stays on, who marked it and when. It is there while the mark holds, and a partial
unique index allows an anchor one. So no anchor table gains a column for it, and a new kind
of anchor costs this table one column.

**The table's own constraints** (migration `file_anchor_moves`):

- **A CHECK tells a move from a mark** (`file_anchor_move_mark_check`). A mark, which
  reaches no version, keeps no target and no quote, is part of no carry and is not hidden. A
  move keeps the target it left and reaches another version than that one.
- **One mark per anchor is two partial unique indexes**, one for each kind of anchor.
- **Every foreign key cascades but the mover's**, which is set to NULL. The destination's
  cascade is written out: Prisma's default for an optional relation is `SET NULL`, which
  would turn a move into a mark.
- **Indexes** on each anchor's id, on both versions and on the carry's id.

**A shown move appears in two places**: on the note's card, which says which version it was
moved from, and who moved it where that is not its author; and on the note's entry on the page
of the version it left, as "Moved to version n". A hidden move appears in neither, and the
note is listed there as any note on another version is. That suits a corrected scan, where the
move tells a reader nothing.

- **The flag is on each move**, so a carry that turns out to be mistaken can be shown.
  Whoever may manage the file shows or hides the moves of one carry together, by its id
  (`setCarryHidden`). A note's author shows or hides any move of their own note, a carry's
  included (`setNoteMoveHidden`).
- **A hidden move leaves no sign on any card, its author's included.** An author with two
  hundred notes carried over a corrected scan would otherwise have a line on each. So the
  two controls are in different places:
  - a shown move is hidden from the card, or from the entry on the page of the version it
    left;
  - a hidden move is shown again only from that entry, by the note's author, which means
    opening the earlier version's page.
- **A carry's record says how many of its moves are shown** where that is some and not all,
  since an author can show one of them, and offers to show them all or hide them all.
- **A card says every shown move of its note**, the oldest first: "Moved from version 2" for
  the move that brought it to the page shown, and "Moved from version 1 to version 2" for
  an older one of a note that has moved on since (`movedFromWords`). To the note's author
  each has "Don't say so", which hides it.
- **An entry names the mover too** where that is not the note's author: "Moved to version 2
  by …".
- **A link part's shown move is drawn nowhere.** It is written, kept and flagged as a
  note's is, and a part has no card and no entry in the list of notes on other versions
  (Open).

**The table holds what an undo needs.** Nothing in the app undoes a move (Open), and a
mistaken carry has to be undoable from the database all the same. A move changes three things
on its anchor, the target, the quote and the version, and its row keeps all three as they
were.

- **To undo a move**: where the row is its anchor's newest and the anchor is on the version
  the row reached, write the three back and delete the row. Where the row says the note was
  marked, write the mark back. A carry is undone by its id.
- **Newest first.** A move that is not its anchor's newest can't be undone until the ones
  after it are. The target a move reached is not needed for that check, since on a version
  only a move changes where an anchor is.
- **A page map records how it came to be stored**: who stored it and when, and the carry
  that did, where one did. So undoing a carry can also take away the maps it stored, and the
  links that were carried through them open the version they name again. A map with an
  accepted run loses that answer with it.

**The recipe, for one carry**, in one transaction. `e2e/db-worker.ts`'s `undoCarryInSql` is
this statement, and `e2e/pdf-better-copy.spec.ts` runs it against a real carry and compares
every anchor's row with what it was before (Checks and tests):

```sql
WITH newest AS (
  SELECT m.* FROM file_anchor_move m
  WHERE m.carry_id = :carry AND m.to_version_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM file_anchor_move later
      WHERE later.id > m.id AND later.to_version_id IS NOT NULL
        AND (later.annotation_id = m.annotation_id
          OR later.anchored_link_anchor_id = m.anchored_link_anchor_id)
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
DELETE FROM file_anchor_move m WHERE m.id IN (SELECT id FROM notes UNION ALL SELECT id FROM parts);

UPDATE file_version
SET page_map = NULL, page_map_stored_at = NULL, page_map_stored_by_user_id = NULL, page_map_carry_id = NULL
WHERE page_map_carry_id = :carry;
```

- **A move that a later one followed is left as it is**, with its row, and so is one whose
  anchor is no longer on the version it reached. Undo the later move first.
- **It leaves the row's other columns alone**, as the move did.
- **The kept target is true as it stands**: its sheet, its quads and its quote, since a
  version's bytes never change. Its offsets and its text version may name an extraction
  `scripts/upgrade-pdf-text-version.ts` has deleted since, where that script ran between
  the carry and its undo. `check-pdf-anchors` then warns that the anchor names page text
  that is not stored (`no-page-text`). Finding the offsets again from the quote, on that
  sheet at the current text version, is not written (Open).
- **Afterwards, run `scripts/integrity/check-file-versions.ts`**, which reads every move,
  mark and map back, and `check-pdf-anchors`.

### Promotion

`promoteFileVersion(actor, versionId, { carry })` in `src/lib/file-manage.ts`, so an MCP front
door, if one is wanted, is a wrapper (CLAUDE.md, "A write the UI and the MCP server share"). The
carry and the move are functions of that kind too. It is refused where the version is no longer
the file's candidate or the file is deleted, and by nothing else: no note, no unmapped sheet and
no run of sheets left unanswered holds it up. It takes `canUserManageFile`, which a bot does
not borrow from its person.

The carry is taken only where the candidate has a page map, and asking for it without one is
refused as a conflict. With it, the placements are worked out before the transaction
(`planCarry`), and not at all where the version is no longer a candidate, which the lock
then refuses. Then one transaction, the file row locked:

1. **`current_version_id` becomes the candidate.**
2. **The candidate's row records who promoted it and when**, and `promoted_at_update_id`, the
   highest `ydoc_update.id` at that moment.
3. **With the carry, its moves are written** (Moving a note forward, "Writing a move"). The
   switch and the moves are one transaction, so the latest is never shown without its notes.
4. `updatedAt`, and `updatedByUserId` set to the promoter.

A note captured on the outgoing version after the placements were worked out stays there. Its
own check passed, since its version was still the latest. The manage page counts it among
the notes still on that version, and the next carry moves it.

Nothing else changes. The file's id, slug, title, visibility, owners, tags, references and
slug history are as they were, every version's address answers as it did, and only
`/pdf/<slug>` shows other bytes.

**After it:**

- **The promoter's page reloads in full.** `router.refresh()` is not enough, since the viewer is
  behind `ssr: false` (CLAUDE.md).
- **A viewer left open keeps the version it loaded.** Its bytes come by hash and its note list
  by version, so it shows what stayed on that version, and the notes that were moved leave
  its view. Nothing tells it to reload, and a capture from it is refused with a message that
  does.
- **A capture begun beside it waits, and is refused.** The promotion's update of
  `current_version_id` waits for a capture that already holds the file row, and a capture
  that reaches the row second waits for the promotion's commit and then finds another
  version the latest. `e2e/pdf-version-upload.spec.ts` holds a promotion open to show it.

### Links into the file

Links are href text in other people's bodies. A promotion rewrites none of them, and neither
does a move.

**A link names a sheet or a page, and a version.**

- **A sheet is written `sheet=`** (`formatPageName`). `page=` is read as the same thing for
  good (`pageNameOf`), so every link already written keeps working, and the app writes it no
  more. Beside `p=`, "page" is the word a reader takes for the printed page.
  - **MCP's tools use the two words that way.** A sheet is `sheet`, a range of them `sheets`,
    and the printed page is `page` (MCP.md §8). An answer says "sheet" and "page" in the same
    senses, and names both: `{ "sheet": 53, "page": "49" }`.
  - **A call written for the tools before the rename is refused, not misread.** Its `page`
    was a sheet's number, and `page` is now a printed page's label, a string, so a number
    there fails the schema; `label` and `pages` are no longer parameters, and the schemas
    are strict. A prompt that passes `page: "12"` as a string still asks for a printed page.
    The prompts and skills that call the tools are few, and are changed with the rename's
    deploy.
  - **A tab whose bundle predates `sheet=`** ignores it: it opens such a link at the first
    sheet and draws nothing, as one that predates `p=` does with that
    (PDF_FRAGMENT_LINKS.md §6).
  - **The rename is deployed to every instance together.** Between two builds `page` is a
    sheet on one instance and a printed page on the other, and a skill written for either
    misreads the other with nothing refused.
- **`v=<n>` is the version a link was written against**: the number in that version's
  address, which a person can read, type and check.
  - **A `v=` belongs to the `sheet=` or the `p=` before it**, and is written straight after
    it: `#sheet=50&v=2&text=…`. Parameters are read left to right (PDF_FRAGMENT_LINKS.md §2,
    "Pairing"), so a `v=` before any of them is ignored.
    - **It stamps every `text` of its page, the ones written ahead of it included**: a hand
      that put it after the `text` meant the same page (`parseFragmentPassages`).
    - **A page's first readable `v=` is its stamp**, and a second is ignored.
    - **One that doesn't read is no stamp at all**, as a `sheet=` that doesn't read is no
      page: `v=0`, `v=02` and `v=x` leave the link unstamped, which names the first version
      (`versionStampOf`).
  - **A link with several passages stamps each of its own.** The app writes one version on
    all of them. A hand-written link whose stamps differ has each passage read by its own
    stamp.
  - **A tab whose bundle predates `v=`** ignores it, and reads the sheet on whichever version
    it shows, with nothing to say so. That takes a tab open since before the deploy and a
    file that has gained a version since.
- **A link without `v=` names the file's first version, always**, by sheet or by page. That
  holds for every link that exists before a file's second version does, and while a file has
  one version it changes nothing.
  - **On a version's own address, a link without `v=` names that version**: the address has
    already said which. `/pdf/book/v/2#sheet=49` is sheet 49 of version 2. This is the one
    place an unstamped link is not read as the first version.
- **A `p=` names a version as a `sheet=` does.** Its label is read on the labels of the
  version it names (PDF_FRAGMENT_LINKS.md §2, "Which sheet"), and on a version without usable
  labels `p=<n>` is that version's sheet n. Nothing in an unstamped `p=5` says which draft's
  page 5 was meant, and a set of drafts has a page 5 each.
- **The address says which version is shown, and `v=` whose sheets the link counts.**
  `/pdf/book#sheet=50&v=1` shows the latest version, at the sheet that version 1's sheet 50
  became. `/pdf/book/v/1#sheet=50&v=1` shows version 1 itself.

**A link is carried from the version it names to the version shown**, through the page map of
each version between them.

- **In either direction**: forwards to a later version, and backwards to an earlier one or off
  an abandoned one. A link stamped `v=4`, where version 4 was abandoned over version 3, is
  carried from 4 back to 3 and on to the latest.
- **A `p=` is carried as a `sheet=` is.** The sheets carrying its label on the version it
  names each go through the maps, and its words are looked for on the sheets they reach, the
  first that holds them (§2 there, rule 3).
- **The map comes first, then the words.** The passage is looked for on the sheet the maps
  give, and the miss (PDF_FRAGMENT_LINKS.md §6, step 3) still finds one that isn't there,
  where it occurs exactly once in the version shown. The miss alone already carries such a
  passage. The map is what carries a link without words, and a passage that an unmapped sheet
  also holds, which would be drawn there with nothing to say it is the wrong one.
- **A sheet with no counterpart is carried only by its words.** The sheet may be removed or
  unmapped on the way, or be one the version shown lacks when a link is carried backwards.
  A link to it with words is looked for in the whole version shown, and drawn where they
  occur exactly once. One without words, or whose words are missing there or found on
  several sheets, is not carried.
- **No link is carried where a map on the way is missing**, with words or without. The map is
  missing because a revised text stands between the two versions, and there a match of the
  words doesn't say the passage is the one the link's writer meant.
- **One function carries a sheet**, for the viewer, the cited-page route, MCP and the checks
  (`carrySheet`, `src/lib/pdf-page-map.ts`, which is safe in a browser), so none lands a
  link on a sheet another would not.
- **One module reads a link against a file's versions**, for the same four
  (`src/lib/pdf-link-reading.ts`, safe in a browser): which version a page names
  (`namedVersion`), and what it comes to on the address it is read on (`readPage`). Its
  answers are *here*, *carried*, *elsewhere*, *abandoned* and *no such version*. *Carried*
  holds the sheets the page names on its own version and their counterparts on the version
  shown, which are none where no sheet has one.
- **The viewer holds what that reads among its props**: each version's number, state,
  sheet count, labels and page map, as one JSON string (`linkVersionsJson`, read back by
  `parseLinkVersions`), so the prop is the same value from one render to the next.
  `PdfViewer` applies `#sheet=` on its own, before any passage is found, so it asks the
  surface which sheet to open at (`opensAt`, from `openingOf`): the sheet as written, the
  sheet a carried page reaches, or none.

**A link that can't be carried opens the version it names**, where its sheet and its words are
what its writer saw.

- **From the bare address, the viewer goes to that version's own address** with the link as
  written, `/pdf/<slug>/v/<n>#…`, replacing the history entry. Its banner says which version
  the reader is on and links the latest. So in a file whose versions are drafts, every link
  written against a draft opens that draft.
  - **It goes before the viewer mounts** (`PdfSurfaceClient`, from `arrivalOf`). Only the
    browser has the fragment, so the page for the latest arrives first, and the surface
    waits one render for the fragment and never opens bytes the reader is about to leave.
    A `?sel=` goes with it.
    - **A link to a sheet with no counterpart, with words, asks the server first.** Page
      maps join the two versions, so it is carried by its words alone, and only the server
      can say whether they occur exactly once in the version shown. The surface asks for
      the link's first passage before the viewer mounts, and stays where the answer is
      yes. With no answer, or a call that fails, it opens the version the link names.
    - **The fragment is read only once the address bar shows this page's own path.** On a
      client navigation the surface renders a commit before the router writes the new URL,
      and the fragment still in the bar is the page's the reader came from.
  - **It goes by a full load (`location.replace`), and every link the surface offers that
    carries a fragment is a plain `<a>`**: the passage offered on another version, and an
    abandoned version's link to the latest. Next's client router (16.2.11) keeps the
    fragment of a client navigation with the route it reached and puts it on every later
    client navigation to that path, so a `router.replace` to `/pdf/book/v/1#sheet=50` leaves
    that path carrying `#sheet=50`. The next plain link to it, the version banner's
    included, then arrives by a fragment its reader never followed, which names a version
    and so sends them somewhere else. Search's page links are plain `<a>`s for the same
    reason (TODO.md has the rest of the app's).
  - **A link whose passages name different versions goes by its first page**, the one the
    viewer opens at. The others are then read on that version's own address, where each
    that names another version is offered at that version's address.
- **On a version's own address the viewer stays**, since the address chose the version. Its
  banner says the link names another version and couldn't be brought to this one, and offers
  it at that version's address.
- **A link that names an abandoned version has no version to open.** Where that version kept
  a map, it is carried off it. Where it didn't, the viewer stays, says the version was
  abandoned and its sheets were never matched, and sends a link without words nowhere: it
  opens at no sheet, since the sheet named is one of bytes that are gone.
- **A `v=` that names no version of the file** opens the sheet as written, with a banner
  saying the file has no such version. This is what `v=2` gets on another file that has taken
  a deleted file's slug.
- **In those two cases alone, a passage is looked for by its words with no map behind it**,
  since there is no version to open instead. It is drawn where the words occur exactly once
  in the version shown, and the banner says it was found by its words alone
  (`readByWordsAlone`; the miss's own question, `locateFragmentMisses`, asked of every
  sheet).

**A link that was carried says so in the viewer's banner, where that changed what it
opens.**

- **It says how the link was read** ("read as version 1: its sheet 50 is sheet 49 here") and
  offers the current form to copy. A link carried to a sheet of the same number, its words
  found there, opens as it always did and says nothing: after a corrected scan that is nearly
  every link into the file (`carriedElsewhere`).
  - **A carried `p=` says nothing where the sheet it lands on carries that label on the
    version shown**, which is where the same link read on this version would open.
  - **The current form names the sheet as a writer would** (`pageNameForSheet`): by its
    label on a file whose labels are usable, and by sheet otherwise.
  - **It says so where the words and not the map brought it**: "its sheet 1 has no
    counterpart here, and its words were found on sheet 5", or the sheet its own became
    beside the sheet the words were found on.
- **Words not found where the link was carried** are reported as any miss is, "Not found on
  page n". The miss's answer also says whether the version the link names holds them
  (`locateFragmentMisses`, whose answer for each passage is a sheet and `heldByNamed`), and
  the row then offers the passage there. A link whose words a better copy corrected, and one
  whose passage a later draft cut, both end here.
- **A hand-typed link without `v=`, to the bare address of a file with several versions,** is
  the case the reading gets wrong: its writer meant the latest. Where it was carried to a sheet
  of another number, the banner offers the other reading. Where it wasn't, the reader is on the
  first version, whose banner links the latest.

**Once a file has a second version, every link into it that the app writes carries `v=`**, by
sheet or by page, and a link to version 1 included. A second version is a second
`file_version` row, a candidate or an abandoned one as much as a promoted one, so a file
that has begun to stamp its links never stops. Each names the version its writer read: the
latest, or the version whose own address it was written from.

Each is written by `formatPageName` (`src/lib/pdf-open-params.ts`), which takes a type of its
own (`StampedPageName`): a page's name with its stamp, a version or "the file has one"
(`"sole"`; `pageStampFor`, `src/lib/file-version.ts`, is the rule). `PageName` stays what a
parser returns, where a missing stamp is a reading, the first version, and not an omission.
So every writer must fill the stamp, and the compiler names each of them. That includes a
writer that sends out a name it read, as the cited-page route's redirect and the corrected
hrefs do: with one type for both, an unstamped name would pass from the parser to the writer
unseen. The writers:

- search's page links (`src/lib/search/pdfs.ts`) and the cited-page links (`pdfPageHref`),
  whichever form `pageNameForSheet` or `pageNameForLabel` answers (PDF_FRAGMENT_LINKS.md §8,
  "Which page form a writer takes");
- every passage written through `formatFragmentPassages`: the cited-page route's redirect
  (`placedFragment`), the one-quote CLI's, and the corrected hrefs the check and MCP's
  refusals give (below);
- the page MCP's `read` names in its answer, and the current form the viewer's banner offers.

**A stamp a link brought is kept when the app writes the link on** (`stampOfRead`), even on a
file with one version: it then names a version the file lacks, and the viewer says so.

**A citation's page is a printed page, never a sheet, and names no version.** Its link is the
cited-page route's, `/references/<key>/p/<page>?…` (CITATIONS.md, "A passage in a citation").
The route reads the latest version's labels and page text at every click, for a post's frozen
href as for a doc's. A work is one fixed text, so its file takes better copies and no
revisions, and its printed pages are the same in each.

- **A `quote:*` passage is found by its words**, on the sheets carrying the cited page
  (`placeCitedQuotation`), and by the viewer's miss when it isn't there.
- **A `/pdf/` referent is a link into the work's file, read as one.** Its pages ride in the
  route's query as the referent wrote them, by sheet or by page, each with its `v=`. So `v=`
  is kept from a referent (`fragmentPairs`, whose filter keeps `sheet`, `page`, `p`, `v` and
  `text` and drops every other parameter) and in the query (`parseCitedQuery`).
  - **The route carries each on the server**, as the viewer carries a link on the bare
    address, and redirects to the latest with what it found, stamped. One it can't carry
    redirects to the version it names (`referentTarget`, `src/lib/pdf-link-reading.ts`):
    - pairs that name the latest redirect to the bare address, as written;
    - **pairs the page maps bring to the latest are written for it**, `sheet=<where it
      landed>&v=<the latest>`, where the passage's words are found: on a sheet its page was
      carried to, or failing that on the one sheet of the latest that holds them once. A
      passage whose words are not found is left as the referent wrote it, so the viewer
      reports the miss and offers the passage on the version it names;
    - pairs that can't be carried redirect to the own address of the version they name: a
      map on the way is missing, or the sheet has no counterpart and the words aren't
      found. It goes by the pairs' first page, as the viewer does;
    - pairs whose version is abandoned and kept no map, or was never the file's, redirect
      to the bare address, where the viewer says so.
  - **The redirect is written by `formatPageName`**, as every other writer's is, so a
    referent's `page=` leaves the route as `sheet=`.
  - **A referent on a version's own address**, `/pdf/<slug>/v/<n>#…`, names version n's
    sheets and pages. They ride with `v=<n>`.
  - **The conversion of the hand-written citations** keeps the version each link names. An
    old link has no stamp, so it names the first version: its sheet is turned into a page on
    that version's labels, where they are usable, and the referent is stamped `v=1` where
    the file has a second version by then. The latest's labels would give another page with
    nothing to say so.
- **A file without usable labels** takes a citation's page as a sheet number of the latest
  version (`sheetsLabelled`). So a version that moves its sheets misdirects the citations of
  it that name a page and no passage, and the candidate's card warns of that (The upload).
  They are not carried through the page maps as an unstamped link is. A `sheet=` is a sheet by
  definition, and the maps carry it exactly. A locator is a printed page, read as a sheet only
  for want of labels, so the maps would carry a guess forward. Labels on the new version are
  what fix it.

**The checks read a link as the viewer does**: on the version it names, by that version's
labels and page text, and then wherever the viewer would take it. The integrity check and
MCP's write check share one reading (PDF_FRAGMENT_LINKS.md §8).

- **Each page goes through `readPage`** (`FragmentChecker.check`,
  `src/lib/pdf-fragment-check.ts`), on the address the href names, and a finding names the
  version it was read on and, for a carried link, the version it was carried from.
- **A link the viewer carries is checked where it lands.** Where page maps join the version
  a link names to the version its address shows, a reader is shown the link there, so its
  words are looked for there.
  - **Words that the version named holds and the landing doesn't are a fault**: a better
    copy corrected them, and every reader of the link is told "Not found on page n". The
    integrity check warns (`carried-miss`), naming the sheet the link lands on, and MCP's
    write check refuses, as each does for words that aren't found.
  - **This is decided by the maps**, and by no kind of version. A file whose versions are
    drafts has no map for the link to be carried through.
  - **A carried `p=` is not warned of for landing on a version without labels.** The
    warning is for a link read on the version it names.
- **A link the viewer can't carry is checked on the version it names**, which is the one it
  opens. Words that are gone from the latest version are no fault in it: a revised text
  stands between, and the link opens the draft it was written against.
- **A link that names an abandoned version** is carried off it by its map and checked where
  it lands. Where the version kept no map the check warns, since nothing can confirm the
  link. MCP's write check refuses it.
  - **A link on an abandoned version's own address** is read as the bare address with that
    version's stamp, which is the link that version's page offers (Addresses).
- **A link that names a version the file never had is an error** in the check, and refused
  by MCP's.
- **A link on one version's own address that names another, and can't be carried there,**
  is warned of by both: the viewer stays on the version the address shows and offers the
  passage on the one named. One the maps carry to that address is read where it lands, as
  on the bare address.
- **A link to a version's own address is a link into that version**:
  `/pdf/<slug>/v/<n>#sheet=…&text=…`, which is what a reader on an earlier version copies from
  the address bar. One parser reads a PDF's path for every reader of a link (`parsePdfPath`,
  `src/lib/file-version.ts`), and the three that read an href go through it:
  - `parseFragmentLinkHref` (`src/lib/pdf-fragment-findings.ts`), which the integrity check,
    MCP's write check and the cited-passage route all read an href with, and which answers
    the version the address names;
  - a citation's `referentKind` (`src/lib/entity-chips/kinds/citation.ts`, through
    `pdfReferentPath`);
  - `check-pdf-fragment-links.ts`, for the PDF a `/pdf/` referent names.

  MCP's `parseRef` reads a version's address too, and its `ResolvedFile` carries the
  version's id, number and state, whether the address named it, and the file's versions.
  The fragment checker reads a link's pages on the version each names, and the latest where
  it is asked for a file with no link in hand (`pagesFor`, `pagesAt`,
  `src/lib/pdf-fragment-check.ts`).
- **A link that names a version other than the latest, and lands with its words found, is
  no fault**, and every link written before a file's second version is one. The integrity
  check lists such a link only under `--verbose`: a carried one with its form for the
  version it was carried to, and one that isn't carried with the version it is read on.
- **Both cover a link without words too**, `#sheet=5` with no `text`, which the check already
  reads (PDF_FRAGMENT_LINKS.md §8).

**The integrity check can date a link, which the viewer can't.** `ydoc_update.id` is one
sequence across every doc and every annotation body, and an id is never given twice, so the
two ids on a version's row are a clock. Rows are deleted only with their whole body, a
discarded annotation's, which takes its links with it.

- A body whose last update is below a mark was written wholly before it, and one whose first
  is above it wholly after. Neither needs a replay.
- A body edited on both sides is replayed once to the mark, as MCP's `since` replays a doc,
  for the hrefs it held then.
- A post holds the hrefs its doc held at the snapshot it was published from
  (`ydoc_snapshot.last_ydoc_update_id`), which is only the latest that any of them can have
  been written. A post published before a mark was written wholly before it. For one
  published after it, the doc is replayed to the mark, and a link the doc held then is dated
  before it. An event that has lost its snapshot is dated by its time, as a comment is.
- A comment's link is dated by the earliest of its revisions that holds the href: that
  revision's time, against the times the version was uploaded and promoted.
- A citation's `/pdf/` referent is dated as a link mark's href is, in the body that holds
  its chip.
- A body that can't be dated, one with no log or one whose replay fails, is taken as
  written before the mark, so the check stays quiet rather than guess.
- Only the upload's mark is asked today, which is what the warning below needs. The
  promotion's is stored for the batch under Open.
- An update whose transaction was open when a mark was read can carry an id below the mark
  and commit after it. The check only warns, so that is accepted.

**The check warns of a link without `v=` written after its file's second version was
uploaded**, by sheet or by page, which only a hand can have typed (`LinkDater`,
`src/lib/pdf-link-dating.ts`; the mark is version 2's `uploaded_at_update_id` and its
time). The viewer has only the URL, so it reads by the rules above. A link pasted from an
older body is dated at its paste. A link on a version's own address needs no stamp, and is
not dated.

**MCP refuses a link without `v=` into a file with several versions**, and gives its stamped
forms. Its `read` of a sheet of such a file names it in its stamped form, so a model has it
before it writes.

- **A link with `text` is placed by its words**, on the latest version and failing that on
  the first, and the corrected form names where they were found (`stamped`). Words neither
  holds are refused as any miss is, read on the latest.
- **A link without words has nothing to say which reading was meant**: the first version's,
  by the rule, or the latest's, which a model that has just read the file means. The refusal
  gives both, each with the sheet it would open (`readings`).
- **A link to a version's own address is not refused**: the address has said which.

**A version's number and an update id are one instance's own.** A doc copied to another
instance carries links whose `v=`, and whose dating, mean nothing there. That is left for the
work that makes docs portable between instances, which update ids need as well.

Rejected, with reasons:

- **Rewriting the sheet numbers in other people's bodies at promotion.** Nothing edits a
  body's text but its own writers: a renamed slug redirects rather than rewriting hrefs, and a
  chip's refreshed label is a cache beside the text. Docs, comments, annotation bodies and
  posts each have their own write path and history. And links from outside the site can't be
  rewritten at all. A batch a person runs over the bodies they may edit is a different thing
  (Open).
- **Reading a link without `v=` as the latest version.** A link typed by hand would then be
  right, and every older link nobody rewrote would land on the wrong sheet with nothing to say
  so: the viewer can't tell when a URL was written. Which bytes a link means matters most
  when a new version exists to correct them.
- **A `p=` that names no version**, read on the latest's labels. For a better copy it needs
  no stamp, since the printed pages are the same in each. In a set of drafts it sends every
  earlier link to the latest draft's page of that number, and nothing in the link says which
  draft was meant.
- **A hash for `v=`**, the first digits of the bytes' `sha256`. It can't be read, typed or
  compared by eye, it is a second name beside the number in the address, and the same bytes
  uploaded twice give two versions one stamp. What it adds is noticing bytes other than the
  ones a link was written against, which matters only between instances (above).

### Earlier versions

- **An earlier version stays readable** at its address, with its bytes, its page text at
  every version it was extracted at, and the anchors on it.
- **No version is purged.** A version goes only as its file does, by the soft deletion that
  exists. `FILE_STORAGE_DIR` grows by a whole copy per version, and nothing shrinks it
  (Open).
- **`scripts/upgrade-pdf-text-version.ts` works version by version**, over every version that
  has its bytes: it extracts, restamps anchors and deletes older extractions within one
  version. An abandoned version has no bytes to extract from and
  is skipped.
  - **It locks the file row for each file's writes**, as a move does, so it can't write an
    old target back over a moved one. A restamp also names the version the anchor was on
    when the script read it, and writes nothing where the anchor has left that version. The
    page text of a version abandoned while the script ran is not written.
  - **It doesn't read `file_anchor_move`.** A kept target's sheet, quads and quote stay true,
    since a version's bytes never change. Its offsets and its text version may name an
    extraction the script has since deleted, which an undo of that move writes back as it
    was kept (Moving a note forward, the recipe).
- **Restoring an earlier version** is uploading its bytes again: an ordinary new version.

### Rejected designs

- **A promotion that waits for every anchor.** Each anchor on the latest version has a stored
  item, which a pass or a reviewer places on the candidate or a reviewer leaves behind, and
  the promotion is refused while any is undecided. It fits a better copy and nothing else: in
  a revised text many notes have no place, and whether one applies is its author's to say,
  not a reviewer's. It also needs the pass rerun whenever an anchor or the text version
  changes, and a check of every anchor against its item under the promotion's lock.
- **A kind stored on the version**, better copy or revised text. Every reader of a note or a
  link then has two behaviours, and the one less used fails with nothing to show it. What a
  reader needs is already data: the version an anchor is on, and whether a map exists.
- **Moving a note on a match of its words alone, whatever the kind of version.** In a revised
  text the sentence can survive and the note not apply.
- **A version as a row of the `file` table**, with what the bytes decide swapped between the
  two rows at promotion. Everything that reads a file then reads a version unchanged. But the
  row is a file in the table and nowhere else, and each place that means "a file" needs a
  rule for it: a slug of its own, renamed with its file's; visibility, owners and deletion
  taken from its file; a clause to leave it out of every listing of files and another to keep
  its notes in every listing of notes; a refusal in every manage operation; a title that is
  never shown. The swap needs `file_page_text`'s rows parked at negative page indexes to get
  past their own key. And a note that isn't moved ends up on another file's id.
- **A slug per version** (`book-v1`). It has to be claimed, can be taken by a real file, and
  follows a rename only if every version is renamed with it.
- **New bytes in place on the same row, with the outgoing text moved to a side table as a
  `text[]`.** The text would need a second, unindexed home, and the new bytes couldn't be
  opened, measured or searched before they were the file's.
- **Notes on a candidate.** A reader who spots a fault in a new scan could say so on it. But
  abandoning the candidate would then either delete readers' notes or be refused while one
  stands, which lets any reader block it.
- **A candidate only its managers can read.** It needs a read rule of its own at the page,
  the download, the byte route and MCP, and a reader who knows the hash must be kept from the
  bytes. The file's list of versions marks a candidate as one, which is all a reader needs.
- **A copy of the latest version's hash, page count, labels, outline and filename on the
  `file` row**, so that the modules reading them today stay as they are. Seven columns stored
  twice, kept in step by two writers and a check, and a write that skips the rule fails
  silently until the check runs.
- **A candidate as an ordinary PRIVATE file owned by its uploader.** It appears in that
  person's `/files` and search until promotion, and it takes annotations and links like any
  file.
- **No new notes on an earlier version.** It refuses a reader who has chosen an older scan,
  and leaves a draft that can't be moved no way out but discarding it.

### Open

- **A batch that rewrites the links in bodies its runner may edit**: `page=` to `sheet=` or
  `p=`, a stamp for an earlier version to the latest, or a link to a citation. It is not
  designed here. The clock above is what would let it date a link, and nothing built
  depends on it.
- **A viewer left open across a promotion is not told.** It shows the version it loaded,
  correctly, until it is reloaded (TODO.md, "PDF versions").
- **A bot can't read the candidate it uploaded to a PRIVATE file only its person owns.**
  The upload's rule opens the upload and nothing else, so the address it is answered is
  `not_found` to its other tools. Whether a bot should read what its person may is a
  question for PERMISSIONS.md's "Bots", and wider than versions.
- **Pairing a sheet by hand, and building a map again.** An unmapped sheet stays unmapped. A
  map is read whenever a link is, so a later pairing would mend the links to that sheet at
  once. It is built when a file needs it.
- **A map for sheets that reflow.** A map pairs one sheet with one, so a page whose words now
  run over two sheets has no counterpart. Pairing a sheet with a part of another would carry
  the links to it.
- **Search and citations across a set of drafts.** Both stay on the latest version. A search
  that reaches an earlier draft, and a citation that names one, are not designed.
- **A curator who moves other people's notes.** Only a note's author moves it one at a time,
  so a note whose author is gone stays where it is unless a carry takes it.
- **Moving a note back, or undoing a move from the app.** The history keeps what an undo
  needs, and a carry can be undone from the database (Moving a note forward).
  - **An undo that finds a kept target's offsets again.** The recipe writes a target back
    as it was kept. Where the text-version script has deleted the extraction its offsets
    are into, they would be found again from its quote, on its sheet at the current text
    version, and nothing does that.
- **Where a link part's shown move is said.** The move is written and flagged as a note's
  is, and nothing draws it: a part has no card. The link's banner in the viewer, its
  `/link/<id>` page and the tray are the places it could be.
- **A hidden move's sign for its own author.** No card says a hidden move happened, so its
  author shows one again from the page of the version the note left, and has no list of
  the moves hidden on their notes.
- **A rectangle drawn in the viewer.** The viewer captures a text selection alone
  (`captureRectTarget` has no caller), so a rectangle note is placed by hand only as a note
  on text, and the suite's rectangle notes are made by a fixture.
- **A nudge by email** to an author with notes on earlier versions.
- **A tool for MCP that moves a note**, and a word of a move in its answers. A bot's notes
  are in the worklist of the person it works for. The move takes an `Actor`, so the tool is
  a wrapper when it is wanted. MCP's threads and its `read` say which version a note is on,
  and nothing of how it came there.
- **Tools for MCP that build a page map, promote a candidate or abandon one.** MCP uploads a
  candidate and a person does the rest on its page. Each of the three takes an `Actor`, so a
  tool is a wrapper when it is wanted.
- **Purging a version**, to free its bytes. It needs a rule for the notes still on it and for
  the links that name it.
- **Decisions made against a candidate before its promotion**, and written with it. They need
  a table of pending moves and a rule for an abandoned candidate.
- **The answers given about the runs of an abandoned candidate's map**, which the next
  candidate's map asks again.
- **A new edition** (§12). It can be uploaded as a revised text. Whether an edition should be
  a version of its predecessor's file or a file of its own, with a reference and citations of
  its own, is a separate question.

### Checks and tests

**Four migrations carry it, in this order:**

1. `file_versions`: `file_version`, with a row numbered 1 for every file, and
   `file.current_version_id` with its foreign key on the pair; the columns the bytes decide
   moved from `file` to that row; `file_page_text` keyed by version; `file_version_id` on
   `annotation` and the anchor tables, filled for every row with a PDF target; and the
   partial unique index that allows a file one candidate.
2. `file_version_anchor_checks`: the CHECK that `file_version_id` is set exactly when a row
   holds a PDF target, after the fill is repeated.
3. `file_version_page_maps`: the page map's four columns on `file_version`.
4. `file_anchor_moves`: the history of moves and the "stays here" marks.

- **The deploy that carries the first takes the PDF surfaces down for the length of its
  build**, and that is accepted. `deploy/deploy.sh` migrates before it builds, so until the
  new build is swapped in, the running one reads `file` and `file_page_text` by columns the
  migration has moved. Its writes to a changed table fail there, on a missing column or on
  the second migration's CHECK, so none lands wrong. A build that fails after the migration
  leaves those surfaces down until one succeeds, whatever the script's message says of the
  live site.
- **The last two change nothing a running build reads.** Every version that exists when
  they run has no map and no move, so every link goes on opening the version it names and
  every note stays where it is, until a manager asks otherwise.
- **`sheet=` is deployed to every instance together** (Links into the file).

**The integrity checks** (scripts/integrity/README.md has each one's reasons):

- **`check-file-versions.ts`** reads back what no constraint can hold:
  - every file has a latest version, which is promoted and not abandoned, and its versions
    are numbered from 1 with no gap;
  - every version that is not abandoned has its bytes on disk, and an abandoned one has no
    page text;
  - every anchor with a PDF target names a version of its file, and none names a candidate
    or an abandoned version, over all four anchor tables;
  - no `tag_anchor` or `comment_quote_anchor` row holds a `PDF_TEXT` selector on a file
    with more than one version;
  - **every page map is one** (`map-unreadable`), **has a base** (`map-without-base`), and
    **pairs sheets that exist, no two with one counterpart, each run written in as its
    answer says** (`map-fault`, one line for each of `pageMapFaults`'). An abandoned
    version's map is checked too, since a link that names it is still carried through it;
  - **every move's destination is a promoted version** (`move-to-unpromoted`) **later than
    the one it left** (`move-not-forward`), later being by version number within one file,
    **and an anchor is on the version its newest move reached** (`anchor-not-where-moved`),
    the marks left out of all three;
  - **every move was made after the version it reached was uploaded, and not later than
    now** (`move-out-of-time`). The times are UTC, as Prisma writes them; a `moved_at`
    left to the column's `CURRENT_TIMESTAMP` default is the server's local time instead,
    so `writeAnchorMoves` names it;
  - **a move left the version its anchor's move before it reached** (`move-chain-broken`),
    **and a move or a mark names versions of its anchor's own file** (`move-off-file`).
    An undo relies on both;
  - **every "stays here" mark names the version its anchor is on** (`mark-off-version`),
    **which is not the latest** (`mark-on-latest`), **and no anchor has two** (`two-marks`,
    which the table's unique indexes refuse, so the check only reads the claim back).
- **`check-pdf-anchors.ts`** checks every anchor's quote against the page text of the
  version it names, and reports a target that names no version.
- **`check-pdf-fragment-links.ts`** reads every link as the viewer does, carried through
  the maps and checked where it lands, and dates a link without `v=` (Links into the file).
- **`check-tag-constraints.ts`** proves each CHECK, each pair key and the one-candidate
  index by attempting the violation.

**The unit tests**, for the pure parts:

- **the page map** (`src/lib/pdf-page-map.test.ts`): a first sheet removed, a last sheet
  removed, blank sheets added, a sheet removed where only an added blank stands, a label on
  two sheets, a label on two sheets of one version and three of the other, a label the
  version lacks, a sheet whose own label is empty, labels corrected, a sheet without text
  inside the corrected stretch and one whose neighbours kept their answers, a sheet whose
  text was rebuilt and is proposed by its place, no labels, a sheet left unmapped, a
  reflowed pair left unmapped, a run of sheets of each kind before and after it is accepted
  or declined, a sheet carried through the maps in either direction, a stored map read
  back, and each fault the integrity check reports. One test holds the alignment's
  comparison to `sheetsAlike`'s answers;
- **the placing rules** (`src/lib/pdf-placing.test.ts`): a tie broken by `prefix` and
  `suffix` and one that isn't, a quote found once in the version with and without them
  agreeing, words corrected under and over a third, a selection that began inside a word,
  and each answer a rectangle gets;
- **the three measured rules** (`src/lib/pdf-sheet-alike.test.ts`,
  `pdf-quote-carry.test.ts`, `pdf-sheet-fit.test.ts`): each number at its line, words lost
  against words moved to a neighbour, a run the diff would cut at a shared space, an end
  inside a word that was joined, a fit pulled by words paired wrongly, and a sheet of one
  line. The files they were measured on are not in the repository, so the tests are of
  made text and say what each number is of, not that it is the right one;
- **a link's reading** (`src/lib/pdf-link-reading.test.ts`): stamped and not, by sheet and
  by page, from the bare address and from a version's own, carried through two maps and
  backwards, with a map missing on the way, onto a sheet with no counterpart with and
  without words, stamped with an abandoned version that kept a map and one that didn't,
  with a version the file lacks, and a referent's pairs carried on the server;
- **the check's reading** (`src/lib/pdf-fragment-findings.test.ts`): a link carried to a
  sheet that holds its words, one carried to a sheet where they were corrected, one that
  can't be carried and whose words the latest lacks, and one onto a sheet with no
  counterpart;
- **the words** a suggestion, a card and a worklist's line say
  (`src/lib/file-note-words.test.ts`).

**The fixtures.**

- **`scripts/make-test-pdf.ts` draws a sheet with ink and no text** (`inked`: a filled grey
  rectangle), for rule 5 and for a rectangle selection on a sheet without text. A sheet
  with neither lines nor ink is blank.
- **`addTestFileVersion`** (`e2e/db-worker.ts`) inserts a version beside the first,
  promoted or a candidate, through the upload's own writer, so no fixture shares a file's
  id with a version's (Versions).
- **A rectangle note is made by a fixture** (`createTestAnnotation({ pdfRect })`), since the
  viewer draws none (Open).
- **A race is made to happen in order**, since none shows from one request: a fixture holds
  a lock, or changes a row between a carry's working-out and its write
  (`carryAcrossChanges`). The write it then runs is the carry's own transaction
  (`runPlannedCarry`, which `carryFromVersion` is the gate and the plan in front of), not a
  copy of it.
- **A fault no write layer makes is written by hand** (`makeVersionFault`), for the
  integrity check to name.
- **A write layer is called as a given user** where the UI offers that user nothing to
  click (`noteActAs`): a server action can't be reached from a spec but through the UI, and
  the gate is in the layer the action wraps.

e2e/README.md has each fixture's use.

**The existing suite can't prove a read by version**, since a missing filter passes every
test while each file has one version. So four specs make second versions:

- **`e2e/pdf-versions.spec.ts`**: a second, promoted version beside the first, with a note
  and a link part on version 1, and what is drawn and listed at each address, the titles
  and the links.
- **`e2e/pdf-version-upload.spec.ts`**: a fixture and a second with other text. On the
  first, a word is annotated and a `sheet=` link and a `p=` link are written. The second is
  uploaded and promoted from the file's manage page. The spec checks:
  - the upload staying on the manage page and showing the candidate's card, the candidate's
    own page linking its manager there, and nothing of that to a reader;
  - before the promotion, `/pdf/<slug>` and `/pdf/<slug>/v/1` showing the first bytes and
    `/pdf/<slug>/v/2` the second, to a reader who can't manage the file;
  - an annotation refused on the candidate, and a note with no target written there and
    listed on every version's page;
  - after it, the note drawn on `/pdf/<slug>/v/1` alone and listed on the latest's page under
    version 1, with its card's link on the bare address landing on that entry;
  - both links, unstamped, opening version 1, and a link the app writes afterwards carrying
    `v=2`;
  - a viewer opened before the promotion still reading the first bytes, and its capture
    refused;
  - the banner's link from `/pdf/<slug>/v/1` to the latest, followed without a reload,
    showing the second bytes;
  - `/pdf/<slug>/v/2` naming its version in its title while it is the latest;
  - a version uploaded through MCP's route by a bot, of a file that only the person it works
    for owns, a retry answering the same candidate, and the upload refused for a token whose
    user neither manages the file nor works for someone who does;
  - a note made on `/pdf/<slug>/v/1` after the promotion, drawn there and not on the latest;
  - a search hit coming from the latest version's text alone;
  - the addresses following a rename of the file;
  - `/pdf/<slug>/v2` redirecting to `/pdf/<slug>/v/2`, and each version's download saved
    under its own filename;
  - a second candidate abandoned, its address saying so, and the next taking a new number;
  - a writer whose one note on version 1 is their own draft: it is their worklist's one
    line, and no posted note is listed.

  And, each by making the race happen in order:
  - a capture begun beside a promotion waiting for it and refused;
  - an upload recorded while an abandoning holds the lock on the hash waiting, and refused
    once the blob is gone;
  - a manager's click on a candidate another manager has abandoned and replaced, refused,
    with the version they never saw not promoted;
  - the link check reading a link on the version it names and dating one without `v=`.
- **`e2e/pdf-better-copy.spec.ts`**, a better copy: two fixtures with the same text, the
  second having its first sheet removed, a blank sheet added and one word changed. It is
  five tests, each its own file:
  - **the links**: the pages matched at the upload, the stored map's blank sheets, which
    are the blank-sheet read's own answer (the sheet the better copy gained is one, and
    neither copy's plate is), what the candidate's card on the manage page says of the
    map and the map drawn under it, the map's page refused to a reader who can't manage the file, where a `sheet=`
    link and a `p=` link written against the first copy land, the banner saying how each
    was read, a link to the removed sheet carried by its words or opening version 1, a link
    carried backwards on version 1's own address, MCP's `read` and its write check reading
    the same links, and the link check's `carried-miss` for words the better copy
    corrected;
  - **the notes**: on the first copy, by two users, a word annotated, the changed word
    annotated, a passage given an anchored link, a rectangle annotated and replied to, a
    draft, and a part of a link not yet minted. The second is uploaded as a better copy and
    promoted with the carry. The test checks what the candidate's card says would carry and,
    after the refresh that takes the card away, what the carry did; after it, the highlights on `/pdf/<slug>`, both users' among them, the changed word's
    note with its new quote, the rectangle and its reply where the fit puts them, and no
    sign of a move on any card; the draft and the unminted part still on version 1, the
    draft listed in its author's private notes on the latest's page and the part not drawn
    there; two notes posted on version 1 after the promotion and one of them marked "stays
    here", with a second carry from the manage page showing what it would do, moving the
    other and leaving the marked one; and the carry's moves shown once a manager shows
    them. **It then undoes the first carry in SQL**, by the recipe above, and compares
    every anchor's row with what it was before the carry;
  - **the write's own condition**, with each change made between a carry's working-out and
    its write: a note marked "stays here", one given another target, one whose text version
    alone was restamped, and one that left the version. A look at what the carry would do
    comes first and leaves the version without a map. The carry then moves the restamped
    one and a note nothing touched, counts the other three as skipped, and stores a map on
    its way, which its undo takes away again. A second carry is refused, and moves
    nothing, where the map it meant to store was stored by another request meanwhile;
  - **a run of sheets**: a sheet whose text the later copy reads quite otherwise, which the
    map proposes by its place. A note on it whose words stand twice in the later copy has
    no place until the run is accepted on the map's page, and the carry offered below the
    map then moves it to the sheet the run paired;
  - **the integrity check**: a carried file is clean, and then one fault for each note or
    version, written by hand, is named by its line. `two-marks` is the one check with no
    test, since the table refuses the fault.
- **`e2e/pdf-revised-text.spec.ts`**, a revised text: a third fixture whose text is reflowed
  onto more sheets, with one passage cut and one rewritten. It is uploaded as a revised
  text and promoted. The spec checks:
  - nothing moved, and every note listed on the latest's page under version 1;
  - the author's worklist, with a suggestion for a passage that survives, accepted, and its
    card and version 1's list saying it was moved;
  - a note on the rewritten passage placed by hand, and one on the cut passage marked as
    staying and gone from the worklist;
  - a draft and a part of the open link in the worklist, each marked as staying and the
    mark taken off again from the list, and then each moved, the tray's store loading
    again;
  - the author's own card on version 1 marking a note and taking the mark off, and a move
    hidden and shown again;
  - a move of a marked note taking the mark off, a move backwards refused, and a mark on
    the latest refused;
  - another user, and a manager who is not the author, offered no move of that author's
    notes, and the write layer refusing each of them;
  - a bot's note in the worklist of the person it works for;
  - the `/annotations` filter;
  - a draft opened on a selection in one tab and moved from another, whose post from the
    first tab is refused, the note staying the draft it is on the version it reached;
  - a link written against version 1 opening version 1, by sheet and by page.

  The two long specs end on a clean run of `check-file-versions.ts` over their own carries,
  moves, marks and the SQL undo.

## 14. A file's manage page

One page per file where its managers do everything managing it involves: rename it,
re-slug it, change its visibility and its **owners**, delete and restore it, and for a PDF
upload, promote, abandon and carry its versions. The viewer is a reading surface, which
tells every reader when a version waits to replace the latest (What the viewer keeps).

### The address and the gate

- **`/files/<id>/manage`.** The segment takes a file's id, and its slug or a past slug too,
  which redirects to the id. Every link the app writes uses the id, as `/doc/<id>/edit` does:
  - the page changes the slug, so a slug address would move under it;
  - two deleted files may share a slug (`resolveFileParam` prefers the live one), and a
    deleted file is exactly what this page has to open, to restore it.
  - The id is `StoredFile.id`, looked up on `file` and never on `file_version`, though a
    migrated version 1 has the same id (§0).
- **The param is read as an id first, and as a slug only where no file has that id**: a
  `findUnique` by id, then `resolveFileParam`, which takes a slug alone. `resolveDocParam`
  reads a doc's in the same order. A slug is whatever a manager types, so a file can be
  given another file's id as its slug. Read slug first, that file would answer the other's
  Manage links.
- **The redirect from a slug to the id comes after the gate**, as the download's landing
  orders them (`src/app/files/[slug]/landing.tsx`). A reader who may not manage the file is
  answered Forbidden at the address they typed, and learns no id from it.
- **The page is `src/app/files/[slug]/manage/page.tsx`.** The segment keeps the name
  `/files/[slug]` already has, since Next refuses two names for one segment.
- **Gated on `canUserManageFile`**, and **opens a deleted file**: the page shows the file
  as deleted and offers its restore. The acts that refuse a deleted file (an upload, a
  promotion, building a map) keep refusing it.
  - **A deleted file's page is its facts and its restore.** Every other section is drawn
    disabled, under one line that says to restore the file first, as `/files` disables the
    visibility cell of a deleted row. The write layer would take a title, a visibility and
    an owner list for a deleted file, and the page offers none of them: what a manager
    wants of a deleted file is to have it back, and each of those can be done a moment
    later.
  - **Nothing on a deleted file's page links to it by its slug**: the link to read it, each
    version's link to its page in the viewer and the address the Address section spells out
    are plain text. `/pdf/<slug>` answers 404 for a deleted file, or opens the live file
    that took its slug meanwhile.
  - **A deleted file's slug can't be changed at all, by this page or by MCP.**
    `setFileSlug` refuses one, and so does the revert: "This file is deleted, and its url
    can't be changed until it is restored."
    - A deleted file's slug is free for a live file to take (`file_slug_live_key`,
      `src/lib/file-slug.ts`), so it names nothing until the restore, which is where it is
      settled (`freeFileSlugFor`).
    - **A change in between could fail on `file_slug_history`'s unique index** (read from
      `changeFileSlug`, not reproduced). A live file may take the deleted file's slug,
      change away from it and so hold it as a past one. Renaming the deleted file would then
      record that slug as its own past one, and `clearDeadHistoryRow` clears only rows
      that lead to a deleted file.
    - **The refusal is in `changeFileSlug` and `revertFileSlug`** (`src/lib/file-slug.ts`),
      under the file row's lock, so a delete committed meanwhile is seen. The revert's
      `Actor` function is `revertFileSlugAs` in `src/lib/file-manage.ts`, beside
      `setFileSlug`, with the gate. The refusal is one rule in the write layer.
    - MCP's `manage` restores before it sets a slug, so one call that does both still
      works.
  - A signed-out visitor goes to `signInPath(<this address>)`. A reader who may not manage
    gets Forbidden, as `/doc/[slug]/slug` answers, with a static `<title>` ("Manage
    file"), never one read from the file.
- **The ADMIN "Show all files" override opens nothing here.** It widens a listing and grants
  no right, so a PRIVATE file it lists has no Manage link and this page refuses it.
- **One page for every format.** A `.docx` has no viewer, so this is the only page about
  it: `/files/<slug>` is where a download lands after a sign-in, and nothing links there.
  Its versions section lists the one version it has, with its download, and offers no
  upload, since `takesVersions` still needs page text.

### What the page holds

Top to bottom, each a section of its own:

1. **The file.** Its title, a link to read it (`/pdf/<slug>` for a PDF, the download for
   any other format; none for a deleted file, above), and its facts: filename, type, size,
   pages, added and by whom, last changed and by whom, the count of annotations. The type
   aside, these are the cells `/files` shows for its row.
2. **Title.** `setFileTitle`. A title keeps no history, so a rename from here can't be
   undone either (TODO.md, "`edit_link` and `rename_file` can't be audited or undone",
   item 4, now holds for the browser too).
3. **Address.** `SlugManager` with a `"file"` entity type: change, and revert to the last
   slug. **It offers no deletion of a past slug.** Every fragment link into the PDF written
   before a rename names the old slug, and the history row is what still opens it
   (docs/PDF_FRAGMENT_LINKS.md). A doc's slug page offers that deletion; a file's does not.
   - **A revert inside an hour of the change keeps no row for the slug it leaves**
     (`REVERT_DISCARD_WINDOW_MS`, as for a doc's): it is the change's undo. A link written
     against that slug in that hour stops opening, and the page says so beside the button.
   - The address it spells out is `/pdf/<slug>` for a PDF and `/files/<slug>/download` for
     any other format, so `urlPrefix` alone no longer says it.
   - **It is keyed on the file's slug and its past slugs.** `SlugManager` keeps the slug and
     the history it was mounted with, and on its own page nothing else changes either. Here
     a restore can change both (item 7), and without the key the section would go on
     showing the slug the file was deleted under.
4. **Visibility.** `setFileVisibility`, with what PRIVATE means said beside it: only the
   owners listed below can read the file.
   - **Going PRIVATE says what it costs before it is saved**: everyone who is not an owner
     stops reading the file, its notes and the links into it.
   - **A viewer who manages the file without owning it loses it by that save.** An ADMIN or
     EDITOR manages any SHARED file, and a PRIVATE one only as an owner
     (`canUserManageFile`). For them the page says that they lose this page and the file,
     asks for confirmation, and then goes to `/files`.
5. **Owners**, the one browser page that changes them. An ordered list: add from every live
   account in `FILE_MANAGER_ROLES` (the list the doc byline picker reads, labelled by
   `staffDisplayNameOf`), take off, reorder by dragging or by each row's ↑ and ↓ buttons,
   which a keyboard reaches. "Discard changes" puts the edit back to the list it started
   from.
   - **The list is edited, then saved once**, unlike `DocSettingsPanel`'s byline, which
     writes on every click. A hand-over (add someone, take yourself off) is then one
     transaction, and the list in between is never written.
   - **Before the save, the page says what it costs**: on a PRIVATE file, who loses read
     access; for a viewer taking themselves off, that they lose this page, and on a
     PRIVATE file the file as well. That case asks for confirmation, and the page then goes
     to where they can still read the file, or to `/files` if they can't: `/pdf/<slug>` for
     a PDF, and `/files` for any other format, which has no page to read it on.
   - **An ADMIN or EDITOR taking themselves off a SHARED file loses nothing**, since they
     manage it without being on the list (`canManageAnySharedFile`). The page says nothing
     of a loss, asks for no confirmation and stays where it is.
   - One save is one `setFileOwners` call with `allowRemovals` and **`expected`**, the list
     the page loaded. `setFileOwners` takes `expected` and the file row's `FOR UPDATE`,
     both as `setDocByline` has them, so a list someone else changed in between is
     refused rather than overwritten, and reads the list in `ownerOrder`. MCP's `manage`
     passes no `expected`.
   - **`expected` is the list the edit started from, and a refresh replaces neither it nor
     the edit.** Every other save on the page refreshes it, and so does a map build that
     finishes. Were `expected` taken from the refreshed list, a change someone else made
     meanwhile would arrive with it and the save would overwrite that change, which is the
     case `expected` is there to refuse. After a refusal the page keeps the edit, and shows
     beside it the list as it now is, to start again from. A list nobody has touched follows
     a refresh, since no edit has started from it.
   - **The list shows every owner the file has**, one whose account was since deleted or
     moved to a role outside `FILE_MANAGER_ROLES` included, marked as such. `expected` is
     compared with all of them, and `setFileOwners` lets such an owner stay.
   - **An owner change keeps no history**, as a title doesn't: `updatedByUserId` alone says
     who made the last one. On a PRIVATE file it is also who can read it (the same TODO.md
     item, item 5).
6. **Versions.** A file of any other format has its one version here, with its download,
   and nothing else. For a PDF, everything §13 gives a manager about its versions is here
   (`FileVersionsSection`, `src/app/files/[slug]/manage/versions.tsx`, over
   `managedVersionsOf`): the upload of a new version (`PdfVersionUploader`), a candidate's promotion and
   abandoning with what a promotion would do (`PdfCandidateActions` and `candidateFacts`),
   the notes and link parts still on each earlier version with the carry that moves them
   (`PdfCarryActions`), each carry's moves shown or hidden (`PdfCarryRecord`), what a
   promotion's carry did (from the action's own answer), and each version's page map with a
   link to its map page. Each version links to its own page in the
   viewer, which is where a candidate is looked at before it is promoted. A candidate's map
   is shown under its card sheet by sheet (A version's page map, sheet by sheet, below).
   - **The two upload options are drop targets as well as buttons** (`useFileDrop`). "A
     better copy" and "A revised text" are two boxes side by side, each with its line on
     what it means, and the box a file is dropped on says which kind of version it is.
     While a file is dragged over the versions section, both boxes are marked as targets
     and the one under it more strongly.
   - **A drop is refused before anything is sent**, in a line under the boxes: more than
     one file (one version at a time); a file that isn't a PDF, in the server's own words
     ("A new version of a PDF is a PDF."); and a file over the site's limit, as `/files`'
     uploader says it.
   - **A drop elsewhere on the section has its default prevented**, since the browser's
     default is to open the PDF in place of the page, and the line asks for one of the two
     boxes. While a candidate waits or the file is deleted, the boxes take no drop and say
     why.
   - **This page is server-rendered and behind no `ssr: false` boundary**, so after an act
     `router.refresh()` delivers the new state, and no act needs the full reload that a
     surface behind one does (CLAUDE.md's `router.refresh()` entry). An upload stays on this
     page and shows the new candidate. A carry's answer, from a carry started on an earlier
     version, stays until its manager asks for the refresh, which can take the carry's own
     control away with the notes it counted.
   - **What outlives a refresh is held by the section, never by a card the refresh takes
     away.** The section's client component is keyed on the file and stays mounted across
     every refresh. It holds:
     - **what a promotion's carry did.** The promotion's own refresh removes the candidate's
       card with the candidate it was about. The section shows it until it is dismissed,
       and nothing is kept in the browser's storage;
     - **that a map build is running**, which the upload box starts and the candidate's
       card reports, the first replaced by the second while the build runs. A build that
       fails is said on the card, which offers it again.
   - **The work nobody is waiting on goes through Route Handlers, not server actions**:
     building a page map, which starts by itself after a better copy's upload, and the
     preview of a promotion's carry (`previewPromotionCarry`), which runs when a
     candidate's card mounts and again after each answer to a run. Each reads both
     versions' sheets and takes seconds, around ten for a book over a thousand sheets.
     Next's client sends a page's server actions one at a time, an implementation detail
     its docs say may change. So as an action, a map build would hold every save made on
     the page meanwhile (a title, an owner list) until it finished. A handler is an ordinary
     `fetch` and runs beside them.
     - **Two handlers, each named by the version's id**, beside `upload` and `limits`
       under `/api/files`:
       - `POST /api/files/versions/<versionId>/map` builds and stores the map
         (`buildFileVersionMap`). A POST, since it writes;
       - `GET /api/files/versions/<versionId>/promotion-carry` answers what promoting with
         the carry would move (`previewCarryAtPromotion`). It stores nothing and answers
         `Cache-Control: no-store`.

       Neither is a server action, and the map page's "Match the pages" asks the first
       handler too. The browser's half of both is `src/lib/file-version-requests.ts`.
     - **Each handler is a wrapper, as an action is** (`versionHandler`,
       `src/lib/file-version-handlers.ts`): the session's `Actor` handed to the same function
       in `src/lib/file-manage.ts` or `src/lib/file-anchor-move.ts`, which holds the gate. A signed-out request is answered 401, as `PUT /api/files/<id>` is,
       and never redirected. A refusal is its `ApiError`'s status with its message as
       `{ error }`, and anything else a 500 with a line that says to reload.
     - **A handler revalidates nothing the page then sees**, so the page calls
       `router.refresh()` itself when a build answers, as `/files`' uploader does after its
       own handler.
     - **The page says a build is running for as long as its own request is open**: the
       candidate's card shows "Matching its pages…" where it would offer "Match its pages".
       Nothing stored says a build is running, so a page opened meanwhile offers the button,
       and a second build started from it is wasted work and no fault: a map is written only
       where the version has none (`writePageMapIfNone`). A promotion made during a build
       is one without the carry, which the card says while it runs, and the map is then
       stored on a promoted version, as one asked for later is.
     - **A version abandoned during a build gets no map.** Abandon is beside the running
       build on this page. `storePageMap` checks that the version is not abandoned before it
       reads, and checks again under the file row's lock, which abandoning holds, storing
       nothing where it now is. The first check alone can pass a moment before the
       abandoning deletes the version's page text. The map is then worked out from no
       text, and stored on a version that links stamped with it are carried through. Read
       from `storePageMap` and not reproduced, so no test stages it.
     - **A preview is asked for again when what it read has changed**: after an answer to a
       run, and after a build. The card asks by the version and the map's stored answers
       (`candidateMapKey`), so an answered run is a new asking, and keeps one asking per
       state of the map for as long as the page is open.
     - **A handler can stream the count of sheets read**, as lines of JSON ending in the
       answer, which a server action can't. The read of each version's sheets would take a
       progress callback for it. Until then the wait shows its steps without a count.
       nginx holds a proxied response until it is whole unless the response says
       `X-Accel-Buffering: no`, so a stream without that header arrives in one piece on
       every deployed instance and line by line on a development machine.
     - **A map build the page stops waiting for still finishes**: the connection dropping
       doesn't stop the server, and a map is stored once. The page shows the stored map
       when it is next opened.
     - **What a manager clicks and waits for stays a server action**: promoting, abandoning,
       answering a run, the look at what a carry from an earlier version would do
       (`previewVersionCarry`, the first click of `PdfCarryActions`), that carry, and
       showing or hiding a carry's moves. A promotion with the carry, a carry and the look
       before one work out their placements first and take seconds too. The manager is
       watching that button, so other saves queued behind it for those seconds are
       accepted.
   - The map page (`/pdf/<slug>/v/<n>/map`) links back here, not to the viewer.
7. **Delete or restore.** `setFileDeleted`. A restore whose slug was taken meanwhile says
   which slug the file came back under (`renamedFrom`).
   - **A restore drops each past slug of the file that a live file took meanwhile**, in
     the transaction that restores it: the rows of `file_slug_history` for this file whose
     slug is a live file's current one.
     - While a file is deleted its past slugs are free as its current one is
       (`fileSlugInUse`), so an upload may take one. `freeFileSlugFor` settles the current
       slug alone.
     - Restored with such a row, the file holds as a past slug the one a live file
       answers on. `resolveFileParam` gives the address to the live file, so the row
       redirects nobody.
     - **That live file's next change of slug then fails on `file_slug_history`'s unique
       index**, a P2002 its manager reads as "That didn't work": the change records the
       slug it leaves, and `clearDeadHistoryRow` clears only rows that lead to a deleted
       file. Reproduced on a development database, with the restore's own calls
       (`freeFileSlugFor`, then its update) followed by `changeFileSlug`.

Every act is a function `src/lib/file-manage.ts` already has, taking an `Actor`, with a
server action in `src/app/actions/files.ts` wrapping it (CLAUDE.md, "A write the UI and the
MCP server share"). The one new act is `updateFileOwners(fileId, orderedUserIds,
expected)`. It checks that both lists are arrays of strings before anything reads them, as
a version's actions check their arguments: an action is sent whatever JSON its caller
likes. Each action revalidates `/files` and this page.

**Every action this page calls answers a refusal, and throws none**: `{ ok: false, error }`,
through one helper, as a version's acts answer through `versionAction`. A production build
replaces a thrown error's message before it reaches the browser, and this page's refusals
are what its manager has to read: the url is taken, the owner list changed, a file needs a
title, a file needs an owner.

- `updateFileTitle`, `updateFileSlug`, `revertFileSlug` and `updateFileOwners` answer, as
  `FileAnswer<T>`.
- **Visibility, delete and restore have answering actions of their own for this page**,
  `manageFileVisibility` and `manageFileDeleted`. `/files`' cells call
  `updateFileVisibility`, `deleteFile` and `restoreFile` and catch what they throw, as every
  admin table's cells do.
- **`SlugManager`'s `"file"` branch reads an answer**, where its other three catch a throw.

### A version's page map, sheet by sheet

The map page (`/pdf/<slug>/v/<n>/map`) draws a version's map as a list of rows
(`PdfPageMapList`, `src/components/pdf/`). A candidate with a page map shows the whole map
under its card on this page, from the same component, so the two never disagree.

**Three pieces draw it.** `pageMapRows` (`src/lib/pdf-page-map-rows.ts`) turns a `PageMap`
into the rows, and is pure and browser-safe, with a unit test beside it.
`pageMapViewFor` (`src/lib/pdf-page-map-view.ts`) reads what the rows and the cards need
besides the map: each version's labels, which sheets have text, the words of each run's
sheets and who answered. `PdfPageMapList` draws them, a client component for its one piece
of state, "Questions only".

- **Every sheet of the base, in order, in rows.** A row is a stretch or a run: its sheets
  on the base, an arrow, its sheets on the version, how many, and a line saying what it is.
  - **A stretch is consecutive sheets of the base outside every run, all of one kind**:
    - matched without a question: sheets that go to consecutive sheets of the version, all
      moved by the same amount;
    - removed: sheets of the base with nothing in their place (`REMOVED`);
    - unmatched with no proposal: `UNMAPPED` sheets.
  - **A run is one row, whole**: a question, open or left unmatched, whose card is in the
    row (below), or sheets paired by an answer, whose card says who answered and when. A run has one
    answer, so nothing splits it. Its sheets of the base are consecutive. The sheets it
    proposes need not be, since the alignment that proposes them can pass over a sheet of
    the version (`pairSheets` collects them one at a time). The row gives the version's
    sheets as a range where they are consecutive, and lists them where they are not.
  - **Added sheets are rows of their own**: sheets of the version that no sheet of the base
    goes to and that no open or declined run proposes. They have no sheet of the base.
    A sheet a run proposes is in that run's row and no other, so every sheet of the
    version is in exactly one row, as every sheet of the base is.
    - **An added stretch follows the row that holds the version's sheet before its
      first**, and comes first of all where it begins at the version's first sheet.
      "Between the rows it falls between" has no answer for every map: the labels pair
      sheets in whatever order they give (rule 1), so two pairs can cross.
- **Each row names its printed pages beside its sheets**, on each side: "36–60 (pp. 3–27) →
  41–65 (pp. 3–27)", "— → 40 (p. 2)" (`pagesOf`). They are read from the first and the last
  of the row's sheets that has a label, and only where that version's labels are usable
  (`usablePageLabels`, each version on its own), since a sheet's number is otherwise all a
  page number would say. They are what says an added sheet is a page the base's scan lacks,
  and the strip's segments name them too.
- **A matched stretch that moved says so**: "1 sheet earlier in version 3". A change of
  offset starts a new stretch, so a boundary between two matched rows marks where sheets
  were inserted or dropped.
- **What a row says of its pairs is read, not stored, and is a fact about them, never the
  rule that paired them.** The map keeps each sheet's counterpart, its runs and its blank
  sheets (`PageMap`), and no rule. So a row says on how many of its pairs the page numbers
  agree, read from the two versions' `pageLabels`, which is as true of a pair the text
  aligned as of one the labels gave. It says how many of its sheets have no text. Showing
  the rule itself would take a field on the map, and every map stored before that field
  existed would have none to show.
  - **Neither fact splits a stretch.** They are counts on its row: "300 sheets … Their page
    numbers agree on 296, and 4 have a sheet without text." A pair has a sheet without
    text where either of its two has none. Split on them, a scan with a blank verso
    before each chapter would be dozens of rows, and a boundary between two matched rows
    would no longer mark an insertion or a drop.
  - **Page numbers agree on a pair** where both sheets have a label and the two are the
    same, trimmed and in any case, as rule 1 reads them. **They differ** where both have
    one and the two aren't the same, or where one sheet has a label and the other none.
    Two sheets without a label neither agree nor differ. Where either version has no usable
    labels (`usablePageLabels`), a row says nothing of page numbers.
  - **"No text" is read as which sheets have none, never as their text**: one query per
    version for the `pageIndex` of the rows of `file_page_text` that hold a letter or a
    digit, at the text version `sheetTextsOf` reads (`sheetsWithTextOf`,
    `src/lib/pdf-page-map-build.ts`). Every other sheet of the version has
    no text, one with no row included: `sheetFactsOf` reads a missing row as empty. The
    list is drawn on every load of the manage page and again after each save there, and
    two books' text is megabytes.
    - **The query names its collation**: `text ~ '[[:alnum:]]' COLLATE "pg_c_utf8"`. A
      regular expression's character classes follow the collation, and in a database
      whose locale is `C` a sheet of Greek has no letter.
    - It is narrower than the matcher's own test (`hasRunsToCompare` also takes a sheet
      with too little text to compare), and the row claims only what was read. The map's
      `blank` lists don't answer it: a blank sheet has no text *and* draws nothing, so a
      scanned plate without OCR is not in them.
  - **An abandoned version has no rows of `file_page_text`** (abandoning deletes them) and
    may keep its map. Its list says nothing about text on either side, and its question
    cards show no words, its base's included: a count of the base's sheets without text
    would read as a claim about pairs whose other half is unknown.
- **Expanding a matched stretch lists its pairs**, `16 → 16 … 120 → 120`: the first and last
  few with a count between, and, where they are few, the pairs between whose page numbers
  disagree or that have a sheet without text. Each pair links to that sheet in the viewer,
  stamped with its version, as a plain `<a>` (§0).
- **A strip above the list draws the whole base**: one segment per row, as wide as its
  sheets and never too narrow to click, coloured by kind. An added stretch has no sheet of
  the base, and is a mark between two segments. A segment scrolls to its row. Colour is
  never the only sign, since each row's line says its kind in words.
- **"Questions only"** hides every row but the questions, for a map with many stretches: the
  runs open or left unmatched. A run paired by an answer is no longer one, until it is
  un-paired.
- **An answer refreshes the page it is on**, and changes its row in place with no
  navigation: under a candidate's card here, the numbers and the carry preview above it
  too; on the map page, the numbers, and the bulk carry, which is keyed on the map's answers
  and so starts over.

**A question's card says what is going on, in words, and offers two choices.** The labels'
pairing is never a column beside the text's, which would read as a third option, and it
never is one:

- **A `labels` run**: "By their printed page numbers, these sheets would go to sheets 15–16
  of version 3. The words there are a different page's. The words are on sheets 14–15."
  The labels' pairing appears only under each proposed sheet, with that sheet's words: "Not
  sheet 15 (p. xii), whose page number matches". Rule 2 has set it aside, because its words
  disagree.
  - **That is true of a sheet whose label gave it another sheet and whose words refused
    it. A `labels` run can hold three other kinds of sheet**, and each sheet's line is
    read from the run's `byLabel` for it and from which sheets have text to compare, by the
    matcher's own test (`hasRunsToCompare`) over the words the card reads
    (`RunSheetLine`):
    - a sheet without text, or whose label's sheet has none, lost its label's pairing
      with the sheets around it (rule 2's neighbours), and no words disagreed: "It has no
      text to compare, and goes with the sheets around it";
    - a sheet the labels gave nothing (`byLabel` null) is in the run because its place is
      counted from a sheet in question: "Placed by counting from the sheets around it";
    - a sheet proposed the very sheet its label gives says that its page number agrees.
    - On an abandoned version, which sheets have text isn't known, so a sheet whose label
      gave it another says that alone.
  - **The card's opening sentence counts only the sheets whose label gave another sheet and
    whose words refused it**, and names them as ranges where they are consecutive. A run
    with none opens with the other sentence: "These sheets stand between sheets whose
    pairing is in question, and are placed by counting from them." On an abandoned version
    it counts every sheet whose label gave another, and says the map proposes the others
    "from their words", which is all that is known.
- **A `place` run**: its words are too unlike any sheet's to pair it unasked. The card names
  the sheet that stands in its place, and whether its page number agrees.
- **Two columns**: the sheet of the base and the proposed sheet, each with its page label
  and its opening words.
- **The card reads words for both kinds of run**: each sheet of the base, the sheet proposed
  for it, and for a `labels` run the sheet its label gives (`pageMapViewFor`).
- **Each button says what it does and costs.** "Pair them by their words" (or "by their
  place") carries links to those sheets to the sheets proposed, and lets a carry move the
  notes on them: pairing moves no note itself (§13, "A run of sheets"). "Leave them
  unmatched" carries a link to them only where its words are found, and leaves a note on
  them where it is until its author moves it. A run left unmatched can still be paired, and
  its card then offers that one button.
- **A run paired by an answer offers "Un-pair them"**, which asks first and says what it
  costs: that links to those sheets are then carried only by their words, and how many
  notes and link parts a carry moved through them, which stay where they were moved (§13,
  "A run of sheets").

### What the viewer keeps

- **The Metadata pane** keeps the tags, the references and the version list as every reader
  sees it (`PdfVersionList`): each version's state, who uploaded and promoted it and when,
  its own page and its download, with a waiting version pinned above the list (below). A
  manager also gets one "Manage this file" link at the top of the pane.
  - **The list is shown once a file has a second version, to a manager as to any reader.**
    The upload is on this page, so a one-version file has nothing to list.
- **The latest's page reports no promotion's carry.** A promotion is made from this page,
  which reports its own outcome.
- **`reading.tsx` computes none of the manager's numbers** (`notesOn`, `partsOn`, `carries`,
  `candidateFacts`), since nothing on the page shows them. It asks only whether the viewer
  may manage the file, for the link (`manageHref`), and keeps each version's base and its
  map's numbers out of the summaries it sends anyone who may not (`sent`).
- **A candidate's banner** says the version is not yet the latest, and links its managers to
  this page, where it is promoted or abandoned. This is where it is looked at first.
- **The note worklist stays** (`PdfNoteWorklist`, "Moving a note forward"). Moving one note
  is its author's act, made against the sheets, never a manager's.

- **A waiting version is pinned at the top of the list, for every reader**: "Version 3 is
  waiting to replace version 2", then whether its pages are matched, who uploaded it and
  when, and a link to its page (`WaitingVersion` in `PdfVersionList`). The version it
  replaces is the latest, which is also the base its map is from: a candidate is uploaded
  over the latest, and a file has one at a time.
  - **It names both versions by number, never "this one".** The pane is on every version's
    page, an earlier version's included, and the words are the same on each. The waiting
    version's own page pins nothing: its banner says as much, and the link would lead to
    the page it is on.
  - **It says the fact, never the kind**: "Its pages are matched with version 2's" or "Its
    pages are not matched with version 2's". Which of the two upload boxes it came through
    is stored nowhere, and a map is what the box leaves behind. Read back as "a better
    copy" or "a revised text", a better copy whose map is still building, or failed to
    build, would be called a revised text.
  - **Readers are sent whether the waiting version has a page map** (`hasMap`, on every
    version's summary), beside the pairing itself, which every reader's viewer already holds
    to carry links with (`linkVersionsOf`).
    It decides what becomes of a reader's own notes. The map's numbers stay out of what a
    reader's page says: `sent` in `reading.tsx` withholds them from the version's summary.
    They are not kept from a reader's browser, since the pairing it holds marks each sheet
    without a counterpart as removed or unmapped.
  - **A manager gets one more line under it**: the count of its questions still open, and a
    link to this page to review and promote it. That count is in the waiting version's
    summary, which a manager is sent whole. A waiting version with no map has no count,
    only the link.
- **The Metadata tab's label carries a dot while a version waits, for a manager alone**
  (`PdfPane`'s `dot`, named "Version 3 is waiting" as its tooltip and accessible name). A
  reader has nothing to act on there. The waiting version's own page has no dot, since it
  pins nothing for the dot to point at.
- **The selection popover keeps its buttons**, and while a version waits it adds one muted
  line under them (`waitingLine` in `PdfAnnotationSurface`), saying what becomes of the
  note or link part about to be made. The line
  names the version shown: the latest, or on its own page an earlier one, which takes
  notes too. A waiting version's page takes no capture (`assertCaptureVersion`) and has no
  line.
  - where page maps join the version shown to the waiting one (`mapsJoin`, over the
    versions the viewer already holds): "Version 3 is waiting. A note or link part made
    here can be carried to it when it's promoted." It says "can", since a manager may
    promote without the carry, and a capture made while a promotion works out its
    placements stays behind until the next carry;
  - where they don't: "Version 3 is waiting. A note or link part made here stays on
    version 2 unless the pages are matched." From the latest that is the waiting version's
    own map, which can still be built, before the promotion or after it. From an earlier
    version it is every map between the two.

### `/files`

- **A Manage column, hidden by default**: `{ key: "manage", label: "Manage", defaultHidden:
  true }` in `ADMIN_TABLE_COLUMNS.files`, its cell a link reading "manage" to
  `/files/<id>/manage`. It is `/docs`' Edit column (`DocsTable`'s `edit`), and like it:
  - **the link is on a row the viewer can manage and no other** (`canManage`, already
    computed per row). A deleted row has one, since the page opens a deleted file to restore
    it. A PRIVATE row listed only by the ADMIN "Show all files" override has none;
  - **the column has no sort key.** What it would sort by is this viewer's right to each
    row, which is no property of the file. That makes it an exception to "every column
    sorts" (CLAUDE.md, "Admin tables are one kit"), the same one `/docs`' Edit column is.
  - It is hidden by default, unlike Edit, because the title cell already leads a manager to
    the file. A saved column order or site default that predates the key shows it hidden,
    as any key it doesn't name.
- Inline visibility, delete and restore stay, and the bulk actions.
- The uploader of a new file stays above the table, since a manage page needs a file to
  exist first. Its success note links to the new file's manage page: the upload route's
  answer already names the id.
- **The title cell links a PDF to `/pdf/<slug>`, and a file of any other format to this
  page for a manager and to its download otherwise**, since `/pdf/<slug>` would mount a PDF
  viewer on bytes it can't read. The cell goes there twice, by its link and by the
  `onClick` that takes a click beside the link. A row is sent whether its latest version is
  a PDF, from that version's `contentType` (`isPdfContentType`).

### Checks and tests

In `e2e/file-manage.spec.ts` unless another spec is named:

- a hand-over by an AUTHOR: an owner adds a second person and takes themselves off in one
  save, lands on `/pdf/<slug>` for a SHARED PDF and on `/files` for a PRIVATE one or a
  SHARED `.docx`, and the second person can then manage it;
- an ADMIN taking themselves off a SHARED file's list: no warning, no confirmation, and
  still on the page;
- a save over a list someone else changed since the page loaded, refused with the edit
  kept, **and the same save after another section's save has refreshed the page**, still
  refused;
- **each refusal read on the page in its own words**, on the production build the suite
  runs: a url that is taken, an owner list that changed, an empty title;
- the PRIVATE warning naming who loses access, on the owners' save and on a change of
  visibility; an ADMIN who is no owner setting a SHARED file PRIVATE is asked, lands on
  `/files`, and is then refused here;
- a past slug offered for revert and never for deletion;
- a file whose slug is another file's id: that id's manage address opens the file with the
  id; and a past slug followed by someone who may not manage is answered Forbidden with no
  redirect;
- a deleted file opened by its id, with every section but its facts and its restore
  disabled and no link to it by its slug, and restored, including one whose slug was
  taken: the Address section then shows the slug it came back under;
- a deleted file with a past slug that a new upload takes: once it is restored that slug
  is no longer among its past ones, and the upload's own slug changes without a fault;
- a manager's "Manage this file" link in the viewer's Metadata pane, and none for a reader
  who may not manage;
- in `e2e/mcp-manage.spec.ts`: `manage` with a slug for a deleted file is refused in those
  words, and one call that restores it and sets a slug does both;
- `/files`' Manage column: hidden until chosen in the column picker, then a "manage" link on
  each row the viewer can manage, a deleted one included, and none on the others;
- the gate: a reader who may not manage gets Forbidden, a PRIVATE file listed only by the
  ADMIN override has no Manage link and is refused here, and a signed-out visit returns to
  this address after sign-in;
- a `.docx`'s page, with no upload offered;
- a file dropped on each upload box makes that kind of version (a page map is asked for,
  or not), and two files, a `.docx` and a drop beside the boxes are each refused with
  nothing sent;
- in `e2e/pdf-page-map.spec.ts`, on the map page: a fixture map with a row of each
  kind, the rows in the base's order, every sheet of the base and every sheet of the
  version in exactly one row, a matched stretch with a sheet without text and a pair whose
  page numbers differ still one row with both counted; the strip and "Questions only"; a
  `labels` run's card showing the words of each sheet, with the line of a sheet without
  text and of one the labels gave nothing; and the map of an abandoned version drawn with
  no words and nothing said about text;
- under a candidate's card on this page, a question answered changes its row, the numbers
  and the preview with no navigation (in `e2e/pdf-page-map.spec.ts`), which the spec
  checks by a mark left on the page's window: a refresh keeps it, and a load clears it.
  Counting navigations can't tell the two apart, since a refresh updates the history;
- in `e2e/pdf-waiting-version.spec.ts`, while a version waits, on `/pdf/<slug>`: a reader
  sees it pinned with its pages matched or not matched and is sent none of the map's
  numbers (no `openRuns` and no `baseNumber` in the HTML the reader's page is answered
  with, where `hasMap` and the pairing in `linkVersions` are), a manager also sees its open
  questions and the tab's dot, and the popover's line reads as the version has a map or
  not;
- in the same spec, on an earlier version's own page while a version waits: the pinned box
  in the same words, naming both versions by number, and the popover's line naming the
  earlier version, as page maps join it to the waiting one or don't; and on the waiting
  version's own page nothing pinned, no dot and no line;
- a title saved while a page map is building is saved at once, without waiting for the
  build; the candidate's card says the build is running and shows the map when it answers,
  with no reload; and a signed-out request to either handler answers 401 (the spec
  holds the build's request in the browser until the title is saved);
- a promotion with the carry says on this page what the carry did, after the refresh that
  takes the candidate's card away (in `e2e/pdf-better-copy.spec.ts`).

A unit test beside the function that turns a `PageMap` into the list's rows, which is pure
(`npm run test:unit`; `src/lib/pdf-page-map-rows.test.ts`). The maps that matter
here are ones no fixture PDF produces on demand:

- a run whose proposed sheets are not consecutive is one row, its sheets listed;
- a sheet proposed by an open run, or by a declined one, is in that run's row and in no
  added row;
- a map whose pairs cross: each added stretch after the row that holds the version's sheet
  before its first, and one that begins at the version's first sheet first of all;
- over each of these, every sheet of the base and of the version in exactly one row.

### Open

- **Promote and abandon on the candidate's own page too**, as a shortcut beside the version
  being looked at. Planned without: one place for every act is what this section is for.
- **Tags and references here.** Both stay in the viewer, where readers apply them too. A
  manager's list of them here would be a second front door to the same writes.
- **Owners for many files at once** from `/files`' bulk bar. Not planned.
- **Telling an open viewer that a waiting version was promoted.** Left for later. It is §13's
  "A viewer left open across a promotion is not told", and a waiting version is when it is
  most likely to happen. The page's own socket could carry the notice to the pinned box.
