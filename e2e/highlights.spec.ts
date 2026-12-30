import type { Page } from "@playwright/test";
import {
  test,
  expect,
  annotationEditor,
  holdServerActions,
  noteSelectionPopup,
  replyToTextInAnnotation,
  selectTextInAnnotation,
  selectTextInBody,
  waitForDocCollabReady,
  QUOTED_TEXT,
  QUOTE_FROM,
  QUOTE_TO,
} from "./fixtures";
import {
  ADMIN_EMAIL,
  createTestAnnotation,
  createTestDoc,
  createTestFile,
  deleteTestDoc,
  deleteTestFile,
  getAnnotationStates,
  getReplyAnchorFacts,
  getTestHighlights,
} from "./db";
import { createAgent } from "./mcp";

// docs/HIGHLIGHTS.md — passages a person marks for themselves, in a doc and in
// the notes on it. The cases in a note are chosen around what it doesn't share
// with the doc: a selection there can also be about a reply, its body can be
// collapsed, cut short or rewritten, and its painting is a rule of its own.

const anchor = { from: QUOTE_FROM, to: QUOTE_TO, quotedText: QUOTED_TEXT };
const NOTE = "E2E note naming a zebrafish and a narwhal.";

const card = (page: Page, id: string) => page.locator(`[data-comment-id="${id}"]`);
const washIn = (page: Page, id: string) => card(page, id).locator("[data-highlight-ids]");
const popover = (page: Page) => page.getByTestId("highlight-popover");
const menu = (page: Page) => page.getByTestId("highlights-menu");

async function note(docId: string, bodyText = NOTE, parentAnnotationId?: string) {
  return createTestAnnotation({
    docId,
    authorEmail: ADMIN_EMAIL,
    bodyText,
    ...(parentAnnotationId ? { parentAnnotationId } : { anchor }),
  });
}

async function highlightInNote(page: Page, needle: string, nth = 0) {
  await selectTextInAnnotation(page, needle, nth);
  await noteSelectionPopup(page).getByRole("button", { name: "Highlight" }).click();
  await expect(noteSelectionPopup(page)).toHaveCount(0);
}

test.describe("highlights in a note", () => {
  test("a selection offers one, which is painted, survives a reload, and is removed for good", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await selectTextInAnnotation(page, "zebrafish");
    const offer = noteSelectionPopup(page);
    await expect(offer).toContainText("Selected: “zebrafish”");
    await expect(offer.getByRole("button")).toHaveText(["Reply", "Highlight", "Cancel"]);
    await offer.getByRole("button", { name: "Highlight" }).click();
    await expect(offer).toHaveCount(0);

    // Painted, and not merely decorated: the wash is this surface's own rule.
    await expect(washIn(page, id)).toHaveText("zebrafish");
    const paint = () => washIn(page, id).evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(await paint()).toContain("linear-gradient");

    const [row] = await getTestHighlights(sharedDoc.id);
    expect(row).toMatchObject({ ownerEmail: ADMIN_EMAIL, noteId: id, quotedText: "zebrafish", textAtStamp: "zebrafish" });
    // Selecting and highlighting opened no reply, not even a draft of one.
    expect(await getAnnotationStates(sharedDoc.id)).toHaveLength(1);

    await page.reload();
    await expect(washIn(page, id)).toHaveText("zebrafish");
    await expect(menu(page)).toContainText("Highlights (1)");
    await menu(page).click();
    await expect(page.getByText(/^in .+’s note$/)).toBeVisible();
    await page.getByRole("checkbox", { name: "Show in text" }).uncheck();
    expect(await paint()).toBe("none");
    await page.getByRole("checkbox", { name: "Show in text" }).check();
    await menu(page).click();

    await washIn(page, id).click();
    await expect(popover(page)).toContainText("Highlighted for you alone.");
    await popover(page).getByRole("button", { name: "Remove" }).click();
    await expect(washIn(page, id)).toHaveCount(0);
    await expect(menu(page)).toHaveCount(0);
    await expect.poll(() => getTestHighlights(sharedDoc.id)).toEqual([]);
  });

  test("the offer sits by its selection as the doc's does, and goes with a click elsewhere", async ({ page, sharedDoc }) => {
    await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await expect(page.getByTestId("live-doc-synced")).toBeAttached({ timeout: 15_000 });

    /** How far below its selection's end a popover's box starts, and how far right of it. */
    const gapOf = async (testId: string) => {
      const popup = page.getByTestId(testId);
      await expect(popup).toBeVisible();
      return popup.evaluate((el) => {
        const selected = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return { below: Math.round(box.top - selected.bottom), right: Math.round(box.left - selected.right), fits: box.right <= window.innerWidth };
      });
    };
    await selectTextInBody(page, QUOTED_TEXT);
    const inDoc = await gapOf("annotation-popup");
    await page.getByTestId("annotation-popup").getByRole("button", { name: "Cancel" }).click();

    await selectTextInAnnotation(page, "zebrafish");
    const inNote = await gapOf("note-selection-popup");
    // The two bodies' line boxes differ by a pixel or two around the text.
    expect(Math.abs(inNote.below - inDoc.below)).toBeLessThanOrEqual(4);
    expect(inNote.fits).toBe(true);

    await page.getByRole("heading", { name: "Annotations" }).click();
    await expect(noteSelectionPopup(page)).toHaveCount(0);
    expect(await getAnnotationStates(sharedDoc.id)).toHaveLength(1);
  });

  test("with a reply open, a selection re-points it, and highlighting instead gives it back its passage", async ({
    page,
    sharedDoc,
  }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await replyToTextInAnnotation(page, "zebrafish");
    const composer = annotationEditor(page);
    await expect(composer).toBeVisible({ timeout: 15_000 });

    await selectTextInAnnotation(page, "narwhal");
    const offer = noteSelectionPopup(page);
    await expect(offer).toContainText("Your reply now quotes: “narwhal”");
    // Above the passage, clear of the composer under this one-line note.
    const [offerBox, composerBox] = [(await offer.boundingBox())!, (await composer.boundingBox())!];
    expect(offerBox.y + offerBox.height).toBeLessThanOrEqual(composerBox.y);
    const draft = async () => (await getAnnotationStates(sharedDoc.id)).find((a) => a.parentAnnotationId === id);
    await expect.poll(async () => (await draft())?.quotedText).toBe("narwhal");
    await offer.getByRole("button", { name: "Highlight instead" }).click();
    await expect(offer).toHaveCount(0);

    await expect(washIn(page, id)).toHaveText("narwhal");
    await expect(card(page, id).locator(".pending-annotation").first()).toHaveText("zebrafish");
    await expect.poll(async () => (await draft())?.quotedText).toBe("zebrafish");

    await composer.click();
    // The composer taking the focus leaves the quoted passage marked.
    await expect(card(page, id).locator(".pending-annotation").first()).toHaveText("zebrafish");
    await page.keyboard.type("E2E about the first");
    await page.getByRole("button", { name: "Post annotation" }).click();
    await expect.poll(() => getReplyAnchorFacts(id), { timeout: 15_000 }).toEqual({ quotedText: "zebrafish", textAtStamp: "zebrafish" });
  });

  test("a reply that quoted nothing quotes nothing again once its selection is highlighted instead", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await expect(card(page, id).getByRole("textbox", { name: "Annotation" })).toBeVisible();
    await card(page, id).getByRole("button", { name: "Reply" }).click();
    const composer = annotationEditor(page);
    await expect(composer).toBeVisible({ timeout: 15_000 });

    await selectTextInAnnotation(page, "narwhal");
    const reply = async () => (await getAnnotationStates(sharedDoc.id)).find((a) => a.parentAnnotationId === id);
    // Stored first, which is what a post with no anchor would keep.
    await expect.poll(async () => (await reply())?.quotedText).toBe("narwhal");
    await noteSelectionPopup(page).getByRole("button", { name: "Highlight instead" }).click();
    await expect(washIn(page, id)).toHaveText("narwhal");

    await composer.click();
    await page.keyboard.type("E2E about the whole note");
    await page.getByRole("button", { name: "Post annotation" }).click();
    await expect.poll(async () => (await reply())?.status, { timeout: 15_000 }).toBe("LIVE");
    expect(await reply()).toMatchObject({ quotedText: "", anchored: false });
  });

  test("a reply that quotes nothing posts that way even if taking its passage off the draft failed", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await expect(card(page, id).getByRole("textbox", { name: "Annotation" })).toBeVisible();
    await card(page, id).getByRole("button", { name: "Reply" }).click();
    const composer = annotationEditor(page);
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await selectTextInAnnotation(page, "narwhal");
    const reply = async () => (await getAnnotationStates(sharedDoc.id)).find((a) => a.parentAnnotationId === id);
    await expect.poll(async () => (await reply())?.quotedText).toBe("narwhal");

    // The next action is the one that takes the passage off the draft.
    let lost = 0;
    await page.route(
      (url) => url.pathname === `/doc/${sharedDoc.slug}`,
      (route) => (route.request().headers()["next-action"] && lost++ === 0 ? route.abort() : route.fallback()),
    );
    await noteSelectionPopup(page).getByRole("button", { name: "Highlight instead" }).click();
    await expect(washIn(page, id)).toHaveText("narwhal");
    expect(lost).toBeGreaterThan(0);
    expect((await reply())?.quotedText).toBe("narwhal");

    await composer.click();
    await page.keyboard.type("E2E about the whole note");
    await page.getByRole("button", { name: "Post annotation" }).click();
    await expect.poll(async () => (await reply())?.status, { timeout: 15_000 }).toBe("LIVE");
    expect(await reply()).toMatchObject({ quotedText: "", anchored: false });
  });

  test("a highlight that lands while the reader is typing a reply leaves the caret alone", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await replyToTextInAnnotation(page, "zebrafish");
    const composer = annotationEditor(page);
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await selectTextInAnnotation(page, "narwhal");
    const actions = await holdServerActions(page, `/doc/${sharedDoc.slug}`);
    await noteSelectionPopup(page).getByRole("button", { name: "Highlight instead" }).click();
    await expect.poll(() => actions.sent()).toBeGreaterThan(0);
    await composer.click();
    await page.keyboard.type("before ");
    await actions.releaseAllAndStop();
    await expect(washIn(page, id)).toHaveText("narwhal");
    await page.keyboard.type("and after");
    await expect(composer).toHaveText("before and after");
  });

  test("a drag across a note's words offers both, and a click in the note takes the offer away", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    const body = card(page, id).getByRole("textbox", { name: "Annotation" });
    await expect(body).toBeVisible();
    const box = (await body.locator("p").boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 8, { steps: 6 });
    await page.mouse.move(box.x + 120, box.y + 8, { steps: 6 });
    await page.mouse.up();
    const offer = noteSelectionPopup(page);
    await expect(offer.getByRole("button")).toHaveText(["Reply", "Highlight", "Cancel"]);
    // A reader's pace: a click within a double click's time of the drag's end
    // leaves the selection standing, here as in the doc. And past the selected
    // words, since a click on them leaves the offer, there too.
    await page.waitForTimeout(700);
    await page.mouse.click(box.x + 180, box.y + 8);
    await expect(offer).toHaveCount(0);
    await expect(card(page, id).locator(".pending-annotation")).toHaveCount(0);
  });

  test("the editor's rail offers a reply alone, and marks what an open one quotes", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/doc/${sharedDoc.id}/edit`);
    await waitForDocCollabReady(page);
    await selectTextInAnnotation(page, "zebrafish");
    const offer = noteSelectionPopup(page);
    await expect(offer.getByRole("button")).toHaveText(["Reply", "Cancel"]);
    await offer.getByRole("button", { name: "Reply" }).click();
    await expect(annotationEditor(page)).toBeVisible({ timeout: 15_000 });
    const quoted = card(page, id).locator(".pending-annotation");
    await expect(quoted).toHaveText("zebrafish");
    // No popover to end this one, and the mark follows it all the same.
    await selectTextInAnnotation(page, "narwhal");
    await expect(quoted).toHaveText("narwhal");
    await expect(offer).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(quoted).toHaveCount(0);
  });

  test("a reply that can't be opened leaves no passage behind for the next", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    // Refused as the server would refuse it, by naming a parent that isn't there.
    let refused = false;
    await page.route(
      (url) => url.pathname === `/doc/${sharedDoc.slug}`,
      (route) => {
        const data = route.request().postData();
        if (refused || !route.request().headers()["next-action"] || !data?.includes(id)) return route.fallback();
        refused = true;
        return route.fallback({ postData: data.replaceAll(id, "nothing-by-this-id") });
      },
    );
    await replyToTextInAnnotation(page, "zebrafish");
    await expect.poll(() => refused).toBe(true);
    await expect(card(page, id).locator(".pending-annotation")).toHaveCount(0);
    await card(page, id).getByRole("button", { name: "Reply" }).click();
    await expect(annotationEditor(page)).toBeVisible({ timeout: 15_000 });
    await expect(card(page, id).locator(".pending-annotation")).toHaveCount(0);
  });

  test("deleting a note takes its highlights off the list", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await highlightInNote(page, "zebrafish");
    await expect(menu(page)).toContainText("Highlights (1)");
    await card(page, id).getByRole("button", { name: "Delete", exact: true }).click();
    await card(page, id).getByRole("button", { name: "Yes", exact: true }).click();
    await expect(menu(page)).toHaveCount(0, { timeout: 15_000 });
  });

  test("the list reaches one in a reply under a collapsed card, and one past a long note's cut", async ({ page, sharedDoc }) => {
    const long = `E2E long note. ${"A sentence of filler for a note that runs on past its cut. ".repeat(60)}The final platypus.`;
    const root = await note(sharedDoc.id);
    const reply = await note(sharedDoc.id, `E2E reply. ${long}`, root.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await expect(card(page, reply.id).locator("[data-clamp]")).toHaveAttribute("data-clamp", "clamped", { timeout: 15_000 });
    await highlightInNote(page, "platypus", 1);
    await card(page, root.id).getByRole("button", { name: "Collapse annotation" }).click();
    await page.reload();
    await expect(card(page, reply.id)).toHaveCount(0);

    await menu(page).click();
    // Collapsed is not lost: the list says nothing of a body it hasn't seen.
    await expect(page.getByText("Passage not found")).toHaveCount(0);
    await page.getByRole("button", { name: "“platypus”" }).click();
    await expect(washIn(page, reply.id)).toBeInViewport({ timeout: 15_000 });
    await expect(popover(page)).toBeInViewport();
    await expect(card(page, reply.id).locator("[data-clamp]")).toHaveAttribute("data-clamp", "open");
  });

  test("a note edited out from under one lists it as not found, and finds it when the words come back", async ({ page, sharedDoc }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await highlightInNote(page, "zebrafish");
    const rewrite = async (text: string) => {
      await card(page, id).getByRole("button", { name: "Edit", exact: true }).click();
      const editor = annotationEditor(page);
      await expect(editor).toBeVisible({ timeout: 15_000 });
      await editor.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(text);
      await card(page, id).getByRole("button", { name: "Done" }).click();
      await expect(editor).toHaveCount(0);
      await expect(card(page, id)).toContainText(text);
    };
    await rewrite("E2E note naming only a narwhal.");
    await expect(washIn(page, id)).toHaveCount(0);
    await menu(page).click();
    await expect(page.getByText(/note · Passage not found/)).toBeVisible();
    await menu(page).click();
    await rewrite("E2E note, again with its zebrafish.");
    await expect(washIn(page, id)).toHaveText("zebrafish");
  });

  test("nobody else sees one, and Clear all takes the doc's and the notes' together", async ({ page, sharedDoc, secondUser }) => {
    const { id } = await note(sharedDoc.id);
    await page.goto(`/doc/${sharedDoc.slug}`);
    await expect(page.getByTestId("live-doc-synced")).toBeAttached({ timeout: 15_000 });
    await highlightInNote(page, "zebrafish");
    await selectTextInBody(page, QUOTED_TEXT);
    await page.getByTestId("annotation-popup").getByRole("button", { name: "Highlight" }).click();
    await expect(menu(page)).toContainText("Highlights (2)");

    const { page: other } = await secondUser({ role: "ADMIN" });
    await other.goto(`/doc/${sharedDoc.slug}`);
    await expect(card(other, id).getByRole("textbox", { name: "Annotation" })).toBeVisible();
    await expect(other.locator("[data-highlight-ids]")).toHaveCount(0);
    await expect(menu(other)).toHaveCount(0);

    await menu(page).click();
    await page.getByRole("button", { name: "Clear all" }).click();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(page.locator("[data-highlight-ids]")).toHaveCount(0);
    expect(await getTestHighlights(sharedDoc.id)).toEqual([]);
  });
});

test("over MCP: a note is highlighted by id or card, listed on its doc, and unhighlighted; a draft and a PDF's note are not", async ({ request }) => {
  const agent = await createAgent(request);
  const doc = await createTestDoc({ authorEmail: ADMIN_EMAIL, visibility: "SHARED", bodyText: "The fox jumps over the dog." });
  const file = await createTestFile({ ownerEmail: ADMIN_EMAIL, visibility: "SHARED" });
  try {
    const { id } = await note(doc.id);
    const url = `/doc/${doc.slug}`;
    const made = await agent.call("highlight", { on: id, highlights: [{ quote: "zebrafish", note: "Which one?" }, { quote: "narwhal", color: "green" }] });
    expect(made.isError, JSON.stringify(made.error)).toBe(false);
    expect(made.result).toMatchObject({ on: url, in: id, total: 2 });
    const [first] = made.result.highlights as { id: string }[];
    await agent.call("highlight", { on: url, highlights: [{ quote: "The fox" }] });

    // By its card, and again: the highlight already there.
    const thread = await agent.call("read", { url: id });
    const again = await agent.call("highlight", { on: String(thread.result.card), highlights: [{ quote: "zebrafish" }] });
    expect(again.result).toMatchObject({ in: id, total: 2, highlights: [{ id: first.id, existing: true }] });
    // A fragment that is no card's still names the doc.
    const heading = await agent.call("highlight", { on: `${url}#a-heading`, highlights: [{ quote: "the dog" }] });
    expect(heading.result.in).toBeUndefined();

    const read = await agent.call("read", { url, include: ["highlights"] });
    const { total, items } = read.result.highlights as { total: number; items: Record<string, unknown>[] };
    expect(total).toBe(4);
    const inNote = items.find((h) => h.id === first.id)!;
    expect(inNote).toMatchObject({ quote: "zebrafish", note: "Which one?", in: id });
    expect(inNote.lost).toBeUndefined();
    expect((await getTestHighlights(doc.id)).every((h) => h.quotedText === h.textAtStamp)).toBe(true);

    expect((await agent.call("highlight", { on: id, highlights: [{ quote: "walrus" }] })).error.code).toBe("no_match");
    const draft = await createTestAnnotation({ docId: doc.id, authorEmail: ADMIN_EMAIL, bodyText: "E2E private words.", draft: true });
    expect((await agent.call("highlight", { on: draft.id, highlights: [{ quote: "private" }] })).error.code).toBe("not_found");
    const onPdf = await createTestAnnotation({ fileId: file.id, authorEmail: ADMIN_EMAIL, bodyText: "E2E note on a PDF." });
    expect((await agent.call("highlight", { on: onPdf.id, highlights: [{ quote: "PDF" }] })).error.code).toBe("invalid");

    // One note's, by id; an id from elsewhere in the doc isn't in it.
    const docOwn = items.find((h) => h.in === undefined)!;
    expect((await agent.call("unhighlight", { on: id, ids: [first.id, String(docOwn.id)] })).result).toMatchObject({ removed: 1, left: 1 });
    // The doc's take in its notes'.
    expect((await agent.call("unhighlight", { on: url, all: true })).result).toMatchObject({ removed: 3, left: 0 });
  } finally {
    await deleteTestDoc(doc.id);
    await deleteTestFile(file.id);
    await agent.dispose();
  }
});

test("over MCP: one call naming a passage twice makes one highlight, in the color the second gives it", async ({ request }) => {
  const agent = await createAgent(request);
  const doc = await createTestDoc({ authorEmail: ADMIN_EMAIL, visibility: "SHARED", bodyText: "The fox jumps over the dog." });
  try {
    const url = `/doc/${doc.slug}`;
    const made = await agent.call("highlight", { on: url, highlights: [{ quote: "The fox" }, { quote: "The fox", color: "green" }] });
    expect(made.isError, JSON.stringify(made.error)).toBe(false);
    const [first, second] = made.result.highlights as { id: string; color?: string; existing?: boolean }[];
    expect(second).toMatchObject({ id: first.id, existing: true, color: "green" });
    expect(first).toMatchObject({ color: "green" });
    expect(made.result.total).toBe(1);

    expect(await getTestHighlights(doc.id)).toHaveLength(1);
    const read = await agent.call("read", { url, include: ["highlights"] });
    expect((read.result.highlights as { items: Record<string, unknown>[] }).items).toMatchObject([{ id: first.id, color: "green" }]);
  } finally {
    await deleteTestDoc(doc.id);
    await agent.dispose();
  }
});
