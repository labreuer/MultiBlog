# MultiBlog — notes for Claude

Multi-author blog with revisions, real-time collab, and quote-anchored comments.

This file is loaded into every session, so it holds **triggers, not mechanisms**: the rule you
need to know you're about to break, and where the reasoning lives. When a pointer below sounds
relevant to what you're touching, read the file — the summary here is deliberately not enough
to re-derive the decision from.

## Where things are written down

| | |
|---|---|
| [PLAN.md](PLAN.md) | Architecture and build order — the **fallback**, not the default home. Record a decision here only when no doc below owns its topic; where one does, that doc holds the reasoning and PLAN.md merely links to it. What is actually built is noted per section ("Built &lt;date&gt;", "as built", "Known gaps") — **not** in §10, which stopped at 2026-07-25. |
| [TODO.md](TODO.md) | Open items carrying enough context to act on directly. |
| [docs/COLLAB.md](docs/COLLAB.md) | How a remark stays attached to a passage while the passage moves — every strategy used, the ones rejected, and how to pick. |
| [docs/COMMENTS.md](docs/COMMENTS.md) | Comments as built: identity and moderation, the validated body and its two front doors, drafts, editing with history and the grace window, and quotation as an anchor row; and a plan to keep signed-out and signed-in identities apart, logging where they meet. |
| [docs/ANNOTATIONS.md](docs/ANNOTATIONS.md) | Annotations as built: a body that is its own ydoc, three anchor mechanisms picked by surface, the version stamp, DRAFT → LIVE → RAISED, editing a posted body, composing from the editor, the PDF panel. |
| [docs/MARGIN_NOTES.md](docs/MARGIN_NOTES.md) | The margin rails as built: only the anchored cards move, CSS owns the grid and JS the alignment, the 1180px threshold and the 340–680px range, the editor's queue mode, the PDF rail. |
| [docs/TAGS.md](docs/TAGS.md) | Tags as built: term vs. assignment vs. anchor, one write layer for both front doors, "you may tag what you may read", chips that read no session and where they mount, `/tag/[slug]`'s per-type sections, `/tags`, and the Tags column in `/docs` and `/files` with what the ADMIN override withholds. |
| [docs/CITATIONS.md](docs/CITATIONS.md) | Citations and the reference library, **partly built** (its "Built so far" says which parts): the library's records, keys, import and pages; the citation chip, its forms and its Markdown; a doc's bibliography; search by cited work; a passage in a citation (a link around it, `quote:prev`/`quote:next`, the route that sends a reader to it, its checks); CSL styles; and import and export: reading libraries from other tools and downloading works. |
| [docs/ENTITY_CHIPS.md](docs/ENTITY_CHIPS.md) | Entity chips, **partly built** (its "Built so far" says which parts): one inline leaf node, `entityChip`, holding only which person or work it stands for, its label computed wherever it is shown — the rules, the kind contract, the build order (the schema-version gate in docs/YDOC.md first), styling, MCP, quoting and search. A file per chip kind: [docs/MENTIONS.md](docs/MENTIONS.md), and [docs/CITATIONS.md](docs/CITATIONS.md) with the reference library. |
| [docs/research/multi-anchoring.md](docs/research/multi-anchoring.md) | Literature survey behind §20's multi-part anchors: flat part-sets vs. per-part roles, and the recommendations not yet folded into PLAN.md. Read before giving any consumer's parts roles or per-part text. |
| [docs/HIGHLIGHTS.md](docs/HIGHLIGHTS.md) | Highlights: passages of a doc, or of a note on one, that a person marks for themselves alone (theirs also when their bot made them), anchored by offsets and a stamp in an anchor row and never in the ydoc; Remove deletes; the reading view's wash, popover and byline menu, and what differs in a note; `highlight`/`unhighlight` and `include:["highlights"]` over MCP. |
| [docs/TABLES.md](docs/TABLES.md) | Tables as built: the native nodes and where they are not, pasted column widths, CSV into an existing doc and out again (the grid, the format table, the cap, the policy calls), auto-size, and the three specs. |
| [docs/research/tables.md](docs/research/tables.md) | Why doc tables are TipTap's native nodes and not an external block (anything else holds no text in the ydoc, so nothing in it can be quoted or annotated), the CSV design and where the build departed from it, and what xlsx and docx would add. |
| [docs/ANCHORED_LINKS.md](docs/ANCHORED_LINKS.md) | Anchored links as built: one `/link/<id>` URL for passages across docs and PDFs — schema, the landing route that redirects or excerpts per viewer, the per-target visibility rule, the tray (a draft, or a minted link reopened for editing — one open link per creator), and every deviation from the plan. |
| [docs/PDF_FRAGMENT_LINKS.md](docs/PDF_FRAGMENT_LINKS.md) | PDF fragment links as built: a link to a PDF passage that is only a URL (`/pdf/<slug>#sheet=<n>&text=<words>`, or `#p=<label>` by printed page, with `&v=<n>` for the file's version; no row) — the grammar, which sheet a printed page names (the file's own labels, never a filled-in number), the letters-and-digits skeleton match, quads measured from text items, cross-page passages, a miss looked for beyond its page, the check and the page links it reads, its integrity script and one-quote CLI, which page form a writer, search and a citation take, writing them from a corrected extraction, and the words a quotation leaves out (`...`, with brackets and page breaks settled by `passagePieces`); §13 plans how the viewer shows those gaps. |
| [docs/PDF_QUADS.md](docs/PDF_QUADS.md) | Quads from text items without a selection: where an edge inside an item falls, the browser's canvas measurer, the Liberation width tables a server measures with and their generator, `extractPageItems`, and how close each lands to a real selection. |
| [docs/DOCS.md](docs/DOCS.md) | Docs as built: the entity beside its ydoc, the `title`/`prose_json` caches and the live title, roles and visibility, routes, the reading view and its freeze, the editor, what is deferred. |
| [docs/FORKS.md](docs/FORKS.md) | Forks and diffs as built: who may see a doc's history (an interim rule, one predicate, and its exception for a fork point); the diff route over two docs or one doc at two versions, its gate, the worker that compares them, the engine's size guards, the scrub bar's pin, and the diff page's sliders, with the pair route and the index route they read and the version they build in the browser; a fork as a new doc seeded from another at one version, who may fork, what it takes and what stays, the Actions menu and the Fork dialog, and a doc's family lines. Not chosen: how a diff shows a fork against its parent. Also the build order. |
| [docs/WIKI.md](docs/WIKI.md) | Wiki pages: docs with an owner, a name that is their title and an address under `/wiki`; the name rules and case folding, `PUBLIC` and its read rule, a person's page and the commons, the routes and their redirects, and the build order, with what each PR built. |
| [docs/YDOC.md](docs/YDOC.md) | The document stack: one Hocuspocus process, the `ydoc*` tables, the `/admin` endpoints and the token they take, restarts, IndexedDB, and the schema-version gate that refuses a tab whose bundle predates a schema change. |
| [docs/TIPTAP.md](docs/TIPTAP.md) | TipTap v3 / y-prosemirror / ProseMirror traps. |
| [docs/PDF.md](docs/PDF.md) | The PDF viewer, anchors, file storage, and pdfjs's many non-obvious failures; §13 is versions of a file: a file takes a new version (upload, promotion, abandoning), every address and anchor goes by version, a link names its version with `v=` and is carried through the page maps between versions, a bulk carry moves forward the notes that place themselves and a note's author moves one at a time, with the SQL that undoes a carry; §14 is a file's manage page: `/files/<id>/manage`, where its managers change its title, slug, visibility and owners, delete or restore it, and upload, promote, abandon and carry its versions (a candidate's page map under its card, the map build and the carry preview as Route Handlers), and what the viewer keeps: the reading half of the Metadata pane, and a waiting version pinned there, a dot on its tab and a line under the selection popover. |
| [docs/mobile/coordinates.html](docs/mobile/coordinates.html) | Fixed popovers vs. the iOS keyboard: the two coordinate spaces, and what changed on desktop. |
| [docs/BLOG.md](docs/BLOG.md) | The public blog as built: the landing page (the banner, the preamble from the commons' `Front Page`, the latest posts, the contributor list and the dashboard panel a contributor edits it from), a post's page at its `/yyyy/mm/dd/slug` URL, why its date is UTC, and how a slug changes and redirects, the date archives, the author pages, the RSS feed, the links between a post's three pages, which posts are public (published and due, with no status column and no sweep) and the one order every listing uses, `/page/N` continuing `/` (a path, not `?page=`, so `/` keeps its cache), a post's older and newer neighbours, which public pages are cached at all, and what each change revalidates. |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | /dashboard: the section cards, Recent docs, the Settings tiers, the Connections card, and where an author color is cached. |
| [docs/PERMISSIONS.md](docs/PERMISSIONS.md) | Who may do what, as tables over roles × visibility × byline. Tags have their own section: minting vs. applying vs. curating. So do API tokens: who connects, as whom, the rules for bots, and the tools each token lists. |
| [docs/EMAIL.md](docs/EMAIL.md) | Resend, the `sendMail()` seam, invites, what's deferred; §10, one-off join codes: printed QR cards that make an account once its email is confirmed, trusted commenters, `/welcome`, emails compared without case, and the `/join-codes` table that mints, prints and revokes them. |
| [docs/DOC_IMPORT.md](docs/DOC_IMPORT.md) | Markdown → TipTap: creating a doc (file import, paste box); §11, the comment box's parse with its conform shims; and §12, which line opens an ordered list in every Markdown parse and plain-text paste (an initial is not a marker), and what the export writes for a lettered one. |
| [docs/CLAUDE_IMPORT.md](docs/CLAUDE_IMPORT.md) | A claude.ai data export → one doc per session, Markdown files → one doc each (`--markdown`), and updating imported docs in place without breaking the anchors other docs hold into them. |
| [docs/FULLTEXT.md](docs/FULLTEXT.md) | Full-text search as built: a trigger-maintained vector per row over docs, posts, annotations, comments and PDF pages, per-kind queries that rank only inside the viewer's readable ids, accent folding and a typo correction that leaks nothing, filters by kind, author and date, the page and the quote picker; the decisions, and the other options in an appendix. |
| [docs/MCP.md](docs/MCP.md) | The token-authenticated MCP server for machine clients (Claude first), with OAuth for claude.ai, ChatGPT, Google Antigravity and Claude Code's sign-in (§21: bots, the pinned client identities, the consent page, refresh tokens) — one endpoint at `/api/mcp`, plus plain HTTP routes for a PDF's bytes, a Markdown draft and a bulk export, over one operation layer the server actions share, so nothing is written twice; reading any MultiBlog URL whole or in pieces, in answers sized for a model's context; targeted doc edits through the collab server; anchoring by quote; PDF page labels and server-side quads; Usage, which says how each client connects and what a session spends; the gaps in the UI's actions it avoids; §20, where the build departs from the plan. |
| [docs/ENV.md](docs/ENV.md) | Every environment variable, and the restart-vs-rebuild rule. |
| [docs/DEV_SLOTS.md](docs/DEV_SLOTS.md) | Two working trees side by side: ports, hosts, databases. |
| [docs/DATABASE.md](docs/DATABASE.md) | The Postgres cluster, what 18 doesn't change, migration recipes. |
| [docs/TEST_DATA.md](docs/TEST_DATA.md) | Throwaway scripts, durable sample data, one-shot imports. |
| [docs/BROWSER_PANE.md](docs/BROWSER_PANE.md) | Driving the preview browser (and why to prefer a spec). |
| [STYLE.md](STYLE.md) | Colors, typography, CSS Modules vs. inline, layout, scrollbars. |
| [PERFORMANCE.md](PERFORMANCE.md) | Findings, the perf-logging tool, and how to measure. |
| [CACHING.md](CACHING.md) | Caching behavior and trade-offs (ISR, …). |
| [DEPLOY.md](DEPLOY.md) | Self-managed Linode/Ubuntu deployment. |
| [docs/FAVICON.md](docs/FAVICON.md) | Site icons and manifest. |
| [e2e/README.md](e2e/README.md) · [e2e/MACOS.md](e2e/MACOS.md) · [scripts/integrity/README.md](scripts/integrity/README.md) · [src/app/sign-in/NOTES.md](src/app/sign-in/NOTES.md) | Suite fixtures · the macOS ceiling and driving the real Safari · integrity checks · auth strategy, and the session reading its account again every five minutes. |

## Architecture invariants

Each of these has been decided once and is easy to undo by accident. Read the linked section
before changing the behavior it describes.

- **Admin tables are one kit.** `/posts`, `/docs`, `/files`, `/users`, `/comments`,
  `/annotations`, `/tags`, `/links`, `/references`, `/email-collisions` and `/join-codes` all
  render through `src/components/table/` plus a per-table `*-query.ts` over
  `src/lib/table-query.ts`. Filters, sort, pagination and the show-deleted toggle live in the
  querystring and are applied in Postgres, never client-side; a new admin table means a
  `*-query.ts` and the kit's hooks, not a fresh `<table>`. Every column sorts — the ones
  Prisma's `orderBy` can't reach go through a **database view keyed 1:1 on the primary key**
  (`post_activity`, `post_metrics`, `doc_metrics`, `reference_listing`, `email_collision_listing`,
  `join_code_listing`), which Prisma then treats as an ordinary
  to-one relation. Reach for that before denormalizing or re-sorting in JS. The exception is a
  value expensive to *compute* rather than awkward to reach: a view has no `WHERE` to push
  down when sorted through, so it evaluates for every row on every page load — hence `/docs`'
  Length being a stored, trigger-maintained column (`Doc.proseJsonLength`). PLAN.md §16, §16e,
  §16l.
- **Margin notes: only the cards move.** Above 1180px, comments/annotations still pointing at
  live text are `createPortal`ed into a right-hand rail
  (`src/components/margin-notes/`, packing rule in `src/lib/margin-notes-layout.ts`).
  `CommentSection`/`AnnotationSection` stay put below the article and keep the `<h2>`, the
  form, the sort dropdown and every anchorless entry, so one component still owns sort order,
  the `hashchange` effect and the tree. **CSS owns the two-column grid, JS owns only the
  vertical alignment** — don't move the column layout into JS to "simplify", that split is
  what keeps the rail server-rendered in the right place. The `.anchored` class is toggled
  from JS, never from a `@media` block. 1180 is a *composed* width (800 + 2.5rem + 340) and
  moves when the layout does, so it is never a round number to round off. The rail's
  *width* is a range, 340px to 680px, written as a `clamp()` and **never a `minmax()`** —
  STYLE.md's centred-column widths say why, and why growing it needs no JS. The doc
  *editor*'s rail matches a second clause besides that threshold (phone landscape), where
  its cards are a queue rather than aligned and so keep the 340px floor. docs/MARGIN_NOTES.md.
- **An annotation's mechanism follows the surface, never the permission.** The doc *editor*
  writes an `annotation` mark into the doc's ydoc and leaves `anchorFrom`/`anchorTo`/
  `quotedText` null; either *reading* view writes those three columns and never touches the
  document. A row has one or the other, never both — a null `anchorFrom` *is* "look for a mark
  instead". Don't "unify" them by giving the reading views the mark back: that write is the
  thing being removed, not an implementation detail. `resolveAnnotationRanges`
  (`src/lib/annotation-marks.ts`) is the one function that answers for both, and every rail and
  jump target goes through it rather than knowing there are two. docs/ANNOTATIONS.md
  "Anchoring", docs/COLLAB.md.
- **One anchor row shape, per-consumer tables.** `tag_anchor`, `anchored_link_anchor`,
  `comment_quote_anchor` and `highlight_anchor` (docs/ANCHORED_LINKS.md, docs/COMMENTS.md
  "The anchor row", docs/HIGHLIGHTS.md "Schema" — and, from §20's PR 2,
  `annotation_anchor`) share a column shape by
  *compiler*, not by convention:
  `src/lib/anchors/` holds the target arc as a discriminated union, `parseSelector`, and the
  capture/resolve pair, and every consumer goes through it. The object side is five nullable
  FKs with exactly one non-null, enforced by a hand-written CHECK — so **a new targetable kind
  is a migration** (one column, one index, one CHECK edit, per anchor table; `comment` was
  the first paid instance, migration `comment_quote_anchors`), which is the
  cost §20a took on deliberately over an `anchor` table with an owner arc or one W3C-style
  supertable. What is unified is the *envelope*, never the selector: each mechanism keeps its
  own physics, and COLLAB.md's "there is no universal anchor" is unchanged. `src/lib/anchors/`
  is split browser-safe (`index.ts`) vs. server (`capture.ts`) the way `avatar-url.ts` and
  `avatar.ts` are — don't barrel them together. A row holding a PDF target also names the
  version it was measured on (`file_version_id`, set exactly then, by a CHECK and a key on the
  pair), and a new version of the file rewrites no row: a capture checks its version inside
  the transaction that inserts it, and a candidate takes none. PLAN.md §20a, §20b,
  docs/PDF.md §13.
- **Search ranks only inside ids a read rule chose.** Each read rule has one exported `where`
  helper beside its per-row check (`readableDocsWhere`, `readablePostWhere`,
  `readableFilesWhere`, `readableAnnotationsWhere`, `publicCommentsWhere`), and every listing
  of readable rows goes through it. `src/lib/search/` asks Prisma for the viewer's ids per
  kind through those, and only then runs the SQL that matches text — so the index holds no
  visibility, byline or status, and there is nothing to keep in step. Never one query across
  kinds, and never a filter on `editedAt` for a comment or annotation: its "updated" date is
  the edit its card tells readers about, or a date range finds a silent edit.
  docs/FULLTEXT.md §2 and §6, docs/PERMISSIONS.md "Search".
- **A tag chip is exactly as private as the thing it is on, structurally.** `TagChips`
  renders only from inside a page that has already run its own gate and takes a resolved
  `AnchorTarget` rather than a slug, so it can't be mounted on an ungated surface; it
  deliberately adds no second check. It also reads **no session** — the post page
  (`/yyyy/mm/dd/slug`, docs/BLOG.md §2) is statically generated, and a dynamic API there either quietly costs every post page its cache or 500s a request — so everything viewer-shaped
  lives in a client island that asks the server on open. `/tag/[slug]` is three per-type
  queries wearing three existing predicates, never one UNION. **The exception is a surface
  showing one object's tags on *another* object's page** — `/post/[id]/edit`'s source-doc
  tag offer is the only one, and it breaks the premise rather than the rule: the
  page's own gate is about the post, and a post author need not be an author of the doc it
  was made from. That one runs `canUserReadDoc` as a second, narrower check, and the check
  is load-bearing rather than belt-and-braces. `/docs`' and `/files`' Tags columns draw chips
  per row from `doc_tag_summary`/`file_tag_summary` instead, and send none for a row only the
  ADMIN "Show all" override lists, nor sort by tags under it. docs/TAGS.md,
  docs/PERMISSIONS.md.
- **A post's byline is not its doc's, and being on the first grants nothing over the
  second.** The two are seeded alike at creation and edited independently from then on
  (§15d), because credit for a published piece is not authority over its text. So
  `/post/[id]/edit` asks two separate doc questions — `canUserReadDoc` for what may be
  *shown* about the doc, `canUserEditDoc` for what may be *done* with it — and a viewer who
  fails the second gets the post's stored `proseJson` instead of the scrub bar's replay, no
  bar at all, and a note saying so. Don't collapse the pair, and don't collapse
  `selectedEditable` (a per-*selection* predicate: "Change doc…" only ever offers docs this
  viewer can publish from, so switching to one restores everything). PLAN.md §15i,
  docs/PERMISSIONS.md's "A post's byline is not its doc's".
- **Every version of every comment and annotation body is stored; the three-minute window is a
  *display* rule.** `src/lib/edit-grace.ts` is the only place that rule exists, for both kinds.
  Don't reimplement the comparison at a call site, and don't ship version timestamps to the
  browser to apply it there — the existence of a silent edit is the thing being withheld, so
  both loaders resolve it server-side. A comment's versions are `comment_revision` rows; an
  annotation's are `ydoc_snapshot` rows on its own ydoc, decoded on demand — there is no text
  copy and no revision table, and only the settle paths may write one there (the debug button
  refuses the namespace). docs/COMMENTS.md and docs/ANNOTATIONS.md, "Editing after posting".
- **A comment body is ProseMirror JSON that `parseCommentBody` has accepted, and nothing
  else.** The schema *is* the validation; there is no HTML between commenter and reader and
  no sanitizer to keep in step. Two things are easy to undo by accident: the Markdown box's
  parse list is a superset of the schema, so never store a parse result without
  `parseCommentBody` after it; and the parse runs on the **server**, where raw HTML becomes
  literal text — so no client-side preview or conversion, ever. docs/COMMENTS.md "The body",
  docs/DOC_IMPORT.md §11.
- **A comment's quotation is found by text and stored from the target, never from the
  query.** `captureCommentQuotes` verifies every match against the immutable target and
  rewrites the body's span to that derivation before anything is stored. That verify-then-derive
  step is the only reason docs/COLLAB.md §4's rejected flatten-and-map technique is used here
  (COLLAB.md §9): don't lift the search into a live surface, and don't store a client's
  `pendingQuotes` hint as an answer. docs/COMMENTS.md "The matcher".
- **`Comment.body` is a cache of the newest `comment_revision`, and is never written alone.**
  One transaction writes both; there is no legitimate staleness window, so any divergence is a
  fault, and `scripts/integrity/check-comment-revisions.ts` is the standing guard.
  docs/COMMENTS.md "Editing after posting".
- **`Annotation.proseJson` is the last *settled* body, not the live text** — the
  store-debounce cache skips its write while `Annotation.editingSince` is set, and a settle
  (post, Done) writes it from the snapshot it records, in the same transaction, so the cache
  and the newest version agree by construction. So the rule below about `Doc.proseJson` does
  *not* transfer to this column: positioning off it is fine, because it cannot be mid-sentence.
  The flush endpoint deliberately ignores the guard; a settle asks it for the mark only
  (`writeCache: false`) and validates before anything is written.
  docs/ANNOTATIONS.md "Editing after posting".
- **Never position a doc annotation off `Doc.proseJson`.** It's a store-debounce snapshot,
  stale by seconds while anyone is typing. Fine as the *seed* for which cards start in the
  rail, and nothing more.
- **A reply's anchor points into its parent annotation's body, not the doc** — same three
  columns, different target ydoc, different update log (`ydoc:annotation:<parentId>`).
  `postAnnotation` picks the target from `parentAnnotationId` rather than taking it as an
  argument. docs/ANNOTATIONS.md "Replies anchor into their parent".
- **`Annotation.ydocUpdateId` is the version the annotator was looking at**, not the log's tail
  at post time, and `quotedText` is derived server-side against exactly that state — so
  replaying reproduces the quote by construction. `scripts/integrity/check-annotation-anchors.ts`
  verifies the arrangement still holds. docs/ANNOTATIONS.md "The version stamp".
- **One websocket per page; every document on it is authorized on its own.** A surface's
  document (the live tap, the editor, a PDF's presence channel) and every annotation body
  opened beside it are separate Hocuspocus documents attached to the one socket
  `DocPresenceProvider` owns, through `attachProvider` (`src/lib/collab-socket.ts`) — never
  `new HocuspocusProvider({ url })`, which opens a socket of its own, and never a bare
  `websocketProvider` without the `attach()` the helper makes, which sends nothing and reports
  nothing. Two consequences that fail no check: a server-side cache keyed on Hocuspocus's
  `socketId` alone is wrong, because that id is per socket and the documents on it have
  different clientIDs (the attribution cache keys on the pair; `e2e/shared-socket.spec.ts`);
  and two providers for one document name on one socket throw, where separate sockets used to
  make the duplicate harmless. docs/YDOC.md "One socket per page".
- **A PDF anchor cannot drift, because it is on one version of its file**, and a version's
  bytes never change (its `sha256` is its identity) — no tracking plugin, no re-resolution, no
  text-version stamp to chase. Don't reach for the doc side's drift machinery. A file *can*
  be given other bytes, as its next version: an anchor stays on the version it names, where
  it is drawn and resolved, and nothing puts it on another but a deliberate move. The one
  thing that *can* invalidate a stored anchor is our own normaliser, so bump
  `NORMALISER_VERSION` (`src/lib/pdf-text.ts`) on **any** behavioural change. docs/PDF.md §4,
  §13.
- **Before changing code that takes a file's id, reads `file`, `file_version` or
  `file_page_text`, links to `/pdf/…`, writes an anchor with a PDF target or writes browser
  history on a PDF's page (`pushState`, `replaceState`), read docs/PDF.md §0, "Mistakes that
  fail no check".** Search, MCP, links and tags are such code, not only the viewer. A file's
  id passed for a version's compiles, and works on every file uploaded before versions
  existed.
- **Bumping `pdfjs-dist` is never routine**, and neither is deleting the test that looks
  trivial. Pinning protects the *API* pdfjs offers, not the JavaScript runtime it assumes
  underneath, and WebKit ships those built-ins late or not at all — so a bump needs
  `npx tsx scripts/probe-engine.ts` and a real Safari, not just the chromium suite. **And
  removing a polyfill needs a measurement from the *oldest* engine the baseline claims, not
  the newest** — `npx tsx scripts/remote-console.ts` against a real phone. One was deleted on
  a Safari 26.6.1 reading and broke the viewer outright on an in-baseline iOS 18.6.2. And
  `e2e/pdf-assets.spec.ts` is the only guard that pdfjs's four runtime asset directories are
  served: `scripts/make-test-pdf.ts` generates text-only PDFs, which exercise no image
  decoder, so no fixture-based test can cover it. After a bump, run
  `scripts/upgrade-pdf-text-version.ts` and then `scripts/integrity/check-pdf-fragment-links.ts`:
  a fragment link finds its passage in freshly extracted text on every open, so an extraction
  change breaks it with nothing else noticing. docs/PDF.md §10.
- **`router.refresh()` is not a delivery mechanism behind an `ssr: false` boundary.** It is a
  React transition, and during a transition React holds the old UI rather than dropping to a
  fallback — so a render that never commits is completely silent: no error, no spinner, no
  console line, nothing to find. `/pdf/[slug]`'s viewer sits behind `next/dynamic({ ssr: false
  })` and lost roughly half of all posted annotations to this, for as long as it existed, until
  the surface started fetching its own list (`loadPdfAnnotationEntries`, overlaid on the
  server's `entries` prop and keyed on that prop's identity so it stands down the moment a real
  refresh lands). Don't collapse that back into a bare `router.refresh()`, and don't wire the
  reload context into `/doc/[slug]` for symmetry — that surface renders annotations straight out
  of the server tree with no such boundary, which is exactly why the context's default is a
  no-op. The precondition to recognise is a shape rather than a file: **a client island behind
  `ssr: false` whose content arrives only through a refresh.**
  docs/playwright-flakiness.html class 6.
- **A contributor's avatar is bytes in `user_avatar`, not a URL** — a separate table on purpose
  (`/users` queries with `include:` and no `select:`, so an avatar column on `user` would drag
  up to 100 blobs into that payload). `User.image` stays a URL string for the Auth.js adapter;
  `resolveAvatarSrc` prefers the upload. `src/lib/avatar.ts` is server-only; `avatar-url.ts` is
  the browser-safe half. There is deliberately **no "avatar from URL" path** — a server-side
  fetch of a user-supplied URL is SSRF. PLAN.md §17n, §17o.
- **A change to a ydoc-bound schema is a `SCHEMA_VERSION` bump, and a live editor's extension
  list is one call into `src/lib/live-editor-extensions.ts`.** A tab on an older bundle deletes
  from the shared document whatever its schema can't build, so the collab server refuses any
  other version (`server/schema-gate.ts`). `schema-version.test.ts` catches a missed bump only
  in that call, never in an extension added beside it in an editor component. A bump refuses
  every open tab until it reloads, so it is never incidental; a socket you open yourself (a
  spec, a script) needs `withSchemaVersion`; a rollback past a bump is not covered. docs/YDOC.md
  "A tab whose schema is out of date is refused".
- **An entity chip's label is computed, never stored, and a post never holds a chip.** Its
  `leafText` is U+FFFC, which is what a stored quote holds where a chip is: never put the label
  in a flattener, or a rename detaches the quote. Two paths fail no check when skipped: a static
  render of a doc, note or comment body goes through `renderWithChips`, and a doc's JSON on its
  way to a post-side surface through `docJsonForPostSide`, whose renderer throws on a chip.
  `Doc.proseJson` is the ydoc plus each chip's label: write it through `docCacheFromYdoc`, and
  compare it with a ydoc through `withoutChipLabels`. An anchor whose passage holds a chip keeps
  a record of which (`src/lib/anchors/chips.ts`): hand it to `resolveAnchorInDoc`, or mentions
  of two people resolve alike, and show a stored quote through `quoteWithChipLabels` or
  `shownQuote`, never raw. A record's fields are never rewritten; only its label is. Label a
  doc's body under its style (`chipInputsForBody(body, styles)`), or default-style labels
  overwrite the doc's own. docs/ENTITY_CHIPS.md.
- **Tables are in `contentExtensions` and deliberately not in `annotationContentExtensions`.**
  The annotation list used to be an alias of `authorHighlightExtensions` and is now its own
  `[StarterKit, AuthorHighlight]`, mirrored by `annotationEditorExtensions`; don't re-derive one from
  the other. And `Table`'s two configure options both look like stray configuration and are
  not: `renderWrapper: true` is what makes the static renderer emit the same `.tableWrapper`
  the editor's node view draws (the post page's only horizontal scroll box), and `View:
  TableViewWithClearedWidths` is a fix for the stock node view leaving a stale width on a
  column that has just lost one. Losing the first fails no check. docs/TABLES.md,
  docs/TIPTAP.md "Tables are four nodes beside StarterKit".
- **The `TableGrid` keeps `colspan`/`rowspan`/`href` even though CSV never fills them, and
  the CSV *writer* flattens a span — `tableJsonToGrid` must not.** Removing the fields or
  moving the flatten into the reader fails no check and makes a later xlsx codec inherit
  CSV's losses. Same reason the cell cap sits on the grid after decode rather than in any
  parser. docs/TABLES.md, "CSV in and out of an existing doc".
- **A write the UI and the MCP server share is a function in `src/lib/` taking an `Actor`; the
  server action is a wrapper.** `doc-manage.ts`, `file-manage.ts`, `file-ingest.ts`,
  `annotation-post.ts`, `annotation-manage.ts`, `anchored-link-write.ts`, `tag-write.ts` and
  `doc-create.ts` hold the gate and the rule. The action adds the session and, where it knows
  the path, the revalidation: `tag-write.ts` revalidates for itself, since a tagged object's
  path is worked out there. The MCP tool adds its token. A rule added to the action alone binds
  one front door and not the other, which is exactly the duplication the layer exists to
  prevent. And an MCP edit to a doc's text goes through the collab server (`/admin/doc-edit`),
  never into the `ydoc` row: a write beside a live session is overwritten at its next store.
  docs/MCP.md §1, §2, §6.
- **A `PRIVATE` doc is its listed `DocAuthor`s' alone** — no ADMIN/EDITOR bypass. docs/DOCS.md "Roles and
  visibility", docs/PERMISSIONS.md.
- **Before changing code that tests or offers a doc's visibility, decides who may edit a doc,
  changes a doc's settings, writes a doc's `title` or `wiki_*` columns, answers a doc lookup
  for a viewer who can't read it, or links to a doc with a `#fragment`, read docs/WIKI.md,
  "Mistakes that fail no check".**
- **Before changing code that shows a doc as it was at an earlier version (it calls
  `loadDocStateAt`, `isDocVersion` or `docBodyOf`, serves a doc's `ydoc_update` rows, or takes
  an update id from a request), or that seeds a doc from another doc's text, read
  docs/FORKS.md, "Mistakes that fail no check".**
- **The landing page's preamble is the body of the commons' wiki page `Front Page`, while it is
  `PUBLIC`** — matched by its key, never a variant or a person's page; a doc titled
  `FRONT PAGE` is just a doc. A write that can put a commons page there or take it off
  revalidates `/` (`src/lib/front-page-revalidate.ts`), or it lingers in the ISR cache. Seed
  one with `npx tsx scripts/seed-front-page.ts`. docs/WIKI.md "The front page", docs/BLOG.md
  §1.

## Running

Two development slots — separate working trees, each with its own `.env`, database and
`.file-storage`. Full rationale, and why `DEV_HOST` is not redundant with the ports:
[docs/DEV_SLOTS.md](docs/DEV_SLOTS.md).

| | slot A | slot B |
|---|---|---|
| working tree | `~/git/MultiBlog` | a second checkout when one is needed, e.g. `~/git/MultiBlog-featureX` |
| `DEV_HOST` | `localhost` | `b.localhost` |
| `WEB_PORT` (dev) · `+1` (`web-prod`) · `+2` (e2e prod) | 3000 · 3001 · 3002 | 3005 · 3006 · 3007 |
| `COLLAB_PORT` | 1234 | 1235 |
| database | `multiblog` | `multiblog_b` |

- `npm run dev:all` — web (Next.js) + collab (Hocuspocus) via concurrently; one Ctrl+C stops
  both. Individually: `npm run dev`, `npm run collab`.
- `npm run stop:all` — stops a `dev:all` you started, the e2e prod server and `web-prod`, in
  one command instead of a netstat/parent-trace/taskkill dance. Reads this slot's ports, so
  run it from the tree you mean to stop; it will not touch the other slot's servers. **Use it
  rather than killing by hand**: its parent walk stops at the first process that isn't this
  repo's, and a hand-rolled one has climbed into `systemd --user` and logged the user out.
- **The dev server is disposable: stop and start it silently, as the work needs, and leave
  `dev:all` running when you finish, however you found it** (and `web-prod` stopped). The user
  watches the ports with a monitor of their own, so a stop or a start needs neither asking
  about nor reporting. A branch switch, a pull, `git stash push -u`, `prisma generate`, a
  schema change and `npm run e2e` (which builds into the same `.next`) can each leave a running
  `next dev` broken while it looks healthy. So stop it before any of them (`npm run stop:all`)
  and start it fresh afterwards: `rm -rf .next`, then `npm run dev:all` detached so it outlives
  your session (on Linux, `setsid nohup npm run dev:all > <log outside the tree> 2>&1 &`), or
  the preview tool. Don't diagnose a server that lived through one of those; restart it. The
  tells, for a failure you didn't cause: a 404 on a route whose file is on disk (unregistered;
  a gated route 307s to `/sign-in` instead), `Module not found` for a path that exists, and a
  start stuck at `Compiling /api/auth/[...nextauth]` (Checks, below).
- `.claude/launch.json` defines `web`, `collab` and `web-prod` for the preview tool. Its
  numbers are **slot A's** and cannot be computed — in slot B, drive from `npm run dev:all` and
  open the pane on `http://b.localhost:3005` directly.

## Database

Local **Postgres 18**, one cluster, one database per slot; `psql -U multiblog -h 127.0.0.1 -d
multiblog` connects passwordless. The cluster layout, what Postgres 18 does *not* change, and
the two migration recipes that bite (adding a required column; repairing a checksum after
editing an applied migration) are in [docs/DATABASE.md](docs/DATABASE.md) — read it before
running `prisma migrate dev` on anything unusual.

- **Restarting the Postgres service needs an elevated shell** — ask the user to do it.
- **`npx prisma format` after editing `schema.prisma` — then read what it changed.** It
  rewrites the *whole file*, so on a drifted one it sweeps up every misalignment ever left
  behind and buries your handful of real lines in a hundred cosmetic ones. The file is
  format-clean now, so a run is a no-op plus your own block's realignment; **anything it
  touches outside your edit is pre-existing drift and gets its own commit.**
  `npm run check:schema` is the fail-if-dirty version (`--write` to fix). Why it matters, why
  the obvious `git diff --exit-code` version of that check is wrong, and why `.gitattributes`
  pins this one file to LF: [docs/DATABASE.md](docs/DATABASE.md).
- **`npx prisma migrate dev` does not regenerate the client** (Prisma 7): run
  `npx prisma generate` after it. docs/DATABASE.md.
- `npx prisma generate` fails with **EPERM while the dev server runs** (query-engine DLL is
  locked). Stop `dev:all`, generate, restart.
- **Adding a new model needs the dev server restarted, not just regenerated** — and the failure
  doesn't look like a stale client. `next dev` holds the generated `PrismaClient` in module
  memory, so after `prisma migrate dev` adds a model the *running* server still has the client
  from before it existed: `prisma.yourNewModel` is `undefined`, and the first query dies with
  `TypeError: Cannot read properties of undefined (reading 'findMany')` pointing at your own
  query line. Typecheck passes, which makes it read like a logic bug in the code you just
  wrote. Restarting web is the whole fix. Distinct from the EPERM case: that one is generate
  refusing to *write*, this one is a successful write the running process never picks up.
- **Seven `search_vector` columns (the reference library's is the seventh), the `search_lexeme`
  table, the `mention` and `citation` tables, `doc.wiki_name_key` and
  `wiki_address_history.name_key` are written only by triggers** (docs/FULLTEXT.md §3;
  docs/ENTITY_CHIPS.md, step 1, item 12; docs/WIKI.md "Case")
  — never assign to them, give a new trigger function
  its own `SET search_path`, and leave `search_lexeme`'s, `mention`'s and `citation`'s data out
  of a data-only load, or their `COPY` collides with what the triggers already refilled.
  docs/DATABASE.md.
- **A relation Prisma types as required can arrive null.** Each is loaded in a statement of
  its own, so a parent hard-deleted meanwhile (the e2e suite's cleanup, mostly) leaves a 500.
  A listing that reads one takes its rows through `rowsWithParents`. docs/DATABASE.md, "A
  relation is loaded in a statement of its own".
- Generated Prisma client lives at `src/generated/prisma` (gitignored). Import from
  `@/generated/prisma/client` and `@/generated/prisma/enums`.
- **One-off DB scripts can't `require()` the generated client with plain `node -e`** — it's TS
  source, not compiled JS. Write a `.ts` file importing `prisma` from `./src/lib/prisma` (same
  as `server/collab.ts` does), run it with `npx tsx that-file.ts` from the project root, and
  delete it afterward.
- `.env` is never committed. Every variable, and the bare-vs-`NEXT_PUBLIC_` rule that decides
  whether a change needs a restart or a rebuild: [docs/ENV.md](docs/ENV.md).
- Dev account `labreuer@gmail.com` has role ADMIN.

## Checks & verification

### Automated

- **`npm run check`** — schema format, sign-in redirects, Prisma write data, label refreshes, unit tests,
  typecheck and lint in one command, in that order (cheapest first). **This is the bar before reporting any change
  as done**, not `tsc` and `eslint` alone: neither of those sees a `schema.prisma` edit, and
  one drifted through that gap within days of the rule being written (TODO.md, "No CI").
  Nothing runs it automatically yet.
  Individually: `npx tsc --noEmit`, `npx eslint .`. (ESLint 9 and TypeScript 5 are pinned by
  `eslint-config-next` — TODO.md says why, and why not to try the upgrade yet.)
- `npm run check:sign-in` (part of `check`) — fails if anything redirects to a bare
  `"/sign-in"` instead of `signInPath(<where the viewer was heading>)`. The failure it exists
  for is silent: a new gated route that skips the callbackUrl still compiles, lints, gates and
  passes its tests — only the person who followed the link notices, by landing on /dashboard.
  src/app/sign-in/NOTES.md.
- `npm run check:prisma-data` (part of `check`) — fails if a Prisma write's `data` is one of
  its function's parameters, or spreads or aliases one. A server action is sent whatever JSON
  its caller likes, whatever the parameter's type says, and Prisma follows relations, so
  passing one through lets a caller write another table: `{ user: { update: { role: "ADMIN"
  } } }` through a doc-link group made its owner an ADMIN. It compiles and lints, because the
  type is a subset of Prisma's. Build the data from named fields, or from a parse that does
  (`src/lib/doc-link-edit.ts`). The script's header lists what it can't see.
- `npm run check:label-refresh` (part of `check`) — fails if a function writes a field a chip's
  label is computed from and never starts that chip kind's refresh (`scheduleMentionRefresh`,
  `scheduleCitationRefresh`). A new chip kind adds its fields to the script.
  docs/ENTITY_CHIPS.md, step 1, item 10.
- `npm run test:unit` — `node --import tsx --test` over `src/**/*.test.ts`. **No new
  dependency**: Node 24 strips types natively and `tsx` resolves the `@/` alias. Sub-second,
  and the right home for exactly one kind of thing — pure functions whose *rejection surface*
  is the point (`src/lib/anchors/`'s `parseSelector`, the target arc, `resolveAnchorInDoc`'s
  three tiers). A table of malformed inputs is not something to drive a browser through, and
  the e2e suite's proof for a pure refactor is a two-minute production build. Don't reach for
  it for anything involving Prisma, a ydoc or the DOM — those have better tools here already.
- `npm run e2e` — the full Playwright suite against a **production build** on `WEB_PORT + 2`
  (builds first; ~2min of suite proper once warm). Prod rather than `next dev` because two
  historical flake classes were dev-server bugs a production build compiles out — the whole
  investigation is [docs/playwright-flakiness.html](docs/playwright-flakiness.html).
  `npm run e2e:dev` is the dev-target loop for iterating on one spec: `WEB_PORT`, one worker,
  reusing a `dev:all` you already have running.
  **Prefer the suite to driving the browser pane by hand** for anything it already covers, and
  for anything worth covering: one command replaces a dozen `read_page`/click round trips, and
  a spec can do the setup *and* the `boundingBox()`/`getComputedStyle` measurement in one
  process. Fixtures create and delete their own throwaway rows. Details and the gotchas that
  bite when writing new specs: [e2e/README.md](e2e/README.md).
  - `npm run e2e`, `check-ports`, `stop:all` and `e2e:web` are tsx scripts and run the same on
    Windows, macOS and Linux (`scripts/dev-servers.ts` has the per-OS port-owner lookup). They
    used to be PowerShell, and the docs said "use `pkill` on a Mac" — nothing needs `pwsh` now.
    `npm run e2e -- <playwright args>` forwards arguments.
  - **The worker count is derived from the machine**; `E2E_WORKERS` overrides it (docs/ENV.md).
    Too many workers looks like scattered failures across unrelated specs that all pass
    single-worker and read exactly like real regressions. **A red that *repeats* on a fast
    machine is not that** — it is a timing assumption in the test (a keystroke inside TipTap's
    `requestAnimationFrame`-deferred `focus()`, a `postData()` Playwright no longer had), and a
    red that appears only with neighbours can be shared state (a "recent" list, a fixture's
    sentence in an admin table) rather than load. docs/playwright-flakiness.html, 2026-09-01.
  - **Capture a run by redirecting to a file; never pipe it through a truncating cmdlet.**
    `| Select-Object -Last N` / `| tail` hides exactly the lines that would have mattered and
    leaves the pipeline, not playwright, answering for the exit code (`-First N` is worse: it
    can kill the process mid-run). Redirect, and read slices of the log in *separate* commands
    afterwards: `npm run e2e > e2e.log 2>&1`, the same in PowerShell and bash.

    That reports playwright's exit code *because the run is the last statement* (`scripts/e2e.ts`
    exits with the child's status) — don't clobber it by appending anything, in the pipeline or
    after the semicolon.

    For pass/fail detail, skip the log archaeology: run with `--reporter=list,json` and
    `PLAYWRIGHT_JSON_OUTPUT_NAME=e2e-results.json` in the environment (the env var routes the
    JSON to a file so it doesn't collide with `list` on stdout; the CLI flag replaces the
    config's reporter list), then read counts and failures from the JSON.
- **A killed `next dev` can poison `.next/dev` so the *next* start hangs mid-compile.** Symptom:
  the server logs `✓ Ready`, serves `/` fine, then prints
  `○ Compiling /api/auth/[...nextauth] ...` and never finishes — so `/sign-in` hangs and every
  spec dies in `auth.setup.ts` with `page.goto: net::ERR_ABORTED` or a 60s timeout. It reads
  exactly like an auth regression and isn't one. `rm -rf .next` is the whole fix
  (`Remove-Item -Recurse -Force .next`). Most likely on the run *after* a suite that started
  its own dev server — i.e. when you're bisecting a dependency bump and least want a phantom
  failure. Check `.next/dev/logs/next-development.log` for a `Compiling …` line with no
  matching completion before blaming your changes.

### By hand

- The browser pane is for behavior the suite doesn't cover, or when you need to *look* at
  something rather than assert on it. **Don't reach for it — or for the e2e suite — on UI work
  unprompted**; Conventions below says when it comes up instead. Screenshots time out in this
  environment, `ref` clicks can silently no-op, and all tabs share one cookie jar:
  [docs/BROWSER_PANE.md](docs/BROWSER_PANE.md).
- Throwaway users/docs/posts/comments/files/tags/ydocs, the durable `@sample.invalid` seed,
  and the two one-shot importers: [docs/TEST_DATA.md](docs/TEST_DATA.md). Each script's own header
  documents its flags. Defaults: `test-admin@example.com`, role `ADMIN`, password
  `testpass123`.
- Measuring editing latency, stress-testing at realistic size, and A/B-ing against history:
  PERFORMANCE.md's "Measuring by hand".
- Restarting the collab server never duplicates content, and **a doc's `ydoc` row *is* the doc,
  with no fallback to re-seed from** — deleting it and letting it re-seed discards every
  paragraph and annotation the doc ever had. [docs/YDOC.md](docs/YDOC.md).

## Gotchas

The topic-specific ones live with their topic — [docs/TIPTAP.md](docs/TIPTAP.md) for the
editor, [docs/YDOC.md](docs/YDOC.md) for the document stack, [STYLE.md](STYLE.md) for CSS,
[docs/PDF.md](docs/PDF.md) §10 for pdfjs. These are the ones that apply whatever you're
working on.

- **Never call `toLocaleString()`/`toLocaleDateString()` on a date in a `"use client"`
  component.** It reads the *runtime's* locale and timezone, and the App Router renders client
  components on the server too — so it runs once during SSR on the box (UTC) and again during
  hydration in the browser (the reader's zone), producing different text and a React #418
  hydration mismatch that discards and re-renders the whole subtree. Use
  `src/components/LocalTime.tsx`: `<LocalTime value={...} />` by default, or its `useLocalTime`
  hook where an element can't go (inside a template literal, or as an `<option>`'s text, where
  a nested `<time>` is invalid HTML — being a hook it can't be called in a `.map()` either, so
  render a small per-item component, as `YdocDebug`'s `DocOption` does). The identical call in
  a **Server** Component is fine and must not be "fixed" — it's formatted once and shipped as a
  finished string in the RSC payload. A call site whose data arrives from a client-side fetch
  is also fine, since it was never in the SSR HTML. **This class is invisible to every local
  check**, including `npm run e2e` and `web-prod`: locally the dev server and the browser are
  one machine and so always agree. Same reason the collab-origin bug (docs/YDOC.md) survived
  to production.
- **On a statically generated page, anything rendered before `useSession` answers is a
  guess — and a `required` guess swallows the submit.** A form that renders `required` identity
  fields on the signed-out first render fails *constraint validation* if submitted before the
  session arrives: no submit event, no request, no error, no console line. Gate such fields on
  `status !== "loading"` and disable the submit with them (`CommentForm`). Local checks never
  see it; it surfaced only as an e2e click that produced no POST under a loaded suite.
  docs/COMMENTS.md "Identity, moderation and abuse".
- **No hex or named color literal anywhere in `src/`** outside `src/app/globals.css`,
  `src/lib/author-colors.ts`, and the handful named in STYLE.md's Dark theme section. Every
  color is one of `globals.css`'s tokens — `style={{ color: "var(--text-secondary)" }}` is the
  convention for inline styles, not just CSS Modules. STYLE.md has the token list and the grep
  guard.
- **Any new surface rendering post content needs the `.prose` class.** `globals.css`'s
  `* { margin: 0; padding: 0 }` strips default list and blockquote styling everywhere;
  `src/styles/prose.module.css` is what restores it.
- **A text selection settles on `selectionchange`, not `pointerup`.** The reason is
  **shift+arrows, which delivers no pointer event anywhere** — that one is permanent. So
  debounce `selectionchange` and let `pointerup` short-circuit it (`PdfAnnotationSurface`;
  `AnnotationNode` uses a plain timer for the same reason). This entry used to claim iOS
  fires `pointercancel` rather than `pointerup` for a long-press, and that the drag handles
  are native views firing nothing; **both were measured false** on iOS 18.6.2 and iPadOS 18.6
  (2026-08-25, `scripts/remote-console.ts`) — a long-press ends in `pointerup`, and dragging a
  handle emits 76 `pointermove`s with live coordinates. `pointercancel` is real but belongs to
  *scrolling*, which cancels pointers on every touch platform. Keep the `pointerup` path:
  it is live on both devices, not dead code. docs/PDF.md §10.
- **A *hand-positioned* `position: fixed` element is written in a different coordinate space
  than it is measured in.** Clamp to `visualViewport`, never `window.inner*`, and run the
  value through `fixedPlacementStyle` before it becomes a `top` — iOS anchors `fixed` to the
  *document* while a keyboard is up, and fires no window event when one appears. **This is
  not most surfaces:** the popovers are `@floating-ui/dom`'s, and it already covers both
  halves — `getViewportRect` reads `visualViewport` for the default boundary, and
  `autoUpdate` binds `scroll`/`resize` to it because `getOverflowAncestors` returns it. So
  don't wrap a `computePosition` result in the helper; `x`/`y` come back already in the
  floating element's own space. What is left over is the two surfaces floating-ui doesn't
  drive — the editor annotation *marker* (a gutter widget with domain rules, deliberately
  hand-rolled) and `SiteHeader`'s dropdown panels — plus `sideForTallest`, which decides a
  fit outside floating-ui's middleware. Those go through `src/lib/popover-placement.ts`.
  Where a value is kept in visual-viewport space *and* rendered, the two are separate fields
  (`marker` vs `markerStyle`); collapsing them applies the shift twice.
  docs/mobile/coordinates.html.
- **A client navigation that carries a fragment leaves it on the path.** Next's router
  (16.2.11) puts the `#…` of a `<Link>` or a `router.push`/`replace` on every later client
  navigation to that path, so a plain link then arrives by a fragment its reader never
  followed. On a PDF that fragment names a sheet and a version, and sends them elsewhere: a
  link to `/pdf/…#sheet=…` is a plain `<a>`, and the viewer's own going is
  `location.replace`. TODO.md, "A client navigation with a fragment…"; docs/PDF.md §0.
- **A Next dynamic-route `params` value arrives percent-encoded, not literal.** `getParamValue`
  runs `encodeURIComponent` on every string param before handing it to user code (verified
  against `next@16.2.11`), so a route packing two ids into one segment as `a+b` would see
  `"a%2Bb"` and `.split("+")` would 404 every URL — a `+`-means-space assumption that's true
  for query strings and false here. `/side-by-side/[left]/[right]` (PLAN.md §14c) uses two path
  segments specifically to never need to decode anything. `generateMetadata` gets the same
  params already decoded, so decode in the page alone (docs/WIKI.md "The owner segment").
- **A Server Component handed to a client component as a prop needs a `key` if it has
  siblings** — even though nothing there is a list. A JSX tree passed across that boundary is
  *serialized into the RSC payload* rather than rendered in place, and the Flight server's
  `renderFragment` stamps every keyless element in an array it serializes as "key not yet
  checked". Only a **Server Component** then trips the check, in `renderFunctionComponent`:
  host elements and client references are serialized by other paths and stay silent, so the
  one child that warns is the one that looks least like a list item. The symptom is "Each
  child in a list should have a unique key prop" pointing at a `<div>` whose children are
  plainly static — `/doc/[slug]`'s byline is the live example, and `/pdf/[slug]`'s chips
  escaped it only by being a whole prop value with no siblings (they carry a key now
  regardless, since `PdfMetadataPanel` is expected to grow siblings). **The prop element itself
  needs a key too** when the client component renders it among siblings: if an async Server
  Component inside it is still pending, the RSC stream hands the whole element over as a lazy
  chunk, and the client reconciler then checks the *resolved* element keyless — that variant
  reads `Check the top-level render call using <DocView>`, and only appears on docs whose
  `TagChips` had rows to await, i.e. docs with tags. **Invisible to every automated
  check here**: `tsc` and `eslint` can't see it, and `npm run e2e` asserts on the DOM, not the
  console. Dev-only, since the production Flight build runs no such validation.
- **A doc link's anchor is a plain JSON blob in Postgres, not a mark in the doc's ydoc** — the
  opposite of an annotation's, and deliberately: a link joins two *different* docs, and no
  single ydoc can hold that. The cost is drift, paid for by re-running `findQuoteOccurrences`
  against the current document on every content change. **Persisting a corrected offset only
  ever happens from a column in *write* mode** — a read column's view is always at least one
  Yjs update behind. PLAN.md §14, §14d.
- **Every page under `src/app/[year]/` gates on shape before its first query.** `/[year]`
  matches *any* one-segment path nothing static claims — `/tag`, `/doc`, a stray
  `/favicon.ico` — and its children any two-, three- or four-segment one, so a new route in
  that tree runs `parsePostDatePrefix` (or `parsePostDateSegments` for the post page) and
  404s on null before touching Prisma, or every garbage URL costs a query. A well-formed
  date with nothing in it is a 200, not a 404. Trailing slashes are Next's default 308 and
  need no handling. docs/BLOG.md §2 and §3.
- **One document stack, one Hocuspocus process, two sub-namespaces within it.** Every
  `documentName` is `ydoc:`-prefixed; `onAuthenticate` rejects anything else outright. An
  `/admin/*` endpoint checks its token with `verifyAdminToken`, which refuses a read-only one;
  `verifyYdocToken` alone is the websocket's check. docs/YDOC.md.

## Conventions

- Commit only when the user explicitly asks. Commit messages explain *why*, not just what.
- **Docs and code comments describe what exists, not how it came to exist.** A fix's story
  ("until now…", "used to…", "Built &lt;date&gt;: before this…") goes in the commit message
  and the PR, where it is dated and attached to the diff, never into the doc beside the
  behavior. A rejected alternative with its reason is present-tense design and stays. A past
  incident earns a place only as the *reason for a rule* someone would otherwise undo, told in
  a clause, as this file's entries do. The "Built &lt;date&gt;" markers are PLAN.md's
  convention alone (above) and don't carry over to `docs/`.
- **Don't test UI changes unprompted** — no browser pane, no e2e run. Stop at
  `npm run check`, report the change as done, and say that UI testing was deferred.
- **But before committing a change that touched the UI, ask whether to test it first** — if
  it hasn't been tested already. The commit is the moment the question is worth asking, and
  the answer is the user's; don't quietly commit untested UI, and don't quietly go test it
  either.
- Flag deviations from PLAN.md and judgment calls explicitly when reporting work.
