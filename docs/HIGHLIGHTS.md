# Highlights — passages a person marks for themselves

A **highlight** is a passage of a doc, or of a note on one, that one person has marked, for
themselves alone: the parts of a design doc they still have to answer, say. They make one from a selection in the
reading view, or ask Claude to make them, and **Remove** each when it is dealt with. Nobody
else sees one, and nothing is written into the doc.

Highlights are on docs, which includes wiki pages: both render through `DocReadingView`
(`src/app/doc/[slug]/doc-reading-view.tsx`), and in the posted body of any note on those, a
root or a reply (below, "In a note"). PDFs, the notes on them and the doc editor have none
(below, "Not built").

The last section, "To do: highlights other readers see", is a proposal and not an account:
nothing in it is built.

## The decisions

- **A highlight is its owner's alone.** No role sees another person's, ADMIN included,
  because a highlight claims nothing about the doc: it is a note to self.
- **The owner is the person, also when one of their bots wrote it.** `highlight.owner_id`
  is the person and `created_by_id` the account that made it, so "highlight what I still need
  to answer", said to Claude, lands on the account that will answer. A bot's person is its
  `works_for_user_id` (`highlightOwnerOf`, `src/lib/highlight-write.ts`). The reading view
  says "by Claude" beside one a bot made.
- **Remove deletes.** A highlight is hard-deleted when it is removed, and nothing keeps a
  history of highlights. One layer, and no sets: a highlight has an optional note saying
  why it is there, and nothing else to group it by.
- **Nothing goes in the ydoc.** The anchor is COLLAB.md §2b's offsets against a version
  stamp, in a row of its own, re-found in the live text by the reading view's highlight
  plugin. A mark would be a write into a document the reader may not be able to edit, and
  everyone would see it.

## Schema

Migration `20261210183058_highlights`, two tables:

- **`highlight`**: `owner_id` (`ON DELETE CASCADE`), `created_by_id` (nullable,
  `ON DELETE SET NULL`), `note`, `color`, `created_at`. `highlight_note_not_blank_check`: a
  note is null or has text in it. The writer stores whitespace as null
  (`normalizeHighlightNote`, `src/lib/highlight-note.ts`) and refuses one over 1,000
  characters rather than cutting it. `highlight_color_check`: a color is one of the three
  forms "Color" names.
- **`highlight_anchor`**: the §20b anchor row shape (PLAN.md §20a/§20b; CLAUDE.md's "One
  anchor row shape, per-consumer tables") under `highlight_id`, which is unique: a highlight
  is one passage. Every target leg is there, as on the other anchor tables; `doc_id` and
  `target_annotation_id` are written, each with a `DOC_RANGE` selector. Its CHECKs:
  - `_one_target_check` and `_selector_columns_check`, as on every anchor table, and
    `_file_version_check` (docs/PDF.md §13), inert until a PDF highlight is written;
  - `_has_passage_check`: `selector_kind` is never null, since a highlight of a whole
    object would paint nothing anywhere;
  - `_doc_range_stamp_check`: a `DOC_RANGE` row carries its `ydoc_update_id`, the version
    its offsets are in.

**A highlight goes with its anchor.** The target FKs cascade to `highlight_anchor` alone, so
deleting a doc (or a post, file, annotation or comment) would leave its `highlight` row with
no passage, shown nowhere and never removed. The trigger `highlight_anchor_delete_highlight`
deletes the parent after its anchor, whatever deleted it: a cascade, a script or raw SQL.

`scripts/integrity/check-annotation-anchors.ts` verifies every `highlight_anchor` row as it
does the other anchor tables': replay the doc or the note's body to the stamp, and `textBetween(from, to)` is
`quoted_text`. It also reports a `highlight` with no anchor row as an error
(`highlight-orphan`), which the trigger missing or bypassed would leave.
`scripts/integrity/check-tag-constraints.ts` proves the schema itself: each CHECK on the two
tables refuses a row that breaks it and no other, the writers' rows go in (a passage of a
doc, and one of a note), and deleting an anchor takes its highlight.

## Writing one

One write layer, `src/lib/highlight-write.ts`, taking an `Actor` (CLAUDE.md's shared-write
invariant), with two front doors: the reading view's server actions
(`src/app/actions/highlights.ts`) and the MCP tools (below).

- **The gate is reading the doc**, a link part's rule (`assertMayHighlightDoc` asks
  `canUserLinkTarget`): pointing at a passage claims nothing about it. It runs before any
  capture, so a refusal can't be told apart by whether a quote was found. MCP's door asks it
  through `readableDoc`, which resolves the doc only for a reader. A note's gate is
  `assertMayHighlightNote`: reading the note, as search and every listing decide it
  (`readableAnnotationsWhere`), so a DRAFT is not found for anyone, its author included.
- **Capture is the link part's**, and the row is every anchor table's
  (`ydocRangeAnchorColumns`, `src/lib/anchors/capture.ts`). From the reading view, the
  selection's offsets go through `captureAnchorWithBody` at a stamp from
  `src/lib/capture-stamp.ts`, shared with `addAnchoredLinkPart`: the version a scrubbed view
  shows when it is scrubbed (`scrubbedCaptureStamp`, honoured only for a viewer who may see
  the doc's history and then only when it is in the log, so an id sent by anyone else is
  ignored alike), and otherwise the live version `atVersion` names (`resolveCaptureStamp`).
  From MCP, a quote goes through `anchorInDoc` (MCP.md §7), with one `DocAnchorStates` per
  call, so fifty passages at one version rebuild the doc once. Either way the stored quote is
  this server's own `textBetween` at the stamp, never the client's.
- **A passage already highlighted is answered, not repeated.** `createHighlights` matches
  the owner, doc or note, offsets and version stamp, and answers the highlight already there (MCP
  marks it `existing: true`) with its note left as it was. So a retry or a second click on
  Highlight makes no duplicate, and a passage removed can be highlighted again at once, which
  is why `highlight` takes no day-long `onceWithin` (MCP.md §4). The match also counts one
  of the owner's with the same words at another stamp whose anchor resolves
  (`resolveAnchorInDoc`, from its own offsets) to exactly the new range in what the new one
  was measured in, the doc at its stamp or the note's body: where a read places it. So the
  doc changing between two clicks on Highlight, or a highlight made at the live end and
  again in a scrubbed view, is still one highlight; and MCP's `version` is optional, so
  without this a retry after the doc changed would be measured at a newer tail and double
  every passage. Every item carries the body it was measured in (`body`, required), so both
  front doors match alike: the reading view's actions take theirs from the capture
  (`captureAnchorWithBody`). The candidates are one query of the owner's anchors
  with the items' words, and the new highlights and their anchors two inserts, with ids made
  in `createHighlights`. A call's new highlights are made at one moment and their ids are
  random, so nothing stored says which came first: a list that shows an order takes it from
  the text (`orderHighlights`). The check and the insert sit under an advisory lock per owner
  and doc or note, so two concurrent calls can't both miss.
- **Every other write is scoped to the owner by its `where`**: `removeHighlights`,
  `clearHighlights`, `setHighlightNote`. An id that isn't the owner's is passed over as
  one that doesn't exist.
- **The reading view removes by id, never "all in the doc".** Remove sends one id, and Clear
  all sends the list it showed, so a highlight Claude made since the page loaded, which the
  person never saw, is not deleted with the rest. `clearHighlights` is MCP's `all`
  alone, which the person asks for in words. One call of the action takes at most 1,000 ids
  and answers how many it took, and Clear all sends the rest again until none is left,
  taking each batch off its list as it lands.
- **A doc's highlights include its notes'**, for reading and removing alike
  (`highlightScopeWhere`): the list, Clear all and MCP's `all` on a doc mean everything the
  person marked there. A scope of one note is that note's alone. A deleted note's are left
  out of every list, and a removal takes them all the same, so one cleared while its note was
  deleted doesn't return with the note.
- **A chip's label in a stored quote is refreshed** like every other anchor table's:
  `highlight_anchor` is in `SELECTOR_TABLES` (`src/lib/entity-chips/refresh.ts`).
- **Nothing revalidates.** The reading routes are per-request dynamic, and the surface keeps
  its own list, updated from each action's answer.

## Reading them

`highlightsOf(ownerId, scope)` (`src/lib/highlight-data.ts`) is the one read, for both
front doors. It takes an owner, never a viewer: the caller has run the doc's gate and decided
whose highlights these are, so nothing in it checks again (`TagChips`' stance). Its
`HighlightView` is BigInt-free, since it crosses into client props.

## The reading view

- **`HighlightsProvider`** (`src/components/highlights/highlights-context.tsx`) holds the
  viewer's highlights on the doc being read, seeded by `DocReadingView`, which loads them for
  `user.id`: a session is always a person. The provider is keyed on the doc, so a navigation
  between docs starts afresh. The reading body, each note's body, the popover and the
  byline's menu read it.
- **Painting.** `DocReadingBody` adds the highlights to the anchor list
  `AnnotationHighlight` already tracks, as `kind: "highlight"`
  (`highlightAnchorInputs`, `src/lib/annotation-highlight-extension.ts`): one plugin state and
  one per-transaction re-resolve for annotations, link parts and highlights alike, with
  highlights in no range map: `getHighlightPlaces` reads them off the anchor list, and
  they have a data attribute of their own (`data-highlight-ids`). The class is `doc-highlight`, painted in
  `DocReadingBody.module.css` as a full-height wash, drawn with `background-image` in each
  highlight's translucent color ("Color", below). An annotation's or a link part's tint lies under it, so
  the translucency is what lets the tint mix in rather than be covered. Those tints are set
  with the `background` shorthand, which resets `background-image`, at up to (0,3,0)
  (`prose.module.css`), so the wash sets only the longhand, at (0,4,0) through the live
  body's own class (`.liveBody`) and the span's `data-highlight-ids`: it wins whatever order
  the stylesheets load in. Highlights are excluded from the annotation tint's color vote for
  the same reason links are.
- **Selecting.** The selection popover (`AnnotationPopover`) has **Highlight** beside
  Annotate and Add to link (`onHighlight`), on the reading view only.
- **Clicking.** `HighlightClick` (`src/lib/highlight-click-extension.ts`) comes after
  `AnnotationClick`, so a span that is both jumps to the annotation's card. A click on a
  highlight dispatches `highlight-hit` on the editor's DOM, and `DocReadingBody` opens
  `HighlightPopover` for it. What was hit is the painted span under the pointer
  (`data-highlight-ids`), not the position the click resolves to, which for a click in the
  blank space after a line is that line's end. A pending selection closes the popover, so
  a double-click, whose first click opened it, or a drag begun on a highlight never leaves
  it standing beside the selection popover. An event rather than a callback option, because the reading
  editor is built once, and a callback would have to reach the surface's current state through
  a ref. The popover shows the note, who made it when that wasn't the viewer, and its
  buttons in the house order: **Add note** (or **Edit note**) on the left, and **Remove**
  and **Close** together at the right. A note typed and not yet saved holds the popover open
  (`holdOpen`): a press outside, Escape, a click on another highlight and a new selection do
  nothing until it is saved or cancelled, and removing the highlight from the menu still
  closes it. floating-ui places it against the highlight's first span, found by id
  on every measure rather than held, since the live tap replaces the article's DOM on each
  remote update.
- **The byline's menu**, `HighlightsMenu` ("Highlights (n)", only when there are any), lists
  each by its quote, in the order they sit in the text, then the notes' ("In a note"), then
  those whose passage is gone ("Passage not found"), which nothing else on the page can
  show. A quote scrolls to its
  passage and opens its popover. Each item has its own Remove. The head has **Show in text**,
  which hides the wash and stands the click down through `data-highlights-hidden` on the body
  (a per-visit choice, in no storage), and **Clear all**, with a confirmation in the panel
  rather than a browser dialog.
- **Positions.** The order and the lost ones come from `getHighlightPlaces`, which
  `DocReadingBody` reports after each anchor push and content push: every highlight the body
  was given, by where it starts, or null when its passage isn't there, which is lost. It
  doesn't report while the scrub bar shows an earlier version, where a highlight missing
  from that version is not lost. One the last report doesn't name (one made while scrubbed)
  is not yet placed, as are those of a body that hasn't reported, and sorts after its body's
  placed ones.
- **Across a scrub.** One version may hold none of a passage the next has, so showing it
  detaches that anchor. The reading view's plugin is configured with `retryDetached`, so every
  content push, which each version shown is, looks for a detached anchor again from its stored
  columns, as does the first back at the live end. It covers annotations and link parts alike.
- **A throw is an inline message.** An action that throws (a lost connection, an expired
  session) inside an async transition would reach the nearest error boundary and replace the
  reading view, losing a note being written. So every button that writes runs through one
  runner (`useSelectionAction`): the selection popovers', the highlight popover's and the
  byline menu's. It catches a throw and says so where a refusal would have gone. The context's
  `add`, `editNote` and `setColor` catch their own as well and answer the same message;
  `remove` and `clear` reject, for the runner to catch.

## In a note

A note's posted body is a read-only editor of its own (`AnnotationBodyReader`,
docs/ANNOTATIONS.md), running the plugin the article runs, so a highlight there is made,
painted, clicked and re-found as one in the doc is. What differs:

- **Selecting offers Reply and Highlight** (`NoteSelectionPopover`, `use-note-selection.ts`),
  in the doc popover's box and on its gesture (`useSelectionPopover`). With a reply open the
  selection has already re-pointed it, so the button is **Highlight instead**: the reply is
  given back the passage it quoted when the selection began, or none, and that is stored
  before the highlight is made. docs/ANNOTATIONS.md, "Replies anchor into their parent".
- **The stamp is the body's last settled version** (`parentSettledMark`), a reply's: what a
  reader of a note sees is settled text, so the client has no version to send.
- **The wash is `AnnotationBodyReader.module.css`'s own rule**, at the weight of the
  article's and for its reason.
- **Popovers are rendered into `<body>`.** A long note is cut by a box that masks whatever it
  holds (`ClampedBody`), a `position: fixed` child included. They stay inside the note's React
  tree, which is what "outside" is measured by.
- **Positions are reported per note**, by each body that has a highlight, once its editor is
  up. A card that is collapsed, being edited or showing its history has none mounted, and its
  highlights are listed by what was last known of them, never as lost for want of a body. The list puts notes in the order their
  threads were made, which is not always the order of their passages.
- **A jump opens what is in its way** (`jumpToHighlight`): every collapsed card above the
  passage, for this visit, and a cut body when the passage is past the cut.
- **A highlight doesn't close the silent-edit window.** An edit within three minutes of
  posting shows no "edited" (docs/ANNOTATIONS.md, "Editing after posting"), so a highlighter
  can meet "Passage not found" on a note that says nothing of having changed. Closing the
  window would tell the note's author that someone had highlighted it.

## Color

A highlight has a color. In the reading view it is chosen in the highlight's popover and
nowhere else: the selection's **Highlight** button offers no choice, so marking stays one
click. Over MCP, `highlight` takes one per passage (below, "MCP").

- **Stored as the color, in one of three forms** (`src/lib/highlight-color.ts`, held to them
  by `highlight_color_check`): **null for the yellow**, which a highlight Claude makes has
  unless it is given another; a **preset's name**, `green`, `blue` or `pink`; or **`#rrggbb`** from the picker, in
  lower case. A preset paints with its token in `globals.css` (`--highlight`,
  `--highlight-green`, `--highlight-blue`, `--highlight-pink`), each with a light and a dark
  value at the yellow's weight. A picked color is washed to the same weight by
  `color-mix()` at `--highlight-custom-strength`.
- **The paint is worked out, never stored.** `highlightPaint` builds the CSS from a stored
  value it parses again, and anything that doesn't parse paints yellow, so nothing but a token
  or a `color-mix()` of a checked hex reaches a `style`.
- **One layer per highlight.** The plugin sets `--highlight-paint` on each span to a
  `linear-gradient` per highlight covering it, and the CSS draws that as the span's
  `background-image`. Two highlights over one passage mix their colors rather than one
  hiding the other, as an annotation's tint mixes under them.
- **The popover's swatches** are the four presets, then each picked color already on this
  doc's highlights, each once, then **+**, the browser's own picker, which saves on its
  `change` (a color settled on), not on every step of a drag. The byline's menu shows each
  quote in its highlight's wash.
- **A new highlight takes the color this tab last picked**, kept in session storage
  (`multiblog:highlight-color`): across the tab's reloads and docs, and gone with it.
  Picking a color in a popover is what sets it; a storage that throws or holds junk means
  yellow. The server parses it again and stores yellow for anything else, since this is a
  convenience rather than a request to refuse.
- **A passage already highlighted keeps its color** when it is highlighted again from the
  reading view (`createHighlights`, "Writing one"). Over MCP a color given is set on it:
  that is how Claude recolors one, and setting the same color twice is still one change.

## MCP

| Tool | Scope | Does |
|---|---|---|
| `highlight` | write | Highlights passages of a doc, or of a note on one, for the person, each by quote or by `start`/`end` at the read's `version`, with an optional `note` and `color`. Every passage is checked before anything is written; one already highlighted comes back with `existing: true`, recolored when a `color` is given. |
| `unhighlight` | write | Removes the person's highlights from a doc, by the ids a read gives or `all: true`. Only ids in the doc named, its notes included, or in the note named. |

`on` is a doc, or a note by its id or its card's URL. A fragment that is no card's is a
heading's, say, and names the doc. A note's passage is matched in its settled body
(`noteAnchorState`), whatever `version` was sent, since that is a doc's.

`read` takes `include: ["highlights"]` on a doc: the person's highlights there, whole rather
than paged, each with its `id`, quote, note, `color` (absent for the yellow), who made it when
that wasn't the person, and where it sits in the doc as read (its blocks and heading, or
`lost`), placed as the links reader places a doc part (`docPartRange`, `placeDocRange`). One
in a note carries the note's id as `in`, and no blocks. They come in the text's order, by the
rule the byline's list uses (`orderHighlights`): the doc's own, then each note's, the notes
oldest first, and the lost ones last. On a PDF it is refused.

`unhighlight` and not `remove_highlight`, because a listed name is at most 21 characters
(MCP.md §21, "The names"), and it pairs with `tag`/`untag`. Neither tool forces a prompt: a
highlight is cheap to make again, and it is the person's own.

## Not built

- **PDFs.** The anchor table carries the file legs and the version CHECK. A PDF highlight
  would be a `PDF_TEXT` row captured as a link part's is (`capturePdfTextAnchor`) and drawn
  by the anno-layer as a variant of its own.
- **Notes on PDFs.** The note half is there; what's missing is a provider on the PDF's page
  and a list to reach them from. `assertMayHighlightNote` refuses them until then, since a
  highlight nobody can see or remove is worse than none.
- **The doc editor.** `CollabEditorBody` runs the same highlight plugin, so painting there
  is a matter of handing it the list; what's missing is the editor's own popover and menu.
- **Live delivery.** A highlight Claude makes while the doc is open appears on the next
  load. The page has no channel for it, and a reload is cheap.
- **A list across docs** ("everything I still have to answer"). `highlight.owner_id` is
  indexed for it.

## To do: highlights other readers see

**Nothing in this section is built, and three things in it are not chosen** ("To choose", at
its end). Everything above describes a highlight as a note to self, removed when it is dealt
with. Two uses need something else:

- **A mark that stays, for every reader.** The case in hand is a translated doc. Its text is
  the English, a pale gray highlight (`#ececec`) covers each translated passage, and the
  highlight's note holds the original. Nobody removes one, and a reader who doesn't get them
  has lost part of the doc.
- **An ordinary highlight its owner wants others to see**: the passages a co-author still has
  to answer, or the ones a reader should not miss.

### What the first use costs as built

Measured on explore, 2026-12-31: 653 of its 675 highlights are of that kind. A bot made every
one for its person, every one has a note, and they are on six `PRIVATE` docs, up to 186 on
one.

- **One click deletes them.** Clear all, and MCP's `all: true`, hard-delete every highlight on
  the doc, and nothing keeps a history ("The decisions").
- **Nothing else carries them.** Only the reading view and MCP's `read` load highlights. A
  fork, an export and search hold none, and a person added to the doc's byline sees none.
- **They share one list with the rest.** The byline's menu lists every highlight on the doc,
  so a handful still to answer sit among 186 originals, and Show in text hides all or none.

### Three designs

| | A shared flag on each highlight | Sets | A gloss mark in the doc |
|---|---|---|---|
| What it is | `highlight.audience`: its owner alone, or every reader of the doc | A highlight may belong to a named set on a doc ("Originals"), and the set holds the audience and a default color | The original is an attribute of a mark on the translated text, as a link's URL is |
| Clear all, `all: true` | leave a shared one | leave every set | don't apply: it is not a highlight |
| What a reader chooses | all the shared ones, or none | each set, shown or hidden | nothing: it is the doc |
| Forks, exports, posts, a signed-out reader of a `PUBLIC` page | no | no | yes |
| Cost | one column | one table and one column, sections in the menu, a `set` parameter over MCP | a `SCHEMA_VERSION` bump, editor UI, Markdown both ways, the post's render, converting what exists |

The first two are one design at two sizes. The third is a different thing: text about the
doc's text, which belongs to the doc. They are not exclusive. Sets answer both uses for
everyone who reads the doc's notes, and the gloss mark is the only one that reaches a reader
who gets the text alone.

**Sets in more detail**, as the one recommended:

- **`highlight_set`**: `owner_id`, `doc_id`, `name` (one per owner, doc and name), `color`,
  `audience`. `highlight.set_id` is nullable, and a highlight with none is everything this
  file describes above: its owner's alone, and removed by Clear all. A set is on a doc, its
  notes included, as a doc's highlights are (`highlightScopeWhere`).
- **The audience is the set's, never a highlight's.** A set can't be half shown, and showing
  186 highlights is one row changed.
- **Deleting a set deletes its highlights**, behind a confirmation that gives the count.
  Removing one highlight of a set is as built.
- **The menu lists each set under its name**, closed, with a Show in text of its own. The
  highlights in no set are listed as built.
- **Over MCP**, `highlight` takes `set`, a name, and makes the set, its owner's alone, when
  the doc has none by that name. `unhighlight` takes a set's name to remove it whole, and
  `all: true` leaves every set. `read` gives each highlight's set, and other people's shared
  ones with their owner.
- **What exists is moved by a script**: an owner's highlights of one color on a doc, into a
  set it is given the name of.

**The gloss mark in more detail**, for whoever picks it up:

- **A mark adds no text**, so no stored quote or offset moves when one is added.
- **Only an editor of the doc writes one**, which is right for a translation.
- **It would be a doc of its own**, not a section of this one: the mark and its attribute, the
  editor's control for it, its Markdown form in the import and both exports
  (docs/DOC_IMPORT.md), what the post's page draws, and whether search reads the attribute.
- **A note's body doesn't get it** unless `annotationContentExtensions` does, and 13 of the
  653 are in notes.

### Rules for a highlight others see

These hold for the flag and for sets alike.

- **A private highlight is unchanged**: its owner's alone, and no role sees it, ADMIN
  included ("The decisions").
- **Shared ones are read by doc, after the doc's gate**, in a second read beside
  `highlightsOf`, which stays by owner. The caller has run the gate, so a shared highlight is
  as private as what it is on (`TagChips`' stance). One in a note is shown to whoever reads
  the note. A signed-out reader of a `PUBLIC` page gets none, as for notes (docs/WIKI.md).
- **Sharing is gated as posting a note is, not as reading is.** A private highlight claims
  nothing about the doc. A shared one says something to its other readers. The two gates give
  one answer today, and a function of its own keeps them apart for when they don't.
- **Whose are shown.** A wash in the text is louder than a card in the rail, and any reader
  could share one. Proposed: a set whose owner is on the doc's byline is shown until a reader
  hides it, and anyone else's is listed in the menu and hidden until a reader shows it.
- **Another person's highlight opens a popover with its note, its owner and Close.** Its
  owner and their bots change or remove it, and so does whoever may delete another person's
  note on the doc (`setAnnotationDeleted`).
- **A bot adds to a set whatever its audience**, as it posts notes. Changing a set's audience
  is its person's act, in the reading view.

### What the permission redesign holds

The redesign of visibility and roles is kept in a repository of its own,
`MultiBlog-permission-model`, until it is accepted. It needs no new verb or role for this, and
it doesn't have to land first.

- **A note's audience field is the slot** (its PLAN.md, "Notes and comments"): one field, set
  by the writer, naming people, a group's members and a sharespace's participants, and never
  wider than the readers of the doc's notes. A set carries the same field, so there is still
  one way to choose whom something is shown to. "Its owner alone" and "every reader" are what
  can be built before groups exist, and they are the field's two ends.
- **A private highlight stays outside it.** There, a doc's managers read every note whatever
  its audience, and an unset audience means every reader. Neither may hold for a private
  highlight, which belongs with that design's personal labels: the viewer's own and nobody
  else's. Only a shared one comes under the rules for notes, and then a doc's managers read
  it and can hide it (`manage_annotation_visibility`).
- **Making a shared one asks `write_annotation`**, and a private one asks `read`.
- **"No note is public for now"**, so no highlight reaches a signed-out reader under it. That
  leaves the gloss mark for what the public must get.
- **Neither a set nor a highlight is a securable**, for the reason a note isn't: the flattened
  tables would grow with every one.

### Not chosen: notes drawn inline

A note painted as a wash and opened by a click, with no card in the rail, would bring search,
history and audiences with it. A note's body is a ydoc of its own with snapshot rows, which is
far too much for 653 strings of about 65 characters each.

### To choose

1. **The flag or sets.** Recommended: sets. More than one kind of shared highlight means a
   reader has to choose among them, and the translated docs already hold two kinds.
2. **Whether the translated docs become posts or `PUBLIC` pages.** If they do, the originals
   need the gloss mark, and a set is what holds them until it is built. If they don't, a set
   is enough.
3. **Whether a set whose owner is not on the byline starts hidden** ("Rules for a highlight
   others see").
