import { test, expect, signIn, gotoOk, annotationEditor, replyToTextInAnnotation, visibleText } from "./fixtures";
import {
  ADMIN_EMAIL,
  createTestAnnotation,
  createTestFile,
  deleteTestFile,
  getAnnotationEditFacts,
  getFileAnnotationFacts,
  getReplyAnchorFacts,
  type TestFile,
} from "./db";
import { NORMALISER_VERSION } from "@/lib/pdf-text";

// PLAN.md §19 Phase 3 — annotating a PDF.
//
// The load-bearing assertion in here is the round trip: select a phrase, post,
// reload, and find the highlight in the same place with the same quote. That
// is the property the whole anchor model exists to provide, and it is not
// observable from the database alone — `quotedText` could be right while the
// quads point at the wrong line.

const PAGE_ONE = "The quick brown fox jumps over the lazy dog on page one.";
const PAGE_TWO = "A distinctive phrase for page two: xylophone marmalade.";
const PHRASE = "brown fox jumps";

async function makeFile(): Promise<TestFile> {
  return createTestFile({
    ownerEmail: ADMIN_EMAIL,
    visibility: "SHARED",
    pages: [[PAGE_ONE], [PAGE_TWO]],
  });
}

async function waitForViewer(page: import("@playwright/test").Page) {
  await page.waitForFunction(() => document.querySelector(".pdfViewer .page .textLayer") !== null, undefined, {
    timeout: 30_000,
  });
}

/**
 * Selects `needle` inside the rendered text layer of a page.
 *
 * Driving a real `Range` rather than a mouse drag: the capture path reads
 * `window.getSelection()`, so a programmatic selection exercises exactly the
 * same code, and a coordinate drag would be at the mercy of where pdfjs
 * happened to lay out the glyphs. `pointerup` is dispatched afterwards to take
 * the surface's *immediate* trigger — it also listens for `selectionchange` on
 * a settle timer, which is the path an iPad reaches and which
 * e2e/pdf-webkit-gaps.spec.ts drives instead.
 */
async function selectPhrase(page: import("@playwright/test").Page, pageNumber: number, needle: string) {
  const found = await page.evaluate(
    ({ pageNumber, needle }) => {
      const layer = document.querySelector(`.pdfViewer .page[data-page-number="${pageNumber}"] .textLayer`);
      if (!layer) return "no text layer";

      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent ?? "";
        const index = text.indexOf(needle);
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + needle.length);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        return "ok";
      }
      return "phrase not found in any single text node";
    },
    { pageNumber, needle },
  );
  expect(found, `selecting "${needle}" on page ${pageNumber}`).toBe("ok");

  await page.mouse.up();
  await page.dispatchEvent("body", "pointerup");
}


/**
 * Opens the panel composer against the pending selection, types `body`, and
 * saves. Same component the doc-side specs drive, so "Annotation body" is the
 * shared locator — but the submit button is "Save" here, not "Post annotation":
 * on a file the composer speaks the file surface's vocabulary (PRIVATE/SHARED
 * in the select beside it), so the button is one verb rather than a restatement
 * of the choice.
 */
async function composeAnnotation(page: import("@playwright/test").Page, body: string) {
  await page.getByRole("button", { name: "Annotate" }).click();
  // No placeholder to click: capturing a selection auto-opens the editor, since
  // the gesture that started it happened over the document rather than in the
  // panel. The sibling test "Annotate visibly opens a composer…" is what pins
  // that behaviour; here it is just why this step is missing.
  const editor = annotationEditor(page);
  await editor.click();
  await editor.pressSequentially(body);
  await page.getByRole("button", { name: "Save" }).click();

  // Wait for the post to actually land before returning. Clicking is only the
  // *start* of it — postAnnotation flushes the annotation's ydoc, derives the
  // quote and writes the row — and a caller that reloads immediately after the
  // click navigates away mid-action, so the row is never written and the test
  // fails somewhere much later with an empty panel. The composer collapsing
  // back to its placeholder is the signal that the action resolved.
  await expect(page.getByRole("button", { name: "Write an annotation..." })).toBeVisible({ timeout: 15_000 });
  // `visibleText`, not getByText: an annotation body is rendered *twice* on
  // purpose — a static SSR copy plus a read-only TipTap editor that swaps in
  // once it mounts, which is what makes the body selectable (PLAN.md §13p) —
  // and whichever copy is not in use is hidden rather than removed.
  await expect(visibleText(page, body)).toBeVisible({ timeout: 15_000 });
}

test.describe("pdf annotations", () => {
  // PLAN.md §13p on a file: a reply anchors into its parent's *body*, and the
  // server resolves the replier's offsets against the version it stamps the
  // reply with, storing its own text for the range — as on a doc, since a body
  // is a ydoc whatever it hangs off. The parent is edited in a second tab after
  // the replier's page loaded it, so the replier's offsets were measured
  // against text the stamped version has since moved.
  test("a reply's anchor into an edited parent is re-derived against the version it is stamped with", async ({
    page,
  }) => {
    const file = await makeFile();
    const parentBody = "alpha bravo charlie delta echo";
    const { id: parentId } = await createTestAnnotation({ fileId: file.id, authorEmail: ADMIN_EMAIL, bodyText: parentBody });
    const card = (p: import("@playwright/test").Page) => p.locator(`[data-comment-id="${parentId}"]`);
    // The parent anchors nowhere in the document, so the panel, which lists
    // what is on screen, keeps its card out of view until asked.
    const openPanel = async (p: import("@playwright/test").Page) => {
      await gotoOk(p, `/pdf/${file.slug}`);
      await waitForViewer(p);
      await p.getByRole("button", { name: "Show them all" }).click();
      await expect(card(p)).toBeVisible();
    };
    try {
      await openPanel(page);
      await expect(card(page)).toContainText(parentBody);

      // A second tab pushes "charlie" along with a prefix, and settles it.
      const other = await page.context().newPage();
      await openPanel(other);
      await card(other).getByRole("button", { name: "Edit", exact: true }).click();
      const editor = annotationEditor(other);
      await expect(editor).toBeVisible();
      await editor.click();
      await other.keyboard.press("ControlOrMeta+a");
      await other.keyboard.type(`zulu yankee ${parentBody}`);
      await card(other).getByRole("button", { name: "Done" }).click();
      await expect(editor).toHaveCount(0);
      await expect.poll(async () => (await getAnnotationEditFacts(parentId))?.versions.length).toBe(2);
      await other.close();

      // The first tab still shows the version it loaded, which is the premise.
      await expect(card(page)).not.toContainText("zulu");
      await replyToTextInAnnotation(page, "charlie");
      await expect(annotationEditor(page)).toBeVisible({ timeout: 15_000 });
      await annotationEditor(page).click();
      await annotationEditor(page).pressSequentially("Why charlie?");
      await page.getByRole("button", { name: "Save" }).click();

      // Stored against the stamped version: the quote is what is there.
      await expect
        .poll(() => getReplyAnchorFacts(parentId), { timeout: 15_000 })
        .toEqual({ quotedText: "charlie", textAtStamp: "charlie" });
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("anchors a selection, and the highlight survives a reload", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await composeAnnotation(page, "Why this phrase specifically?");

      // Reload, so nothing under test is holding client state.
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      // The card, with the server-derived quote.
      await expect(visibleText(page, "Why this phrase specifically?")).toBeVisible();
      await expect(visibleText(page, PHRASE).first()).toBeVisible();

      // The highlight, on page one, overlapping the text it quotes. Asserted
      // geometrically rather than by counting elements: a rect that exists but
      // sits on the wrong line is the failure this whole model guards against,
      // and only its position can tell the two apart.
      const overlap = await page.evaluate((needle) => {
        const rects = Array.from(document.querySelectorAll<HTMLElement>(".pdfViewer .page[data-page-number='1'] .annoRect"));
        if (rects.length === 0) return { rects: 0, overlaps: false };

        const layer = document.querySelector(".pdfViewer .page[data-page-number='1'] .textLayer");
        const walker = layer ? document.createTreeWalker(layer, NodeFilter.SHOW_TEXT) : null;
        let target: DOMRect | null = null;
        let node: Node | null;
        while (walker && (node = walker.nextNode())) {
          const index = (node.textContent ?? "").indexOf(needle);
          if (index < 0) continue;
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + needle.length);
          target = range.getBoundingClientRect();
          break;
        }
        if (!target) return { rects: rects.length, overlaps: false };

        const overlaps = rects.some((rect) => {
          const box = rect.getBoundingClientRect();
          return (
            box.left < target!.right && box.right > target!.left && box.top < target!.bottom && box.bottom > target!.top
          );
        });
        return { rects: rects.length, overlaps };
      }, PHRASE);

      expect(overlap.rects).toBeGreaterThan(0);
      expect(overlap.overlaps, "the highlight overlaps the phrase it quotes").toBe(true);
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("the highlight lines up with its text, at every zoom", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await composeAnnotation(page, "Alignment check.");

      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);
      await page.waitForFunction(() => document.querySelector(".pdfViewer .page .annoRect") !== null, undefined, {
        timeout: 30_000,
      });

      // **Alignment, not overlap.** The sibling test above asserts the highlight
      // overlaps its phrase, and that is genuinely the property that matters
      // most — but it is satisfied by a rect several pixels out of place, which
      // is exactly what shipped: two compounding coordinate bugs (globals.css's
      // `box-sizing: border-box` squeezing pdfjs's page content ~2%, and
      // capturing from the border box while rendering from the padding box) put
      // every highlight a few pixels off, and every test passed.
      //
      // Checked at three zooms because the two bugs failed differently: the
      // border offset was constant in CSS pixels, the box-sizing error scaled
      // with the quote's length. One zoom could have hidden either.
      for (const zoom of ["page-width", "1.5", "0.75"]) {
        await page.getByLabel("Zoom").selectOption(zoom);
        await page.waitForTimeout(600);

        const delta = await page.evaluate((needle) => {
          const layer = document.querySelector('.pdfViewer .page[data-page-number="1"] .textLayer');
          if (!layer) return null;
          const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          let text: DOMRect | null = null;
          while ((node = walker.nextNode())) {
            const index = (node.textContent ?? "").indexOf(needle);
            if (index < 0) continue;
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + needle.length);
            text = range.getBoundingClientRect();
            break;
          }
          const rect = document.querySelector<HTMLElement>(".pdfViewer .page .annoRect")?.getBoundingClientRect();
          if (!text || !rect) return null;
          return {
            left: Math.abs(rect.left - text.left),
            top: Math.abs(rect.top - text.top),
            width: Math.abs(rect.width - text.width),
          };
        }, PHRASE);

        expect(delta, `no highlight or text found at zoom ${zoom}`).not.toBeNull();
        // 2px, which is sub-pixel rounding plus the highlight's own 1px radius —
        // tight enough that either original bug (4.5px wide, 9px offset) fails.
        expect(delta!.left, `left offset at zoom ${zoom}`).toBeLessThan(2);
        expect(delta!.top, `top offset at zoom ${zoom}`).toBeLessThan(2);
        expect(delta!.width, `width error at zoom ${zoom}`).toBeLessThan(2);
      }
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("the stored quote is cut from the server's own page text", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await composeAnnotation(page, "Server-derived quote check.");
      await expect(visibleText(page, "Server-derived quote check.")).toBeVisible();

      // Read straight from the database, because this is the one property that
      // has no browser-visible symptom: a quote taken verbatim from the client
      // would *look* identical on screen.
      //
      // `quotedText === pageText.slice(position)` is the whole claim. The page
      // text is the server's own extraction, stored at upload; the position is
      // the client's hint. If the server had trusted the client's quote instead
      // of cutting its own, the two could disagree and this would catch it —
      // and it is the same invariant scripts/integrity/check-pdf-anchors.ts
      // re-checks later over every row.
      await expect
        .poll(async () => (await getFileAnnotationFacts(file.id)).length, { timeout: 15_000 })
        .toBe(1);
      const [facts] = await getFileAnnotationFacts(file.id);

      expect(facts.pageIndex).toBe(0);
      expect(facts.quadCount).toBeGreaterThan(0);
      expect(facts.textVersion).toBe(`6.2.108/${NORMALISER_VERSION}`);
      expect(facts.pageTextAtTarget, "the server kept page text at the target's own textVersion").not.toBeNull();
      expect(facts.position).not.toBeNull();
      expect(facts.quotedText).toBe(
        facts.pageTextAtTarget!.slice(facts.position!.start, facts.position!.end),
      );
      // And it is genuinely the phrase that was selected, not merely
      // self-consistent nonsense.
      expect(facts.quotedText).toBe(PHRASE);
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("an annotation leaves the rail when its passage scrolls off, and is still readable under \"all\"", async ({ page }) => {
    const file = await createTestFile({
      ownerEmail: ADMIN_EMAIL,
      visibility: "SHARED",
      pages: Array.from({ length: 12 }, (_, i) => [`Page ${i + 1} body text, distinct marker-${i + 1}-zebra.`]),
    });
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, "marker-1-zebra");
      await composeAnnotation(page, "An annotation near the top.");

      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      const card = page.locator("[data-margin-note-id]").first();
      // Its passage is on screen, so it is in the rail.
      await expect(card).toBeVisible();

      await page.getByLabel("Page number").fill("12");
      await page.getByLabel("Page number").press("Enter");
      await page.waitForFunction(
        () => document.querySelector(".pdfViewer .page[data-page-number='12'] .textLayer") !== null,
        undefined,
        { timeout: 30_000 },
      );

      // Out of the rail, because the rail holds what is on screen and nothing
      // else — that is what keeps it from growing past the panel. The panel
      // says so rather than going silently blank.
      //
      // Keyed on the passage being off screen, not on pdfjs having evicted the
      // page: its buffer size is an internal with no contract, and a 12-page
      // document may well keep page 1 built. Asserting eviction would pin
      // pdfjs's memory policy rather than our behaviour.
      await expect(card).toBeHidden();
      await expect(page.getByText("Nothing annotated on screen", { exact: false })).toBeVisible();

      // The rail never outgrows the panel it sits in. Before this bound, an
      // annotation a page or two below the fold was placed a page or two below
      // the fold, in a container grown to fit it.
      const railHeight = await page.evaluate(
        () => document.querySelector<HTMLElement>("[data-pseudo-border-root]")?.offsetHeight ?? -1,
      );
      expect(railHeight).toBeGreaterThanOrEqual(0);
      expect(railHeight).toBeLessThanOrEqual(await page.evaluate(() => window.innerHeight));

      // Still readable, and still attributed to page 1 — "not in the rail" is a
      // statement about position, not about the annotation existing.
      await page.getByRole("button", { name: `Show all 1`, exact: true }).click();
      await expect(card).toBeVisible();
      await expect(visibleText(page, "An annotation near the top.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Jump to this passage on page 1" })).toBeVisible();
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("a PDF annotation appears in /annotations, linking to the viewer", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await composeAnnotation(page, "Listed in the admin table.");
      // The card's permalink, which the table's link should land on.
      const fragment = await page
        .locator("[data-comment-id]")
        .filter({ hasText: "Listed in the admin table." })
        .locator("a[id]")
        .first()
        .getAttribute("id");
      expect(fragment).toBeTruthy();

      // The whole point of annotations being Postgres rows rather than entries
      // in a per-file ydoc (PLAN.md §19) is that this listing can see them.
      await gotoOk(page, "/annotations");
      await expect(visibleText(page, "Listed in the admin table.")).toBeVisible();
      await expect(page.getByRole("link", { name: file.title })).toHaveAttribute(
        "href",
        `/pdf/${file.slug}#${fragment}`,
      );
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("deleting an annotation takes its highlight and tick with it", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await composeAnnotation(page, "Doomed annotation.");

      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      // Four surfaces show an annotation, and all four have to let go of it.
      const highlight = page.locator(".pdfViewer .page .annoRect");
      const tick = page.locator('[aria-label="Document map"]').getByRole("button");
      const card = page.locator("[data-margin-note-id]");
      const badge = page.getByRole("button", { name: /Jump to this passage/ });

      await expect(highlight).not.toHaveCount(0, { timeout: 20_000 });
      await expect(tick).toHaveCount(1);
      await expect(card).toHaveCount(1);
      await expect(badge).toHaveCount(1);

      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("button", { name: "Yes", exact: true }).click();

      // **Deletion is a soft delete**, so the row survives — which is exactly
      // why this needs asserting on every surface rather than trusting the
      // query to stop returning it. The first cut hid only the card, leaving
      // the highlight painted on the page, its tick on the strip, and an
      // orphaned page badge: "I deleted it but it's still there".
      await expect(highlight).toHaveCount(0, { timeout: 20_000 });
      await expect(tick).toHaveCount(0);
      await expect(badge).toHaveCount(0);
      await expect(visibleText(page, "Doomed annotation.")).toHaveCount(0);

      // And it stays gone across a reload, i.e. the server-side view-model
      // agrees with what the client just did.
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);
      await expect(page.locator(".pdfViewer .page .annoRect")).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByText("No annotations yet.", { exact: false })).toBeVisible();
    } finally {
      await deleteTestFile(file.id);
    }
  });

  test("Annotate visibly opens a composer showing what was selected", async ({ page }) => {
    const file = await makeFile();
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      // Before: the panel is idle.
      await expect(page.getByRole("button", { name: "Write an annotation..." })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Annotation body" })).toHaveCount(0);

      await selectPhrase(page, 1, PHRASE);
      await page.getByRole("button", { name: "Annotate" }).click();

      // After: the editor is open and the captured passage is quoted back.
      //
      // This is the bug the assertion exists for: the capture always worked,
      // but its only visible result was a *collapsed* placeholder in a side
      // panel, so pressing Annotate looked like it did nothing — and writing an
      // annotation without pressing it produced an unanchored one, with nothing
      // on screen distinguishing the two states.
      await expect(page.getByRole("textbox", { name: "Annotation body" })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(`Annotating page 1`)).toBeVisible();
      await expect(page.getByRole("blockquote").filter({ hasText: PHRASE })).toBeVisible();

      // Cancelling drops the capture, so the next annotation starts unanchored
      // rather than silently inheriting this selection's anchor.
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByText("Annotating page 1")).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Write an annotation..." })).toBeVisible();
    } finally {
      await deleteTestFile(file.id);
    }
  });

  // docs/ANNOTATIONS.md, Lifecycle — "A draft carries the anchor it was
  // opened on". PRIVATE saves a DRAFT, and on a PDF nothing listed drafts, so
  // a private note was unreachable the moment its composer closed; and the
  // target lived only in the panel's state, so even reached it would have
  // posted document-level.
  test("a note saved PRIVATE is listed, survives a reload, and posts with its passage", async ({ page }) => {
    const file = await makeFile();
    const body = "E2E private note on the fox";
    const privateNotes = page.getByText("Your private notes").locator("..");
    try {
      await signIn(page, ADMIN_EMAIL);
      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);

      await selectPhrase(page, 1, PHRASE);
      await page.getByRole("button", { name: "Annotate" }).click();
      const editor = annotationEditor(page);
      await editor.click();
      await editor.pressSequentially(body);
      await page.getByRole("combobox", { name: "Annotation visibility" }).selectOption("private");
      await page.getByRole("button", { name: "Save" }).click();

      // Listed at once, through the panel's own fetch: this island can't count
      // on a refresh to bring it (CLAUDE.md, router.refresh()).
      await expect(privateNotes).toContainText(body, { timeout: 15_000 });
      await expect(privateNotes).toContainText(`on “${PHRASE}”`);
      expect(await getFileAnnotationFacts(file.id)).toEqual([]);

      await gotoOk(page, `/pdf/${file.slug}`);
      await waitForViewer(page);
      await expect(privateNotes).toContainText(body);
      await privateNotes.getByRole("button", { name: "Edit" }).click();
      await expect(page.getByText(`Annotating: “${PHRASE}”`)).toBeVisible({ timeout: 15_000 });
      await expect(annotationEditor(page)).toHaveText(body, { timeout: 15_000 });
      // SHARED is the select's default.
      await page.getByRole("button", { name: "Save" }).click();

      await expect(page.getByText("Your private notes")).toHaveCount(0, { timeout: 15_000 });
      const [posted, ...rest] = await getFileAnnotationFacts(file.id);
      expect(rest).toEqual([]);
      expect(posted).toMatchObject({ bodyText: body, quotedText: PHRASE, pageIndex: 0 });
      expect(posted.quadCount).toBeGreaterThan(0);
      expect(posted.pageTextAtTarget?.slice(posted.position!.start, posted.position!.end)).toBe(PHRASE);
    } finally {
      await deleteTestFile(file.id);
    }
  });
});
