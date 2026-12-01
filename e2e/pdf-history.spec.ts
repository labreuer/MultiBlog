import type { Page } from "@playwright/test";
import { test, expect, signIn, gotoOk } from "./fixtures";
import { ADMIN_EMAIL, createTestAnnotation, createTestFile, deleteTestFile, type TestFile } from "./db";
import type { TestLinkItem, TestOutlineItem } from "../scripts/make-test-pdf";

// docs/PDF.md §10d — the browser history /pdf/[slug]'s viewer keeps. A link
// the document draws, a Contents entry and the page box each leave an entry,
// and Back puts the view back where the reader left it; ‹ › and a page the
// reader is already on leave none.
//
// Every entry the viewer writes is state on the page's own address, so none of
// this changes the URL: a spec that asserted on the address would pass
// whether or not anything worked. The assertions are on the view instead —
// the page box, and the container's scroll offset, to a few pixels.

const PAGES = Array.from({ length: 8 }, (_, i) => [
  `This is sheet ${i + 1} of the history fixture.`,
  i === 0 ? "Follow this line to sheet six." : `Filler for sheet ${i + 1}.`,
  i === 1 ? "Follow this line to sheet four, by name." : `More filler for sheet ${i + 1}.`,
]);

const LINKS: TestLinkItem[] = [
  { page: 1, line: 1, to: { page: 6 } },
  { page: 2, line: 2, to: { page: 4, named: "sheetFour" } },
];

const OUTLINE: TestOutlineItem[] = [
  { title: "Opening", page: 1 },
  { title: "Middle", page: 5 },
  { title: "Close", page: 7, named: "theClose" },
];

async function waitForViewer(page: Page) {
  await page.waitForFunction(() => document.querySelector(".pdfViewer .page .textLayer") !== null, undefined, {
    timeout: 30_000,
  });
}

const pageBox = (page: Page) => page.getByLabel("Page number");

/** The viewer's scroll offset: what Back is asked to restore. */
function scrollTop(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector<HTMLElement>("[data-pdf-container]")!.scrollTop);
}

/**
 * Scrolls the viewer by `delta` pixels and waits for pdfjs to report the new
 * view: its scroll handler runs on a frame, and `updateviewarea` after it,
 * which is what the history measures the view from.
 */
async function scrollBy(page: Page, delta: number) {
  await page.evaluate(async (by) => {
    document.querySelector<HTMLElement>("[data-pdf-container]")!.scrollTop += by;
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  }, delta);
}

/**
 * What the current history entry holds of the view (`history.state.pdfView`,
 * pdf-history.ts), or null where it holds none. An entry a fragment
 * navigation made holds its index alone until the view has rested.
 */
function entryView(page: Page): Promise<{ index: number; page?: number; top?: number } | null> {
  return page.evaluate(() => (history.state as { pdfView?: { index: number; page?: number; top?: number } } | null)?.pdfView ?? null);
}

/**
 * Scrolls on, and waits for the entry to be told where the view came to rest:
 * a second after it stops (`SETTLE_MS`). Waited for on the entry itself, which
 * is the thing a Back, a reload or a refresh then reads.
 */
async function scrollAndSettle(page: Page, delta: number): Promise<number> {
  const told = (await entryView(page))?.top;
  await scrollBy(page, delta);
  await expect.poll(async () => (await entryView(page))?.top, { timeout: 10_000 }).not.toBe(told);
  return scrollTop(page);
}

/** A link the document draws on a sheet: pdfjs's own `<a>` in its annotation layer. */
const documentLink = (page: Page, sheet: number) =>
  page.locator(`.page[data-page-number="${sheet}"] .annotationLayer .linkAnnotation a`).first();

async function openContents(page: Page) {
  await page.getByRole("tab", { name: "Contents" }).click();
}

/**
 * Marks the document, so a later look can tell a same-document Back from a
 * reload: Next reloads the page on a `popstate` to an entry whose state is an
 * object without its `__NA` (pdf-history.ts's header), which reads exactly
 * like Back working, at the address the test expects.
 */
async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __historySpec?: true }).__historySpec = true;
  });
}

async function stillTheSameDocument(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __historySpec?: true }).__historySpec === true);
}

/** Page-data fetches Next makes while `work` runs: a Back between two of the viewer's entries should need none. */
async function rscRequestsDuring(page: Page, work: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const onRequest = (request: import("@playwright/test").Request) => {
    if (request.url().includes("_rsc=") || request.headers()["rsc"] === "1") seen.push(request.url());
  };
  page.on("request", onRequest);
  try {
    await work();
  } finally {
    page.off("request", onRequest);
  }
  return seen;
}

test.describe("pdf viewer history", () => {
  let file: TestFile;

  test.beforeAll(async () => {
    file = await createTestFile({ ownerEmail: ADMIN_EMAIL, visibility: "SHARED", pages: PAGES, links: LINKS, outline: OUTLINE });
  });

  test.afterAll(async () => {
    await deleteTestFile(file.id);
  });

  test.beforeEach(async ({ page }) => {
    await signIn(page, ADMIN_EMAIL);
    await gotoOk(page, `/pdf/${file.slug}`);
    await waitForViewer(page);
    await markDocument(page);
  });

  test("a link the document draws: Back returns to where the reader was, Forward to where it went", async ({ page }) => {
    // Off the top of the sheet, so a Back that only found the right *page*
    // would be told apart from one that found the place on it. Not so far that
    // the link leaves the view, or the click scrolls it back in first.
    await scrollBy(page, 40);
    const before = await scrollTop(page);

    await documentLink(page, 1).click();
    await expect(pageBox(page)).toHaveValue("6");
    const there = await scrollTop(page);

    const fetched = await rscRequestsDuring(page, async () => {
      await page.goBack();
      await expect.poll(() => scrollTop(page)).toBeCloseTo(before, -1);
      await expect(pageBox(page)).toHaveValue("1");

      await page.goForward();
      await expect(pageBox(page)).toHaveValue("6");
      await expect.poll(() => scrollTop(page)).toBeCloseTo(there, -1);
    });
    expect(fetched, "Back and Forward between the viewer's own entries fetch nothing").toEqual([]);
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("a link to a named destination leaves an entry too", async ({ page }) => {
    // A load of its own, by way of another page: a `goto` that changes only
    // the fragment is a fragment navigation, which the viewer answers by a
    // jump and not by opening there (the fragment test below).
    await gotoOk(page, "/files");
    await gotoOk(page, `/pdf/${file.slug}#sheet=2`);
    await waitForViewer(page);
    await markDocument(page);
    await expect(pageBox(page)).toHaveValue("2");

    await documentLink(page, 2).click();
    await expect(pageBox(page)).toHaveValue("4");

    // Back to the entry the page was *opened* on by `#sheet=`, which pdfjs's
    // own history restores by a grammar that doesn't know `sheet=` (§10d).
    // A reload would open at sheet 2 as well, by the address.
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("2");
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("a Contents entry leaves an entry, and the same entry again from where it landed doesn't", async ({ page }) => {
    await openContents(page);
    const opened = await page.evaluate(() => history.length);

    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");
    expect(await page.evaluate(() => history.length)).toBe(opened + 1);

    // A second click with nothing moved in between has nothing for Back to
    // undo. Counted after the next jump rather than straight after this one:
    // pdfjs pushes after an `await`, so an entry this click wrongly added
    // could still be on its way.
    await page.getByRole("treeitem", { name: "Middle" }).click();

    // By name, from there.
    await page.getByRole("treeitem", { name: "Close" }).click();
    await expect(pageBox(page)).toHaveValue("7");
    expect(await page.evaluate(() => history.length)).toBe(opened + 2);

    await page.goBack();
    await expect(pageBox(page)).toHaveValue("5");
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("the same Contents entry again, after scrolling straight on from it, leaves an entry", async ({ page }) => {
    await openContents(page);
    const opened = await page.evaluate(() => history.length);

    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");

    // Straight on, inside the second the entry waits before it is told where
    // the view rests: where the jump landed is measured as it lands, so this
    // is a view that has moved, and the place Back should return to.
    const scrolledTo = await scrollAndSettle(page, 80);

    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect.poll(() => scrollTop(page)).toBeLessThan(scrolledTo - 40);
    expect(await page.evaluate(() => history.length)).toBe(opened + 2);

    await page.goBack();
    await expect.poll(() => scrollTop(page)).toBeCloseTo(scrolledTo, -1);
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("the page box leaves an entry; the step buttons and the page already shown leave none", async ({ page }) => {
    const opened = await page.evaluate(() => history.length);

    await pageBox(page).fill("5");
    await pageBox(page).press("Enter");
    await expect(pageBox(page)).toHaveValue("5");
    expect(await page.evaluate(() => history.length)).toBe(opened + 1);

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(pageBox(page)).toHaveValue("6");
    expect(await page.evaluate(() => history.length)).toBe(opened + 1);

    // The box submits on blur as well as on Enter, with whatever it shows.
    await pageBox(page).fill("6");
    await pageBox(page).press("Enter");
    await pageBox(page).blur();
    expect(await page.evaluate(() => history.length)).toBe(opened + 1);

    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
  });

  test("a jump's page, drawn after the reader has gone on, doesn't pull the view back to it", async ({ page }) => {
    // pdfjs focuses a destination's text layer when that layer is next drawn
    // (pdf-event-bus.ts), and a browser scrolls what is focused into view. So:
    // away again in the frame the jump scrolls in, before the page it went to
    // is drawn, and then near enough to that page for pdfjs to draw it.
    await openContents(page);
    await page.evaluate(() => {
      const container = document.querySelector<HTMLElement>("[data-pdf-container]")!;
      container.addEventListener("scroll", () => (container.scrollTop = 0), { once: true });
    });
    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect.poll(async () => (await entryView(page))?.index).toBe(1);

    const drawn = page.locator('.page[data-page-number="5"] .textLayer .endOfContent');
    /** How far the view's top is from a sheet's, in pixels: read in one step, where the page box lags a scroll by a frame. */
    const offFrom = (sheet: number) =>
      page.evaluate((n) => {
        const container = document.querySelector<HTMLElement>("[data-pdf-container]")!;
        const sheetTop = document.querySelector<HTMLElement>(`.page[data-page-number="${n}"]`)!.offsetTop;
        return Math.abs(container.scrollTop - sheetTop);
      }, sheet);

    // Drawn already, out of view: the view is still at the top.
    if ((await drawn.count()) > 0) expect(await offFrom(1)).toBeLessThan(40);

    // The sheet before it, which fills the view: pdfjs draws the next one ahead.
    await pageBox(page).fill("4");
    await pageBox(page).press("Enter");
    await expect(pageBox(page)).toHaveValue("4");
    await drawn.waitFor({ state: "attached" });
    expect(await offFrom(4)).toBeLessThan(40);
    expect(await page.evaluate(() => document.activeElement?.classList.contains("textLayer") ?? false)).toBe(false);
  });

  test("a fragment followed in the page leaves an entry the history works from, and never reloads the page", async ({ page }) => {
    await openContents(page);
    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");

    // A fragment navigation: an entry the browser made, with no state. The
    // history gives it Next's fields and its place after the entry it was
    // made from, and tells it where the view is once that has rested.
    await page.evaluate(() => {
      window.location.hash = "sheet=3";
    });
    await expect(pageBox(page)).toHaveValue("3");
    await expect.poll(async () => (await entryView(page))?.index).toBe(2);
    expect(await page.evaluate(() => (history.state as { __NA?: boolean } | null)?.__NA)).toBe(true);
    await expect.poll(async () => (await entryView(page))?.page, { timeout: 10_000 }).toBe(3);
    const atFragment = await scrollTop(page);

    // A jump from that entry leaves an entry, as from any other.
    await page.getByRole("treeitem", { name: "Close" }).click();
    await expect(pageBox(page)).toHaveValue("7");
    expect((await entryView(page))?.index).toBe(3);

    // Back onto the fragment's entry, to its view.
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("3");
    await expect.poll(() => scrollTop(page)).toBeCloseTo(atFragment, -1);
    // Back across the fragment to the entry before it.
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("5");
    await page.goForward();
    await expect(pageBox(page)).toHaveValue("3");
    await page.goForward();
    await expect(pageBox(page)).toHaveValue("7");

    await page.goBack();
    await page.goBack();
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("a note's permalink leaves an entry that Back and Forward work across", async ({ page }) => {
    const noted = await createTestFile({ ownerEmail: ADMIN_EMAIL, visibility: "SHARED", pages: PAGES, outline: OUTLINE });
    try {
      const body = "A note to link to.";
      await createTestAnnotation({ fileId: noted.id, authorEmail: ADMIN_EMAIL, bodyText: body, pdfRect: { sheet: 1, rect: [72, 600, 300, 640] } });
      await gotoOk(page, `/pdf/${noted.slug}`);
      await waitForViewer(page);
      await markDocument(page);

      // The time on a card is its permalink, a plain fragment link: the
      // commonest way a reader makes an entry the browser wrote.
      await page.getByRole("tab", { name: "Annotations" }).click();
      const card = page.locator("[data-comment-id]").filter({ hasText: body }).first();
      await card.locator("a[id][href^='#']").first().click();
      await expect.poll(() => page.evaluate(() => window.location.hash)).not.toBe("");
      await expect.poll(async () => (await entryView(page))?.index).toBe(1);

      await openContents(page);
      await page.getByRole("treeitem", { name: "Middle" }).click();
      await expect(pageBox(page)).toHaveValue("5");
      expect((await entryView(page))?.index).toBe(2);

      await page.goBack();
      await expect(pageBox(page)).toHaveValue("1");
      expect(await page.evaluate(() => window.location.hash)).not.toBe("");
      await page.goBack();
      await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
      await page.goForward();
      await page.goForward();
      await expect(pageBox(page)).toHaveValue("5");
      expect(await stillTheSameDocument(page)).toBe(true);
    } finally {
      await deleteTestFile(noted.id);
    }
  });

  test("a link under a note's highlight is followed, and the side panel stays on its tab", async ({ page }) => {
    const noted = await createTestFile({ ownerEmail: ADMIN_EMAIL, visibility: "SHARED", pages: PAGES, links: LINKS, outline: OUTLINE });
    try {
      // Over the link's own rectangle on sheet 1 (make-test-pdf.ts: line 1's
      // baseline is 720 - 22, the rect from 4 below it to 14 above).
      const { id } = await createTestAnnotation({
        fileId: noted.id,
        authorEmail: ADMIN_EMAIL,
        bodyText: "A note over the link.",
        pdfRect: { sheet: 1, rect: [72, 694, 472, 712] },
      });
      await gotoOk(page, `/pdf/${noted.slug}`);
      await waitForViewer(page);
      const contentsTab = page.getByRole("tab", { name: "Contents" });
      await expect(contentsTab).toHaveAttribute("aria-selected", "true");
      await expect(page.locator(`[data-anno-id="${id}"]`).first()).toBeAttached();

      // The click is the link's: the view goes, and the note's card is not
      // asked for, which would turn the panel to Annotations.
      await documentLink(page, 1).click();
      await expect(pageBox(page)).toHaveValue("6");
      await expect(contentsTab).toHaveAttribute("aria-selected", "true");
    } finally {
      await deleteTestFile(noted.id);
    }
  });

  test("a reload, and Back from another page, open the PDF where the reader left it", async ({ page }) => {
    // Opened by `#sheet=`, so the view the entry holds is told apart from the
    // sheet its address names, which a fresh arrival opens at.
    await gotoOk(page, "/files");
    await gotoOk(page, `/pdf/${file.slug}#sheet=2`);
    await waitForViewer(page);
    await expect(pageBox(page)).toHaveValue("2");

    await openContents(page);
    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");
    const left = await scrollAndSettle(page, 60);

    await page.reload();
    await waitForViewer(page);
    await expect.poll(() => scrollTop(page)).toBeCloseTo(left, -1);
    await expect(pageBox(page)).toHaveValue("5");

    // To another page and back: the viewer mounts again on the same entry.
    await gotoOk(page, "/files");
    await page.goBack();
    await waitForViewer(page);
    await expect.poll(() => scrollTop(page)).toBeCloseTo(left, -1);
    await expect(pageBox(page)).toHaveValue("5");

    // The entry the reader jumped from holds its own view, not the top of the
    // sheet its address names. A step inside the document this Back loaded,
    // where a reload would open at sheet 2 by the address.
    await markDocument(page);
    await page.goBack();
    await expect(pageBox(page)).toHaveValue("2");
    expect(await stillTheSameDocument(page)).toBe(true);

    // And a fresh arrival at the same address is a new entry, which holds no view.
    await gotoOk(page, "/files");
    await gotoOk(page, `/pdf/${file.slug}#sheet=2`);
    await waitForViewer(page);
    await expect(pageBox(page)).toHaveValue("2");
    await expect.poll(() => scrollTop(page)).not.toBeCloseTo(left, -1);
  });

  test("a client navigation away, and Back, open the PDF where the reader left it, with no load", async ({ page }) => {
    await openContents(page);
    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");
    const left = await scrollAndSettle(page, 60);

    // A `<Link>`: Next's own navigation, which unmounts the viewer and keeps
    // the document. Back is then Next's replay of the entry, which keeps the
    // entry's state, and the viewer mounts again on it (§10d).
    await page.locator("header").getByRole("link", { name: "Files", exact: true }).click();
    await page.waitForURL(/\/files$/);
    await expect(page.locator(".pdfViewer")).toHaveCount(0);

    await page.goBack();
    await waitForViewer(page);
    await expect.poll(() => scrollTop(page)).toBeCloseTo(left, -1);
    await expect(pageBox(page)).toHaveValue("5");
    expect((await entryView(page))?.index).toBe(1);

    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("a passage link followed after a reload is jumped to", async ({ page }) => {
    // A passage at the foot of a sheet, so the view that shows it is told
    // apart from the top of its sheet, where the viewer's own jump for a
    // fragment's `sheet=` leaves the view.
    const foot = "The passage at the foot of sheet three.";
    const filler = Array.from({ length: 28 }, (_, i) => `Filler line ${i + 1} of sheet three.`);
    const long = await createTestFile({
      ownerEmail: ADMIN_EMAIL,
      visibility: "SHARED",
      pages: [["Sheet one."], ["Sheet two."], [...filler, foot], ["Sheet four."]],
    });
    try {
      await gotoOk(page, `/pdf/${long.slug}`);
      await waitForViewer(page);
      // The entry holds a view once the view has rested, and the reload opens on it.
      await scrollAndSettle(page, 40);
      await page.reload();
      await waitForViewer(page);
      await markDocument(page);

      // As a passage link in a note's body or in the banner is followed: a
      // fragment navigation. It is no part of the arrival, whose jumps stood
      // down for the view the entry held.
      await page.evaluate(() => {
        window.location.hash = "sheet=3&text=at+the+foot+of+sheet+three";
      });
      const region = page.locator('.pdfViewer .page[data-page-number="3"] .annoRectLink');
      await expect(region).toHaveCount(1, { timeout: 20_000 });
      await expect
        .poll(() =>
          region.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const view = document.querySelector<HTMLElement>("[data-pdf-container]")!.getBoundingClientRect();
            return box.top >= view.top && box.bottom <= view.bottom;
          }),
        )
        .toBe(true);
      expect(await stillTheSameDocument(page)).toBe(true);
    } finally {
      await deleteTestFile(long.id);
    }
  });

  test("a refresh costs the entry its view, which is written back without a scroll", async ({ page }) => {
    await openContents(page);
    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");
    const there = await scrollAndSettle(page, 60);
    expect((await entryView(page))?.index).toBe(1);

    // A field of the spec's own beside the viewer's, to see the refresh land:
    // Next rewrites the entry with its own fields alone (docs/PDF.md §10d),
    // so the field going is the rewrite having happened.
    //
    // Asked for again until it does: a refresh is a transition, and on this
    // page one can go uncommitted with nothing to show for it (CLAUDE.md's
    // `router.refresh()` invariant).
    await page.evaluate(() => {
      history.replaceState({ ...history.state, historySpecMark: true }, "");
    });
    await expect(async () => {
      await page.evaluate(() => (window as unknown as { next: { router: { refresh(): void } } }).next.router.refresh());
      await expect
        .poll(() => page.evaluate(() => (history.state as { historySpecMark?: true } | null)?.historySpecMark ?? null), { timeout: 4_000 })
        .toBeNull();
    }).toPass({ timeout: 30_000 });

    // Back with its index, which nothing but the viewer's own copy remembers.
    await expect.poll(async () => (await entryView(page))?.index).toBe(1);

    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
    await page.goForward();
    await expect.poll(() => scrollTop(page)).toBeCloseTo(there, -1);
    await expect(pageBox(page)).toHaveValue("5");
    expect(await stillTheSameDocument(page)).toBe(true);
  });

  test("Back from the viewer's first entry leaves the PDF", async ({ page }) => {
    await gotoOk(page, "/files");
    await gotoOk(page, `/pdf/${file.slug}`);
    await waitForViewer(page);
    await openContents(page);

    await page.getByRole("treeitem", { name: "Middle" }).click();
    await expect(pageBox(page)).toHaveValue("5");

    await page.goBack();
    await expect(pageBox(page)).toHaveValue("1");
    await page.goBack();
    await expect(page).toHaveURL(/\/files$/);
  });
});
