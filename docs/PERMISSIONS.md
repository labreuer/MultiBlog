# MultiBlog — Permissions

Who may do what, as tables. Derived by reading the gates rather than by testing them, so
treat this as a map of the code and not as the code: **the authoritative rules live in
`src/lib/role-checks.ts` and `src/lib/doc-authz.ts`**, plus each page's and action's own
check. The "Where each rule lives" section at the end lists every file consulted, so any
row here can be re-derived rather than trusted.

Assumes DOCS.md's two-doc-gates distinction ("Roles and visibility") (`canViewDocs` governs reading and
annotating a `SHARED` doc; `canManageDocs` governs `/docs` management) and the per-doc
`visibility` rule stated there — a `PRIVATE` doc readable and editable by its listed
`DocAuthor`s alone, with no ADMIN/EDITOR bypass. DOCS.md, "Routes", covers the two admin listings and the
ADMIN-only "Show all docs" override. `/site-settings` is deliberately out of scope.

**`PRIVATE`/`SHARED` is `Doc.visibility`.** Its third value, `PUBLIC`, is a wiki page's alone,
and behaves as `SHARED` everywhere but the wiki's own routes ("Wiki pages", below). Posts have
no visibility column at all, so the four tables below are about docs and the surfaces derived
from them. Post permissions vary
along neither axis and live in their own table at the end rather than being repeated four
times.

## Roles and the predicates built on them

Five roles, in descending privilege: `ADMIN`, `EDITOR`, `AUTHOR`, `AUTHORIZED`, `COMMENTER`.
Every gate in the app is one of these predicates, sometimes combined with a
`DocAuthor`/`PostAuthor` membership test:

| Predicate | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER | Defined in |
|---|---|---|---|---|---|---|
| `isAdmin` | ✅ | ❌ | ❌ | ❌ | ❌ | `role-checks.ts` |
| `canEditAnyPost` | ✅ | ✅ | ❌ | ❌ | ❌ | `role-checks.ts` |
| `canPublishPosts` | ✅ | ✅ | ❌ | ❌ | ❌ | `role-checks.ts` |
| `canEditAnySharedDoc` | ✅ | ✅ | ❌ | ❌ | ❌ | `doc-authz.ts` |
| `canManagePosts` | ✅ | ✅ | ✅ | ❌ | ❌ | `role-checks.ts` |
| `canManageDocs` | ✅ | ✅ | ✅ | ❌ | ❌ | `role-checks.ts` |
| `canViewDocs` | ✅ | ✅ | ✅ | ✅ | ❌ |
| `canViewFiles` | ✅ | ✅ | ✅ | ✅ | ❌ | `role-checks.ts` |
| `canManageFiles` | ✅ | ✅ | ✅ | ❌ | ❌ | `role-checks.ts` |
| `canManageAnySharedFile` | ✅ | ✅ | ❌ | ❌ | ❌ | `file-authz.ts` |
| `canApplyTags` | ✅ | ✅ | ✅ | ✅ | ❌ | `role-checks.ts` |
| `canCurateTags` | ✅ | ✅ | ❌ | ❌ | ❌ | `role-checks.ts` |
| `canMakePagesPublic` | ✅ | ✅ | ❌ | ❌ | ❌ | `role-checks.ts` |

Two pairs here hold the same roles as each other and are still kept apart on purpose, so
that the doc rule and the post rule can move independently rather than one silently dragging
the other:

- `canManageDocs` / `canManagePosts` — same three roles. `DOC_MANAGER_ROLES`' comment
  explains only why `AUTHORIZED` is excluded (it grants reading and annotating docs, not
  managing them); whether the two sets are *meant* to be able to diverge isn't stated.
- `canEditAnySharedDoc` / `canEditAnyPost` — same two roles, and deliberately not defined in
  terms of each other. `canEditAnySharedDoc` is the doc-side rule (who edits a `SHARED` doc
  with no byline on it); `canEditAnyPost` stays with posts, where its name is accurate. A
  delegation between them would have preserved exactly the coupling the split exists to
  break.

`canMakePagesPublic` and `canPublishPosts` hold those same two roles and are kept apart from
them and from each other for the same reason: who may put a wiki page, or a post, in front of
signed-out readers ("Wiki pages", below; PLAN.md §38) need not stay who may edit any post or
any `SHARED` doc. Both are asked of the actor's row as well as the session's role by the
writes they gate (`requireCanMakePublic`, `requireCanPublishPosts`).

**A role is the account's as its session last read it.** A session reads its account again
every five minutes, and at once on `/dashboard` (src/app/sign-in/NOTES.md), so a promotion, a
demotion or a deletion reaches every gate below within five minutes. The gates that don't wait
read the account's row themselves, and say so where they are described.

`canEditAnySharedDoc` is the one predicate not in `role-checks.ts`, which is deliberate:
what earns a place in that file is a **client** consumer, not a subject. `canViewDocs` and
`canManageDocs` are doc predicates living there because `SiteHeader` needs them in the
browser; nothing client-side asks who may edit a `SHARED` doc without a byline, and both
halves of that rule (`canUserEditDoc`'s SHARED branch and `editableDocsFor`'s carve-out) are
in `doc-authz.ts`, so it sits with them.

**Legend for every table below.** ✅ allowed · ❌ denied · `—` the page itself is denied by
its `canManageDocs` gate, so the row can never arise · `own` only rows that user authored ·
⚠️ only with the ADMIN-only "Show all docs" checkbox (`?showAllDocs=1`) · † the action is
doc-independent, so it is callable directly but unreachable through the UI · ‡ but for the one
version a fork of this doc was made at, in a diff, for a viewer who may see that fork's history
(FORKS.md, "Who may see a doc's history"); that side of the diff has no slider.

## 1. PRIVATE & in `doc_author`

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER |
|---|---|---|---|---|---|
| Read `/doc/[slug]` | ✅ | ✅ | ✅ | ❌ | ❌ |
| Edit `/doc/[slug]/edit` | ✅ | ✅ | ✅ | ❌ | ❌ |
| Collab connection | write | write | write | ✗ | ✗ |
| See history (`canUserSeeDocHistory`: the scrub bar; a diff side's slider; MCP's `since`) | ✅ | ✅ | ✅ | ❌ | ❌ |
| Visibility / byline / slug / delete | ✅ | ✅ | ✅ | ❌ | ❌ |
| Listed in `/docs` | ✅ | ✅ | ✅ | — | — |
| Edit link in `/docs` | ✅ | ✅ | ✅ | — | — |
| Annotate | ✅ | ✅ | ✅ | ❌ | ❌ |
| Open annotation ydoc | ✅ | ✅ | ✅ | ❌ | ❌ |
| Delete/restore **any** annotation | ✅ | own | own | own | own |
| Listed in `/annotations` | ✅ | ✅ | ✅ | — | — |
| Create doc link | ✅ | ✅ | ✅ | ❌ | ❌ |
| Side-by-side | ✅ | ✅ | ✅ | ❌ | ❌ |
| Diff, as it is now (`/diff`; the other side must be readable too) | ✅ | ✅ | ✅ | ❌ | ❌ |
| Diff at a version | ✅ | ✅ | ✅ | ❌ | ❌ |
| Fork, as it is now | ✅ | ✅ | ✅ | ❌ | ❌ |
| Fork at a version | ✅ | ✅ | ✅ | ❌ | ❌ |

## 2. PRIVATE & not in `doc_author`

The table the whole rule exists to produce: a `PRIVATE` doc is invisible to everyone but its
byline, role notwithstanding.

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER |
|---|---|---|---|---|---|
| Read `/doc/[slug]` | ❌ | ❌ | ❌ | ❌ | ❌ |
| Edit `/doc/[slug]/edit` | ❌ | ❌ | ❌ | ❌ | ❌ |
| Collab connection | ✗ | ✗ | ✗ | ✗ | ✗ |
| See history (`canUserSeeDocHistory`: the scrub bar; a diff side's slider; MCP's `since`) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Visibility / byline / slug / delete | ❌ | ❌ | ❌ | ❌ | ❌ |
| Listed in `/docs` | ⚠️ | ❌ | ❌ | — | — |
| Edit link in `/docs` | ❌ | ❌ | ❌ | — | — |
| Annotate | ❌ | ❌ | ❌ | ❌ | ❌ |
| Open annotation ydoc | ❌ | ❌ | ❌ | ❌ | ❌ |
| Delete/restore **any** annotation | ✅† | own | own | own | own |
| Listed in `/annotations` | ❌ | ❌ | ❌ | — | — |
| Create doc link | ❌ | ❌ | ❌ | ❌ | ❌ |
| Side-by-side | ❌ | ❌ | ❌ | ❌ | ❌ |
| Diff, as it is now (`/diff`; the other side must be readable too) | ❌ | ❌ | ❌ | ❌ | ❌ |
| Diff at a version | ❌ | ❌ | ❌ | ❌ | ❌ |
| Fork, as it is now | ❌ | ❌ | ❌ | ❌ | ❌ |
| Fork at a version | ❌ | ❌ | ❌ | ❌ | ❌ |

## 3. SHARED & in `doc_author`

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER |
|---|---|---|---|---|---|
| Read `/doc/[slug]` | ✅ | ✅ | ✅ | ✅ | ❌ |
| Edit `/doc/[slug]/edit` | ✅ | ✅ | ✅ | ❌ | ❌ |
| Collab connection | write | write | write | read-only | ✗ |
| See history (`canUserSeeDocHistory`: the scrub bar; a diff side's slider; MCP's `since`) | ✅ | ✅ | ✅ | ❌ | ❌ |
| Visibility / byline / slug / delete | ✅ | ✅ | ✅ | ❌ | ❌ |
| Listed in `/docs` | ✅ | ✅ | ✅ | — | — |
| Edit link in `/docs` | ✅ | ✅ | ✅ | — | — |
| Annotate | ✅ | ✅ | ✅ | ✅ | ❌ |
| Open annotation ydoc | ✅ | ✅ | ✅ | ✅ | ❌ |
| Delete/restore **any** annotation | ✅ | own | own | own | own |
| Listed in `/annotations` | ✅ | ✅ | ✅ | — | — |
| Create doc link | ✅ | ✅ | ✅ | ✅ | ❌ |
| Side-by-side | ✅ | ✅ | ✅ | ✅ | ❌ |
| Diff, as it is now (`/diff`; the other side must be readable too) | ✅ | ✅ | ✅ | ✅ | ❌ |
| Diff at a version | ✅ | ✅ | ✅ | ❌ | ❌ |
| Fork, as it is now | ✅ | ✅ | ✅ | ❌ | ❌ |
| Fork at a version | ✅ | ✅ | ✅ | ❌ | ❌ |

## 4. SHARED & not in `doc_author`

The only table where a role, rather than a byline, decides editing — see "Two known
inconsistencies" below, both of which are visible here.

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER |
|---|---|---|---|---|---|
| Read `/doc/[slug]` | ✅ | ✅ | ✅ | ✅ | ❌ |
| Edit `/doc/[slug]/edit` | ✅ | ✅ | **❌** | ❌ | ❌ |
| Collab connection | write | write | **read-only** | read-only | ✗ |
| See history (`canUserSeeDocHistory`: the scrub bar; a diff side's slider; MCP's `since`) | ✅ | ✅ | ❌ | ❌ | ❌ |
| Visibility / byline / slug / delete | ✅ | ✅ | ❌ | ❌ | ❌ |
| Listed in `/docs` | ✅ | ✅ | **❌** | — | — |
| Edit link in `/docs` | ✅ | ✅ | ❌ | — | — |
| Annotate | ✅ | ✅ | ✅ | ✅ | ❌ |
| Open annotation ydoc | ✅ | ✅ | ✅ | ✅ | ❌ |
| Delete/restore **any** annotation | ✅ | own | own | own | own |
| Listed in `/annotations` | ✅ | ✅ | **✅** | — | — |
| Create doc link | ✅ | ✅ | ✅ | ✅ | ❌ |
| Side-by-side | ✅ | ✅ | ✅ | ✅ | ❌ |
| Diff, as it is now (`/diff`; the other side must be readable too) | ✅ | ✅ | ✅ | ✅ | ❌ |
| Diff at a version | ✅ | ✅ | ❌ ‡ | ❌ | ❌ |
| Fork, as it is now | ✅ | ✅ | ✅ | ❌ | ❌ |
| Fork at a version | ✅ | ✅ | ❌ | ❌ | ❌ |

## Wiki pages ([WIKI.md](WIKI.md))

A wiki page is a doc with an address, so the four tables above hold for it, with `PUBLIC`
read as `SHARED`, but where these say otherwise. Two namespaces: a person's,
`/wiki/@<slug>/…`, and the commons', `/wiki/commons/…`.

| | A person's page, `/wiki/@x/…` | A commons page, `/wiki/commons/…` |
|---|---|---|
| Create | `x`, with `canManageDocs` and a slug not made from their email | ADMIN or EDITOR |
| Read | by visibility: `PRIVATE`, its byline; `SHARED`, `canViewDocs`; `PUBLIC`, anyone | the same, but never `PRIVATE` |
| Edit | its byline only, and `x` is always on it | its byline, plus ADMIN and EDITOR: the `SHARED` rule |
| See history | as Edit (the interim rule, "Who may see a doc's history"), with its fork-point exception ‡ | as Edit, with the same exception ‡ |
| Change visibility | `x` may raise it, and to `PUBLIC` only as an ADMIN or EDITOR; its byline and ADMIN may lower it | as for any doc, within `allowedVisibilities`; to `PUBLIC`, an ADMIN or EDITOR alone |
| Create, fork into the wiki, or move in, as `PUBLIC` | `x` as an ADMIN or EDITOR | ADMIN or EDITOR |
| Byline | its byline, which may add to it; `x` stays on it | as for any doc |
| Rename within the namespace, revert, or delete a past address | its byline | its byline, plus ADMIN and EDITOR |
| Move to another namespace, or out of the wiki | `x` alone: into the commons as an ADMIN or EDITOR, or out | an ADMIN or EDITOR on its byline: into their own namespace, or out |
| Delete or restore | `x` alone | its byline, plus ADMIN and EDITOR |
| Claim a held commons name (`Front Page`, `About`, `New Account Welcome`), creating, renaming or restoring | — (a person's namespace holds none) | ADMIN or EDITOR |
| Listed in `/docs` | never: the wiki table, `/wiki/special/pages`, lists wiki pages | never |

- **`x`'s powers are judged by their account as it is now**: raising, deleting, restoring,
  moving out and claiming in `@x` read `x`'s row again (`ownerWhoCanAct`), so a deleted or demoted owner
  loses them at once, whatever their session's role says. A bot has no namespace.
- **Making a page `PUBLIC` is an ADMIN's or EDITOR's** (`canMakePagesPublic`), and on a person's
  page its owner's as well, so an AUTHOR's pages go as far as `SHARED`. Every write that can
  raise something to `PUBLIC` reads the actor's row again (`requireCanMakePublic`), so a demoted
  EDITOR loses it at once too. Whoever may set a page's visibility may lower one that is
  `PUBLIC`, and a page that keeps `PUBLIC` through a move or a restore is not raised.
- **No page moves from one person's namespace to another's**: leaving `@x` is `x`'s and entering
  `@y` is `y`'s. `y` forks it instead.
- **ADMIN may lower a person's page, and do nothing else to it**, from the wiki table or
  MCP's `manage`; the editor is still its byline's.
- **Reading `PUBLIC` is the wiki read rule** (`canReadWikiDoc`, `readableWikiDocsWhere`), which
  only the wiki's routes, `/doc/<slug>`'s redirect to them, and the namespace lists ask. Every
  other gate on a doc is built on `canUserReadDoc`, which refuses a signed-out reader and a
  COMMENTER a `PUBLIC` page as it does a `SHARED` one: the collab token, replay, annotations,
  tags, diffs, side-by-side, search and MCP. A signed-out reader or a COMMENTER gets the
  public render of the text alone.
- **Wherever a doc is looked up, a viewer who can't read a wiki doc gets the answer for a
  missing doc**, never Forbidden: its address, `/doc/<slug>` and its `/edit` and `/slug`,
  side-by-side, the link preview, the diff gate and forking. Routes that take only an id
  still tell the two apart (TODO.md, "Some refusals still tell a wiki page from a missing
  doc").

## Axis-independent — neither visibility nor byline applies

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER | signed out |
|---|---|---|---|---|---|---|
| Create a doc | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `/posts`, `/comments` (page) | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `/posts` + `/comments` rows | all | all | own | — | — | — |
| Edit post / post history | ✅ | ✅ | own | ❌ | ❌ | ❌ |
| Draft a post from a doc they can edit | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| Publish, republish, schedule a post (and from a doc they can edit) | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Unpublish, cancel a schedule, delete, restore a post | ✅ | ✅ | own | ❌ | ❌ | ❌ |
| `/users`, `/users/[id]/slug` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `/email-collisions` (read, mark reviewed) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `/ydoc-debug`, `/api/ydoc/*` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `/dashboard`, `/welcome` | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Read a published post, submit a comment | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/join-codes` (read, mint, revoke a card or a batch), `/join-codes/print` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Mint, print or revoke join cards (`scripts/join-codes/mint.ts`) | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Use a join card (`/join/<code>`, `/join/confirm`) | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |

**A join card is used signed out, or not at all** (docs/EMAIL.md §10): it makes a new AUTHOR
account and never changes an existing one, so a viewer with a session gets no form and its
POST refuses them. **Minting, printing and revoking ask the account row as well as the
session** (`src/lib/join-codes/cards.ts`), for the table, its print route and the script alike,
so an ADMIN demoted in the last five minutes mints nothing; the print route asks for itself,
since no page's gate covers a Route Handler. **`/welcome` shows the commons page `New Account Welcome` under the wiki
read rule for its viewer**, so a `SHARED` page reaches AUTHOR and AUTHORIZED accounts and a
`PUBLIC` one every account.

Two of these are worth not mistaking for doc rules. **Creating a doc** is `canManageDocs`
with no doc to scope against yet, so it sits outside all four tables. **Forking a doc** is
creating one from a doc the forker can read (`forkDoc`, `src/lib/doc-fork.ts`), which is why
an AUTHOR may fork a `SHARED` doc they can't edit and an AUTHORIZED reader may fork nothing;
at a version it also asks for the parent's history. The fork is the forker's own, `PRIVATE` or
`SHARED` as they choose, whatever the parent's (FORKS.md, "Who may fork"). **Deleting or
restoring an annotation** is `setAnnotationDeleted` (`src/lib/annotation-manage.ts`) — ADMIN
or the annotation's own author, and a `DRAFT` its author alone — and never consults the doc,
which is why that row reads identically in all four tables and why an ADMIN retains it, for a
posted annotation, even where the doc is otherwise invisible to them (the † in table 2).

## Editing what is already posted (PLAN.md §22)

Two questions, deliberately answered by two different existing gates rather than by a new
predicate.

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER | signed out |
|---|---|---|---|---|---|---|
| Edit own comment (its `Commenter` is keyed to this user) | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Edit any comment on a post | ✅ | ✅ | own posts | ❌ | ❌ | ❌ |
| See a comment's history | anyone who can see the comment — an APPROVED, undeleted one is public, so its history is too; anything else is author-or-moderator |
| Edit own annotation's body | ✅ | ✅ | ✅ | ✅ | — | — |
| Edit another's annotation body | ✅ | ❌ | ❌ | ❌ | — | — |
| Writable ydoc connection to a posted annotation | author or ADMIN; every other reader's token carries `readOnly` |
| See an annotation's history | anyone who can read the container (the same gate as the body) |

**Editing a comment is the moderation gate**, `canUserEditPost` — the one `moderateComment`
already uses. Whoever may approve, spam and delete a comment may also fix it; a moderator who
can destroy a comment outright but not correct its spelling would be a strange rule to defend.
A moderator's edit is attributed to *them* on that version, not to the commenter.

**Editing an annotation body is `requireOwnOrAdmin`**, the gate that already covers deleting
one, and deliberately not the doc's read gate. Rewording someone's words and removing them
outright are the same kind of act on the same person's work. An EDITOR who can read a doc can
do neither. This is the rule that had to be built *before* the feature: until §22e,
`canUserAccessAnnotationYdoc` handed every reader of a container a writable connection to every
annotation in it — unexploited only because no UI opened one.

**An anonymous commenter cannot edit at all.** There is no way to prove they are the same
person; the moderation gate covers fixing their typo on request, and an emailed edit link is
the honest self-service path (docs/EMAIL.md's deferred list).

**Two gaps worth knowing, both deliberate.** The inline Edit control on a public post page is
shown to the comment's author and to ADMIN/EDITOR, while the *action* also admits an AUTHOR
moderating their own post: that page is statically generated (docs/BLOG.md §2) and so cannot know
whether this viewer edits this post. A control that is absent is not a permission error, and
`/comments` reaches every row. And a *silent* edit (PLAN.md §22b) is withheld from readers but
never from moderators — `/comments` and `/annotations` show `editedAt` whatever the silence
rule says.

## A post's byline is not its doc's (PLAN.md §15d, §15i)

**Being credited on a post says nothing about rights over the doc it was published from, and
that is deliberate.** `createPostFromDoc` seeds the post's authors from the doc's byline; from
then on the two lists are edited independently, and `updatePostAuthor` will add any
ADMIN/EDITOR/AUTHOR to a post without consulting the doc at all. Credit for a published piece
is not authority over its text: a contributor may have supplied the argument, the data or the
translation; one doc may source a whole series with a different name on each part; and a
person coming off a doc's byline must not thereby lose credit for what is already published.

| On `/post/[id]/edit`, a post author who **cannot** edit the source doc | |
|---|---|
| Edit the title, byline, tags, moderation policy; delete/restore | ✅ |
| Unpublish / cancel schedule | ✅ (`unpublishPost` takes `canUserEditPost` only) |
| See the post's published content | ✅ (its stored `proseJson`, server-rendered) |
| Scrub the doc's history | ❌ `/api/doc/[id]/replay` is `canUserSeeDocHistory`-gated, which is `canUserEditDoc`'s answer (FORKS.md, "Who may see a doc's history") |
| Publish / republish / schedule | ❌ `publishPostFromDoc` requires `canUserEditDoc` too, after `canPublishPosts` |

A post author who **can** edit the source doc still publishes only as an ADMIN or EDITOR
(`canPublishPosts`, PLAN.md §38). An AUTHOR on both bylines scrubs the doc's history and
finds every publishing control disabled, with "An editor publishes posts." on it; an editor
publishes the draft, and needs to be able to edit the doc to do so.
| See the doc's tags offered for carrying across | only if `canUserReadDoc` (see Tags, below) |
| Reach the doc itself | as far as `canUserReadDoc` allows, and no further |

The two doc-side questions are **separate and both get asked**: `canUserReadDoc` decides what
may be *shown* about the doc (its title as a link, its tags in §20m's offer), and
`canUserEditDoc` decides what may be *done* with it (scrub, publish). A PRIVATE doc answers
no to both for anyone off its byline, ADMIN and EDITOR included (DOCS.md, "Roles and visibility"); a SHARED doc answers
yes to the first for anyone with `canViewDocs`, which is why a post author usually does see
the tag offer and usually does not see the scrub bar.

**Rejected:** making the post byline *mean* "may publish this", by filtering
`updatePostAuthor`'s eligible set to the doc's editors. That collapses credit into authority
and loses every case above. PLAN.md §15i records it.

## Two known inconsistencies

Both are live decisions rather than bugs, recorded so the tables aren't mistaken for a
coherent design they don't quite have.

**`/docs` and `/annotations` scope on different rules.** In table 4, an AUTHOR on a `SHARED`
doc they don't author is absent from `/docs` but present in `/annotations`. `/docs` scopes on
`canEditAnySharedDoc` (roughly "who may manage this"), `/annotations` on `canUserReadDoc`
(roughly "who may see this doc's content") — the latter because `/annotations` selects
`doc.proseJson` and renders an excerpt as its Quote column, making it a content boundary.
Each rule is defensible alone; together they are arbitrary, and aligning them means choosing
one for both.

**`canEditAnySharedDoc` is what makes table 4's edit rows differ from table 2's.** The three
bolded ADMIN/EDITOR cells are the only places a role, rather than a byline, still decides doc
editing. If the rule became "editing a doc always requires a byline; visibility governs
reading only", table 4's edit rows would collapse onto table 2's, `canUserEditDoc` would
reduce to a plain `DocAuthor` lookup with no visibility read, and this predicate would be
deleted outright rather than merely renamed. Not decided.

## A live document connection is checked once

Every table here describes what a gate allows when it runs. For a live collab connection (the
doc editor, a reading view's live updates, an annotation body) the gate runs once: when the
token is minted and the document authenticates on the collab server. From then on the
connection keeps the access it was granted, writable included, until its socket closes. So
removing someone from a `PRIVATE` doc's authors, switching a doc from `SHARED` to `PRIVATE`,
demoting a role, deleting a user or signing out reaches that viewer's open connections only
when they reconnect.

This is a second lag, on top of a session's (src/app/sign-in/NOTES.md). That one delays a
change to an account, its role or its deletion, by five minutes at most, until the session next
reads the account. This one has no such bound, and delays every kind of revocation, byline and
visibility included, even though page loads and actions read those fresh from the database on
every request. TODO.md, "A live collab connection keeps its access after the viewer loses it",
has the details and the probable fix.

## Files (PLAN.md §19)

**An uploaded file carries docs' visibility model, with its own predicates.** `StoredFile`
reuses the `DocVisibility` enum — PRIVATE/SHARED already means one thing site-wide, and a
third word would be a UI regression — but `canViewFiles`/`canManageFiles`/`canManageAnySharedFile`
are stated independently of their doc counterparts rather than delegating to them. Same role
sets today; the separation exists so the two can diverge without one silently dragging the
other, which is the reasoning `canManageDocs` vs. `canManagePosts` already records.

**A file's listed users are its owners, not its authors.** The join table is `file_owner`
(`FileOwner`), not `file_author`, and `/files`' column is Owner(s) — nobody listed on an
uploaded PDF wrote it. The list is seeded with whoever uploaded the file and is editable
afterwards, and what it grants is control plus read access to a PRIVATE file. Everywhere
below, read "in `file_owner`" for the doc tables' "in `doc_author`"; `doc_author` and
`post_author` keep their name because a doc's or post's listed users really did write it.

The four tables above therefore apply to files as written, with these substitutions and one
structural difference:

| Doc rule | File equivalent |
|---|---|
| Read `/doc/[slug]` | Read `/pdf/[slug]` and `/files/[slug]`, download via `/files/[slug]/download`, fetch bytes from `/api/files/…` |
| Edit `/doc/[slug]/edit` | **No equivalent** — a file has no editable content |
| Visibility / owners / slug / delete | `canUserManageFile` (`src/lib/file-manage.ts`), on the file's manage page (`/files/<id>/manage`, docs/PDF.md §14), which opens a deleted file to restore it, and through the MCP server's `manage` (docs/MCP.md §12). A deleted file's slug can't be changed until it is restored |
| Listed in `/docs` (+ ADMIN "Show all docs") | Listed in `/files` (+ ADMIN "Show all files") |
| Annotate | Annotate — same `Annotation` row, same DRAFT privacy, same delete rule (`setAnnotationDeleted`) |
| Collab connection | Presence only, and **always read-only** (`/api/file/[id]/token`) |

Three consequences worth stating plainly, because they are what the user-facing rule asked for:

- **A file is readable by more people than `/files` is.** Reading one is `canViewFiles`
  (which includes AUTHORIZED); the *table* is `canManageFiles` (which does not). So a
  download link has to land somewhere gated on the file, never on `/files` — hence
  `/files/[slug]` (PLAN.md §19).
- **An AUTHOR sees only their own files**, PRIVATE *and* SHARED, because
  `canManageAnySharedFile` is ADMIN/EDITOR — exactly as `/docs` behaves.
- **The bytes route answers 404, not 403**, to someone who may not read a PRIVATE file.
  Whether such a file exists is itself something its non-owners shouldn't learn, and unlike
  `/pdf/[slug]` (which shows a visible Forbidden, matching `/doc/[slug]`) that route is
  reachable by guessing an id.

`/annotations` lists annotations on **both** containers, each scoped by its own read rule.
That it can see PDF annotations at all is one of the reasons they are Postgres rows rather
than entries in a per-file ydoc (PLAN.md §19).

**A file's versions** ([PDF.md](PDF.md) §13). A file can be given new bytes, which become
its next version: uploaded, it waits as a candidate at its own address, and is then promoted
to be the latest, or abandoned.

| Act | Who may | Where it is asked |
|---|---|---|
| Read any version of a file: the latest, an earlier one, a candidate, or the page an abandoned one's address answers with | Whoever may read the file (`canUserReadFile`) | `/pdf/[slug]/v/[n]`, `/files/[slug]/v/[n]`, the bytes route, MCP's `read` |
| Upload a new version | Whoever may manage the file (`canUserManageFile`), **and a bot whose person may** (`canUserUploadFileVersion`) | `assertMayUploadVersion` in `src/lib/file-ingest.ts`, for `PUT /api/files/[id]` and `POST /api/mcp/files?versionOf=` |
| Promote a candidate, or abandon one | Whoever may manage the file (`canUserManageFile`), and no bot by its person's place | `promoteFileVersion` / `abandonFileVersion` in `src/lib/file-manage.ts` |
| See a file's versions section on its manage page: the upload, a candidate's two acts and what a promotion would do, its page map, the notes and link parts still on each earlier version, and each carry that was run | Whoever may manage the file | `/files/[slug]/manage`'s gate (`canUserManageFile`); the viewer's version list is the reading half alone, the same for every reader |
| Write a note or a link part on a version | Whoever may annotate the file, on the latest or an earlier version, never on a candidate or an abandoned one | `assertCaptureVersion` in `src/lib/file-version-data.ts` |
| Build a version's page map, which says it holds the same text as the version before it, and open the map's page | Whoever may manage the file. The page shows Forbidden to a reader who may not | `buildFileVersionMap` in `src/lib/file-manage.ts`, for `POST /api/files/versions/[versionId]/map`; `/pdf/[slug]/v/[n]/map` |
| Answer a run of sheets on a page map: accept it or decline it | Whoever may manage the file, while the version is a candidate and after its promotion | `answerFileVersionMapRun` in `src/lib/file-manage.ts` |
| Run the bulk carry, at a promotion or afterwards, and see what it would move | Whoever may manage the file. It moves **everyone's** posted notes and minted link parts that place themselves | `promoteFileVersion`'s `carry`; `previewCarryAtPromotion` (for `GET /api/files/versions/[versionId]/promotion-carry`), `previewCarryFromVersion` and `carryFromVersion` in `src/lib/file-anchor-move.ts` |
| Show or hide the moves of one carry together | Whoever may manage the file | `setCarryHidden` in `src/lib/file-anchor-move.ts` |
| Move one note or link part forward, by a suggestion or by hand | **Its author, or the person a bot author works for**, who can read the file. No manager and no ADMIN by that role | `requireOwnNote` in `src/lib/file-note-move.ts`, for `moveNote` |
| Mark a note as staying on its version, or take the mark off | The same, and only while the note is on a version that is not the latest | `requireOwnNote`, for `setNoteStays` |
| Show or hide one move of a note, a carry's included | The same | `requireOwnNote`, for `setNoteMoveHidden` |

- **A version has no visibility, owners or deletion of its own**, so there is no second read
  rule to keep in step with the file's. A candidate is readable by everyone who may read the
  file: the version list marks it as one, which is all a reader needs.
- **A bot borrows its person's place among a file's owners for the upload of a version, and
  for nothing else.** `canUserManageFile` is asked a second time with the person's id and the
  bot's own role, so the bot never borrows their role, and one whose role can't manage files
  uploads nothing. Otherwise a file its person uploaded in the browser would refuse the bot
  that corrected its text. It can so upload to a PRIVATE file it can't read; it still can't
  read it, or promote what it uploaded.
- **Promoting and abandoning are refused while the file is deleted**, and so is an upload. A
  candidate waits with its file. So do building a map, answering a run of sheets and a
  carry.
- **Moving one note is its author's alone, whatever the mover's role.** A manager of the
  file moves everyone's notes at once, by a carry of what places itself, and nobody's one at
  a time: whether a note still applies to a revised text is its author's to say. An ADMIN
  is no exception, since no role curates other people's notes.
  - **A bot's notes are its person's to move** (`user.works_for_user_id`), and a bot given
    to another person takes its notes to them. A bot's DRAFT, and a part of a link the bot
    has open, stay the bot's alone, as a DRAFT is its writer's (ANNOTATIONS.md).
  - **Whoever moves a note must be able to read the file.** A note whose author is gone or
    can no longer read the file is moved by a carry or not at all.
  - **A "stays here" mark is told only to whoever may take it off.** Other readers see the
    note listed as any note on that version is.
  - **A deleted note, and a part of a deleted link, are moved once restored**, and a move of
    one is refused until then.
- **A carry moves no DRAFT, no deleted note, no part of an open or deleted link and no note
  marked as staying.** Each waits for its author.
- **A file the uploader can't read answers 404** to an upload, and one they can read and not
  manage 403, as the bytes route keeps a PRIVATE file's existence from its non-owners.

## Tags ([TAGS.md](TAGS.md))

**A term is vocabulary; an assignment is one person's act of tagging.** The two have
different owners and therefore different rules, and conflating them is the mistake this
section exists to prevent — a term belongs to the site, an assignment belongs to whoever made
it.

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER | signed out |
|---|---|---|---|---|---|---|
| See a chip on something you can already read | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/tag/[slug]` (the page itself) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Create a term | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| Apply a term to an object you may read | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| Remove **your own** tag | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| Remove **anyone's** tag | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Rename a term / change its URL | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Delete or restore a term | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| `/tags` (the admin table) | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |

**Chips are as private as the thing they are on, structurally.** `TagChips` is rendered
from inside a page that has already run its own gate — `canUserReadDoc`, `canUserReadFile`,
`publishedPostWhere` on the public post page, ownership-or-`canEditAnyPost` on
`/post/[id]/edit` — and takes a resolved target rather than a slug, so there is no way to
mount it on a surface that hasn't gated first. It deliberately runs no second check of its
own: a second gate is a second thing that can disagree with the first.

**One surface shows one object's tags on *another* object's page, and it needs a second,
narrower gate** (PLAN.md §20m). `/post/[id]/edit`'s source-doc tag offer lists the doc's
terms for carrying across, and the paragraph above does not cover it: the premise
there is that the page's own gate is the right one, and here it is not. A post author need
not be an author of the doc the post was made from, so inheriting ownership-or-
`canEditAnyPost` would disclose a PRIVATE doc's terms to whoever holds the post's byline.
The page runs `canUserReadDoc` as well, and renders an empty offer when it fails — the
**conjunction** of the two objects' read rules, which is how PLAN.md §20i said cross-container
visibility should resolve when it first came up.

*Applying* one of those terms needs no doc-read at all: `canUserTagTarget(post)` alone, since
a term carries no visibility of its own and the picker already offers every term site-wide.
What the doc's gate protects is the disclosure of **which** terms are on that doc.

**One surface reaches the chips by a different path, and it is gated differently.** The doc
editor's Settings panel (`/doc/[slug]/edit`) renders `TagStrip` directly, fed by
`loadTaggerState` rather than by `TagChips`' server-side read — so its chips are gated by
`canUserTagTarget`, the *tag* rule, on top of the edit gate the page itself already ran. That
is stricter than the read rule above, never looser: `canUserTagTarget` is "you may tag what
you may read, plus a role floor", so anything it returns was readable anyway. Worth knowing
because the paragraph above is about `TagChips`, and this surface does not go through it.

**`/docs` and `/files` show each row's tags, and withhold them where listing is wider than
reading** (TAGS.md, "The Tags column"). Their Tags column reads chips from the
`doc_tag_summary`/`file_tag_summary` views rather than through `TagChips`, so the table's own
row scoping is the gate — and every row either table lists by default is one its viewer may
read. The ADMIN-only "Show all docs"/"Show all files" override is the exception: it lists
PRIVATE objects the admin may not read, and those rows get no tags at all — not in the cell,
not in the page's data — and Tags does not sort while the override is on, since an order by
tags would hint at what the cells withhold. The override still shows those rows' title, byline and annotation count; which terms
are on them is the disclosure that stays with the object's read gate, as above. The tables'
bulk **+ tag** reaches the same rows and no others: tagging follows reading, so a row only the
override lists is dropped from the run, and `canUserTagTarget` refuses it per row on the server
regardless (TAGS.md, "Tagging from /docs and /files").

**`/tag/[slug]` is three queries, not one UNION.** Each per-type section wears the
predicate that already governs its own type, so the PRIVATE-doc rule in tables 1–4 holds
there unchanged, ADMIN and EDITOR included. An interleaved timeline would mean
re-implementing three permission models in one query — the easiest leak to write and the
hardest to see, since a wrong answer looks exactly like a right one. The counts each section
shows come from those filtered queries and **never** from the `tag_metrics` view, which
counts everything live and has no viewer.

**An unpublished post is taggable, and `/tag/[slug]` is what contains it** (PLAN.md §20l).
A draft or scheduled post may be tagged by whoever may edit it, because tagging is most
useful while a piece is being written. What that would leak is the *browse* page, so that is
where the filtering lives: `readablePostWhere(userId, role)` in `src/lib/post-status.ts` is
`publishedPostWhere()` ORed with the unpublished posts this viewer may edit, and both the tag
gate (`canUserTagTarget`) and the post section of `/tag/[slug]` call it, so they cannot drift.
A signed-out reader still sees published posts only. Rows that are not published link into
`/post/[id]/edit` and carry a `draft`/`scheduled` marker, since neither has a public URL that
answers. `/search` is the third surface on this predicate (docs/FULLTEXT.md §2), for the same
reason and with the same markers. Nothing else moved onto it — the landing page, the
archives, RSS and `/yyyy/mm/dd/slug` stay on `publishedPostWhere()`, which is what keeps
"published" meaning one thing.

| Permission | ADMIN | EDITOR | AUTHOR (on the byline) | AUTHOR (not on it) | AUTHORIZED | signed out |
|---|---|---|---|---|---|---|
| Tag a **published** post | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Tag a **draft/scheduled** post | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| See it listed on `/tag/[slug]` | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |

**Tagging requires a signed-in AUTHORIZED account on every surface — including posts.** §20d
frames the rule as "applying a tag follows the permission to annotate that surface", and read
literally that would open post-tagging to COMMENTER and to signed-out visitors, since
commenting on a published post is open to both. That is not what it means. A tag is
curatorial where a comment is conversational: it changes what a term denotes and what
`/tag/[slug]` lists, for everyone. So all three surfaces take the same role floor, and
`canUserTagTarget` ANDs it with the object's own read gate. **Recorded as a judgment call**,
not a reading — §20d's wording admits the looser interpretation and this deliberately
declines it.

**Who may mint a term is PLAN.md §20j-1, and this is the answer.** Creating a term is the
same permission as applying one, so AUTHORIZED users grow the vocabulary. The alternative —
AUTHORIZED users apply only existing terms, AUTHOR+ mint new ones — trades friction for
curation and is a one-line change in `role-checks.ts` plus a branch in `createTag`. Worth
making the moment the vocabulary shows drift rather than growth; not worth pre-empting.

**`/tags` sets the same bar as every other admin table** (`canManageDocs`, AUTHOR and up)
rather than matching `canApplyTags`. An AUTHORIZED user who may create and apply terms
still cannot open the table — they reach the vocabulary through the tagger's picker and
through `/tag/[slug]`. Inventing a seventh visibility tier for one listing would be a UI
regression before it was a security improvement.

**A term carries no visibility of its own.** The tagger's picker offers every live term to
anyone who may tag anything, unfiltered — knowing that "Epistemology" exists reveals nothing
about what has been tagged with it. Everything that *would* reveal something is behind the
per-type sections above.

**Deleting a term is a soft delete that keeps its assignments.** Every reader filters on the
term's own `deleted_at`, so a deleted term draws no chips and answers no `/tag/[slug]`,
while the record of who applied it to what survives for a restore to bring back. Deleting the
*object* instead cascades its anchors away outright — an anchor pointing at a deleted doc is
unreachable, not merely stale.

## Quoting into a comment (PLAN.md §23e)

Every other gate in this file asks *may this viewer read X*. A quotation needs a different
question, because it copies the quoted words into a comment body that renders to everyone who
can see the comment:

> **You may quote into a comment only what everyone who can see that comment may already
> read.**

Not "what the quoter may read". The gate is on the **host surface's audience**, and today the
only host is a published post's comment thread, whose audience is the public — so the rule is
"is the target public", asked of the resolved target by `canQuoteTargetInto` in
`src/lib/comment-quote-authz.ts`, at post time and again at render (a target can stop being
public after it was quoted; the words stay, the citation degrades).

| Target | Admitted into a public post's comments? |
|---|---|
| The host post; any other **published** post | ✅ |
| A comment that is `APPROVED` and not deleted, on a published post | ✅ |
| A `PENDING` or `SPAM` or deleted comment | ❌ — not public yet, or no longer |
| A `StoredFile` | ❌ until §19 grows a publicly-readable tier |
| A doc, `PRIVATE` or `SHARED` | ❌ — there is no public doc tier (DOCS.md, "Roles and visibility") |
| A wiki page, `PUBLIC` included | ❌ — `PUBLIC` is read only on the wiki's routes ("Wiki pages", above); quoting one is deferred (WIKI.md) |
| An annotation body | ❌ — it lives on a doc or a file, and inherits the above |

Two consequences. The doc, file and annotation arms of `comment_quote_anchor`'s arc have no
writer — the columns exist because the envelope is shared, the gate keeps them empty. And
**anonymous commenters may quote**: the audience rule makes a leak structurally impossible,
and the existing rate limit and moderation cascade govern abuse.

**A comment as an anchor *target*** (the fifth arc leg, on all three anchor tables) reads by
`canUserReadComment` in `src/lib/comment-authz.ts`: public when `APPROVED`, undeleted and on a
live post; otherwise its own author's and the post's moderators'. `canUserTagTarget` wears it
for the `comment` arm; nothing tags a comment yet.

## Anchored links (docs/ANCHORED_LINKS.md)

**A link is one person's act of pointing, and pointing claims nothing about the target.**
That is what separates its rules from tags: a tag is curatorial (it changes what a term
denotes, for everyone) and takes a role floor; a link is a pointer that only its recipients
ever see, so its create rule is the annotate precedent — signed in, plus the target's own
read gate, and nothing else.

| Permission | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER | signed out |
|---|---|---|---|---|---|---|
| Add a passage you may read to your draft | ✅ | ✅ | ✅ | ✅ | ❌* | ❌ |
| See / edit / mint / discard **your own** draft | ✅ | ✅ | ✅ | ✅ | ❌* | ❌ |
| Reopen, add to, remove from, reorder **your own** minted link (live; never to zero passages) | ✅ | ✅ | ✅ | ✅ | ❌* | ❌ |
| Edit **someone else's** minted link, whatever the role | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Name, rename or un-name **your own** link, draft or minted (the tray; `/links` too where you may browse it) | ✅ | ✅ | ✅ | ✅ | ❌* | ❌ |
| Rename **someone else's** minted link (`/links`) | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| See **someone else's** unminted draft | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Follow a minted link (per readable target) | ✅ | ✅ | ✅ | ✅ | ❌* | ❌ |
| Browse `/links` (your own links, plus minted links with a target you may read) | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| Delete / restore **your own** minted link | ✅ | ✅ | ✅ | ✅† | ❌* | ❌ |
| Delete / restore **someone else's** minted link | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Delete a draft from `/links` (rather than discarding it from the tray) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |

\* By inheritance, not by a link rule: `addAnchoredLinkPart` has **no role floor of its
own** — the target's read predicate is the whole gate — but both reading routes gate on
`canViewDocs`/`canViewFiles` (AUTHORIZED+), so a COMMENTER can reach no surface that
creates or follows a link today. If those floors ever move, links move with them for free;
that is the design, not an accident.

† The action permits it (`canUserDeleteAnchoredLink` has no role floor for the creator,
matching `addAnchoredLinkPart`), but `/links` is `canManageDocs`-gated like every admin
listing, so an AUTHORIZED user has no surface from which to invoke it today.

**A name is presentation, not a passage.** Renaming takes the delete rule's shape —
the creator at any stage, or a moderator once the link is minted, never on a deleted row
(`canUserRenameAnchoredLink`) — rather than editing's creator-only one, because the reason
editing is the creator's alone (a passage added by someone else would put *their* reading
into the creator's link) does not reach a retitle. The name rides the filtered follow
view, so a viewer who may read none of the link's targets never sees it, on any surface
(docs/ANCHORED_LINKS.md, "Naming a link").

**Editing a minted link is the creator's alone, and live** (docs/ANCHORED_LINKS.md, "Editing
a minted link"). Reopening puts the link back in its creator's tray — one open link per
creator, draft or reopened, by the partial unique index — and every add, remove and reorder
lands on the row recipients are already following; nothing is staged, and the URL never stops
resolving. There is no moderator arm, unlike delete: the tray is per creator, and a passage
added by anyone else would put *their* reading into the creator's link. Two rules keep live
editing honest: a minted link never drops to zero passages (the last remove is refused, with
"delete the link instead"), and a soft delete closes any edit in progress. Adding a passage
still wears the target's own read gate, exactly as for a draft.

**`/links` lists by readability, and its cells filter per target.** A row is a link the
viewer created (their own draft included) or a minted link *some* anchor of which points
into a doc or file they may read — the follow filter as a `where`, restated in
`src/app/links/page.tsx` the way `/annotations` restates the doc and file read rules.
Readability rather than manage-ability bounds the listing because the cells show
`quoted_text`, and so does the free-text search, or `?q=` would probe quotes the viewer
cannot see. Within a listed row an unreadable target is omitted without acknowledgment,
exactly as the banner omits it. There is no ADMIN "Show all" override. Deleting is a soft
delete by the creator or ADMIN/EDITOR (`LINK_MODERATOR_ROLES`, the same two roles as
`canCurateTags`, stated independently); a deleted link 404s for everyone until restored.
A draft is never deleted from the table — the tray's Discard is its one exit.

**Review later — the Owners dropdown's disclosure (added 2026-09-08).** `/links`' Owners
filter lists the **distinct creators of the rows the viewer may list** rather than `/files`'
byline-eligible set, on two arguments made quickly and not yet re-examined: a link's creator
has no role floor, so the eligible set would omit AUTHORIZED creators; and offering every
account would hand an AUTHOR the site's whole user list. The claim to check is that the
scoped list shows no name the Created by column doesn't already — it is drawn from the
viewer scope alone (own links plus minted-and-readable), *including soft-deleted links*, so
a creator whose every listed link is deleted appears in the dropdown while "Show deleted" is
off, one toggle before the column would show them. Also worth a second look: the filter
carries user **slugs** in the querystring (as `/docs` and `/files` already do), and the
`?user=<id>` deep link narrows by creator *id* with no slug allowlist. Neither widens the
scope — both are ANDed under it — but this section's rows were written before the control
existed, and none of them names it.

**Following is a per-target read filter with silent omission — a recorded deviation from
§20i's conjunctive default.** §20i pre-declared that a cross-container reference is
"visible only if every target is"; anchored links deliberately decline that.
`anchoredLinkForViewer` rebuilds each target from the arc and wears its existing predicate
(`canUserReadDoc`, `canUserReadFile` — so a PRIVATE doc keeps its no-admin-bypass by
inheritance), and a group whose target is unreadable, deleted, or of a kind the writer
never produces is omitted with **no acknowledgment**: no placeholder, no count. The
rationale (docs/ANCHORED_LINKS.md, "Following a link"): §14c's conjunctive precedent
protects a surface that *jointly renders* two documents, while a link's groups are
independent pointers like `/tag/[slug]`'s three sections — and silent omission leaks
nothing, since "references something I can't see" and "references nothing else" are
indistinguishable. `?sel=` grants nothing: a link naming a PRIVATE doc still meets that
doc's own Forbidden page.

**An unminted draft is its creator's alone** — `anchoredLinkForViewer` returns null for
anyone else, whatever their role, and every mutation of the tray's link (add, remove,
reorder, discard, mint, reopen, Done) scopes to `createdById` server-side. One open link per
creator, a draft or a minted link reopened for editing, is DB-enforced
(`anchored_link_one_open_per_user`, a partial unique index), so there is no picker surface
to gate.

**The banner and tray add no second check.** `AnchoredLinkBanner` renders only what the
server's filtered view handed it, from inside a page whose gate already ran — `TagChips`'
stance. The tray shows only `loadMyOpenLink()`'s answer, which is creator-scoped by the
query itself.

**The landing route routes per viewer, and its empty page names nothing.** `/link/[id]`
(docs/ANCHORED_LINKS.md, "The landing route") applies the same filter to decide the
*page*: one readable group redirects into it, several render as excerpts of the readable
groups only, none renders a page that acknowledges the link — the viewer holds its id
already — and nothing about what it points at, not a count, not a kind. An id that names
no link, a deleted link, or someone else's unminted draft is a 404, the existence rule
`anchoredLinkForViewer` already applies. `?noredirect=1` changes only whether the route
redirects; like `?sel=`, it grants nothing.

**A PDF fragment link's fragment grants nothing either**
([PDF_FRAGMENT_LINKS.md](PDF_FRAGMENT_LINKS.md)). `/pdf/<slug>#sheet=<n>&text=<words>`, or
`#p=<label>&…`, meets the PDF route's own gate exactly as a bare `/pdf/<slug>` does, and can
only name passages inside the file that gate allowed. What it does not have is a landing page:
its href carries the file's slug and the passage's words to everyone who can read the text
holding it, where an anchored link's id carries neither. The check behind its tooling reads as
the operator, so a front door that reads as a user must gate on `canUserReadFile` first. The
viewer's one such door, asking where a passage its page doesn't hold is instead
(`locateFragmentMisses`), answers a file the viewer can't read as one that holds none of the
passages.

## Highlights (docs/HIGHLIGHTS.md)

| Action | Who | Enforced in |
|---|---|---|
| Highlight a passage of a doc | Whoever may read the doc; a bot by its own reads | `assertMayHighlightDoc` in `src/lib/highlight-write.ts` |
| Highlight a passage of a note on a doc | Whoever may read the note, once it is posted; a DRAFT is not found, for its author too, and a note on a PDF is refused | `assertMayHighlightNote`, through `readableAnnotationsWhere` |
| See a highlight | Its owner alone: the person who made it, or whose bot did. No role, ADMIN included | `highlightsOf(ownerId, …)`, called for the session's person or a bot's (`highlightOwnerOf`) |
| Mark one Done, clear a doc's (its notes' with it), edit its note or color | Its owner, or one of the owner's bots | the owner in each write's `where`, `src/lib/highlight-write.ts` |

A highlight claims nothing about what it is in, so nothing about that decides who sees it; only
reading the doc or note decides who may make one. A person who loses read access keeps their rows but
no longer reaches the page that shows them.

## API tokens (docs/MCP.md §3, §21)

A token acts as its account, with that account's current role, **intersected with its
scopes**: it can never do what the account's session couldn't. Every rule above applies to it
unchanged, through the same functions; the scopes only take away.

| Scope | Allows |
|---|---|
| `read` | every read, every search, the export, a file's bytes |
| `write` | creating a doc or file (PRIVATE, its byline or owners the actor and the token's issuer, or the issuer alone), an annotation, a link or a tag; editing a doc's text and title, an annotation's body, a link's name and parts, a file's title; tagging and untagging — but not a published or scheduled post |
| `manage` | a doc's or file's visibility, slug, byline or owners, a doc's record flag; tagging a published or scheduled post; deleting and restoring a doc, file, annotation or link |

**Who connects, and as whom.** A token comes one of two ways, and one that comes through OAuth
never acts as the person who approved it:

| Way in | Started by | Acts as | Issued by | Scopes | Client |
|---|---|---|---|---|---|
| A header token, from `scripts/create-api-token.ts` | the operator, with a shell on the server | a person, or a bot | that person, or the bot's person | any of the three | `claude-code`, `claude-ai` or `other`, as issued |
| An OAuth connection from claude.ai | the person, on the consent page | one of their bots, or one made when they approve | the person approving | `read`, or `read` and `write` | `claude-ai` |
| An OAuth connection from Claude Code's `/mcp`, or from a client registered by hand | the person, on the consent page | one of their bots, or one made when they approve, for a client that is an AI agent's | the person approving | `read`, or `read` and `write` | `other`, or `claude-ai` for a client registered as claude.ai's |

- **A connection acts as a bot so that what it writes carries the bot's name**, and it reads
  only what has been shared with the bot (MCP.md §12). The consent page offers only the
  person's own bots that the check below accepts, their bot for the asking client's agent
  first, and a new bot for that agent when they have none and may have one made (below);
  `write` only when they tick it, and never `manage`.
- **Nobody issues themselves a token in the app.** Only the script mints an `mb_` secret; the
  Connections card lists and revokes.
- **A bot's token never lists `manage`**, Claude's included: what an agent reads includes text
  other people wrote, and an instruction planted there must not change who can see something.
  Only a person's own token issued for Claude Code can list it, and Claude Code then asks
  before every call (MCP.md §15).

**Bots.** A bot is an AI agent's account. It has no password, so nothing signs in as it, and it
works for one person (`user.works_for_user_id`), who issues every token it holds:

| | ADMIN | EDITOR | AUTHOR | AUTHORIZED | COMMENTER |
|---|---|---|---|---|---|
| Make a bot, move one to another person, or change the agent it is for, on `/users` | ✅ | ❌ | ❌ | ❌ | ❌ |
| Turn connections off for an account, a person's or a bot's, on `/users` | ✅ | ❌ | ❌ | ❌ | ❌ |
| Have a bot, and so connect an agent through OAuth | ✅ | ✅ | ✅ | ✅ | ❌ |
| Have a bot made for them by approving a connection from an AI agent's client | ✅ | ✅ | ✅ | ❌ | ❌ |
| The highest role a bot of theirs may have | ADMIN | EDITOR | AUTHOR | AUTHORIZED | — |
| See the Connections card on `/dashboard` | ✅ | ✅ | ✅ | ✅ | only when it lists a token |

- **Only an account with no password works for someone, and only for an account with one.** A
  CHECK on `user` keeps a bot from gaining a password, and `/users` refuses to invite one. It
  never turns an existing account into a bot either: an imported account nobody has claimed
  has no password, and it is still a person's.
- **A bot never outranks its person**, since its tokens act with its own role. `/users`
  refuses the promotion, and the check below refuses the bot's tokens while it does, so
  demoting the person takes effect at the bot's next call.
- **Moving a bot to another person revokes the tokens the previous person issued for it.**
- **A bot made by approving a connection is an AUTHOR**, whatever its person's role, named for
  its agent and their initials. An AUTHORIZED person's would outrank them, so theirs stays an
  ADMIN's to make. Its person can't rename or delete it: both stay an ADMIN's, on `/users`,
  and revoking under Connections is what ends its access (MCP.md §21, "Making it, at
  Approve").
- **A bot may be for one agent** (`user.agent`: Claude, ChatGPT or Antigravity), **and a person
  has one live bot per agent**, by a partial unique index. Making a bot, changing its agent,
  moving it and restoring it are each refused when they would make a second, naming the bot
  that holds the agent. An account with an agent has no password, by a CHECK, and is never
  invited (MCP.md §21, "A bot's agent").
- **Connections are on for every account until an ADMIN turns them off** (`user.mcp_allowed`).
  Off for a person, no token of theirs works and none of their bots', and the consent page
  offers them nothing; off for a bot, that bot's alone. Nothing is revoked, so the same tokens
  work once it is on again (MCP.md §21, "Connections turned off for an account").

**The check, on every call:**

- **A token is accepted only from its account's person**: a person's own, or the person a bot
  works for, while the bot ranks no higher than them and they aren't a COMMENTER (MCP.md §21,
  "Whose account"). The script refuses at issue a token the check would refuse.
- **A token is refused while its account or its issuer has connections turned off**, a header
  token as much as a connection, from its next call.
- **A token is refused once its account or its issuer is deleted**, and soft-deleting an
  account revokes the tokens it holds and the ones it issued in the same transaction. Every
  token also expires, a year after issue unless the script is told otherwise (MCP.md §3).
- **A token is revoked on `/dashboard` by its account or its issuer**, and no one else: the
  Connections card lists only those, and its action checks the same again. No ADMIN sees or
  revokes anyone else's there; the script's `--revoke` takes any (MCP.md §21, "Seeing and
  ending a connection").
- **A record** — an imported chat (`doc.record`) — is read-only to `edit_doc` whatever the
  byline; the editor doesn't consult the flag.

**The tools each kind of token lists.** A token lists only the tools its scopes allow, and two
rules take more away:

| Token | The reads | The writes | `edit_link`, `rename_file` | `manage` |
|---|---|---|---|---|
| A person's own, issued for `claude-code` | with `read` | with `write` | with `write` | with `manage` |
| A bot's, issued for `claude-code` | with `read` | with `write` | with `write` | ❌ |
| Any `claude-ai` or `other` token, a header token or a connection | with `read` | with `write` | ❌ | ❌ |

- **The reads** are `search`, `read`, `find_users`, `find_tags`, `find_refs` and
  `download`; **the writes** `upload`, `create_doc`, `edit_doc`, `add_note`, `edit_note`,
  `create_link`, `extend_link`, `highlight`, `unhighlight`, `tag`, `untag`, `create_ref` and
  `update_ref`. A token acts
  with its account's role, so `create_ref` adds a work and `update_ref` corrects one or ties it
  to a PDF it may read only for an AUTHOR or above, as in the UI (`canWriteReferences`, `src/lib/reference-write.ts`).
  `update_ref` refuses a deleted work rather than restoring it: a person deleted it.
- **The tools that force a prompt** (`edit_link`, `rename_file`, `manage`) are listed only to a
  token issued for Claude Code, the one client documented to honor the flag, and `manage` to
  no bot's token, whatever its scopes. No connection is ever `claude-code`: a claim to be
  Claude Code rests on a loopback redirect, which any program on the machine can answer
  (MCP.md §21, "Which clients").
- Tools are named here as the code names them; a client lists each with a `multiblog_` prefix
  (MCP.md §15).

## Search (docs/FULLTEXT.md)

`/search` finds only what the searcher could open, and states no rule of its own: each kind's
hits are ids Prisma chose through the `where` helper that already states that kind's read
rule, and the SQL that matches text runs only inside them. The index holds no visibility,
byline or status.

| A hit on… | is found by | through |
|---|---|---|
| a doc | whoever may read it — a `PRIVATE` doc's byline alone, ADMIN and EDITOR included | `readableDocsWhere`, with `wikiName: null` |
| a wiki page | whoever may read it by `canUserReadDoc`: signed out, none, `PUBLIC` included | `readableDocsWhere`, with `wikiName` not null |
| a post | everyone when published; a draft or scheduled one also by whoever may edit it | `readablePostWhere` |
| a PDF | whoever may read the file | `readableFilesWhere` |
| an annotation | whoever may read its doc or PDF — never a `DRAFT`, its own writer included | `readableAnnotationsWhere` |
| a comment | everyone when public — never a `PENDING` one, the post's moderators included | `publicCommentsWhere` |

A signed-out reader therefore searches posts and comments only. A `DRAFT` and a `PENDING`
comment are left out for the people who could otherwise see them because a hit has to link
to a page that shows it.

**The author picker names only people the searcher already sees on a byline**: the
authors of docs and posts they may read and the writers of annotations they may read, by
name, never by email. A slug in the URL that is not on the picker is dropped. **An author
filter leaves PDFs and comments out**: a PDF's page names no owner, so filtering by one would
disclose ownership, and a comment keeps the name it was posted under, so filtering by an
account would tie an old name to a renamed one.

**Dates never reveal a silent edit.** A comment's or annotation's "updated" date is the last
edit its card tells readers about (`edit-grace.ts`), never `editedAt`, and no superseded
version is indexed.

The quote picker's search uses the public scope — published posts and public comments,
whoever is asking — because a quotation may carry only what everyone may read (above).

## Where each rule lives

Re-derive from these rather than trusting the tables after an authz change:

| Rule | File |
|---|---|
| The role predicates (all but `canEditAnySharedDoc`) | `src/lib/role-checks.ts` |
| Read / edit a doc; the two `where`-clause equivalents | `src/lib/doc-authz.ts` |
| Publishing and scheduling a post (role from the session and the row, then post and doc) | `requireEditableSession(postId, { publishing: true })` in `src/app/actions/posts.ts` |
| Read / manage a file; its `where`-clause equivalent | `src/lib/file-authz.ts` |
| `/files` row scoping + the "Show all files" override | `src/app/files/page.tsx` |
| File mutations (visibility, title, slug, owners, delete; a version's promotion and abandoning) | `src/app/actions/files.ts` |
| Who owns a file (`file_owner`, the doc tables' `doc_author`) | `prisma/schema.prisma`'s `FileOwner` |
| File bytes: who may download | `src/app/api/files/[id]/[hash]/route.ts` |
| File presence token (always read-only) | `src/app/api/file/[id]/token/route.ts` |
| Annotation ydoc access (DRAFT is owner-only, even from ADMIN; asks whichever container the annotation has) | `src/lib/annotation-authz.ts` |
| Which annotations a listing may show (posted, on a readable doc or PDF), as a `where` | `readableAnnotationsWhere` in `src/lib/annotation-authz.ts` |
| Which comments are public, per row and as a `where` | `isCommentPublic` / `publicCommentsWhere` in `src/lib/comment-authz.ts` |
| Who may *write* a posted annotation body (author or ADMIN), and the token's `readOnly` | `canUserEditAnnotationBody` in `src/lib/annotation-authz.ts`, applied in `src/app/api/annotation/[id]/token/route.ts` |
| Annotation edit sessions (begin / finish / cancel) | `requireEditableBody` in `src/app/actions/annotations.ts` |
| Comment editing and history | `editComment` / `getCommentHistory` in `src/app/actions/comments.ts` |
| `/docs` row scoping + the "Show all docs" override | `src/app/docs/page.tsx` |
| The wiki read rule, per row and as a `where` | `canReadWikiDoc` / `readableWikiDocsWhere` in `src/lib/doc-authz.ts` |
| A person's page's rules (owner on the byline, raising, deleting, restoring, ADMIN's lowering) | `setDocByline`, `setDocVisibility`, `setDocDeleted` in `src/lib/doc-manage.ts`; `ownerWhoCanAct` in `src/lib/wiki-claim.ts` |
| Where a viewer may create a page; the held commons names | `wikiNamespacesFor` / `claimableNamespace` in `src/lib/wiki-create.ts`; `claimWikiAddress` in `src/lib/wiki-claim.ts` |
| Moving a page to another namespace or out of the wiki | `lockLeavable` and `moveWikiPage` in `src/lib/wiki-move.ts` |
| A wiki route's resolution: owner, page, redirects | `resolveWikiPath` in `src/lib/wiki-pages.ts` |
| The wiki table's row scoping and per-row flags | `src/app/wiki/special/pages/page.tsx` |
| `/annotations` row scoping | `src/app/annotations/page.tsx` |
| `/doc/[slug]` read gate · `/doc/[slug]/edit` edit gate | `src/app/doc/[slug]/page.tsx`, `…/edit/page.tsx` |
| Collab token: writable vs read-only vs refused | `src/app/api/doc/[id]/token/route.ts` |
| A doc's history, any state of it but the current one: the replay the scrub bar and a diff side's slider fetch, the scrub bar's mounting, MCP's `since`, a diff's versions (asked before the version is looked for), and a diff side's slider with the index it reads (asked before anything is looked up) | `canUserSeeDocHistory`, `docsWithVisibleHistoryWhere` and `canUserSeeDocVersion` in `src/lib/doc-authz.ts`, applied in `src/app/api/doc/[id]/replay/route.ts`, `src/app/api/doc/[id]/versions/route.ts`, `src/app/doc/[slug]/page.tsx`, `readDoc` in `src/lib/mcp/read/doc.ts` and `gateDiffPair` in `src/lib/diff-pair.ts`, which the diff page and `/api/diff/[left]/[right]` both call |
| The diff's pair gate, for its page and for `/api/diff/[left]/[right]` | `gateDiffPair` in `src/lib/diff-pair.ts` |
| Doc mutations (visibility, byline, slug, record, delete) | `src/lib/doc-manage.ts`, wrapped by `src/app/actions/docs.ts` |
| File mutations (visibility, title, slug, owners, delete), a version's promotion and abandoning, and the upload of a file or of a version | `src/lib/file-manage.ts`, `src/lib/file-ingest.ts` |
| Who may upload a new version of a file (its managers, and a bot whose person manages it) | `canUserUploadFileVersion` in `src/lib/file-authz.ts` |
| A version's page map (building one, answering a run of sheets) and the bulk carry (running one, showing or hiding its moves) | `src/lib/file-manage.ts`, `src/lib/file-anchor-move.ts`, wrapped by `src/app/actions/files.ts` |
| One note's move, its "stays here" mark and whether a move of it is shown (its author, or the person a bot author works for) | `requireOwnNote` in `src/lib/file-note-move.ts`, wrapped by `src/app/actions/note-moves.ts` |
| Annotation create / delete / restore | `src/app/actions/annotations.ts`; delete and restore in `src/lib/annotation-manage.ts` |
| Doc links | `src/app/actions/doc-links.ts` |
| Tag role floors (`canApplyTags`, `canCurateTags`) | `src/lib/role-checks.ts` |
| Who may make a wiki page `PUBLIC`: the role floor, what each select offers, and the fresh read of the actor's row before a raise | `canMakePagesPublic` in `src/lib/role-checks.ts`; `allowedVisibilities` and `newPageVisibilities` in `src/lib/doc-visibility.ts`; `requireCanMakePublic` in `src/lib/wiki-claim.ts`, asked by `src/lib/doc-manage.ts`, `wiki-create.ts`, `wiki-fork.ts` and `wiki-move.ts` |
| When a session reads its account again | `src/lib/auth.ts`'s `jwt` callback, `src/lib/session-recheck.ts` |
| Who may tag which object; who may retract an assignment | `src/lib/tag-authz.ts` |
| Which posts a viewer may see at all (published + own unpublished) | `src/lib/post-status.ts` |
| Tag mutations (create, tag, untag, rename, slug, delete) | `src/app/actions/tags.ts`; create, tag and untag in `src/lib/tag-write.ts` |
| `/tag/[slug]`'s three per-type predicates | `src/lib/tag-browse.ts` |
| `/tags` row scoping (there is none) + the curate gate | `src/app/tags/page.tsx` |
| `/docs`' and `/files`' Tags cells and sort, withheld under the "Show all" override | `src/app/docs/page.tsx`, `src/app/files/page.tsx` |
| Anchored-link follow filter (per-target, silent omission) | `src/lib/anchored-link-data.ts` |
| Anchored-link landing (per-viewer redirect; existence vs. empty page) | `src/app/link/[id]/page.tsx`, `anchoredLinkLandingFor` in `src/lib/anchored-link-data.ts` |
| Anchored-link create/draft/mint (read-the-target, creator-scoped) | `src/app/actions/anchored-links.ts` |
| Anchored-link delete/restore (creator or ADMIN/EDITOR; never a draft) | `src/lib/anchored-link-authz.ts`, applied in `src/app/actions/anchored-links.ts` |
| Anchored-link edit (creator-only reopen/close; add/remove/reorder on the open link; last-part rule) | `src/app/actions/anchored-links.ts`; the Edit affordance's four states in `src/lib/anchored-link-editing.ts` |
| `/links` row scoping (readable-target `where`) + per-target cell filter | `src/app/links/page.tsx` |
| Search: which kinds a viewer may search, each kind's scoping | `src/lib/search/index.ts`, `src/lib/search/{docs,posts,pdfs,annotations,comments}.ts` |
| Search's author picker, and which kinds an author filter leaves out | `src/lib/search/authors.ts` |
| The reference library's downloads (`/api/references/export`): a work's own (`key=`) is public, as its record is; a doc's References (`doc=`) need `canUserReadDoc` and a post's (`post=`) `readablePostWhere`, each answering not found otherwise; the rows a member chose (`ids=`) and what `/references`' search matches need `canViewReferences` | `src/lib/reference-export.ts`, `src/app/api/references/export/route.ts` |
| The reference library: members list it (`canViewReferences`), AUTHOR and above write it (`canWriteReferences`), and a reference's own page is public. A work's PDF is a PDF the writer may read, named in the library only to whoever may read it, and a citation's link opens it only for them (`/references/<key>/p/<page>`) | `src/lib/role-checks.ts`, `src/lib/reference-write.ts`, `src/lib/reference-files.ts`, `src/lib/reference-cited-by.ts`, `src/app/references/` |
| Search's mention filter (`mentions=`, `@handle`), and the dashboard's "Mentions of you": inside each kind's readable ids | `src/lib/search/index.ts` (`mentionIdsFor`), `src/lib/search/context.ts` (`mentionedWhere`), `src/lib/mentions-of.ts` |
| Post editing and history | `src/lib/authz.ts`, `src/app/posts/**` |
| Publishing needs doc-edit as well as post-edit | `publishPostFromDoc`/`schedulePostFromDoc` in `src/app/actions/posts.ts`; `/api/doc/[id]/replay` |
| What the post editor shows when only one of those holds | `src/app/post/[id]/edit/page.tsx`'s two doc gates, rendered by `PostPublisher`'s `selectedEditable` |
| Who may revoke an API token on `/dashboard` (its account or its issuer) | `revokeToken` in `src/lib/api/token-card.ts`, wrapped by `src/app/actions/api-tokens.ts` |
| A token's issuer, connections turned off for its account or its issuer, and a bot's rank against its person, on every call and at issue | `tokenRefusal` in `src/lib/bot-rules.ts`, applied by `authenticate` and `issueApiToken` in `src/lib/api/tokens.ts` |
| Which tools a token lists (scopes, client, bot) | `toolsFor` in `src/lib/mcp/server.ts` |
| Making and moving a bot (ADMIN only; no password; the role a bot may have) | `createBot` / `moveBot` in `src/lib/bots.ts`, `botRoleRefusal` in `src/lib/bot-rules.ts`, wrapped by `src/app/actions/users.ts` |
| One live bot per agent per person: making a bot, changing its agent, moving it, restoring it | `createBot` / `setBotAgent` / `moveBot` / `restoreAccount` in `src/lib/bots.ts`, over the index `user_agent_per_person_key` |
| Turning connections off for an account (ADMIN only) | `updateUserMcpAllowed` in `src/app/actions/users.ts` |
| Which bots the consent page offers, and the decision's re-check, each by the whole token rule | `botsFor` / `worksFor` in `src/lib/oauth/consent.ts` |
| The order of that list, and whether it offers a new bot | `consentOffer` in `src/lib/oauth/consent-offer.ts` |
| Making a person's bot for an agent when they approve (an AUTHOR or above, with a password, connections on) | `ensureAgentBot` in `src/lib/bots.ts`, called by `src/app/authorize/decide/route.ts` for `bot=new` |
| Admin-only surfaces | `src/app/users/**`, `src/app/ydoc-debug/**`, `src/app/api/ydoc/**`, `src/app/email-collisions/**` with `src/app/actions/email-collisions.ts` |
| A signed-out comment giving a live account's email (refused, logged) | `liveAccountIdWithEmail` in `src/lib/commenter-identity.ts`, called by `submitComment` in `src/app/actions/comments.ts` |

`e2e/tags.spec.ts` pins the tag table's load-bearing rows — the signed-out reader
seeing a public post's chip but no tagger, and the EDITOR who cannot see a PRIVATE doc under
a term they can otherwise browse.

`e2e/annotation-readonly.spec.ts` pins the writable-token row, and from below the UI: it mints
tokens through the real route with real cookies and then asks the collab server to accept a
write, which is the only way to test a rule no page ever exercises.

`e2e/anchored-links.spec.ts`'s second test pins the link rules' load-bearing row — the
reader who may see only the PDF half of a PRIVATE-doc+shared-PDF link gets that page's
banner and regions with nothing acknowledging the doc group, while the doc's own URL still
forbids the page.

`e2e/doc-visibility.spec.ts` pins these tables' load-bearing rows — the PRIVATE denials for
ADMIN and EDITOR, the byline author's access, the `SHARED` carve-out, the `/docs` override's
scope, and `/annotations`' content boundary.
