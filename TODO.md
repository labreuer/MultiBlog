# TODO

Open items with enough context to act on without re-deriving them. Anything that turns into
real design work should graduate to PLAN.md; anything that turns into a durable fact about
the box or the toolchain belongs in CLAUDE.md or DEPLOY.md instead.

---

## A live collab connection keeps its access after the viewer loses it

**Status:** found 2026-09-29 while fixing the token-refresh 401 loop (`collab-connection-fixes`,
`7cb07a0`). Not fixed, and the fix is a design decision. docs/PERMISSIONS.md's "A live
document connection is checked once" points here.

**What happens.** Access to a document over collab is decided exactly once per connection. The
token route runs `canUserEditDoc`/`canUserReadDoc` when it mints a two-minute token, and
`ydocOnAuthenticate` (`server/ydoc-hooks.ts`) verifies that token when the document
authenticates, fixing `readOnly` there and then. Nothing checks again. The expiry only bounds
when a token can be *presented*: an authenticated connection stays authorized, and writable if
it was, for as long as its socket stays open. With Hocuspocus's ping/pong that means until the
tab closes, the network drops or the collab server restarts. None of these reach a connection
that is already open:

- **Signing out.** Sessions are JWTs (`src/lib/auth.ts`), so signing out deletes a cookie and
  no server finds out.
- **Removal from a `PRIVATE` doc's `DocAuthor` rows.** The removed author keeps reading and
  writing the doc live.
- **A doc going `SHARED` → `PRIVATE`.** Readers who aren't authors keep receiving every update.
- **A role demotion, or a user's deletion.** A demoted EDITOR keeps a writable connection to a
  `SHARED` doc they don't author.

The same holds for an annotation body's connection. Seen for real on 2026-09-29: after signing
out in another tab, the open editor tab kept editing live until a collab restart forced it to
reconnect, and only then did its token request get the 401.

**What limits it today, and what doesn't.** The viewer had to be authorized when connecting.
Sockets close when the tab closes or the network drops, and every deploy restarts collab. Since
`7cb07a0`, a reconnect that the token route refuses stops instead of retrying. None of that
limits a tab left open by someone whose access was deliberately taken away.

**Probable fix: re-ask on a timer, using what Hocuspocus already provides.** On the server,
`Connection.requestToken()` asks a client to send its token again over the open connection. The
provider answers by calling its `token` function, which is one of our refreshers, so it asks the
token route again and that re-runs the permission checks. The server passes what comes back to
an `onTokenSync` hook, and closes that document's connection if the hook throws. So: every
minute or so, `requestToken()` each connection, and in `onTokenSync` verify the token the way
`ydocOnAuthenticate` does. That bounds every kind of revocation, sign-out included, to the
interval plus a round trip. It needs no permission-changing action to remember to notify
collab. Two details decide whether it is actually a fix:

1. **A client that never answers must be closed too.** Each request needs a deadline, or the
   check is only advisory.
2. **A token that comes back `readOnly` on a writable connection (a demotion) has to close
   it**, or narrow `connectionConfig.readOnly` if Hocuspocus honours a change after
   authentication (unverified).

**The alternative, and why it is worse.** Revocation could instead be pushed from each action
that takes access away (removing an author, changing visibility, demoting, deleting a user) by
calling a collab endpoint that closes the affected connections. That needs every such path,
present and future, to remember the call. A missing one fails no check. It can't cover sign-out
at all, since signing out reaches no server.

---

## A second layer under the schema gate: `enableContentCheck`

The collab server refuses a tab whose bundle is on another schema version (docs/YDOC.md, "A tab
whose schema is out of date is refused"), because such a tab deletes from the shared document
whatever its schema can't build. Two things stay open:

- **A rollback past a bump isn't covered.** The old build becomes current again, and its tabs
  delete what the newer schema added. Roll forward.
- **Once y-tiptap ships TipTap PR #8686**, `enableContentCheck: true` writes nothing to the
  Y.Doc and makes the editor non-editable instead. Worth enabling as a second layer, though it
  protects only tabs already running that version.

## Server/client environment divergence has no check covering it

**Status:** two instances found and fixed on 2026-08-11; the *class* is still untested, and one
known instance is still open (below).

Both bugs that day were production-only **by construction** rather than by timing or load —
they depend on the server and the browser being different machines, which locally they never
are. `npm run e2e` and `web-prod` cannot catch either, and never will:

- **PLAN.md §13m** — the collab HTTP origin. Broken only when `NEXT_PUBLIC_COLLAB_URL` is set,
  which it deliberately never is in dev.
- **React #418 hydration mismatch** — `toLocaleString()` on a date inside a `"use client"`
  component, which reads the runtime's locale and timezone and so renders differently during
  SSR (UTC on the box) than during hydration (the reader's zone). Fixed by
  `src/components/LocalTime.tsx`; the rule and the two traps around it are in CLAUDE.md's
  Gotchas, since it's a standing convention rather than an open item.

**What's actually open:**

1. **`DocsTable.tsx:206` — `row.length.toLocaleString()` on a *number*.** Same class, still
   present. `DocsTable` is a client component fed by `app/docs/page.tsx`, so it is
   server-rendered, and number grouping is locale-dependent (`1,234` vs `1.234`). It diverges
   only for a viewer whose *locale* differs from the box's, not their timezone — so unlike the
   date case it does not fire for an en-US reader against an en-US-defaulted server, which is
   why it has not been seen. Not folded into the `LocalTime` fix because the trade-off differs:
   for a number there is no "correct" per-viewer answer worth a two-pass render, so pinning the
   locale (`toLocaleString("en-US")`) is probably right, and that is a decision rather than a
   mechanical substitution.

2. **No check covers the class.** A CI job running the suite with a UTC server and a non-UTC,
   non-en-US browser locale would catch every instance of both shapes at once — Playwright sets
   both per-context (`timezoneId`, `locale`), so this is a config change rather than new specs.
   Nothing today varies either, so every future instance lands in production the same way.

**Measured 2026-08-25, on a real iPhone (iOS 18.6.2) via `scripts/remote-console.ts`.** The
device was set to `Asia/Tokyo` against a `America/Los_Angeles` server — a divergence of a full
calendar day — and 13 pages were loaded with `console.error` captured from before hydration:
`/docs` `/files` `/posts` `/annotations` `/users` `/` `/search` `/ydoc-debug`, a post, a doc,
both editor routes, and a post with comments. **Zero hydration errors.** The teeth are
verifiable rather than assumed: the post page's `<time>` elements read `8/26/2026, 2:46 AM`
where the server would have emitted `8/25/2026, 10:46 AM`.

So the **date** half of this class is now empirically clean, and the reason generalises: every
`toLocale*` on a date in a client component (`PostSnapshotScrubBar`, `DocScrubBar`,
`YdocDebug`) renders only behind a client-side fetch, so the text is never in the SSR HTML;
every other call site is a Server Component. That is a property of today's code, not a
guarantee — item 2 is still what would keep it true.

**Item 1 is still unverified, and there is a trap for whoever tries.** Setting the phone's
**Region** to Germany does *not* move `navigator.language`, which stayed `en-US`; iOS keys
`Intl` off the **Language** setting instead. With Region alone changed, `DocsTable` rendered
`1,380` on both sides and nothing diverged. Reproducing item 1 on a device therefore means
changing the phone's language outright — which is why the Playwright `locale` option in item 2
is the cheaper path to it.

---

## Eleven help texts lose a space before an element, and no check catches the shape

**Next's SWC drops the leading space of a JSX text that spans lines and holds an HTML entity.**
`<strong>PRIVATE</strong> docs you carry a⏎byline on … &quot;Show all docs&quot;` renders
"PRIVATE**docs** you carry"; the same text without the entity keeps its space, and so does one
on a single line. Checked against `next@16.2.11`'s own `transform` (`&apos;`, `&rsquo;` and
`&quot;` alike); Babel's JSX whitespace rule trims only the lines after the first, so this is
SWC's. The consent page hit it in two sentences ("Claudewrites"), and `e2e/mcp-oauth.spec.ts`
caught it; those are fixed. These are not, all in the admin tables' help text:

- `src/components/CommentsTable.tsx:443` ("{spam}— counts")
- `src/components/DocsTable.tsx:411`, `:414`, `:417`
- `src/components/FilesTable.tsx:414`, `:421`
- `src/components/LinksTable.tsx:484`, `:487`, `:496`
- `src/components/PostsTable.tsx:405`
- `src/components/UsersTable.tsx:1006` ("Works foris a bot's person")

**The fix at each** is the consent page's: end the line before the text with `{" "}` and start
the text on a line of its own, where JSX trims its leading whitespace anyway. Rewrapping so the
entity lands on the first line doesn't help; the whole text node is what counts.

**No check covers it.** `tsc` and `eslint` see valid JSX, and a spec asserts on a passage only
where someone thought to. A script in `npm run check` would: parse each `src/**/*.tsx` with the
TypeScript API and fail on a `JsxText` that contains a newline and an entity and whose first
line starts with whitespace before other text. About 20 lines; it found exactly these eleven
and the consent page's two.

---

## Comment quotations: deferred follow-ups (PLAN.md §23)

**Status:** §23 built in full on `annotations-and-comments`, 2026-09-16 (seven commits, Phase 0
to Phase 5; docs/COMMENTS.md is the as-built account).
Not merged to `main`. Each item below is additive and needs no schema it does not have.

- **No inline quote gesture.** Both gestures ("Quote in comment instead" in the article's
  popover, "Quote in reply" over a card selection) insert a block quote. An inline quotation is
  typed as `"…"` in either mode and the matcher finds it (`MIN_INLINE_QUOTE_CHARS` = 12). A
  gesture would insert the `Quote` mark with a pending id in rich mode; the server side needs
  nothing new.
- **No highlight of quotations in the article or in a quoted comment's card.** §5's decorations
  could show "three people quoted this sentence"; a card is a static render (`CommentBody`) with
  no decoration layer, so a highlight there means either a read-only editor per quoted comment
  or server-computed segments through a custom text mapping in the static renderer. The
  citation link is the connection meanwhile.
- **PDF quoting is a refusal until §19 grows a public file tier.** The capture's `file` branch
  and the `PDF_TEXT` row exist (`captureCommentQuotes`); `canQuoteTargetInto` admits no file.
  When a tier exists: open the gate, build a Phase 4-shaped picker over files (the viewer is not
  on a post page, so the selection has to arrive through the picker or the draft), and turn
  `comment-quoting.spec.ts`'s refusal case into a capability case.
- **Code fences in comments degrade to `code`-marked lines** (docs/DOC_IMPORT.md §11). If that
  reads badly on a technical post, adding `CodeBlock` to `commentContentExtensions` is the
  cheaper fix and needs a renderer style plus a shim removal.
- **The e2e per-IP comment budget is nearly spent.** The real form is rate-limited to 5 posts
  per IP per 10 minutes and every worker shares one IP; `moderation` (1), `comment-markdown` (2)
  and `comment-quoting` (1) use four. A new spec that must post through the form should seed
  with `createCommentWithQuotes()`/`createComment()` instead, or the sixth post in a run fails
  as "too quickly" and reads like a regression (it did once, before Phase 3 trimmed a case).
- **One retry-shaped test.** `comment-quoting.spec.ts`'s reply-gesture case re-issues its
  synthetic selection up to three times: once, under full-suite load, the "Quote in reply"
  affordance did not appear for a first synthetic selection while appearing 30/30 in
  isolation. Not diagnosed; docs/playwright-flakiness.html's shared-state class is the first
  suspect if it recurs.

## Full-text search: what is left (docs/FULLTEXT.md)

**Status:** built on `fulltext-search`, 2026-10-04, and tested: the full chromium suite against
a production build, `e2e/search.spec.ts` included, and a look at `/search` in light, dark and
phone widths. Deployed to every instance 2026-10-05, each passing `check-search-index.ts`.
Not yet done:

- **Semantic search** (FULLTEXT.md §10, item 7) is undecided: hosted Voyage embeddings or an
  open-weights batch on a desktop, and either way option B's passages and pgvector first.
- **Firefox and WebKit** haven't run `search.spec.ts`; only chromium has.

## PDF fragment links: what is left (docs/PDF_FRAGMENT_LINKS.md)

**Status:** built on `pdf-fragment-links`, 2026-10-06. Tested by its unit tests,
`e2e/pdf-fragment-links.spec.ts`, and the full chromium suite against a production build (354
passed, none flaky); also by hand, against a real 190-page book, where all 65 quotes of a
summary resolved, passed the integrity script after a Markdown import, and drew on their
glyphs. Not yet done:

- **Copy passage link** in the viewer's selection popover (§8), left for later. It is also the
  only way a cross-page link could be made from the UI.
- **The deploy wrapper's integrity checks** should gain `check-pdf-fragment-links.ts` once an
  instance runs this code; before that the script doesn't exist where the wrapper runs it.
- **WebKit fails `pdf-fragment-links.spec.ts` intermittently: 3 of its 8 tests per run, a
  different three each time.** Every failure is the same: the banner finds the passage, but
  the page it is on draws no `.annoRectLink`. Two runs on 2026-10-06 failed different sets,
  one of them on `main`'s code, so the server-quads work (docs/PDF_QUADS.md) didn't cause it.
  Not yet investigated: a race between the fragment's regions and the page's anno layer
  being created is the first suspect. Firefox passed all 8 the same day.
- **Firefox on Windows measures the outline in the wrong font.** pdfjs's text layer draws
  `sans-serif` items in `Calibri, sans-serif` there (`TextLayer.fontFamilyMap`), but
  `canvasMeasurer` in `use-pdf-fragment.ts` measures in the raw `fontFamily`, so in that
  browser it measures Arial against a Calibri selection. Passing the family through the same
  map is a one-line fix (docs/PDF_QUADS.md §5).

## CLAUDE.md: move topic-only traps into their topic doc

**Status:** started 2026-11-13 with one entry. CLAUDE.md is loaded into every session, and most
of its "Architecture invariants" matter only to someone changing one area. The arrangement
tried once: the topic doc gets a short section near its top, read whole before changing that
area, and CLAUDE.md keeps only the lines that say when to read it. docs/PDF.md §0, "Mistakes
that fail no check", is the example, with the four file-version traps and the four lines in
CLAUDE.md that point to it. docs/FORKS.md has a section of the same name for a doc's history.

**Two entries known to fit**, both about PDFs and about 20 lines between them: "A PDF anchor
cannot drift" and "Bumping `pdfjs-dist` is never routine". They join docs/PDF.md §0's list,
and the existing pointer in CLAUDE.md grows a clause for each trigger (a change to
`src/lib/pdf-text.ts`'s normaliser; a `pdfjs-dist` bump or a removed polyfill).

**Finding the rest.** Read CLAUDE.md's "Architecture invariants" and "Gotchas" entry by entry
and sort each into one of three, then show Luke the list before moving anything: each entry
was decided once, and where it lives is his call.

- **Moves** when all three hold:
  - one doc in CLAUDE.md's table owns its topic;
  - the mistake can only be made in code that a trigger can name by what it touches: a table,
    a module, a function, a URL shape;
  - the entry explains a mechanism, which is the doc's job.
- **Stays** when the mistake can be made from anywhere, or the trigger would have to be "any
  UI work" or "any server action". The date-formatting, `position: fixed`, `router.refresh()`
  and Server-Component-key entries are of this kind: each names a shape, not an area.
- **Stays, shortened** when it fits neither: cut it to the trap and the pointer, and move the
  mechanism to the doc if the doc lacks it.

"Running", "Database", "Checks & verification" and "Conventions" are not candidates: they
apply to every session.

**Doing a move.**

- The section goes at the top of the topic doc, as a §0 or under the one it has, titled for
  what it is ("Mistakes that fail no check"). It opens by saying what code it applies to, and
  that CLAUDE.md holds none of it. Each item is the mistake, why nothing catches it, and the
  function or section that holds the rule. Keep it short enough to read whole: about 30
  lines.
- The line left in CLAUDE.md is worded by what the code touches, never by "working on X".
  The file-version id mix-up is as easy to make in search or MCP as in the viewer, and nobody
  editing search thinks of it as PDF work. One pointer per doc, however many entries moved.
- Check that the doc already says everything the entry did, and add what it doesn't.
- Grep for the entry's bold title before deleting it: docs and code comments cite CLAUDE.md
  entries by name.
- Several docs have their own gotcha sections already (docs/TIPTAP.md, docs/YDOC.md,
  docs/PDF.md §10, STYLE.md), which "Gotchas" points at. A new §0 is for what fails no
  check, and links to those for the rest.

**A first reading of which entries cluster by doc**, to be checked and not taken as the
answer: three on comments (docs/COMMENTS.md), five on annotations (docs/ANNOTATIONS.md), one
the two share (stored versions and the grace window), two on tables (docs/TABLES.md), and one
each on margin notes, tags, search, entity chips, the schema version and the shared socket
(both docs/YDOC.md), and the MCP write layer.

## PDF versions: a viewer left open is not told (docs/PDF.md §13)

**Status:** low priority, and open. A file takes new versions (docs/PDF.md §13), and nothing
tells a tab left open on it.

A viewer open on a file across a promotion keeps the version it loaded: its bytes come by
hash and its note list by version, so nothing is drawn over the wrong ink. But nothing says
the file has a newer version. What a reader in that tab meets:

- **On the bare address**, the old bytes under an address that now means the new ones. A
  capture from it is refused with the reload message (`assertCaptureVersion`), which is the
  first they hear of it, after they have written the note.
- **On a version's own address**, a toolbar that goes on saying "the latest" beside the
  title, and no banner saying it is an earlier version now.
- **On either**, the notes a carry moved to the new version gone from the tab's list at its
  next refetch, with nothing to say where they went.

**A fix, in two parts, the first enough by itself:**

1. **The note list's answer names the latest version.** `pdfAnnotationEntriesFor`
   (`src/lib/pdf-annotation-entries.ts`) already reads `file.current_version_id` to decide
   the worklist, so it can answer that version's id and number, and
   `loadPdfAnnotationEntries` hands them on. `PdfAnnotationSurface` knows what it was
   rendered against (`version.isLatest`, `version.address`): where the answer names
   another latest, it shows a banner, "Version n is now the latest", with a reload. The
   surface refetches its list only after a write made from it, so to be told without
   writing it would also refetch when the tab comes back into view (`visibilitychange`).
2. **A broadcast at the promotion**, for a tab that stays in view. `promoteFileVersion`
   (`src/lib/file-manage.ts`) would ask the collab server to send a stateless message on
   the outgoing version's presence channel (`ydoc:pdf:<version id>`,
   `ydocIdForFileVersion`), through an `/admin` endpoint beside the others in
   `server/ydoc-hooks.ts`, and the surface would refetch on it. It reaches only tabs
   connected at that moment, which is why it comes second.

**Its test** belongs in `e2e/pdf-version-upload.spec.ts`, which already keeps a viewer open
across a promotion and checks that its capture is refused: the banner should be there once
the tab is brought to the front, before anything is written.

**This is not one of the races**, which are closed, each by a step that fails silently if
it is skipped: a capture that commits beside a promotion, a move written from a placement
that is no longer true, a "stays here" mark made while a carry works, a lazy writer that
writes under another version than it parsed, and an upload beside an abandoning of the same
bytes. docs/PDF.md §0 and §13's "Writing a move" hold each, and
`e2e/pdf-version-upload.spec.ts` and `e2e/pdf-better-copy.spec.ts` make each happen in order.

**What else versions leave open** is §13's "Open". The ones a reader would meet first:

- **A link part's shown move is said nowhere.** A note's is on its card; a part has none.
- **A hidden move leaves no sign for its author**, who shows it again only from the page of
  the version the note left.
- **The viewer draws no rectangle**, so a rectangle note moved by hand becomes a note on
  text.
- **Nothing in the app undoes a move or a carry.** §13 has the SQL that does, by a carry's
  id.

## A client navigation with a fragment leaves it on the path (Next 16.2.11)

**Status:** open, and wider than PDFs. Next's client router keeps the fragment of a client
navigation with the route it reached, and puts it on every later client navigation to that
path while the entry lives: `discoverKnownRoute` is handed the URL with its hash
(`fetchServerResponse`'s `canonicalUrl`, through `createHrefFromUrl`, which keeps a hash by
default), and `navigateUsingPrefetchedRouteTree` then builds the address as
`route.canonicalUrl + url.hash`. So after a `<Link>` or a `router.push` to `/doc/x#card`, a
plain link to `/doc/x` arrives at `/doc/x#card`, and a link to `/doc/x#other` at
`/doc/x#card#other`, which names neither.

It was found as a reader sent to the wrong version of a PDF: the viewer's going to the
version a link names was a `router.replace` with the link's fragment, the path kept it, and
the version banner's link back to the latest then arrived as though by that link
(docs/PDF.md §13, "Links into the file"). The PDF surface's own fragment-bearing
navigations and search's page links are full loads now (`location.replace`, a plain `<a>`).

Still client navigations with a fragment, each to a card's name, and not a complete list: the
list of notes on other versions (`PdfOtherVersionNotes`), search's annotation and comment
hits, and a reference's cited-by notes. A card's name is no page parameter, so none of
these can send a reader to another version; what each can do is bring a later plain link to
the same page in at that card. Either make each a plain `<a>`, or look for the fix upstream
before the next Next bump and drop the workarounds. `e2e/pdf-version-upload.spec.ts` asserts
exact addresses (`expectAddress`), which is what shows a fragment written twice.

## The PDF viewer's history: what it leans on in Next, and what it leaves (docs/PDF.md §10d)

**Status:** built. The first item is a standing check, the second one look in a browser,
and the rest are noted so they are not taken for oversights.

- **Before any Next bump, read §10d's list of what is taken from Next's source again**
  (`app-router.js`'s `onPopState`, its patched `pushState` and `replaceState`, and
  `HistoryUpdater`; `restore-reducer.js` and `server-action-reducer.js`;
  `completeTraverseNavigation`, `createInitialRouterState` and `discoverKnownRoute`), then
  run `e2e/pdf-history.spec.ts`. None of it is an API. The costly failure is silent in
  everyday use: if Next's reload test comes to read something other than `__NA`, a Back
  onto an entry the viewer wrote reloads the page, and so does one onto an entry a
  fragment navigation made. One more thing to read then: `layout-router.js` keeps a page
  left by a client navigation alive in an `Activity` only under `__NEXT_CACHE_COMPONENTS`,
  which is off here. With it on, a Back onto the PDF would show the same mounted viewer
  and not a new one, and everything that counts on a mount (`history.open()`, the
  surface's once-per-arrival refs) would need looking at.
- **What a note written on a fragment-made entry does is read from source and has not been
  seen in a browser** (§10d, "Not covered"): the action that saves it should push a new
  entry at the address without the fragment, and the refresh after it rewrites that one.
  A push for a server action on an address the router doesn't know would be Next's
  behaviour on any page, a doc's card links included. On a PDF the new entry also starts
  without a view or an index. Worth one look in a browser: follow a note's permalink, post
  a reply, and read the address and `history.length`. If it holds, the entry could be
  taken on as a fragment's is (`adopt`), by its place after the one it was pushed from.
- **A navigation that changes only `?sel=` keeps the old history.** The history takes the
  page's address once, when the viewer is made, and the viewer's effect is keyed on the
  bytes' URL alone. Next keeps a segment's state across a change of query, and the surface
  is keyed on the version, so going between `/pdf/x` and `/pdf/x?sel=…` without a load
  leaves a history whose address is the old one: it writes nothing, so jumps leave no
  entries and Back leaves the PDF, until the next load. Nothing is corrupted. No link in
  the app goes between the two that way; a history step across several entries could.
  Read from source, not seen in a browser. Keying the viewer on the address as well would
  remount it, which is a reload of the document, so the fix is for the history to take a
  new address without one.
- **Not covered, by decision or for want of a case** (§10d, "Not covered"): a link pdfjs
  draws opened in a new tab lands on the first sheet, since its `href` is no fragment of
  ours; a refresh that never reaches the surface's props leaves the entry without its view
  until the view next moves; and an entry the browser made before the viewer was listening
  gets an index one too high.
- **The focus pdfjs leaves pending after a jump still lands on its page's text layer, late,
  while that page is in view** (docs/PDF.md §10's traps): a jump to a page already drawn,
  then a change of zoom, moves the keyboard's focus off the zoom control, without
  scrolling. Read from pdfjs's source and not tried. Dropping a focus that old would need
  the listener's age, which pdfjs keeps to itself.
- **Measuring where a jump landed moves the page box a frame early.** `measureLanding`
  asks pdfjs for the view (`viewer.update()`), which also sets the current page to the one
  most in view. For a jump that moved nothing, the box then shows that page and not the
  one the destination names. Cosmetic.
- **`rscRequestsDuring` counts every page-data request in its window**, a `<Link>`'s
  prefetch among them. A history step makes Next look at its visible links again
  (`pingVisibleLinks`), so a prefetch that comes late could fail the spec's "fetch
  nothing" with a request the step didn't need. Not seen yet. If it is, count only
  requests for the PDF's own path.
- **Tests that would be worth having:** a `hashchange` that is a restored step standing
  the viewer's and the surface's jumps down, a document's GoBack and GoForward actions, a
  restore at a zoom changed since the entry was written, a fragment followed before the
  viewer has opened, a passage link followed on a `?sel=` page (the fixture makes no link
  with a PDF part), and a file with two versions, where one version's page must not take
  the view an entry holds for the other (the key). Most Back assertions in the spec check
  the page number alone.

## A PDF's stored outline: the version that can't be read, and the query (docs/PDF.md §10a)

**Status:** low priority, noted from a review.

- **A version whose labels and outline can't be extracted is parsed again on every view of
  its page.** `fill` (`src/lib/pdf-metadata.ts`) stores nothing when the extraction throws,
  so `hasStoredOutline` goes on answering null and the page's `after()` reads the whole
  file each time, logging each failure. Storing an empty answer would stop it, at the cost
  of never trying again after a pdfjs bump that could read the file; a marker that names
  the pdfjs version that failed would keep both.
- **`hasStoredOutline` is a query of its own on every render, and fetches the whole
  outline to ask whether it is empty.** A book's outline is some hundreds of entries. The
  page already loads the version's row, so the answer could come with that, or the query
  could ask only for the outline's length.
- **No test opens a PDF whose version has nothing stored**, the case the hint is null
  for: the e2e fixture stores labels and an outline as an upload does.

## An upload refused before its body is read resets the connection (docs/PDF.md §2a)

**Status:** low priority. `POST /api/files/upload` answers 401 and 403 without reading the
request body, and so does MCP's byte route where it refuses before staging a new file. A
response sent over a request nobody read closes the connection under it, and the sender can
get a reset where the refusal should be: `ECONNRESET` from a script, a severed connection in
a browser, which `FileUploader` then blames on a proxy. It showed in the production e2e
build as a refused `PUT /api/files/<id>` that never delivered its 409, and the two routes
that upload a version now receive a refused body and drop it (`discardRefusedBody`,
`src/lib/file-ingest.ts`). The browser's route for a new file was left as it was, since its
only refusals before the body are a missing session and a role that can't upload, which the
uploader's own page never produces. Behind nginx none of this shows: it buffers the request
before the app answers.

## The MCP server: what is left (docs/MCP.md)

**Status:** built through MCP.md §18's phase 5, and merged in stages: tokens and every read,
doc writes and targeted edits, annotations, anchored links, tags, uploads and `manage` (phases
1–4, built 2026-10-07), then OAuth for claude.ai on SDK v2 (phase 5, MCP.md §21, merged
2026-10-15), every step of its build order but the read-only endpoint. Tested by the
`e2e/mcp-*.spec.ts` specs and the full chromium suite against a production build, with the
annotation, snapshot and PDF integrity checks clean over MCP-written rows, and by five trials
against claude.ai and Claude Code (MCP.md §21, "The early trial" through "The full trial").
All five instances run main with all of it. Not yet done:

- **Nobody can connect through OAuth on thicketry, kicking or notes yet.** A connection acts
  as a bot, and none of the three had one when main first reached it: no account there was
  given a person, since none held a token for the works-for rule to refuse. Either an ADMIN
  there makes a bot on `/users`, or a Claude account there gets its person by the one-time
  `UPDATE` that explore's and the trial instance's got (MCP.md §21, "Whose account"), with the
  email of whoever uses it: `UPDATE "user" SET password_hash = NULL, works_for_user_id =
  (SELECT id FROM "user" WHERE email = 'labreuer@gmail.com') WHERE email =
  'claude@multiblog.invalid';`. The CHECK refuses `works_for_user_id` on an account with a
  password, hence the first assignment. `/users` can't do it: it gives a person only to a bot
  it makes.
- **A read-only endpoint for Research is designed and not built** (MCP.md §21, "The read-only
  endpoint"), since Research calls no connector at all, neither this one nor a directory one
  (§21, "The slice trial", "The full trial", and Open). Try a Research run again from time to
  time; if Research starts calling connectors, see which tool settings hold there before
  deciding on the endpoint.
- **The header trial's findings** (MCP.md §21, "The header trial"), each small:
  - **Dates are UTC days, and nothing tells claude.ai the person's zone**, so claude.ai read a
    doc updated that evening as a day ahead. `search`'s and `read`'s descriptions now say their
    dates are UTC, which warns of the slip rather than removing it; a timestamp rather than a
    day would remove it.
  - **Results give site-relative URLs** (`/doc/<slug>`), which claude.ai can't make clickable
    and can't complete, not knowing the host. Every handle could carry the instance's origin,
    which `read` already accepts; the budget specs (MCP.md §4) would need a look.
  - **The skill lost to claude.ai's memory** on "what did we conclude about…", and missed the
    group's own discussion summary in MultiBlog. Its description could say what MultiBlog holds
    that memory doesn't: other people's notes and discussion summaries, and the docs
    themselves rather than recollections of a chat.
- **Header tokens issued before `api_token_expiry` expire a year after it runs on their
  instance**, Claude Code's files under `~/.config/multiblog/` among them. Re-issue each with
  the script (`--write-to`) before then; nothing warns as the date nears, and an expired token
  is answered 401 like an unknown one.
- **Issuing a token takes the script** (`scripts/create-api-token.ts`), and always will: nothing
  in the app issues an `mb_` token. `/dashboard`'s Connections card lists and revokes one's own
  tokens and issues none (MCP.md §21), and anyone without a shell on the server connects
  through OAuth instead.
- **MCP.md §17's items 2 and 3 are still in the UI's annotation paths.** The MCP server avoids
  both; the actions don't. They have their own entry below, "Posting an annotation trusts two
  things the client sends".
- **`/dashboard`'s Recent docs lists a doc to an ineligible name already on its byline**
  (MCP.md §17, item 5's remainder). The byline actions now refuse to add one.
- **MCP.md §19's open decisions 5–7**: a PDF Claude can't see, uploaded again, makes a second
  row; whether `write` may delete what its own account made, and whether `api_write`'s rows
  are ever cleaned up; provenance for Claude's research docs beyond the record flag.
- **Passage-level tags** (phase 6), if wanted, after PLAN.md §20f's semantics.
- **The PDF quads spec runs on chromium only** (`e2e/mcp-files.spec.ts`), and is now the one
  standing check that server-computed quads still match a real selection: a pdfjs bump that
  changed how the text layer picks a font family would fail it, and nothing else.
- **`edit_doc` accepts more than the endpoint takes.** The MCP transport refuses a body over
  4 MiB with a 413 (`-32000`) before any tool runs, in SDK v1 and v2 alike, since the route
  sets no `maxRequestBodySize`. `edit_doc`'s schema allows 50 edits, each with up to 786,432
  characters of new Markdown (`MAX_MARKDOWN_BYTES`) and a passage of up to 20,000. So a call
  its own schema accepts can fail as a transport error rather than with MCP.md §4's
  `too_large`, and `create_doc`'s largest body fails the same way from a client that escapes
  nearly every character as `\uXXXX`. Bound the text across all of a call's edits at
  `MAX_MARKDOWN_BYTES`, as `create_doc` bounds its one body, and give the handler a
  `maxRequestBodySize` of 8 MiB, which holds that much text however a client escapes it (six
  bytes a character at worst).

## Who may see a doc's history

**Status:** open question, left to the permissions redesign. The rule in force is an interim
one, behind one predicate (docs/FORKS.md, "Who may see a doc's history").

A doc's past states are its editors': `canUserSeeDocHistory` in `src/lib/doc-authz.ts` is
`canUserEditDoc`'s answer. It decides the reading view's scrub bar and its replay route, MCP's
`since`, a diff's versions, and forking at a version. A reader with
`canViewDocs` sees a `SHARED` doc only as it is now, and a diff of two docs as they are now.
The rule changes in the predicate and its filter form, `docsWithVisibleHistoryWhere`, and at no
call site.

What the redesign should weigh:

- **Text that was never shown.** A doc drafted `PRIVATE` and later made `SHARED` carries its
  drafts in its log, so opening history to readers opens the drafts too. No record says when a
  doc's visibility changed, so a rule of "history since it became readable" would need one.
- **What readers saw anyway.** Every state since a doc went `SHARED` was readable live by the
  same readers, so for those states the rule withholds only what they missed.
- **A fork's first state.** It is the parent's text at the fork point, which the fork's creator
  chose to copy. It is an exception for the fork's editors, in diffs alone
  (`canUserSeeDocVersion`); a rule could count it as part of the fork for its readers too.
- **MCP's two reads outside the rule.** Anchoring rebuilds a doc at the version an agent sends
  with a quote (MCP.md §7) and checks only that the version is in the doc's log: a reader
  can't read old text that way, but can learn whether a quote of their own once matched.
  Reading a thread whose note's mark has left the doc gives the passage the note was on
  (`passageAtStamp`), to any reader of the thread: old text, no more than the note marked.
- **`/post/[id]/edit`'s bar.** It fetches the same replay route to pick a version to publish,
  which is its editors' act and stays on `canUserEditDoc`. A rule that took history from a
  doc's editors would have to change that page with it.

PERMISSIONS.md's "See history" and "Diff at a version" rows state the rule as it stands.

## `?at=` is ignored for a reader without the scrub bar, and says nothing

**Status:** not fixed. What to do depends on "Who may see a doc's history", above.

`/doc/[slug]?at=<update id>` opens the reading view frozen at that revision, but only through
`DocScrubBar`, which mounts only for a viewer who may see the doc's history (`canSeeHistory` in
`src/components/DocView.tsx`). Anyone else gets the live text, with nothing to say it isn't the
revision the link named. A link to a revision is usually one somebody was sent, which is why
`/doc/[slug]` keeps `?at=` through sign-in. So the person likeliest to follow one is the person
least likely to have the bar.

It affects any shared `?at=` link. It also shapes two things in docs/FORKS.md: a diff's header
links its side at `?at=` only for a viewer who may see that doc's history, and a fork's "Forked
from" line links its parent as it is now, not at the fork point.

- **If history stays with editors**, the page should say the revision isn't available to this
  reader: a line above the text, and no freeze.
- **If readers get history**, the page can freeze for them too, rendered on the server from
  `loadDocStateAt`, with no scrub bar.

## A snapshot at a fork point

**Status:** not built, on purpose (docs/FORKS.md, "The function"). Look again when a replay of
a forked doc, timed on an instance, takes long enough to notice.

A fork writes nothing to its parent, so "what the parent changed since" and a later fork at
the same point replay the parent from its newest `ydoc_snapshot`, or from row #1. A snapshot
of the parent at the fork point (`ensureYdocSnapshotAt`, the call publishing a post makes)
would let both start there. Its costs fall on the parent: both replay routes send every
snapshot's bytes whole, `findNewestSnapshotCoveredBy` reads every snapshot's state vector, a
`PRIVATE` fork would leave a dated dot on the parent's `/post/[id]/edit` bar, and nothing is
unique on a snapshot's doc and mark, so two forks at once would write two. Measured in a copy
of a production database, the longest doc log, 1,270 updates, replays in about 10 ms on a
development machine.

- **The one rule such a snapshot must follow:** it is built by replaying the log to the fork
  point, never from the state the fork's seed came from. For a fork of the latest that state is
  `loadDocStateNow`'s, the stored row with the log's later rows applied, which can hold more
  than a replay to its version when an update failed to append. A snapshot holding that extra
  text would hand it to every replay that starts there and to none that starts earlier.
- **If long logs do make a replay slow**, snapshots along the log at a fixed spacing may serve
  better than one per fork point, since they bound the scrub bar's and a diff's replay too.

## A diff slider's log is fetched whole, and a pair the server reads replays its side's

**Status:** not measured where it could matter. Nothing is built for it, on purpose
(docs/FORKS.md, "Sliders on the diff page").

A slider's first touch fetches its doc's whole log, every update's bytes as base64 in JSON,
into a worker that keeps it for as long as the reader stays on diff pages and replays to each
version the slider names. A pair the browser can't put together is read by the server, where
a side at a version is one replay from the newest `ydoc_snapshot` at or before it, or from
row #1. Docs have no snapshots but the ones publishing a post leaves. In a copy of a
production database the logs are short (the median doc has 2 updates and 12 KB of them, the
95th percentile 225 KB, the longest 1,270 updates, the largest 522 KB), and `loadDocStateAt`
at the end of the longest takes 11 ms on a development machine; near the end of a made-up log
of 10,000 it takes 87 ms. An instance whose docs are typed by hand, a keystroke or a burst
to an update, has not been measured, and an instance's one vCPU serves every reader from the
event loop a replay holds.

- **Next:** count `ydoc_update` rows and their bytes per doc on such an instance, time
  `loadDocStateAt` at the tail of its longest log, on the instance, and drag a slider over
  that doc on a phone.
- **If a log is too much to send whole**, the replay route can send bytes and not base64,
  which is a third less, or a range of the log around the slider. It sends every
  `ydoc_snapshot` whole too ("A snapshot at a fork point", above).
- **A move backward is a rebuild from the log's start**, in the worker. States kept every so
  many updates as it replays would bound that by their spacing, for memory.
- **If a replay on the server is slow there, the fix is snapshots along the log** at a fixed
  spacing, which `materializeYdocAt` already starts from, and which bound the doc page's
  scrub bar, the worker's rebuild and a fork's read too.
- **A pair the server reads carries both sides' blocks**, about half a megabyte of JSON for
  300 long paragraphs a side, though the browser may hold one of them.
- **The worker's chip records are as of their first fetch.** A person or a work renamed
  while a reader slides shows in a side the server reads and not in one the browser builds,
  until a reload.
- **The index is the log's length too**, about 60 bytes an update, sent once a doc per visit
  (`/api/doc/[id]/versions`), and a range input with a position per update. Neither is
  capped.

## A diff slider keeps the reader's place in pixels alone

**Status:** not built. Wanted if sliding to find when a paragraph came in proves hard to
follow (docs/FORKS.md, "Sliders on the diff page").

A moved slider leaves the page scrolled where it was, and draws the new pair's rows in place
of the old. Those are other rows, of other heights, and unchanged stretches fold, so the
paragraph a reader was watching can move, or fold away.

- **What would hold it:** the side that didn't move has the same blocks before and after. A
  row would carry its blocks' indexes on each side; before the new rows are drawn, note the
  first row in view and its unmoved side's block, and afterwards scroll that block's row back
  to where it was.
- **Folding works against it.** A watched paragraph that is unchanged in the new pair sits
  inside an "N unchanged blocks" row. Keeping the place may mean leaving that block out of
  the fold.

## A native `replaceState` is two history calls

**Status:** the diff page allows for it, and the doc page's scrub bar does not. On the diff
page a real Safari counted 22 history calls in 30 seconds of scrubbing (2026-11-17, with
Safari 27.2 and iOS 18.6.2 the two tried). No Safari has been driven to the budget on the doc
page.

Next's router answers a `history.replaceState` the page makes with a `replaceState` of its
own, so each address a page writes that way costs two calls of the browser's budget. WebKit
throws past roughly 100 history calls in 30 seconds (`src/lib/scrub-url.ts`), and the
router's call is made inside the router, where the page's `try` doesn't reach.

- **The diff page's sliders** write at most once every 750 ms for that reason
  (`DIFF_ADDRESS_MIN_INTERVAL_MS`; docs/FORKS.md, "Sliders on the diff page").
- **The doc page's scrub bar** writes `?at=` 400 ms after the slider rests, with no floor
  between writes. A reader who rests on a position and moves on, again and again for half a
  minute, makes up to 150 calls.
- **Next:** on a real Safari, scrub a short history on the doc page slowly for 30 seconds,
  resting on each position, and read the console (`scripts/remote-console.ts`). If the
  router's call throws there, give `replaceScrubParam` the same floor.

## The diff engine's size guards are first guesses

**Status:** decided 2026-10-22, in the wiki plan's final review, and carried into
docs/FORKS.md: the guards ship as a first, sensible set (docs/MCP.md §6, "Size guards"), and
are tuned later. Nothing here is started.

What the first set leaves:

- **The numbers.** 4M cells, 25M cells and 1M pairs are round guesses from timings on
  development machines. The servers are 1-vCPU boxes with 2 GB, slower than any of those, and
  nothing has been measured there.
- **A word diff without a table.** Myers' O(ND) diff, in its linear-space form, needs none,
  which would let the word diff's cap go, and with it the one place a PDF's notes are refused
  a carry for size: a dense sheet's corrections, past the cap, place nothing by the diff
  (docs/PDF.md §13, "Placing each anchor"). Where two diffs are equally short it can choose
  differently, and that changes whose marks `mergeTextblock` keeps. The tests can't tell: with
  Myers swapped in, the 17 tests in `block-align.test.ts` and `doc-edit.test.ts` from before the
  guards all pass, while `planEdits` credits different authors on the fixture at
  `doc-edit.test.ts` lines 87–92, which asserts only which words carry a note. Deciding it
  wants a differential test over real edits, and that fixture asserting authorship too. In the
  review's measurements, a forward Myers gave today's answer on about 2,400 single-word edits.
- **A pairing budget by words, spent gap by gap.** The cap counts pairs, where a pair's cost is
  its two blocks' words. And past the cap every gap larger than 1×1 is left unpaired, where
  spending a budget gap by gap, smallest first, would keep pairing the gaps it can afford.
- **`pairGap`'s own tables.** It keeps a similarity table and a best-score table as nested
  arrays, 71 MB at 2,100 blocks a side with no anchor, which the pairing cap bounds at 1M cells
  each. Scoring each pair as the table fills, into one `Float64Array`, would take 9 MB there,
  and let the cap rise.
- **A total over a request's word diffs.** Each pair is capped, but a doc of many large blocks,
  each under the cap, is not.
- **Post history on the engine.** It diffs two whole texts, so a change near each end of a long
  post shows everything between them as replaced. Diffing block by block, through `alignBlocks`
  and `diffRuns`, needs each version's blocks from its stored `proseJson`, and a renderer for
  the result.
- **`since` past a cap.** Its answer grows, with whole blocks removed and added where a word
  diff was. Saying the change is too large to show might serve a model better.
- **The diff page's deadline.** `DIFF_DEADLINE_MS` (`src/lib/doc-diff.ts`) is three seconds, a
  guess: past it the page stops diffing word by word and shows each remaining changed pair
  whole (docs/FORKS.md, "Where the comparing is done"). It is counted from the start of
  `diffRows`, alignment included, and the alignment can't be interrupted, so a slow device can
  spend all of it there and get no word diffs at all. Nothing has measured how long real pairs
  of docs take, on any device.
- **The engine on a phone.** The diff page runs the engine in the reader's browser, in a
  worker, under the same caps as the server. The alignment's cap allows a 25M-cell
  `Uint16Array`, 50 MB, and the word diff's a 4M-cell table, in a tab that an old phone may
  give far less memory than a server has. Measure the engine's time and peak memory at each
  cap on the oldest phone the baseline claims (`npx tsx scripts/remote-console.ts`), and lower
  the worker's caps, apart from the server's, if a tab dies or the deadline always bites.

## The public render of a wiki page is uncached (docs/WIKI.md "Public pages")

**Status:** decided 2026-11-18, with the wiki's pages (PR 2). One route,
`/wiki/<owner>/<page>`, answers a signed-in reader with the doc view and everyone else with
the public render, and reads the session to tell them apart, so nothing of it is cached.
Every signed-out request, a crawler's included, costs the owner and page lookups (three or
four queries: the owner, an old slug if it misses, the name's key, the page), the chip
labels and the bibliography (`docJsonForPostSide`), and a render.

- **What a cache would be keyed on**: more than the doc's stored text. The render computes
  each chip's label from its record (`docJsonForPostSide`), so a mention's label and a
  citation's change without the doc changing, and so does the owner's slug, which the
  render links.
- **Shapes**: a `PUBLIC`-only route the signed-out answer redirects to, statically
  generated and revalidated by the writes that change a public page; or `unstable_cache`
  around the body's conversion, tagged by doc id and by every chip record it reads.
- **When it matters**: when a public page is linked from somewhere with traffic, or when
  the access log shows crawlers on `/wiki/`. Measure first: `PERFORMANCE.md`'s perf logging.

## Some refusals still tell a wiki page from a missing doc (docs/WIKI.md "URLs")

**Status:** left as it is by decision, 2026-11-17. Wherever a doc is looked up by its URL,
a viewer who can't read a wiki doc gets the answer for a missing doc: `/doc/<slug>`, its
`/edit` and `/slug`, side-by-side, the link preview, the diff gate and forking. Two kinds of
surface still tell them apart:

- **What takes a doc's id and nothing else**: the replay route and the collab token route
  (`/api/doc/[id]/token`) answer a missing doc 404 and an unreadable one 403, and
  `createDocLink`, posting an annotation and the bulk actions (through `settleBulk`) return
  their refusals apart in the same way. Ids are cuids, which nobody guesses; a wiki page's
  id reaches a reader only on surfaces that already gate on it.
- **A slug that is taken says some doc holds it**, as it does for every doc on main:
  `changeDocSlug` answers "already in use", and `uniqueDocSlug` adds a suffix, over live and
  deleted docs and their slug histories alike. So someone who titles a doc `Mercury planet`
  and is given `mercury-planet-2` learns that a doc has that slug: not whose, nor that it is
  a wiki page.
- **If either matters**: answer an unreadable wiki doc 404 in the two routes (one branch
  each, on the `wikiName` they would select), and give the doc slug a suffix of random
  characters where it collides with a slug the creator can't read.

## A public page publishes each mention's slug (docs/WIKI.md "Public pages")

**Status:** found 2026-11-17, in the wiki plan's review; the same holds for a published post
today. A mention's label links to `/authors/<slug>` and carries the person's user id
(`data-chip-ref`), on a public wiki page as on a post. So every mention puts the person's
slug on the page, in its link: an email-derived one included, which is what a person's wiki
namespace refuses to put in a URL (`slugIsFromEmail`). It is the label itself in the handle
style, and its qualifier when two people share a label.

- **The fix**: in `chipsToLinkedText` (`src/lib/entity-chips/linked-text.ts`), leave a
  mention whose person's slug is made from their email unlinked, and label it by name or
  initials whatever the style, on every post-side surface; or require a slug change before
  such a person can be mentioned in a doc that publishes.

## A discarded server action can undo the next navigation

**Status:** found 2026-10-22 on the dev target, as `e2e/wiki.spec.ts`'s "a namespace list's
links go to its pages and Back" timing out on its second click twice in a week. The spec
waits for the first page's requests to settle before going Back, which avoids the race in
the spec. The race itself is still there, on every surface that mounts `DocReadingBody`,
`/doc/[slug]` included.

- **Mechanism** (`next@16.2.11`, `client/components/app-router-instance.js`): a navigation
  dispatched while a server action is pending marks that action `discarded` and runs at once.
  When the discarded action answers, `handleResult` still calls `runRemainingActions`, which
  advances `actionQueue.pending`. By then `pending` is the navigation, so the queue reads as
  empty while the navigation is in flight. A server action dispatched in that window runs at
  once against the state from *before* the navigation, and its result is applied after the
  navigation's own, so the router lands back on the page the reader left. Nothing is logged.
- **Our trigger:** `open-link-store.ts` reads the open link through `loadMyOpenLink`, a server
  action, when its first consumer mounts. Under dev's StrictMode the store subscribes twice,
  the second call finds the first in flight and queues a re-read, and that re-read is
  dispatched the moment the first answers, which is the window above. In production nothing
  dispatches the second action, so the reader would have to start one by hand in a window
  about 200ms wide.
- **Fixes, either of which closes our trigger:**
  1. Read the open link with a GET route handler instead of a server action. A read has no
     business in the router's action queue: it serializes behind navigations and is subject
     to discarding. Check the other mount-time reads that are server actions
     (`loadPdfAnnotationEntries` is one) for the same shape.
  2. Don't queue a re-read when a *subscribe* finds a read in flight. The queue exists for
     notifies after a mutation, and a re-subscribe asks the same question the read in flight
     will answer.
- Worth an upstream report: `runRemainingActions` should advance the queue only when the
  action that finished is the one at its head.

## `e2e/moderation.spec.ts` can load the post page before the action has revalidated it

**Status:** seen once, 2026-11-18, in a full production run: "a pending comment is hidden until
an admin approves it" failed on its last assertion, the approved comment missing from the post
page. Alone it passed 5 times in 5, and it passed in the next full run. The fault is in the
test's timing, not in moderation.

- **Mechanism:** the test clicks Approve, polls the database until the comment is `APPROVED`,
  then opens the post page with a plain `goto`. `moderateComment`
  (`src/app/actions/comments.ts`) writes the status in `moderateOne` and only then calls
  `revalidateTouchedPosts`. A `goto` that lands between the two is answered from the ISR cache,
  with the page from before the approval; the failed run's trace shows that response as a cache
  `HIT`. The navigation also cancels the browser's wait on the action's POST, so nothing in the
  page shows the action had not finished.
- **Who else has the shape:** "marking a comment as spam hides it again", in the same file,
  polls and navigates the same way. Its stale page would show a comment that should be gone.
- **The fix is in the spec:** wait for the action itself before navigating, not for its
  database write. Either await the action's POST (`page.waitForResponse`) around the click, or
  assert on what `/comments` shows once the action has answered. Keep the `goto`s plain: that
  `moderateComment` revalidates the post page is what the two tests are for, so `freshGoto`
  would pass a moderation that revalidates nothing.

## Merging two commenter identities is done by hand (docs/COMMENTS.md, "The log")

**Status:** no tool; an ADMIN who decides two rows at `/email-collisions` are one person does it
in SQL. One email can be on two `commenter` rows, an anonymous one and an account's, and they
are kept apart on purpose: nothing proves the anonymous comments are the account holder's.

- **What a merge would move:** the anonymous row's `comment.commenter_id`s to the account's row,
  in one transaction with adding its `approved_count` to the account's and deleting the
  anonymous row (whose `email_collision.commenter_id`s go null by `SET NULL`). Revision 1 of
  each moved comment keeps `author_user_id` null: it was written signed out, and that stays
  true.
- **What would make it a feature:** a second request for one. If it comes, it is an ADMIN
  action on the collision row, refusing a pair whose account has since been deleted, and it
  belongs in `src/lib/` taking an `Actor`, with the page's action a wrapper.

## The diff page's workers have not run on the oldest engines in the baseline

**Status:** the worker that compares runs in Safari 27.2 and on an iPhone on iOS 18.6.2
(2026-11-17), as in Chromium, Firefox and Playwright's WebKit build. The worker that builds a
version for a slider runs in those three builds. A diff and its sliders work on an iPad
(2026-11-18), where nobody looked at whether that worker built the sides or the server read
each pair, which the page doesn't show. The baseline is Safari 26 / iPadOS 18.4+
(docs/PDF.md §10), and nothing that old has opened a diff.

`src/lib/doc-diff.worker.ts` and `src/lib/doc-version.worker.ts` are the workers the repo
makes itself (docs/FORKS.md, "Where the comparing is done", "Sliders on the diff page"),
module workers built by `new Worker(new URL(…), { type: "module" })`. What their bundles
assume of the engine underneath is what an older WebKit may lack, and the second holds Yjs,
TipTap's schema and the chip kinds, none of which had run in a worker before. A browser
where the first can't start shows "Couldn't compare these two texts in this browser", with no
diff. One where the second can't start shows nothing of it: the server reads every pair, and
a slider is slower.

- **Next:** open a diff of two versions on the oldest Safari, iPhone and iPad to hand (`npx tsx scripts/remote-console.ts`), and read `data-state` on the island: `done`, or
  `failed`. Then move a slider to a version with the network panel open: no `/api/diff/`
  request means the second worker built the side.

## The claude.ai trial: what to undo

claude.ai connected to the trial instance on 2026-10-13 through a request-header connector,
ahead of MCP.md §21's header trial (step 3), to see whether it reaches SDK v2 at all. The
header trial ran there too, on 2026-10-14 (MCP.md §21, "The header trial"). Its two
connectors were removed on 2026-10-14 and their tokens revoked, ahead of the slice trial, which
ran there the same day ("The slice trial"); so were the header connector and token it set
beside the OAuth one. The instance's Claude account (`claude@multiblog.invalid`, AUTHOR, no
password) stays, since it is what §21's Claude connection acts as. Still in place:

- **The slice trial's OAuth connector**, at the instance's `/api/mcp` in Luke's claude.ai, now
  holding a connection with a refresh token (MCP.md §21, "The refresh trial"). Its earlier
  connections are revoked: the slice's by `oauth_refresh_token`, the next by a reconnect.
- **In Luke's claude.ai settings**: the instance's host among code execution's allowed domains,
  and the `multiblog` skill.
- **The read-bound test doc**, `/doc/read-bound-test-for-the-claude-ai-trial`, PRIVATE to
  Claude's account and Luke, imported for the header trial's `read` near its bound. The bound
  is measured (MCP.md §21, "The header trial"), so it can be deleted in MultiBlog.
- **`deploy` on the instance's server is in the `adm` group**, so the trial could read nginx's
  access log. Keep it, or undo it with `sudo gpasswd -d deploy adm`.
- **The same on explore's server, for the full trial** (MCP.md §21, "The full trial"):
  `deploy` is in `adm` there too, and nginx logs each request to `/api/mcp`, `/authorize` and
  `/token` (`/etc/nginx/conf.d/mcp-log.conf`). Keep both, or undo the first as above and
  delete the file.

## Markdown out of a body writes `&`, `<` and `>` as entities, and an entity in it comes back changed

Both halves are in `src/lib/markdown-import.ts`, in all three of its `MarkdownManager`s (docs,
comments, annotations).

- **Out.** `@tiptap/markdown` writes every `&`, `<` and `>` in text as `&amp;`, `&lt;` and
  `&gt;` (`encodeTextForMarkdown`, through `@tiptap/core`'s `encodeHtmlEntities`). So the MCP
  server's `read` and its export give "new heavens &amp; earth" for a doc that says "new
  heavens & earth", and so do the Markdown edit boxes for a comment
  (`src/app/actions/comments.ts`) and an annotation. It is valid CommonMark, and parses back to
  the same text. But a model reads the raw Markdown: claude.ai's Claude reported it as a bug in
  the first claude.ai trial, and a model may copy the entity into what it writes.
- **Back in, decoded twice.** Text that holds an entity literally, such as "Tom &amp; Jerry" or
  "&copy;", goes out as `&amp;amp;` and `&amp;copy;` and comes back as "Tom & Jerry" and "©":
  `@tiptap/markdown` decodes `&lt; &gt; &quot; &amp;`, and then `decodeNodeEntities` decodes
  what that left. So a comment holding one, saved again from its Markdown edit box, is stored
  changed, and nothing says so.
- **The fix**, as one change, since the escaping out has to match the decoding in:
  - take over `encodeTextForMarkdown` on the three managers so that it backslash-escapes `&`
    only where it starts something that would parse as an entity reference, `<` only where it
    could open HTML or an autolink, and `>` only where it starts a line and would open a
    blockquote (CommonMark allows `\&`, `\<` and `\>`), leaving every other one as written;
  - make the way in decode each reference once;
  - unit tests (`src/lib/markdown-import`'s) for text with `&`, `<`, `>`, `&amp;` and
    `&copy;` making the round trip unchanged through all three managers, and for the Markdown
    each writes.

## Three Markdown round trips that still lose something (`src/lib/markdown-import.ts`)

Found by taking 325 Claude transcripts and slot B's docs from doc to Markdown and back, in the
export's whole-doc form and the MCP read's block-by-block one. Each happens without chips.

- **A space that opens a line after a hard break, inside a numbered list item.** The reader keeps
  spaces after a hard break that CommonMark drops: `one  \n   two` reads as "   two", where
  CommonMark has "two". Inside an ordered item it strips only part of the indent:
  `1. one  \n   two` reads as " two". The writer doesn't indent an item's continuation lines, so
  that " two" goes out as a line opening with one space, which the reader takes for indent. The
  round trip loses the space, and the space itself came in on import, from the three-space
  indent a transcript gives a wrapped line under `1.` (one transcript holds nine of them). The
  fix is in the reader, which changes what re-importing an existing transcript produces, so
  check docs/CLAUDE_IMPORT.md's update in place with it.
- **Two hard breaks in a row, or one that opens a paragraph.** The writer writes a hard break as
  two spaces before the line's end, so a second one is a line of spaces, which ends the
  paragraph: "a", break, break, "c" comes back as two paragraphs, "a  " and "c". A break that
  opens a paragraph is dropped. CommonMark's other hard break, a backslash at the line's end, is
  the first thing to try for both.
- **An empty list item holding a nested list.** `-` over `  - b` reads back as an item whose
  first child is the list, with no paragraph, which the schema refuses.

## Disable `mailto:` links: a typed email address becomes one

GFM's autolink, which marked runs in every Markdown parse, links a bare address: "write to
luke@example.com" reads back with the address under a `mailto:` link that nobody wrote. Turn it
off.

- **Where it shows.**
  - The comment's Markdown box, where a commenter's address becomes a link on submit.
  - A rich comment holding a plain address: a switch to Markdown and back (`convertCommentBody`)
    adds the link, so that round trip isn't one-to-one. `comment-body-chips.test.ts`'s round
    trip uses `first@last`, which GFM doesn't link, for this reason; give it a real address once
    this is fixed.
  - The doc and note parses do the same. `citation-markdown.test.ts` asserts the link today
    (`mail luke@example.com` → `luke@example.com|link`), so that case changes with the fix.
- **What to change.** The email half of marked's GFM autolink (its `url` tokenizer), on every
  instance the parses use: each chip parser has its own `new Marked()`, and the other managers
  in `markdown-import.ts` share marked's global one. Keep the `http(s)://` and `www.`
  autolinks.
- **Decide with it.**
  - Whether a comment keeps `mailto:` at all. `LINK_PROTOCOLS` in `comment-body.ts` allows it,
    so `[me](mailto:…)` and the rich editor's link control still make one.
  - Whether the editors' autolink (`shouldAutoLink`, over linkify) links a typed address, and
    if so whether to stop it there too.
- **Stored bodies keep their links.** Nothing rewrites a body already written.
- **Check** with a round trip of text holding an address, through both of a comment's front
  doors and the doc import.

## The ordered-list marker rule overrides upstream, and tiptap#8377 alone won't retire it (docs/DOC_IMPORT.md §12)

`OrderedList` and `ListItem` in `src/lib/tiptap-schema.ts` replace `@tiptap/extension-list`
3.29's Markdown tokenizer, plain-text paste rule and ordered item marker with
`src/lib/ordered-list-markers.ts`'s. The upstream issue is
[tiptap#8395](https://github.com/ueberdosis/tiptap/issues/8395) (open). Its fix on tiptap's
main, [#8377](https://github.com/ueberdosis/tiptap/pull/8377), is in no 3.x release as of
2026-11-02, and it only refuses mixed-case and invalid markers (`Ms.`, `Dr.`, `St.`). A
release with #8377 still reads "N. T. Wright", "C. S. Lewis" (Roman 100), "cf. Barth", "ok."
and "v. 23" as lists. So the release that ships it is the moment to re-check, not to delete.
Bump every `@tiptap/*` package together, as always, then:

- **Run the unit test on the package's pair.** Point `OrderedList`/`ListItem` in
  `tiptap-schema.ts` at the package's `OrderedList`/`ListItem` and run
  `src/lib/ordered-list-markers.test.ts`. Whatever still fails is what upstream still doesn't
  do. As of #8377 that is: the two-space rule after a period, one letter only as a marker,
  Pandoc's reading of `c`/`v`/`x`, the second-marker look-ahead, `start: 0` (#8395's second
  half, `|| 1` in `parseMarkdown` and in `ListItem.renderMarkdown`), the empty item, a
  lettered list ending at an item out of its sequence, and the `a)` the export writes. The paste tests call our functions directly, so check the package's
  `parsePlainTextOrderedListPaste` by hand against `parsePlainTextOrderedList`'s cases.
- **If the override stays, re-port.** Diff the package's `src/ordered-list/utils.ts` against
  `collectItems`/`listToken`. From #8377 on, also diff `collectOrderedListItemsFromSource.ts`,
  which reads the source through a scan window rather than splitting it whole. Compare the
  package's `addProseMirrorPlugins` too: the override replaces the package's plugin list
  whole, so a plugin added upstream would be dropped here without a word.
- **Delete it only when the test passes on the package's pair.** That means removing
  `ordered-list-markers.ts`, the two `extend`s and StarterKit's swap in `tiptap-schema.ts`,
  and the `@tiptap/extension-list` entry in `eslint.config.mjs`. DOC_IMPORT.md §12 keeps the
  rule and loses "Where it is".

## `edit_link` and `rename_file` can't be audited or undone (MCP.md §15, §21)

**Status:** decided 2026-10-12 with the OAuth plan, and not yet built. Only a `claude-code`
token lists the two tools, because nothing they change can be undone and Claude Code's forced
prompt is the safeguard. MCP.md §21 keeps them off every OAuth connection, claude.ai's
included, until this item is done; then every client lists them.

claude.ai's prompt can't stand in for Claude Code's. It asks before each call to a tool marked
destructive, but a person can set a tool, or a whole group of tools, to "Always allow". The
likely route there is not these two tools but the destructive ones a research session calls
constantly: `edit_doc` and `edit_note` prompt on every call, and "Always allow" on the
group that holds them would cover `edit_link` and `rename_file` too. And Research is
documented to call a connector's tools without asking at all, though in MCP.md §21's trials it
called none. After either, an instruction planted in text Claude
reads could make these changes unseen. The UI's own paths have the same gap today.

What can't be undone, in the functions both front doors call (the actions in
`src/app/actions/anchored-links.ts` and `src/app/actions/files.ts`, and the MCP tools):

1. **A link's name.** `renameLink` (`src/lib/anchored-link-write.ts`) overwrites
   `anchored_link.name`. A minted link stamps `edited_at`; nothing keeps the old name or who
   changed it.
2. **A link's part order.** `reorderLinkPartsIn` rewrites each part's `part_order` in place.
3. **A removed part.** `removeLinkPartsIn` hard-deletes the `anchored_link_anchor` row, and its
   target, captured quote and version stamp go with it. Every page that carries the link keeps
   it, now without that passage.
4. **A file's title.** `setFileTitle` (`src/lib/file-manage.ts`) overwrites `stored_file.title`
   and keeps only `updated_by_user_id`. MCP reaches it through `rename_file`, and the browser
   from the file's manage page (docs/PDF.md §14).
5. **A file's owners.** `setFileOwners` (`src/lib/file-manage.ts`) deletes the `file_owner`
   rows of whoever was taken off and rewrites every `owner_order`, and keeps only the file's
   `updated_by_user_id`. Neither `edit_link` nor `rename_file` reaches it: MCP changes owners
   through `manage`, and the browser from the file's manage page (docs/PDF.md §14). On
   a PRIVATE file the owners are who can read it, so nothing says afterwards who had access,
   who took it away or when. `setDocByline` (`src/lib/doc-manage.ts`) keeps as little for a
   doc's byline.

**What done looks like:**

- **Audited.** Each change records who made it and when; the front door, and for an MCP call
  the token's id, so a connection's changes can be told apart; and the value before and after.
  That could be a history table per kind, as `comment_revision` is for comments, or one shared
  table if the shapes fit.
- **Revertible.**
  - A removed part of a minted link is soft-deleted, with `deleted_at` and the user who removed
    it, and can be restored to its place with its anchor and quote intact.
  - A name and an order are restored from the history, and so are a file's title and its
    owner list. Putting someone back on a PRIVATE file's list gives their access back, so
    that restore is a manager's act and asks as a removal does.
  - Undoing is offered in the UI (the `/links` table, the file's page) and through MCP, as
    `edit_doc` reverts an edit (MCP.md §6).
- **Then the forced prompt goes.** `edit_link` and `rename_file` lose `requiresUserInteraction`,
  and the "keeps no history" line in their descriptions and in `file-manage.ts`'s comment.
  MCP.md §15's list of what can't be undone shrinks to `manage`, and every client lists the
  two, a claude.ai connection included (`toolsFor`, `src/lib/mcp/server.ts`).

**Watch for:**

- **"A minted link never drops to zero parts"** counts rows under `FOR UPDATE`. Once parts
  soft-delete, it must count live parts only.
- **Every read of a link's parts filters removed ones out**: `anchoredLinkForViewer`, the
  landing route, `linkPartsInto` and the tray.
- **`anchored_link_anchor` shares its column shape with the other anchor tables** (CLAUDE.md,
  "One anchor row shape"). A `deleted_at` on this one table is the consumer's own column, not
  part of the shared envelope; keep it out of `src/lib/anchors/`.

## Posting an annotation trusts two things the client sends (MCP.md §17, items 2 and 3)

**Status:** found 2026-10-07 while planning the MCP server, and present on `main`. The MCP
server avoids both (`src/lib/mcp/annotation-writes.ts`); the UI's server actions in
`src/app/actions/annotations.ts` don't. The UI never sends the bad value, so each needs a
hand-made call to the action, which any signed-in reader of the container can make. MCP.md
§17's item 1, a mark written for a reader, is fixed: `applyAnnotationMark` refuses anyone who
can't edit the doc.

2. **The client's version stamp is parsed, not validated.** `stampRangeAnchor`, which
   `postAnnotation` and `updateDraftAnchor` both anchor through, turns the client's
   `ydocUpdateId` into a `BigInt` and anchors at it; an anchorless post stamps it as is.
   Nothing checks that the id is in the target's log or not past its tail, so a stamp from
   another doc, or from the future, breaks "replay to the stamp and `textBetween` is
   `quotedText`" (`check-annotation-anchors.ts`) as soon as the doc changes. **Fix:** the MCP server's check, `docLogTail` and `isDocVersion`
   (`src/lib/doc-state.ts`), as `annotation-writes.ts` applies them. A reply's stamp is in its
   parent's body log (`ydoc:annotation:<parentId>`), not the doc's, so `isDocVersion` needs a
   form that takes a ydoc id.
3. **A reply's parent is checked for its container only.** `createDraftAnnotation` selects
   the parent's `docId` and `fileId` and nothing about its status or deletion, so a reply can
   hang off someone else's DRAFT, and an anchored reply then searches that private body for
   its quote. **Fix:** refuse a parent that is a DRAFT or deleted, as `annotation-writes.ts`'s
   target check does. Check whether `postAnnotation` needs the same; `updateDraftAnchor` only
   ever captures into the parent its row was created with, so the check at creation covers it.

**Shape of the fix:** the two checks can go into the actions as they stand. Or the UI's
posting can move onto `src/lib/annotation-post.ts`, which the MCP server already uses, so each
rule exists once (CLAUDE.md, "A write the UI and the MCP server share is a function in
`src/lib/`"). The second is more work and is what that invariant asks for.

**Tests:** each fix wants a refusal test, made as a reader on a shared doc, asserting that no
row or mark was written. `e2e/annotation-readonly.spec.ts` has those fixtures. Whether a spec
can call the server action directly, or the gate has to move into `src/lib/` to be testable,
is part of the work. The mark's gate took the second way: it is in `src/lib/annotation-admin.ts`,
and the spec calls it through `applyTestAnnotationMark` (`e2e/db-worker.ts`).

## A comment's card URL names the first of two comments that share it

**Status:** found 2026-10-12 while preparing the MCP server's last PR. Rare, but `tag` can act
on the wrong comment.

A comment's card name is its commenter's display name and the second it was posted
(`commentAnchorName`), so two comments on one post under one name in one second share it. A
name with no Latin letters or digits becomes `comment`, so any two such names collide.
`commentIdByFragment` (`src/lib/mcp/read/posts.ts`) takes the first candidate, so:

- `read` of the card URL can show the other comment, or answer `not_found` when the first is
  one the reader can't see;
- `tag` can tag the other comment.

`annotationByFragment` refuses the same case for annotations as `ambiguous`, naming the ids to
use instead. That fix doesn't carry over as it is:

- **The candidates aren't read-checked.** A comment that isn't public, one awaiting
  moderation say, is readable only by its commenter and by those who can edit the post, so an
  `ambiguous` answer could reveal it to anyone else. Filter the candidates
  through `canUserReadComment` before counting them.
- **There is no id to retry with.** `read` and `tag` take a comment only by its card URL,
  though a post's read lists each comment's `id`. Let both take a comment's id, then name the
  ids in the refusal.

## Read rules restated with a difference from the rule (docs/FULLTEXT.md §2)

**Status:** found 2026-10-04 while giving each read rule one exported `where` helper
(`readableDocsWhere`, `readableFilesWhere`, `readableAnnotationsWhere`, `publicCommentsWhere`).
Kept and named rather than fixed in passing, because it isn't known to be a mistake rather
than a choice. A one-line change once decided.

- **`/annotations` lists annotations on a soft-deleted doc or PDF.** Its scope passes
  `includeDeletedContainers`; the read rule excludes a deleted container, so `/doc/[slug]` and
  `/pdf/[slug]` 404 on the same rows' containers. Either it is wanted (an admin can still find
  and delete annotations hanging off a deleted doc), or the option goes.

## Tables: what is left (docs/TABLES.md; docs/research/tables.md)

Native TipTap tables landed 2026-09-18 with the toolbar, styling and Markdown import; CSV
import and export into an existing doc followed the same day (docs/TABLES.md). Still open:

1. **An xlsx codec.** `src/lib/table-codecs.ts` is shaped for it: one entry with
   `read`/`write` over the `TableGrid`, whose `colspan`/`rowspan`/`href` fields exist for
   this. Take the first sheet by rule so the insert flow stays one step; read each cell's
   *formatted* text, never the raw serial (docs/research/tables.md, "What xlsx packs in").
   Pick the library first: ExcelJS if styled cells (option 3) are a plausible later ask,
   else SheetJS from its own CDN tarball (the npm copy is frozen with open advisories, and
   that packaging needs a line in docs/ENV.md).
2. **Small follow-ups to the CSV work**, each additive: a header-row checkbox on the file picker
   (`gridToTableJson` already takes `headerRow`); "Replace this table from file…" (the
   grid side is trivial, but anchors on changed cells go orphan exactly as with any text
   replacement, and the UI has to say so).
3. **Measure `MAX_TABLE_CELLS`.** 2,000 is a starting number. PERFORMANCE.md records the
   debounced revision diff going super-linear at 18k characters, and every cell is at
   least one paragraph node; the right number comes from a real 2,000-cell table in the
   editor, not from the note.
4. **Column widths — already a live problem, not a resizing follow-up.** `colwidth` attrs
   sync through Yjs and the static renderer already emits a `<colgroup>` from them
   (`createColGroup`), so widths *would* carry to the post page — and they already do, for
   pasted tables: the cell parser reads `<col width>` out of the pasted `<colgroup>`
   (docs/TIPTAP.md, "A pasted table keeps its source's column widths"), Word and every
   spreadsheet supply one, and the result is a table frozen at the source's pixel widths,
   narrower than the reading column (found 2026-09-18 on a pasted-from-Word doc whose
   first column came through at 93px). Since 2026-09-19 the menu's "Auto-size columns"
   (docs/TABLES.md, "Auto-size columns") clears a pasted table's widths by hand, so nobody is stuck — but it is a
   per-table fix, and the question of what a paste should *do* is still open. Two ways to
   go, and the choice is the same one column resizing needs:
   - **Drop widths on paste.** `transformPastedHTML` strips `<colgroup>`, or `colwidth`'s
     `parseHTML` is overridden to return null. Pasted tables then get equal columns like
     every other table. Cheapest, and consistent with `resizable` being off. A one-off
     script nulling `colwidth` on existing docs' cells goes with it.
   - **Honour widths, and turn on resizing.** `Table.configure({ resizable: true })` is one
     line; the work is the reading side: whether an 800px reading column can honour widths
     set in a wider editor or pasted from a 6.5in Word page (scale proportionally? clamp?),
     and how the drag handle (`.column-resize-handle`, prosemirror-tables) should look
     under the site's tokens. Decide before turning it on, not after.
## Author-highlight marks on annotation bodies are unstyled by design-by-accident (PLAN.md §13h)

Annotations carry the same `authorHighlight` mark docs do — same extension
(`src/lib/author-highlight-extension.ts`), same `<span class="author-highlight"
data-author-id>` output — but every surrounding decision differs, and no one decided the last
one. **Nothing here should be changed yet: the colors as they currently fall out are the
behavior wanted** (2026-09-19). This item is to work out where attributed text is *meant* to
show up and then make the styling say so on purpose, not to fix a reported breakage.

**What differs from the doc side today.**

- **When the mark is applied.** Both doc editors turn it on unconditionally
  (`CollabEditorBody.tsx`, `CollabTitleField.tsx`: `getAuthorId: () => userId`). An annotation
  gates it on §13h co-authoring — `getAuthorId` returns null until the annotation's own ydoc
  `clients` map holds two distinct userIds (`AnnotationBody.tsx`). A solo annotation carries no
  marks at all, which is why this is invisible until someone else joins one.
- **The backfill.** Because the mark starts off, §13h added one docs need no counterpart to:
  `backfillAnnotationHighlight` (`server/ydoc-hooks.ts`) runs one `addMark(0, size)` attributed
  to `Annotation.userId` when the second distinct user connects, keyed `=== 2` so it fires
  exactly once per annotation.
- **Persistence.** The doc side treats the mark as working-session-only and strips it before it
  reaches public content (`stripMarksFromDoc` in `src/lib/post-content.ts`'s
  `docJsonForPostSide`, which a post, the landing page's preamble and a public wiki page go
  through) — which is what keeps `contentExtensions` (without the mark) honest
  as the schema for saved content. The annotation side strips nothing: the mark lands in
  `Annotation.proseJson` and in the `ydoc_snapshot` versions, and renders back out through
  `annotationContentExtensions` in `annotation-entries.ts`, `AnnotationVersionBody` and
  `AnnotationBodyReader`.

**The undecided part.** `.author-highlight` has **no CSS rule anywhere** — grep finds the class
only in the mark's own `renderHTML` and in `AuthorHighlightStyles.tsx`, which emits one
`background-color` rule per known author into a `<style>` tag. That component is mounted in
exactly two places, both doc editors. So:

- In the **doc editor**, annotation bodies in the rail are painted by `CollabEditorBody`'s
  `<style>` — a document-wide attribute selector reaches them wherever they sit, the same
  property `AnnotationSection`'s own comment relies on for `AnnotationColorStyles`. But that
  map is keyed on the *doc's* authorIds, so an annotation co-author who is not also a doc
  author falls through it uncolored.
- On **`/doc/[slug]`** and the **PDF surface** there is no `AuthorHighlightStyles` at all —
  not for the live `AnnotationEditSession` editor, not for the persisted `proseJson`. The
  attributed spans are in the DOM with nothing painting them.

Neither of those is written down as intended anywhere; both are what happens to fall out of
where the `<style>` tag got mounted.

**What the work is.** Decide, per surface, whether attributed annotation text is meant to be
visible — reading view, PDF, editor rail, the `EditHistory` version bodies, and the
`/annotations` admin table — and whether it should survive the settle at all or be stripped
the way a post's is. Then make the answer explicit: either an annotation-side
`AuthorHighlightStyles` fed from the body's own `authorId`s (the ids are already collectable
with `collectMarkAttrValues`, as `readYdocContent` does for a doc), or a strip on the settle
path, or a deliberate flat fallback rule for `.author-highlight` so an unknown author is not
simply invisible. The two candidate fixes are opposites, so the "where should it show up"
question has to be answered first.

**Not this.** `AnnotationColorStyles` colors the annotation *highlight in the doc's prose* by
thread; it has nothing to do with attributed text inside a body.

## Annotation threads can't be resolved (`Annotation.resolvedAt` is never written)

A thread has no way to say it is done. `resolvedAt` is in the schema, and nothing writes or
reads it (docs/ANNOTATIONS.md, "Not built, deferred"). Comment threads have the same gap: the
`RESOLVED` thread status is in the enum, and nothing writes it.

**Why it matters now.** The MCP server (docs/MCP.md §9) gives Claude a queue of threads to
answer: those whose latest activity isn't Claude's. Without resolving, that is the only queue,
so a reply of "thanks" puts a thread back on it, and a thread nobody means to pursue stays in
the rail for good.

**What to build.**

- **Resolve and Reopen** on a root's card, wherever one renders: both margin rails, the list
  below the article, the editor's rail and the PDF panel. Resolving writes `resolvedAt` and a
  new `resolvedByUserId`.
- **Who may resolve** is undecided. The natural set is the thread's writer, the container's
  authors or owners, and an ADMIN. It isn't `canUserEditAnnotationBody`'s question, since
  resolving is about the thread rather than its body.
- **How a resolved thread shows**: probably collapsed in the rails, with its highlight dropped,
  and still listed below the article.
- **Whether a new reply reopens it.**
- **The MCP server reads it and filters on it, and never writes it.** Claude doesn't resolve
  (MCP.md §9).

## No CI: nothing runs the checks except the committer

**Status:** open as of 2026-09-04. `npm run check` (schema format, sign-in redirects, unit
tests, typecheck, lint) exists and is the thing to run; what's missing is the machine that
runs it on every PR.

Why this is an item rather than a pre-commit hook: the schema drifted out of format three days
after CLAUDE.md told every session to run `prisma format`, and was found only because a review
happened to run `check:schema` by hand (the tags commit, f9a7d46). A written rule is not a gate.
A git hook is a gate per *clone* — unversioned, needs a setup step on each of the three machines
and every agent harness, and `--no-verify` walks past it. A required status check on `main` is
the one place "a drifted schema never merges" is literally true, and the workflow already goes
through pull requests.

**What to build** — one workflow, `.github/workflows/check.yml`, on `pull_request` and on
`push` to `main`:

1. `actions/checkout`, then `actions/setup-node` with `node-version-file: .nvmrc` and
   `cache: npm`.
2. `npm ci`.
3. `npx prisma generate`. Required before the typecheck: the client is emitted into gitignored
   `src/generated/` and `tsc` fails without it. Generate reads only `schema.prisma` — no
   database, no `DATABASE_URL`, no secrets.
4. `npm run check`.

About three minutes on a free runner; no services, no secrets. Then, in the repo's branch
protection for `main`, require that job. Until it's required it is advisory, which is the
hook's problem again.

**What to leave out, for now:** the e2e suite. It needs a Postgres service container, the
Playwright browsers (`npx playwright install --with-deps chromium`), a `.env` built from
secrets, and `next build` — a separate, ~8-minute job. Worth doing second, and it gives
`playwright.config.ts`'s worker table a third row: a GitHub runner has 4 cores, which the
current fallback clamps to one worker. TODO's first item (server/client divergence) also wants
a CI-only variant of that job with a UTC server and a non-en-US browser locale.

**Also invisible to CI, and staying that way:** the hydration/locale class in the first item,
and anything that needs a real phone (docs/PDF.md §10). CI answers "did the checks run", not
"do the checks cover it".

---

## Mobile layout: nav tap targets, and the PDF side panel covering the document

**Status:** both measured 2026-08-25 on an iPhone 13 Pro (390×663 viewport) via
`scripts/remote-console.ts`. Item 1 was reproduced on an iPad; item 2's iPad reading was too,
but its stated cause does not hold up and the observation needs redoing (see below). Neither is
a regression; both are simply invisible to a suite that only ever renders at desktop widths.

1. **Header nav tap targets are ~19–20px tall.** `MultiBlog`, `Posts`, `Docs`, `Users`,
   `Files`, `Site Settings` all measure 19–20px high against Apple's 44pt guidance, on every
   page swept. Nothing is broken — they are tappable — but they are roughly half the
   recommended target and sit adjacent to one another in a horizontally scrolling row.

2. **`/pdf/[slug]` opens the side panel over the document on phones.** `panelOpen` starts
   `true` (`PdfAnnotationSurface.tsx`), and under 768px `.panelColumnOpen` is
   `position: absolute; inset: 0` — a full-screen overlay. So a phone visitor lands on a PDF
   page and sees the panel with no PDF until they find the toolbar's toggle, which since the
   panel became tabbed is an icon button labelled "Hide the side panel" rather than the
   "Hide annotations" text this item was first written against (PLAN.md §19's deviations).
   Reproduced across reloads.

   **The iPad half of this needs re-observing, and the reason first given for it was wrong.**
   It said the iPad hit the same thing because landscape is 1194px, six pixels under the
   margin-notes rail's threshold — but this panel has never used that threshold. 768px
   (`POSITIONED_MEDIA_QUERY`, mirrored by `PdfViewer.module.css`'s `max-width: 767px`) shipped
   in the same commit as the viewer itself, deliberately, so that the narrowest iPad in
   portrait still gets both side by side; every iPad in landscape is far above it and gets the
   panel as a column, not an overlay. So whatever the iPad showed, this overlay does not
   explain it, and the phone reading is the only one this item can currently account for. (The
   rail's own threshold is 1180px now regardless, PLAN.md §18.)

Worth noting what is *not* wrong: no page overflows horizontally. `documentElement.scrollWidth`
equals the 390px viewport everywhere, and the elements reaching 857px are inside a parent with
`overflow-x: auto`, which is the intended scroll container.

---

## Observability of swallowed bulk-action failures

**Status:** partly resolved. The failures *are* logged, are retrievable in production, and
survive a reboot. What is missing is structure and any path off the box.

### Background — why there is anything to log

The batched admin-table actions return a `BulkResult` rather than throwing, so each row can
paint its own border (PLAN.md §16f). `settleBulk` (`src/lib/bulk-result.ts`) uses
`Promise.allSettled`, which **captures** the rejection — so nothing propagates to Next, and
Next's own error handling never sees it. Two consequences follow, and they pull in opposite
directions:

- The admin sees a filtered message. A plain `Error` (this codebase's own authorization
  guards) or an `ApiError` (the operation layer's refusals, `src/lib/api/errors.ts`) is shown
  verbatim; anything else — a Prisma rejection carrying the failing query and absolute source
  paths — collapses to `"Something went wrong on the server."`
- Because nothing throws, **Next logs nothing**. Under the previous `Promise.all` the first
  rejection propagated out of the server action and Next logged it server-side (with a digest
  in production, precisely so a generic client message could be correlated back).

`settleBulk`'s `console.error` exists to replace what `allSettled` took away. It is
load-bearing, not incidental — deleting it as "stray logging" silently reopens the hole.
Verified present in the production bundle (`removeConsole` is not configured):

```
.next/server/chunks/ssr/[root-of-the-server]__07s4rr-._.js
  console.error(`[bulk] ${a[c]} failed:`
```

### Where it lands in production

`multiblog-web.service` is `Type=simple` with `ExecStart=/usr/bin/npm run start` and sets no
`StandardOutput`/`StandardError`, so systemd's defaults apply and both streams go to the
**journal**:

```bash
journalctl -u multiblog-web -f              # the app, incl. [bulk] lines
journalctl -u multiblog-collab -f           # the collab server (doc-cache.ts logs here)
journalctl -u multiblog-web --since '1 hour ago' | grep '\[bulk\]'
```

DEPLOY.md §8 already points at `journalctl -u multiblog-web` for diagnosing a 500, so this is
the same stream, not a new one. Next's own redaction logging for *thrown* server-action
errors goes to the identical place — the digest mechanism implies a separate error sink and
there isn't one.

**Correlation key is the row id**, which appears in the log line and identifies the row the
UI reddened:

```
[bulk] cmsdhlfje0001ggj1vilqnn1a failed: Error [PrismaClientKnownRequestError]:
  Foreign key constraint violated on the constraint: `user_deleted_by_user_id_fkey`
    at async deleteUser (src\app\actions\users.ts:128:3)
    at async settleBulk (src\lib\bulk-result.ts:64:19)
  code: 'P2003'
```

Only the redacted failures are logged. A guard the admin reads in full is ordinary feedback,
not a fault, and logging every refused authorization at error level would bury the real ones.

### What is actually open

1. **Nothing ships off the box.** DEPLOY.md §9's backups stay on the box, and the logs aren't
   in them. Logs die with the instance — the same instance whose failure is the case you
   would most want them for. (They do survive a reboot: the journal is persistent on every
   box, which DEPLOY.md §8 says how to confirm.)

2. **`instrumentation.ts` would not capture these — the trap worth writing down.** Adding
   Sentry/OTel via Next's `onRequestError` hook looks like it would cover this and would not:
   that hook fires for errors Next *handles* (uncaught in rendering, route handlers, server
   actions). `settleBulk` catches them and returns a value, so they never reach Next as
   thrown errors. Wiring a provider requires an explicit report call at the same point the
   `console.error` sits, or the bulk failures are precisely the ones missing from the
   dashboard.

3. **The log line is unstructured.** `console.error` with an interpolated id is greppable but
   not queryable. Worth revisiting only alongside (1) — structure is cheap to add when
   something is consuming it and pointless before.

### Suggested smallest step

`instrumentation.ts` with `onRequestError` wired to a no-op reporter, plus a call to that same
reporter inside `settleBulk`. That puts both classes of error — the ones Next handles and the
ones this code deliberately swallows — through one seam that can later point at a provider,
without committing to one now.

---

## A bulk result shows a refusal only from an error class `settleBulk` knows

**Status:** found 2026-10-11, reviewing the operation layer before it merged, and fixed on main
with it. Two things are left, below.

`settleBulk` (`src/lib/bulk-result.ts`, the section above) shows a failed row's message only for
an error it trusts to have been written for the person who tripped it, and redacts the rest. It
knew one such class, a plain `Error`. The operation layer (docs/MCP.md §1) throws `ApiError`
(`src/lib/api/errors.ts`) instead, so as the doc, file, annotation and link bodies moved into
`src/lib`, every refused row of a bulk delete, restore or visibility change on /docs, /files,
/annotations and /links came to read "Something went wrong on the server.", with its reason
only in the journal. Anyone but an ADMIN who selects their own rows beside other people's meets
that, so it is the common case of a refusal, not an edge. `describeFailure` now shows an
`ApiError` as it shows a plain `Error`. That makes an `ApiError`'s message something a person
reads, so it is never another error's message rewrapped: `setDocSlug` and `setFileSlug` pass on
only their own refusals.

1. **explore shows the generic message until it runs main's code.** It runs the `mcp` branch,
   which moved the bodies without the fix.
2. **No spec would catch it coming back.** `e2e/bulk-partial.spec.ts`, the one bulk spec that
   reads a refusal's text, refuses through `deleteUser` on /users, a plain `Error`. A second on
   /docs would cover the operation layer's: an AUTHOR bulk-deletes their own doc beside one they
   can see but not edit, and the second row's title says "You don't have permission to edit this
   doc." It fails the day another error class reaches `settleBulk` without its knowing.

---

## `/users`' cells show a thrown refusal as React's generic sentence in production

**Status:** found 2026-11-16 while building docs/MCP.md §21's bot agents. That work returned the
bot cells' and the Role cell's refusals. The rest of `/users` still throws.

A production build replaces the message of an error thrown out of a server action. The cell
that catches it reads "An error occurred in the Server Components render. The specific message
is omitted in production builds to avoid leaking sensitive details…", and the reason reaches
only the journal, under a digest. Dev shows the real message, and so does `npm run e2e:dev`.
Only `npm run e2e`'s production build sees the difference.

These still throw, and an ADMIN can reach each from the page:

- **ORCID iD and Website** (`updateUserOrcid`, `updateUserWebsite`). Only the server validates
  them, so a mistyped ORCID iD or a URL without `http(s)` reads as the generic sentence.
  `TextFieldCell`'s comment says it "just displays whatever error comes back".
- **Delete on the ADMIN's own row** (`deleteUser`'s "You can't delete your own account."). The
  button isn't disabled there.
- **Send invite, when mail fails** (`sendUserInvite`'s "Couldn't send the invite: …"). The
  failure is the one thing the ADMIN needs to read, and it is the part redacted.
- **A user's url on `/users/[id]/slug`** (`updateUserSlug`, `revertUserSlug`): "already in use"
  and "reserved". `SlugManager` serves posts and docs the same way, through `updatePostSlug` and
  `updateDocSlug`, so the same holds on their slug pages. Files return their answer instead
  (`answered`, from `FileAnswer`).

Initials and contributor order also throw, but their cells refuse an empty value or a fraction
before calling, so only a forged call reaches the server's sentence. Moderation policy, colour
and rows per page are selects or a picker that offer only valid values.

**What the fix is.** It is the one `/users`' bot cells already use. The action returns an
`ApiError`'s message through `refusalOf` (`src/app/actions/users.ts`), and the cell throws it
again with `orRefused` (`src/components/UsersTable.tsx`), keeping its catch. The plain
`Error`s become `invalid(...)`/`forbidden(...)`, since `refusalOf` passes on only an
`ApiError`. Where a bulk action delegates to the single-row action (`deleteUser` here), it calls
a throwing body instead, as `bulkSetUserRole` calls `setUserRole`. A returned refusal would
otherwise count as done in `settleBulk`.

- **Three copies of the pattern exist already**: `refusalOf` here, `answering` in
  `src/app/actions/files.ts` and its twin in `note-moves.ts`. One helper in `src/lib/` would
  serve all three before a fourth appears.
- **The class is wider than `/users`.** `files.ts`'s comment says `/files`' cells "keep the
  throwing actions above, which they catch as every admin table's cells do". Which of those
  can throw a sentence a person needs is unaudited.
- **Each fix wants a spec on the production target**, as `e2e/users-bots.spec.ts`'s refusals
  have, since nothing else sees the difference.

---

## `/users/[id]/slug` still hangs off the plural table (PLAN.md §3d)

On 2026-09-15 a post's own pages moved from `/posts/[id]/…` to `/post/[id]/…`, and PLAN.md
§3d now states the rule: a plural path is an admin table and its table-wide actions, a
singular path is one thing's pages. `/users/[id]/slug` (`src/app/users/[id]/slug/page.tsx`,
`SlugManager` with `urlPrefix="/authors"`) is the one management page still shaped the old
way and should become `/user/[id]/slug`. Same recipe as the post move: `git mv` the `[id]`
directory under a new `src/app/user/`, then rewrite every `/users/${…}` link and
`revalidatePath` and every `/users/[id]` mention in docs — about ten sites, the `/users`
table's Slug column among them — and extend docs/BLOG.md §2's collision list ("The route") with `/user/…`. Not a
redirect candidate: the page is ADMIN-only and nothing outside the app links to it. Leave
`/users` (the table) and `/authors/[slug]` (the public profile) alone. `/files/[slug]`
(PLAN.md §19) is a separate case — a sign-in landing that inherited the download URL's
prefix — and is not in scope here.

---

## Admin table kit: Phase 5 not built

PLAN.md §16h (staging changes in IndexedDB, before they hit the server) was never
implemented. §16j's build order lists it as the one phase skipped; §16i (column visibility/
order) and §16m (site-wide defaults) both shipped without it.

---

## The annotation counts in `doc_metrics`/`file_metrics` aggregate the whole table on every load

**Status:** found 2026-10-15 while building `/docs`' and `/files`' Tags column (PLAN.md §20n),
which avoided the same cost by taking a view of its own (`doc_tag_summary`,
`file_tag_summary`). Not urgent at today's sizes; the fix is that same pattern.

**What happens.** Both views are a `FULL OUTER JOIN` of two aggregates — the byline (or
owners) and the live, non-DRAFT annotation count — keyed on `COALESCE(authors.doc_id,
notes.doc_id)`. Postgres can't prune a branch of a full join, since either branch can add
rows, and can't push the page's `WHERE doc_id IN (…)` through the `COALESCE`. So every read
builds the whole view, whichever columns it asks for: `EXPLAIN` shows a sequential scan and
`GROUP BY` over all of `annotation` under the dashboard's byline-only read, and under `/docs`
when its Annotations column is hidden (the default there).

**Measured** on a throwaway database with ~585-byte annotation rows, the median of 7
`EXPLAIN ANALYZE` runs, for one page of 25 rows:

| | 400 docs / 2k annotations | 5k docs / 50k annotations |
|---|---|---|
| Page read through `doc_metrics` (/docs, /files, dashboard) | 1.1–1.3 ms | 25–26 ms |
| Same read, byline and count as two plain `GROUP BY` views | 0.35 ms | 2.3 ms |
| Sort by annotations, now / split | 1.2 / 0.6 ms | 18 / 20 ms |

The current read grows with the annotation table and the split one with the page. A sort
through a view builds the whole aggregate either way (§16l), so sorting doesn't change.

**The fix.** `doc_metrics` keeps only the byline (a plain `GROUP BY doc_id` over `doc_author`,
which then admits the pushdown too), and the count moves to a view of its own,
`doc_annotation_count`, with the same split for `file_metrics`. `/docs` then reads the count
only when its Annotations column is showing, as `/docs` and `/files` already do for Tags
(`showTags` in each page). `admin-table.spec.ts`' "Author(s), Length and Annotations sort
through the doc_metrics view" covers the sorts and the rendered count.

**The guard it needs, which is also a bug today.** Prisma writes the annotations sort as
`ORDER BY annotation_count DESC` with no `NULLS LAST`, and Postgres puts NULLs first in a
descending sort. So a doc with no `doc_metrics` row at all, meaning no authors and no
annotations, sorts to the *top* of "most annotations first". Reproduced on the throwaway
database. The comments beside both pages' `annotations` sort key say the opposite ("which
Prisma puts last"). Rare today: a doc with an empty byline, and never a file, since every
file has an owner. After a split, though, *every* un-annotated doc would have no row in the
count view. So the new view's count must be declared nullable on the Prisma side and sorted
`{ sort: dir, nulls: "last" }`, the `TagMetrics` arrangement, with the cell reading
`?? 0`. Add an e2e case for an un-annotated doc landing last on `annotations:desc`.

---

## Past hobby scale: what the dated URLs and date archives (docs/BLOG.md §2, §3) assume

Everything in this branch was sized to §9's "small/hobby scale" and says so where it cheats.
None of it is wrong at that scale; each item below is the specific line that stops being fine
once the post count or the request rate grows, in the order they would bite. Scoped to this
branch's work only — `/search`'s full-table substring scan predates it and has its own note
in `src/app/search/page.tsx`.

1. **A year page is unbounded.** `post-archive.tsx` has no `take` — a year lists every post
   in it, and a month every post in that month. At a few posts a week that is a few hundred
   rows on the year page, each with an excerpt. The fix is `take` and a page number in the
   path, as `/page/N` has (docs/BLOG.md), whose `PostPager` it can reuse. A `?page=` would
   rule out ever caching the route, since reading `searchParams` makes it dynamic; it isn't
   cached today either (docs/BLOG.md §8). Below the year page the month and day are
   naturally bounded and can stay unpaginated for longer.

2. **Every listing row parses the post's whole body for a 200-character excerpt.**
   `PostListing` calls `extractText(proseJson)` per row — the full TipTap JSON walk, for
   every post on the landing page, an author page, a search result and now every archive
   page, on every uncached render. With item 1 bounding the row count this is a constant,
   but the constant is the size of the longest posts. The pattern already used for
   `/docs`' Length (a stored, trigger-maintained `Doc.proseJsonLength`, CLAUDE.md) applies
   directly: an `excerpt` column written at publish time by `publishPostFromDoc`, or a
   trigger on `post.prose_json`, and `postListingInclude` selects it instead of the body.
   That also stops the listings from dragging the full `prose_json` of every listed post
   over the wire from Postgres just to throw all but 200 characters away.

3. **`generateStaticParams` on the post page prerenders every published post at build.**
   §21a kept it, and it was right to: a prerendered post page is the cheapest thing the
   site serves. But `next build` time grows linearly with the post count, and a deploy that
   rebuilds on every push pays it every time. Past a few thousand posts the usual move is to
   return only the most recent N (or `[]`) from `generateStaticParams` and let
   `dynamicParams` render the rest on first request into the same ISR cache — the page's
   code does not change, only its build-time list. Watch the build time, not the post count.

4. **`/[year]` turned every unmatched one-segment URL into a render.** Before §21h a
   request for `/wp-login.php` or `/.env` hit Next's static 404; now it matches `[year]`,
   runs `parsePostDatePrefix`, and renders `notFound()` — no query, but a React render per
   request, uncached. At hobby traffic that is nothing. Under bot traffic it is a render per
   probe, and the mitigation is a `proxy.ts`/middleware regex that rewrites any one-,
   two- or three-segment path whose segments are not `\d{4}(/\d{2}){0,2}` straight to a
   static 404 before routing — which reintroduces the middleware the app deliberately does
   not have (`src/app/sign-in/NOTES.md`). Measure first: `next start`'s access log will
   show whether the probes are there at all.

5. **`revalidatePath` fans out further per publish.** A publish now invalidates `/` and the
   `/page/[n]` pattern, the post page and its two neighbours (docs/BLOG.md), three archive
   pages and one page per author: ten or so paths where it was four. Each call is O(1) on a
   single box, so this is not a cost, but it is a *list*, and it is maintained by hand in
   `revalidatePublicPaths`: a future listing surface (a tag's post list, say) has to remember
   to add itself. The list is now at the double digits this item set as the point where
   `revalidateTag`, with one `posts` tag on every listing query, becomes the way to stop
   enumerating. The per-post pages would stay path-based and the listings become tag-based.
   Some entries refresh pages that are rendered per request and have nothing to invalidate:
   the archives', the authors' and `/page/[n]` (docs/BLOG.md §8). They take effect if those
   routes are ever cached.

6. **ISR revalidation is per process.** Every cached page has it: `/`, the post pages and
   `/rss.xml` (docs/BLOG.md §8). Each can go stale for up to a minute on any second
   instance, since `revalidatePath` only reaches the process that ran the action. The
   archives are rendered per request, so they can't go stale this way. DEPLOY.md's
   single-box deployment makes this moot; a second box needs either a shared cache handler
   (`cacheHandler` in `next.config.ts`) or the acceptance that a page can lag by its window.
   A minute's lag matters little here, so this is a note, not a task.

---

## A deleted user stays on bylines, linking to a 404 (docs/BLOG.md §9)

Soft-deleting a user 404s their author page, but a byline loads its users through an
`include`, which the soft-delete extension in `src/lib/prisma.ts` doesn't filter (PLAN.md §4).
So the name stays on their posts and links to that 404. Undecided: whether a deleted account
keeps its credit, and if so, where its name links: nowhere, or to an author page that still
answers.

---

## Only a listed contributor can set a photo (docs/BLOG.md §9)

The avatar upload (PLAN.md §17n) lives in `/dashboard`'s contributor panel, which only a user
who is already `isListedContributor` sees (docs/BLOG.md §1, "Editing your own entry"). But
every author page shows an avatar, so an author who isn't listed shows initials there with no
way to change them, and an ADMIN can't upload on anyone's behalf either. Name, initials and
color are already self-service in Settings (docs/DASHBOARD.md); `slug` and `role` stay
ADMIN-only on `/users`. Whether the upload should move to Settings for every AUTHOR+, or
whether that's fine as-is for a small trusted-author blog, is unresolved.

---

## Avatar route's `If-None-Match` handling is exact-match only (PLAN.md §17n)

`src/app/api/avatar/[userId]/[hash]/route.ts` decides whether to answer 304 with a single
string comparison:

```ts
const etag = `"${avatar.hash}"`;
if (request.headers.get("if-none-match") === etag) { /* 304 */ }
```

That covers the only form a browser actually sends — it echoes back verbatim whatever `ETag`
it was given — which is why the e2e assertion in `e2e/landing.spec.ts` passes and why this
has never misbehaved in practice. But three other forms are legal HTTP and all currently
fall through to a full 200 + body where a 304 was correct:

- **A weak validator**, `W/"<hash>"`. Weak comparison is what `If-None-Match` is *supposed*
  to use (RFC 9110 §13.1.2 — strong comparison is only for `If-Match`/ranges).
- **A list**, `"a", "b"` — a client that has seen more than one version of the resource.
- **`*`**, meaning "if any representation exists" — always a 304 for us, since reaching that
  line means the row was found.

**Why it's worth fixing rather than closing.** Nothing in front of the app sends these
*today*: DEPLOY.md's nginx is a plain reverse proxy with no `proxy_cache`, so browsers talk
to Next directly. It becomes real the moment a caching layer is added — nginx `proxy_cache`,
a CDN, or Cloudflare in front of the box — because intermediaries do normalize and rewrite
these headers. The failure is benign (wasted bandwidth, not wrong content), which is exactly
why it would go unnoticed.

**Two ways, roughly equal effort.**

1. Parse it inline: strip an optional `W/` prefix, split on commas, trim, compare each — plus
   an `*` short-circuit. ~8 lines, no new dependency.
2. The `fresh` package, which is what Express uses and handles the whole matrix in one call.
   One dependency, and half of what it does (`If-Modified-Since`, `Cache-Control: no-cache`)
   is dead weight here — this route serves one immutable representation with no
   `Last-Modified` at all.

Leaning (1) for that reason. Either way the e2e spec should grow the three cases alongside
the exact-match one it already asserts.

---

## Email/invites: deferred work (see docs/EMAIL.md for each item's design)

Design and reasoning live in [docs/EMAIL.md](docs/EMAIL.md) §7 — this is a pointer, not a
restatement, so it doesn't drift out of sync with that file.

- Email verification (double opt-in) — not built at all this pass.
- Bulk "send invites to selected users" on `/users`.
- Auto-sign-in immediately after accepting an invite (blocked on the same Auth.js v5
  server-action `signIn` limitation `src/app/sign-in/NOTES.md` documents).
- Richer HTML mail templates — `SendMailInput.html` exists but nothing sets it yet.
- A global hourly send budget (needs a counter table; today's per-address/per-user
  cooldowns bound damage per victim but not total volume).
- A scheduled sweep for an expired, never-re-invited invite's raw token — today it's only
  nulled when that user is invited again.

---

## Mention notifications (docs/MENTIONS.md, "The notification stub")

**Status:** not built. Each `mention` row's `first_seen_at` is the outbox, and nothing reads it
yet. MENTIONS.md says what a notification must respect:

- only a new mention counts, at most once per person per item;
- the sender is taken from the item's `clients` map;
- delivery re-checks that the recipient may read the item.

Undecided: the channel (email through `sendMail()`, a list in the app, or both), and whether
mail goes out at once or as a digest. An instance with no `RESEND_API_KEY` logs mail rather
than sending it (docs/EMAIL.md), so an email-only design notifies nobody there. Once comments
hold chips, a PENDING comment notifies nobody (MENTIONS.md, Later).

---

## Pandoc prints a title's inner quotation marks as written, from a `.bib` download (docs/CITATIONS.md, "Downloads")

citation-js's writer braces a title's capitalised words, which is BibTeX's protection against a
style that lowercases them, and it takes a quotation mark beside a word into the braces:
`title = {A {“Black} {Box”} of {Stakeholder} {Thinking}}`. Pandoc (3.7.0.2) then prints the
marks as written. Under its default style the title comes out as “A “Black Box” of Stakeholder
Thinking.”, double marks inside double. From `references.json` the same record prints “A
‘Black Box’ of Stakeholder Thinking.” In a bulk export of three docs citing 81 works, checked
on 2026-11-10, that was the only line the two files printed differently.

Left as it is for now. The fix would be one more step in `writeBib`'s pass after the writer
(`src/lib/references/export.ts`): a quotation mark at either edge of a braced word moves
outside the braces, `“{Black} {Box}”`. Pandoc makes those marks single. It also does for the
same title with no braces at all, with `\enquote{…}` and with TeX's own quotation marks. Not
checked: what biber and classic `bibtex` print for the moved marks.

The same braces protect less in Pandoc than in BibTeX:

- Pandoc keeps a brace as case protection only around a word holding an apostrophe,
  `{Bhaskar’s}`, and drops it around a plain word, `{Bunge}`. So under a style that puts titles
  in sentence case it lowercases a proper noun from either file: the CSL-JSON marks none, and
  most of the biblatex file's marks aren't read.
- A brace around an initial changes the word after it. `{Donald} {T}. {Campbell}` prints as
  "donald t. Campbell", where the same title with no braces prints as "donald t. campbell".

Protecting a proper noun for Pandoc would take a mark on the stored title, which CSL-JSON writes
as `<span class="nocase">`. Whether the library keeps one through an import is not checked.

---

## Upstream follow-ups from the e2e flakiness work

**Status:** the local half is done. This item used to be "`npm run e2e` fails ~1 run in 2 on a
`useSession` 500 — the 2-worker mitigation has decayed"; the 2026-08-23 investigation
([docs/playwright-flakiness.html](docs/playwright-flakiness.html)) ran the suite 30 times with
both servers' output captured, split the flakiness into five mechanism classes, and landed
fixes for all of them — including this item's own Option 2: `npm run e2e` now targets a
production build on :3005, which compiles the dev-only `useSession` throw out entirely, and
the dev lane's `devServer500Watch` fixture names this class in a red test's annotations when
it does fire there. Two upstream actions remain; neither blocks anything.

### 1. File the `useSession` context-value race against next.js/next-auth

The 2026-08-22 research sweep found **no existing issue** for this intermittent form — the
known "must be wrapped" reports are all deterministic setup mistakes — so a report would be
novel, and the evidence below is the report's content. It matters because the chunk files it
came from (`.next/dev/server/chunks/ssr/…`) no longer exist:

- `node_modules/next-auth/react.js` (v5 beta) has two distinct throws in `useSession`: `:72`
  "React Context is unavailable in Server Components" (`!SessionContext`) and `:77`
  "[next-auth]: `useSession` must be wrapped in a <SessionProvider />" (`!value`, gated on
  `process.env.NODE_ENV !== "production"`).
- A captured failure's bundled frame (`node_modules_….js:420:15`, between
  `const value = …["useContext"](SessionContext);` and
  `if (!value && ("TURBOPACK compile-time value", "development") !== "production")`) pins it
  as the `:77` **context-value race**: `SessionContext` truthy, `useContext` returning
  undefined during SSR of `/[slug]`, thrown from `CommentForm` — while `SessionProvider`
  demonstrably wraps `{children}` in the root layout. A consumer transiently resolving a
  context the provider never wrote to is a `next dev` compile/module-graph race, plausibly
  the same rebuild-window family as vercel/next.js#97594 (manifests re-read per request while
  the bundler rewrites them). The inlined `NODE_ENV` on that line is also the direct evidence
  the throw is compiled out of production builds.
- Trigger profile for the repro section: parallel Playwright workers against one `next dev`
  with compiles in flight; never reproduces in isolation, under `next start`, or in 30
  steady-state (no-rebuild) suite runs; the pre-fix rate was ~1 red run in 3.5 at three
  workers on a 6-core machine.

**Capturing a fresh specimen** (the report is stronger with a current one): run the dev lane
under load while editing source, and read the 500 body from
`test-results/<test-slug>/error-context.md` — `gotoOk` embeds it, `devServer500Watch`
annotates it, and **a later isolated re-run deletes that directory**, so copy it out first.

### 2. Before any Next bump: recheck the manifest-race fix PRs

The other dev-only 500 class — `next dev`'s non-atomic read-modify-write of
`prerender-manifest.json`, re-triggered every ~60s by `revalidate = 60`
([vercel/next.js#96664](https://github.com/vercel/next.js/issues/96664), plus #96259 and
#97594) — had fix PRs **#96384 / #96695 / #97593 open and unmerged as of 2026-08-23**, so no
released Next (including canary) contains a fix. Two consequences:

- A Next upgrade taken in hope of fixing dev flakiness would be wasted motion until one of
  those merges — check the PRs first, and drop `scripts/dev-servers.ts`'s manifest
  `JSON.parse` tripwire only once a fixed version is actually installed.
- The error string it emits, `Unexpected end of JSON input`, is the same one the old
  `playwright.config.ts` comment misattributed to "server actions arriving with truncated
  bodies" — the real body-truncation bug (#85810) is fixed in 16.2.11 and required a Node
  middleware this repo doesn't have. If that string reappears post-upgrade, it's the
  manifest, not the actions.

### 3. Playwright on Firefox can hold a navigation that never commits

Found 2026-09-14 by the Firefox worker matrix (docs/playwright-flakiness.html, follow-up of
that date). The shape: an action's call log ends in `waiting for "<url>" navigation to
finish...`, the element is on the page, and the action waits out its whole budget. Playwright's
`_performWaitForNavigationCheck` holds every locator action while the main frame has a
*pending document*, which Firefox's driver sets on a navigation-started event and clears only
on a commit or an abort — and Firefox delivered a start with neither.

The one trigger pinned down is closed on our side: a prerendered page answered from Firefox's
HTTP cache under `stale-while-revalidate` while the revalidation ran beside it as a second
document request (CACHING.md, 2026-09-14 addendum), which `Cache-Control: no-cache` on every
context now prevents. But `link-bubble.spec.ts:415` reached the identical state once after an
Enter with no request on the wire, so a second trigger exists. If it recurs:

- `PLAYWRIGHT_SKIP_NAVIGATION_CHECK=1` in the environment disables the pre-action check
  outright (playwright-core reads it in `page.ts`). It is a blunt switch — the check is what
  stops an action from running against a document about to be replaced — so prefer scoping it
  to the firefox lane (`scripts/e2e.ts`'s `engineEnv`) over `.env`.
- Worth an upstream report with a trace: the fixed one reproduced on demand (visit a
  prerendered page twice in one context, no `no-cache`, under load), which is the kind of
  repro Playwright's Firefox issues usually lack. playwright 1.62, firefox build 1538.

---

## (optional) A pending selection is anchored by offsets plus a text search

**Status:** open, and deliberately optional — nothing is broken, the anchor is just weaker than
the one the collaborative carets already enjoy. A cheap mitigation was tried on 2026-08-12 and
reverted as too brittle.

**Moved to [docs/COLLAB.md](docs/COLLAB.md)**, which is now where every anchoring strategy and
trade-off lives rather than being spread across here and PLAN.md. Read
[§4](docs/COLLAB.md#4-the-in-progress-selection--offsets-plus-a-re-resolve) for the present
failure envelope and the reverted fix, then [§5](docs/COLLAB.md#5-yjs-relative-positions) for
the structural fix and its one real prerequisite: `DocScrubBar` pushes historical bodies through
the same `setContent` path that discards the mapping, so decoupling the scrub preview onto its
own editor comes first.

[§6](docs/COLLAB.md#6-anchors-carried-in-the-awareness-channel) is the alternative worth
weighing against it — it fits this case better than durable anchoring does, and would make an
in-progress selection visible to other people on the page, which no option here does today.

---

## No setup script for a new worktree (slots are hand-configured)

**Status:** open, 2026-08-24. Two slots exist and both work; nothing automates a *third*, and
nothing at all covers a worktree created by `claude -w`.

Supersedes "The e2e port configuration ignores this checkout's own `.env`", which this day's
work closed: `npm run dev` is `scripts/dev-web.ts` and passes `-p` explicitly, `BASE_URL` and
`check-ports`'s `SLOT_PORTS` both derive from `scripts/dev-ports.ts`, and the two slots hold
separate databases and separate `.file-storage` directories — so Playwright adopting the other
checkout's server, and the PDF-download 503s that followed from a shared `file` table, are both
structurally impossible now rather than merely detected. The arrangement itself is a durable
fact about the box and so lives in docs/DEV_SLOTS.md, not here.

**What is still manual.** A slot is three values in `.env` plus a database, and I typed both
slots' worth. `.env` is gitignored, so a newly created worktree starts with *no* `.env` at all:
it cannot reach a database, and copying slot A's in gives it slot A's ports, which is the
collision the whole arrangement exists to prevent. `scripts/dev-ports.ts` made the values flow
from one place; it did not make them *allocate*.

**Why this becomes urgent rather than tidy.** `claude -w` / `--worktree` creates worktrees under
`.claude/worktrees/` — that directory already exists in this repo, empty — and the desktop app
gives every session its own worktree automatically. Those are precisely the trees the slot model
does not know about. The first time either is used against this repo, the new tree either fails
to start or quietly fights slot A for :3000.

**What a new worktree needs beyond what git gives it:**

1. **A derived `.env`, not a copied one** — `DEV_HOST=<n>.localhost`, `WEB_PORT=3000 + 5n`,
   `COLLAB_PORT=1234 + n`, `DATABASE_URL` naming `multiblog_<n>`, and its own `AUTH_SECRET`.
   `NEXT_PUBLIC_COLLAB_URL` and `FILE_STORAGE_DIR` must be left **unset**: each one defeats a
   slot when pinned, for reasons recorded in slot B's `.env` comments (the first pins the host
   as well as the port, the second is what made two checkouts share one storage directory).
2. **`npm ci` and `npx prisma generate`** — `node_modules` and `src/generated/prisma` are
   gitignored and do not carry over. This is the bulk of the wall-clock cost, and the reason
   slots here are worth keeping warm rather than creating per task.
3. **Its own database** — `CREATE DATABASE multiblog_<n> OWNER multiblog` (the `multiblog` role
   has CREATEDB, so no superuser and no elevated shell), then `npx prisma migrate deploy`, then
   optionally `npx tsx scripts/seed-sample-data.ts`. The seed needs *that slot's* collab server
   already running or its anchored annotations silently degrade to document-level (§12i).
4. Nothing for `public/pdfjs/` — `predev` already copies it on first run.

**Allocation has to be real, not a counter.** Pick the lowest `n` whose three web ports are free
*and* whose `multiblog_<n>` does not exist, then record it; a stored counter drifts the moment a
worktree is removed by hand. Hashing the branch name instead (as barnacle.ai's Supabase script
does) avoids a registry but makes the ports unpredictable, which is worse here specifically
because `.claude/launch.json` is static JSON the preview tool reads literally and cannot follow a
computed port.

**Teardown is half the job.** `git worktree remove` deletes the tree and leaves `multiblog_<n>`
and its `.file-storage/` behind. Without a matching `dropdb` step those accumulate silently, and
the accumulation is invisible until `\l` is long. A `--remove <n>` path belongs in the same
script as the setup path, for the same reason `scripts/test-*.ts` each own their own `delete`.

**Not urgent while there are two slots** — two is the number that fits in your head, and the
manual path is now short. It stops being short at three, and stops working at all the first time
a worktree is created by tooling rather than by hand.

## ESLint stays on 9 and TypeScript on 5 — both gated on `eslint-config-next`

`npm outdated` offers eslint 10 and typescript 7. Neither works yet, and neither is blocked
on us:

- **eslint 10** removed `context.getFilename()`, which `eslint-plugin-react` still calls, so
  `npx eslint .` dies with `contextOrFilename.getFilename is not a function` before linting
  anything ([eslint-plugin-react#4018](https://github.com/jsx-eslint/eslint-plugin-react/issues/4018),
  a dup of #3977). `eslint-plugin-import`, `-react` and `-jsx-a11y` all cap their `eslint`
  peer at `^9` and are pulled in by `eslint-config-next`, so this is not overridable.
- **typescript 7** is blocked separately by `typescript-eslint`'s `<6.1.0` peer.

Both unblock when Next ships a refreshed lint config — **recheck then, not before**.

Worth knowing when weighing it: taking eslint 10 *would* drop the `brace-expansion` audit
count from 9 to 6.

---

## Two deliberate gaps in the PDF Contents pane

**Status:** both shipped as decisions, 2026-09-10 (PLAN.md §19b). Neither is unfinished work;
both are here so they are not "fixed" by someone who assumes they were oversights.

1. **An outline entry pointing at a URL doesn't navigate.** A PDF outline entry may carry a
   `url` instead of a destination in the document. `PdfOutlinePanel` renders it as an ordinary
   row that jumps nowhere. Following it would mean opening an arbitrary URL taken out of a file
   somebody uploaded, from a page the reader trusts — a phishing surface, and one that wants
   its own decision about interstitials and `rel`/`target` handling rather than arriving as a
   side effect of a table of contents. The row is deliberately not *hidden*: an outline with
   holes in it would be worse than one with an inert entry.

2. **A PDF without an outline gets an empty state, not a derived one.** No heading detection
   over `file_page_text`, no font-size heuristics. That is a genuinely different feature —
   its failure mode is a *wrong* table of contents rather than none, which is harder to
   notice and harder to trust — and it would need its own storage decision, since deriving it
   per page load is not free.

---

## The PDF Contents pane forgets its expansion state, and has one fixed default

**Status:** noted 2026-09-11, when the depth rule replaced the PDF's own `/Count` as the
default (PLAN.md §19b); moved here from docs/PDF.md §12 on 2026-09-14. The pane works — this is
what it should grow, in this order.

1. **Let the reader choose the default.** Today `defaultExpanded` (`src/lib/pdf-outline.ts`)
   is a depth rule — top-level parents open, everything below closed — and the choices worth
   offering beside it are *fully expanded*, *fully collapsed*, and **the PDF's own `/Count`**
   (docs/PDF.md §10a; positive means the author shipped that subtree open). The `/Count` arm is
   why `count` is still parsed onto `OutlineNode` rather than dropped: it was the rule until
   2026-09-11, and PLAN.md §19b records why it is no longer the *default* — per-file intent is
   not a shape a reader can predict before the pane renders — which is an argument against
   defaulting to it, not against offering it. A depth *number* rather than a three-way choice
   is tempting and probably wrong: "two levels" means something different in a document whose
   outline is flat than in one nested five deep.

2. **Remember what the reader opened and closed**, instead of reseeding from the default on
   every mount. **IndexedDB** is the right store — it is already where a ydoc's local copy
   lives (docs/YDOC.md), it needs no schema and no round trip, and an expanded set is
   per-reader-per-device rather than anything to sync or to show anyone else.

The keying is the part to get right, and it is decidable rather than a judgement call: the
set holds ids like `"1.0.2"` from `flattenOutline`, which are **positions in the outline
tree, not identities** — the same id means something else in a different file, and in a
re-exported edition of the same document. So key the stored set on the file's `sha256`, which
docs/PDF.md §4 already relies on as a file's identity and which by construction cannot drift.
A revised edition is different bytes, hence a different key, hence a fresh default — the
honest answer rather than a limitation. Note also that `PdfOutlinePanel`'s `TreeState` is
keyed on the `nodes` array, so restoring is a matter of seeding that state from the store
rather than merging into it, and a stored set whose ids no longer exist costs nothing:
`isVisible` and `visibleOrder` only ever ask about ids they were handed.

---

## The PDF side panel's Collab tab is a stub

**Status:** shipped empty on purpose, 2026-08-25. `PdfCollabPanel` renders "Nothing here yet."

`/pdf/[slug]`'s side panel is four tabs — Contents, Annotations, Metadata, Collab (PLAN.md
§19's deviation list, plus §19b for the first). Collab exists so the strip is the shape it will
keep rather than growing a tab later and moving the others; it was not left half-built.

What is likely to go in it, and why this is a note rather than a decision: Phase 4's presence
pieces sit in the chrome *around* the viewer. The
**follow bar** (`PdfFollowBar` — the reader list plus "lead"/"follow") is squeezed into the
toolbar beside the page and zoom controls, which is a row of document controls and a poor home
for a list of people. The **left rail** (`PdfPresenceRail`) says where readers are as marks
down the edge, which is the right medium for position and no medium at all for names, colors or
"who is here". A pane can carry both in words.

Neither is a given. Moving the follow bar out of the toolbar changes a control readers can
currently reach without opening anything, so it is worth deciding whether the pane *replaces*
it or duplicates it — and that is the actual open question, not the markup.

---

## A required relation read without `rowsWithParents` can still arrive null

**Status:** low priority; not seen at any of these. docs/DATABASE.md, "A relation is loaded
in a statement of its own", has the mechanism, and what is guarded: six admin tables and the
two reads of a link through its part.

About eighty other reads load a relation typed as required and read it unguarded: the post
listings' bylines (`src/components/PostListing.tsx`, `a.user`), search's results, a post's
comments, the reads under `src/lib/mcp/`, and every `findFirst` or `findUnique` with such an
`include`. Each takes a hard delete of a user, a post, a doc, a file, a tag, a reference or a
thread while it loads, which nothing in the app does. The e2e suite's cleanup does, so the
ones it can reach are the listings that show every worker's rows, and of those the post
listings are what is left.

The symptom is one red in a full run, gone in the next, with `TypeError: Cannot read
properties of null` in the server's log beside a 500. The fix at a site is one call. To list
the sites, look for an `include` or `select` naming a relation whose field in `schema.prisma`
has no `?`.

## A dangling `updated_by_user_id` takes the whole doc cache down with it

**Status:** observed once in a full `npm run e2e` run on 2026-08-25 (166 tests, 1 occurrence).
Caught and logged, never thrown — the suite is green and stays green.

```
[doc-cache] failed to update prose_json for ydoc:cmt92grwu…: P2003
Foreign key constraint violated on the constraint: `doc_updated_by_user_id_fkey`
  at updateDocCache (server/doc-cache.ts:44)
  at ydocOnStoreDocument (server/ydoc-hooks.ts:148)
```

`ydocOnStoreDocument` is **debounced**, and it stamps `updated_by_user_id` from Hocuspocus's
`lastContext.userId` — whichever connection most recently drove the document. If that user row
is deleted between the last edit and the debounce firing, the stamp points at nothing and
Postgres refuses the write.

**The bug isn't the refusal, it's the blast radius.** `updateDocCache` writes `prose_json`,
`title`, `prose_json_update_id` and `updated_by_user_id` in **one** `updateMany`, so the FK
aborts all four. The doc keeps a stale content cache permanently and silently: `/docs` reports
the old Length (`Doc.proseJsonLength` is trigger-maintained off `prose_json`), and every surface
seeded from `proseJson` reads stale. The comment above that field reasons about attribution
alone — "shouldn't erase the last real editor" — and does not consider that the stamp can take
the content with it. The `try` around the write is doing its job (§11c: nothing throws into a
Hocuspocus hook); it just can't distinguish "couldn't record who" from "couldn't record what".

**How it happens today: only in tests.** No application path hard-deletes a `User`. The three
that do are `e2e/db-worker.ts:177`, `scripts/test-user.ts:135` and
`scripts/seed-sample-data.ts:481`, and the e2e case is the observed one — a throwaway author
edits a doc, the fixture deletes the user, the debounce lands after. The doc is being deleted
too, so nothing is lost there. That is why this is a robustness note and not a bug hunt.

**Probable fix, and it is a decision rather than a mechanical change.** Catch `P2003` and retry
once without `updatedByUserId`: the content cache is the thing that matters and the attribution
is best-effort, so losing only the stamp is the honest degradation. Costs nothing on the normal
path and one extra round trip in the rare one — unlike splitting it into two unconditional
writes, which would put a second round trip on every store debounce.

**What will not work, so nobody spends an afternoon on it:** `onDelete: SetNull` on the
relation (`schema.prisma:623`). That governs what happens when a *referenced* row is deleted,
not what happens when you write a reference to a row that is already gone — which is this case.

---

## Turbopack traces the whole project through `file-storage.ts`

**Status:** a build warning on every `next build`, since the file-upload work (`44b9d8a`,
`52d7a15`). Harmless here today; recorded so it isn't rediscovered as a mystery.

```
Turbopack build encountered 1 warnings:
./next.config.ts
Encountered unexpected file in NFT list
A file was traced that indicates that the whole project was traced unintentionally.
Import trace:
  App Route:
    ./next.config.ts
    ./src/lib/file-storage.ts
    ./src/app/api/files/upload/route.ts
```

`storageDir()` is `resolve(process.env.FILE_STORAGE_DIR || ".file-storage")`
(`src/lib/file-storage.ts:58`) — a bare `resolve()` with no base, so it resolves against
`process.cwd()`, and the default is a *relative* path. That is exactly the shape the warning
names: a filesystem operation the tracer cannot bound to a subfolder, so it concludes the
entire project might be read at runtime and traces all of it.

**Why it costs nothing right now:** `next.config.ts` sets no `output: "standalone"`, so the
`.nft.json` trace files Next writes are not consumed by anything. DEPLOY.md ships the repo and
runs `next start` against `.next/`. The warning matters the day this moves to a standalone or
containerised build, where an over-broad trace is the difference between copying the server
bundle and copying the working tree.

**Fix when it matters:** Turbopack's own suggestion —
`resolve(/*turbopackIgnore: true*/ process.env.FILE_STORAGE_DIR || DEFAULT_STORAGE_DIR)` — or
give the default an absolute base so the dynamic part is scoped. Worth confirming the warning
actually clears rather than moving to the next dynamic call in that module.

---

## The viewport thumb disappears at the very bottom of a PDF

**Found:** 2026-08-26, incidentally, while measuring `setVisibleRange` (PERFORMANCE.md's entry
for that date has the harness).

Scrolled to `scrollHeight`, `fractionAtViewportY` returned null for 5 of 5 calls, so
`visibleRange` goes null and `PdfRails` draws no thumb. The null is deliberate and documented
in that function: at the extreme edges the probed y can fall in a gap between pages, or on a
page pdfjs has not built, and it "treats as no thumb rather than guessing".

What that reasoning did not account for is that the bottom edge of a scrolled-to-the-end
container lands in the padding *below the last page* — so this is not an edge case that
occasionally bites. **It happens at the end of every document.** The reader arrives at the last
page and the position indicator vanishes, which reads as breakage rather than as a principled
refusal to guess.

Options, cheapest first: clamp the bottom probe to the last rendered page's bottom before
giving up; or have `onMoved` keep the previous range when one end returns null while the other
still resolves. The first is more honest about what is being shown; the second is one line.

Not urgent — the strip's annotation ticks still render, only the thumb goes.

---

## A cross-paragraph reading-view anchor loses its highlight on the first live sync

**Status:** open, diagnosed 2026-08-31 against a real dev-database row. Pre-existing and not
anchored-link-specific — anchored links are just the first feature that made it easy to see.

**Symptom.** Load a `/doc/[slug]` reading view whose anchor's quote spans a paragraph break.
The highlight paints, then vanishes about one to two seconds later and never comes back until
a reload, which repeats the cycle. Reported against a `?sel=` link; a **reading-view
annotation** with a cross-paragraph quote behaves identically, since both ride
`AnnotationHighlight` and the same three resolve tiers.

**What was measured** (one minted link, one `DOC_RANGE` part, offsets 1563→1905, against both
`prose_json` and the persisted ydoc row — which are textually identical, so the document has
not changed):

- `textBetween(1563, 1905, " ") === quotedText` → **true**. The stored offsets are correct.
- The range covers two textblocks (`paragraph@1562`, `paragraph@1734`).
- Offset span `to - from` = **342**, `quotedText.length` = **341**.
- `findQuoteOccurrences(node, quotedText)` over the whole document → **0 matches**.

That one-position gap is the whole thing. A paragraph break costs two positions but
`textBetween(…, " ")` renders it as one space, so **no `from + len` window can ever reproduce
the range** — and both fallbacks are exactly that window: `findQuoteOccurrences` (the global
scan) and `findQuoteOccurrencesNear` (the radius search) share the same line. For such an
anchor, tier 1 — the *exact stored offsets* — is the only thing that can ever resolve it.
COLLAB.md §3 documents the block-boundary limitation as "can't be re-found once its offsets
stop matching"; what was not anticipated is the trigger below, where offsets stop matching
with no edit at all.

**Mechanism.** On mount, `resolveAll` uses the stored offsets, tier 1 verifies, the highlight
paints. Then the read-only Hocuspocus tap finishes its handshake, `onSynced` calls
`applyUpdate`, and that runs `setContent` with the whole body — identical content, but a
wholesale document replace. That fires `reresolve`, which works from **mapped** positions
rather than the stored ones; a replace covering the entire document cannot carry interior
positions through, so tier 1's check fails and tiers 2 and 3 are structurally blind. The
anchor is marked detached, detachment is deliberately not retried per transaction, and nothing
pushes the anchor list again on this surface. (The measurements above are direct; that the
mapping is what degenerates is inference — but if it survived, tier 1 would verify and nothing
would break.)

**Why nothing caught it.** `e2e/anchored-links.spec.ts` asserts `toBeVisible()`, which polls
until true — it passes at the first paint and never looks again. The fixture quotes are
single-paragraph regardless, so even a later assertion would need a new fixture.

**Fix, in preference order.**

1. **Give a failed re-resolve one more try at the anchor's original stored offsets** before
   declaring it detached (`reresolve`, `annotation-highlight-extension.ts`).
   `resolveAnchorInDoc` verifies the text before accepting, so it can only re-attach where the
   quote genuinely is — exactly as trustworthy as the mount-time `resolveAll` that got it right
   to begin with. One `textBetween` on a path that has just done a full-document scan, and it
   fixes every "the document came back to a shape the offsets describe" case, this one
   included.
2. **Skip the no-op push.** `applyUpdate`'s first call after `onSynced` usually pushes a body
   identical to what the editor already shows; that replace is what destroys the anchors, and
   it is also a pointless full-document reflow on every page load. Removes the trigger, but not
   the fragility — a real remote edit still goes through `setContent`.
3. **Teach the window search about block breaks** — COLLAB.md §4 records that rewrite as tried
   and reverted for brittleness. Don't reopen it for this.

Whichever lands, the missing guard is an e2e assertion that a **cross-paragraph** anchor is
still painted *after* `live-doc-synced` appears, not merely at first paint.

---

## Auth.js re-issues the session cookie on every session GET, so a late GET can undo a session change

**Status:** narrowed, not closed. The sign-in form and `SessionRefresh` each check what they
changed and act once more if it did not hold (src/app/sign-in/NOTES.md, "Every session GET
re-issues the cookie", has the mechanism and both checks). And a cookie put back after a
deletion lasts five minutes at most, since its token is read against the account again when it
comes due ("The session is a JWT", same file). What is left:

- **A GET slower than the check.** The retry assumes the late GET has landed by the time the
  check is sent. One that answers later still puts the old cookie back.
- **Signing out has no check.** Not observed, but it follows from the mechanism: a session GET
  that answers after the sign-out POST would leave the reader signed in. On any page that GET
  is the provider's second read, so the exposure is a sign-out within a few hundred
  milliseconds of a page load.

**Closing it** means the read no longer writes. `@auth/core`'s JWT re-encode on GET is
unconditional (`lib/actions/session.js`; `updateAge` governs database sessions only), so that
is a wrapper round the route's `GET` export dropping the session cookie from
`/api/auth/session` responses. Nothing else on a read path writes it: the app calls `auth()`
only with no arguments, which sets no cookie. The costs, which are why it is not done:

- **The timed read of the account relies on the re-issue** (src/app/sign-in/NOTES.md). A render
  can't set a cookie, so the session GET is what writes a re-read token back, with its new
  `checkedAt`. A wrapper that dropped the cookie from every GET would leave a due token due,
  and every `auth()` after it reading the account. So it has to let through a response whose
  token was just re-read, and the read then still writes once in each interval: the race is
  narrowed to those reads, not closed.
- **Letting those through is also what keeps a session sliding**, in steps of the interval.
  Dropping every cookie would end a session `maxAge` after sign-in or the last `/dashboard`
  visit, even for a daily reader.
- **The wrapper matches the cookie by name**, `__Secure-` prefix and `.0`/`.1` chunks included,
  and an Auth.js upgrade can change those.

With that in, the two retries cover one read in each interval, and whether they stay is a
question for then.

`session-refresh.spec.ts`'s deleted-user test and `files.spec.ts`'s second sign-in still meet
the race by chance under load, and a red from either is this item's first bullet, not a test
fault. The two tests that arrange it are named in NOTES.md.

---

## An unpublished post can still answer 200 for up to a minute

**Status:** seen once, 2026-10-11: `publish.spec.ts:326` ("unpublishing takes the post back to a
404") got a 200 in a full chromium run on the prod target (371 passed, 1 failed, on the MCP
search PR's branch, which touches neither publishing nor the post page). A rerun of the spec three
times passed. Not investigated beyond that.

The test unpublishes through the edit page, waits for "Unpublished.", then visits the post's
public path. `unpublishPost` (`src/app/actions/posts.ts`) revalidates that path
(`revalidatePublicPaths`), and the post page is statically generated with `revalidate = 60`, so a
200 means a cached render from before the unpublish was served after it.

**The likely mechanism** is the one `freshGotoComment` (`e2e/fixtures.ts`) works around for
seeded comments: a render of the page already under way when the path is revalidated finishes
afterwards and puts the page from before the change back in the cache, for its whole revalidate
window. Under the suite, another worker's visit to the landing page, whose post links prefetch,
is a ready source of such a render. If that is it, this is not only a test flake. A post
unpublished while someone's render of it is in flight stays readable for up to 60 seconds.

To decide:

- **Confirm the mechanism first.** The failed run's trace would show which request rendered the
  page last. Keep `test-results/` from the next occurrence, since a rerun replaces it.
- **Whether the minute matters** for an unpublish.
- **The test's fix, which isn't a retry.** If the stale page stays for the whole window, a
  retry bounded under 60 seconds fails as well. `freshGoto`'s forced revalidation would pass
  even if `unpublishPost` revalidated nothing.

---

## `DocSettingsPanel`'s smooth scroll into view sometimes never lands on Firefox

**Status:** found 2026-09-14; about 1 firefox run in 16 under load, and 3 of 20 targeted
repeats, one of them with a 10 s poll already in place. Not fixed. `e2e/doc-settings-collapse.spec.ts`
polls for the scroll now and reports where the summary was, so a red there is this, not the wait.

The panel's `onToggle` calls `scrollIntoView({ block: "start", behavior: "smooth" })` so the
summary comes out from under the editor body that overflows the frame (the test file's header
has the layout, and EditorChrome.module.css says why the frame carries no `overflow: hidden`).
A smooth scroll is an animation the browser owns, and Firefox abandons one when another scroll
request lands mid-flight — ProseMirror's `scrollIntoView` on a transaction (the collab sync's
first update, the awareness cursor) or the panel's own `loadTags()` re-render are the
candidates, and under load they arrive later, inside the animation. Chromium has not shown it.

When it happens the reader cannot collapse the panel — the click lands in the editor — which
is the bug report the test was written from.

**Options:** `behavior: "auto"` (an instant scroll cannot be interrupted; loses the animation);
re-issue the scroll on `scrollend`, or after the tags load; or the structural fix the test's
header describes, letting the frame clip or the content shrink so the body never paints over
the summary and the scroll is cosmetic — which is the real fix, if EditorChrome.module.css's
reason against clipping can be met another way.

---

## Three zoom-gesture measurements the Windows pass left open (docs/PDF.md §10c)

**Status:** the Windows half of §10c was measured 2026-09-15 (trackpad, touchscreen and mouse,
two browsers, three `devicePixelRatio`s) and found one live bug — the fractional page, fixed in
`readWheel`. These three are what that pass did *not* reach. None is hypothetical: each has a
concrete prediction, and the first two are places the code is currently relying on an
assumption rather than a measurement.

**How to take any of them.** `scripts/remote-console.ts` on the app's own `/pdf/[slug]`, with a
recorder armed through `/eval` — the Windows rows in §10c were all taken that way, and the
script's header carries the hostname trap that silently costs the first attempt. The wheel
setting itself is `SPI_SETWHEELSCROLLLINES`, which needs no elevation and takes effect without
restarting the browser, unlike editing the registry value directly:

```powershell
Add-Type @"
using System; using System.Runtime.InteropServices;
public class Spi { [DllImport("user32.dll", SetLastError=true)]
  public static extern bool SystemParametersInfo(uint a, uint b, IntPtr c, uint d); }
"@
# 3 = the default, 1 = one line, 0xFFFFFFFF = "one screen at a time"; 0x03 = update + broadcast
[Spi]::SystemParametersInfo(0x0069, 3, [IntPtr]::Zero, 0x03)
```

**1. One line per notch at 125% page zoom — a predicted bug, two keystrokes from a default
install.** The CSS delta moves with page zoom and not with display scaling (measured 100.000 px
at dpr 2.5 and again at 1.5), and the lines setting is a plain multiplier of ~33.3 px per line.
So at 1 line and 125% zoom a notch should arrive at **26.7 px** — under `PIXELS_PER_TICK`, which
is 30 — and `createTickAccumulator` would bank 0.89 of a tick and zoom **nothing** on the first
notch, spending it on the second. Set the wheel to 1 line, press Ctrl+Plus twice, and ctrl-notch
once. If it reproduces, the fix is not to raise `PIXELS_PER_TICK` (that makes it worse) but to
let a pixel-mode delta that is a *known notch shape* count as one — or to accept it, since a
reader at that setting and that zoom gets a step on every second notch rather than none.

**2. Firefox on Windows — the engine that reports lines, on the OS where the lines setting
lives.** Gecko's line mode has been measured on macOS (a notch is **1** line, not the documented
3) and is assumed to be 3 on Windows and Linux. Unmeasured on Windows, and two things there are
now assumptions the code depends on: whether Gecko also switches to `deltaMode` 2 for "one
screen at a time", and whether it divides by the backing scale the way Blink does. `readWheel`'s
line branch keeps its fractional-accumulation path *specifically* on the claim that Gecko does
not divide (§10c's Retina table) — if Windows Gecko does, that branch has the same bug the page
branch just had. The e2e suite cannot answer it: Playwright's Firefox sends pixels
(§10c's table), so no run of `npm run e2e:firefox` exercises line mode at all.

**3. The iOS half of §10c.** Whether `touch-action: pan-x pan-y` alone suppresses Safari's own
pinch zoom, or whether the `gesture*` handlers are what do it. §10c carries the recipe — the
`window.__pinch` counters through `scripts/remote-console.ts`, with `visualViewport.scale`
staying 1 as the answer that matters. Unchanged by the Windows work and listed here only so all
three sit together; PLAN.md §19d has flagged it since the feature was built, and this file
already records two iOS touch claims that measured false.

**Not on this list, deliberately:** that `TRACKPAD_PINCH_GAIN` is gated on
`navigator.maxTouchPoints === 0` and so does not apply on a Windows touchscreen laptop, where
`(pointer: coarse)` is false and would be right. That is measured, recorded in §10c, and
**decided** in PLAN.md §19d — a feel knob is not re-aimed on a symmetry argument — rather than
open.

## `Math.sumPrecise`'s polyfill promises engine-identical answers it cannot give past an overflow

**Status:** found 2026-11-19 reviewing `pdf-math-sumprecise` (`c15f07a`). Not fixed, and no
reader can meet it; it is a comment's claim that is wider than the code.

The patch in `src/lib/pdfjs-webkit-polyfills.ts` is Neumaier's compensated sum, and its comment
says a caller "never sees a different answer depending on the engine". Measured in a realm with
the built-in deleted (the harness `src/lib/pdfjs-webkit-polyfills.test.ts` uses): `[1e308, 1e308]`
→ `NaN` where the proposal says `Infinity`, and `[1e308, 1e308, -1e308]` → `NaN` where it says
`1e308`. An intermediate that overflows poisons the compensation term with `Infinity - Infinity`.
pdfjs only ever sums array lengths and glyph widths, so nothing in this repo reaches it.

The fix is to narrow the comment to sums whose intermediates stay finite. `if (!isFinite(sum))
return sum;` after the loop would answer the first case and not the second, which needs a wider
accumulator (the proposal's reference uses Shewchuk's expansion) and is not worth carrying for
these inputs.

## The polyfill test lends `ReadableStream` to its realm without saying why

**Status:** found 2026-11-19, same review. One clause of comment.

`patchedSumPrecise` in `src/lib/pdfjs-webkit-polyfills.test.ts` does
`vm.createContext({ ReadableStream })`. A fresh vm realm has no `ReadableStream` global, and the
source string's first patch tests `typeof ReadableStream.prototype[Symbol.asyncIterator]`, which
would throw a `ReferenceError` on the missing global before the `Math.sumPrecise` patch is ever
reached — so the host's is handed in. Nothing beside the line says that, and a reader tidying
an apparently unused extra will remove it and get a failure naming the wrong patch.
