// The Apply button on a card of a board with an apply adapter (Djinni): one
// click posts the letter as it stands on the card to /apply and the card shows
// what came back. The server side is the real applier over a fake adapter
// (e2e/support/dashboard-server.mjs): no board is opened.
import { test, expect, cardsTitled } from "../fixtures/dashboard.mjs";
import { JOBS, DEFAULT_STATE } from "../support/jobs.mjs";

const TEXT = {
  questions: "Employer questions — apply on the site",
  closed: "Vacancy is closed",
  gone: "Page not found — nothing sent; the closed check will decide",
  "logged-out": "Session expired — run `node login.mjs djinni`",
  busy: "Browser busy — try again in a minute",
  unrecognized: "No apply form found — nothing sent",
  unverified: "Sent? Check the site",
  "dry-run": "Dry run — nothing sent",
};

test.describe("Apply button", () => {
  test.describe("applied", () => {
    test.use({ applyFake: { outcome: "applied", delayMs: 400 } });

    test("sends the letter as edited, shows Sending…, then Applied ✓ under the Applied tab", async ({ dashboard, server }) => {
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await sdet.rewriteLetter("Dear Globex,\n\nEdited on the card.");

      await sdet.apply();
      await expect(sdet.applyButton).toBeDisabled();
      await expect(sdet.applyButton).toHaveText(/^Sending…/);

      await expect(sdet.applyResult).toHaveText("Applied ✓");
      expect(server.applyCalls).toEqual([{ url: JOBS.globex.url, message: "Dear Globex,\n\nEdited on the card." }]);
      expect(server.readState()[JOBS.globex.url].status).toBe("applied");
      await expect(sdet.heading).toHaveText(/, applied$/);
      await expect(dashboard.appliedTab).toHaveText("Applied 1");
      await expect(sdet.applyButton).toBeHidden();

      await dashboard.reload();
      await expect(dashboard.cardTitles).toHaveText(cardsTitled("acme", "initech", "nowhere"));
      await dashboard.toggleAppliedTab();
      await dashboard.card(JOBS.globex.title).openCoverLetter();
      await expect(dashboard.card(JOBS.globex.title).applyButton).toBeHidden();
    });

    test("a double click sends once", async ({ dashboard, server }) => {
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await sdet.applyButton.dblclick();
      await expect(sdet.applyResult).toHaveText("Applied ✓");
      expect(server.applyCalls).toHaveLength(1);
    });

    test("an empty letter is not sent", async ({ dashboard, server }) => {
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await sdet.rewriteLetter("  \n ");
      await sdet.apply();
      await expect(sdet.applyResult).toHaveText("Letter is empty");
      expect(server.applyCalls).toHaveLength(0);
    });

    test("a board with no Apply at all keeps a read-only letter", async ({ dashboard }) => {
      const qa = dashboard.card(JOBS.initech.title);
      await qa.openCoverLetter();
      await expect(qa.copyButton).toBeVisible();
      await expect(qa.applyButton).toHaveCount(0);
      await expect(qa.openApplyButton).toHaveCount(0);
      await expect(qa.coverLetter).toHaveCount(0);
    });
  });

  for (const [outcome, text] of Object.entries(TEXT)) {
    test.describe(outcome, () => {
      test.use({ applyFake: { outcome } });

      test(`shows "${text}"${outcome === "closed" ? " and marks the card Closed" : ", leaves the status alone and the button usable"}`, async ({ dashboard, server }) => {
        const sdet = dashboard.card(JOBS.globex.title);
        await sdet.openCoverLetter();   // marks it Viewed
        await expect(sdet.heading).toHaveText(/, viewed$/);

        await sdet.apply();

        await expect(sdet.applyResult).toHaveText(text);
        if (outcome === "closed") {
          await expect(sdet.heading).toHaveText(/, closed$/);
          await expect(sdet.applyButton).toBeHidden();
        } else {
          expect(server.readState()[JOBS.globex.url].status).toBe("viewed");
          await expect(sdet.applyButton).toBeEnabled();
          await expect(sdet.applyButton).toHaveText(/^Apply/);
        }
      });
    });
  }

  test.describe("already applied in the store", () => {
    test.use({ applyFake: { outcome: "applied" }, seedState: { ...DEFAULT_STATE, [JOBS.globex.url]: { status: "applied" } } });

    test("the card offers no Apply button", async ({ dashboard }) => {
      await dashboard.toggleAppliedTab();
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await expect(sdet.copyButton).toBeVisible();
      await expect(sdet.applyButton).toBeHidden();
    });
  });

  test.describe("no answer", () => {
    test.use({ applyFake: { outcome: "applied" } });

    test("a server that is gone says nothing was sent", async ({ dashboard, server }) => {
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      server.stop();
      await sdet.apply();
      await expect(sdet.applyResult).toHaveText("Not sent — state server unreachable");
      await expect(sdet.applyButton).toBeEnabled();
      expect(server.applyCalls).toHaveLength(0);
    });
  });

  test.describe("copy", () => {
    test.describe.configure({ mode: "default" });
    test.use({ applyFake: { outcome: "applied" }, permissions: ["clipboard-read", "clipboard-write"] });

    test("Copy letter copies the edited letter", async ({ dashboard }) => {
      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await sdet.rewriteLetter("Edited.");
      await sdet.copyLetter();
      await expect(sdet.copyStatus).toHaveText("Copied");
      expect(await dashboard.clipboardText()).toBe("Edited.");
    });
  });

  // Review 2026-12-18 #4: the answer to an Apply must not replace edits the page has not pushed yet.
  test.describe("while offline edits are waiting", () => {
    test.use({ applyFake: { outcome: "closed" } });

    test("a note written offline on another card survives an Apply answer", async ({ dashboard, server }) => {
      await server.stop();
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openNote();
      await acme.writeNote("Written offline");
      await expect(dashboard.offlineBadge).toBeVisible();
      await server.restart();

      const sdet = dashboard.card(JOBS.globex.title);
      await sdet.openCoverLetter();
      await sdet.apply();
      await expect(sdet.applyResult).toHaveText("Vacancy is closed");

      await expect(acme.noteBox).toHaveValue("Written offline");
      await dashboard.reload();
      await expect.poll(() => server.readState()[JOBS.acme.url]?.note).toBe("Written offline");
    });
  });

  // DOU's rules forbid tools that reply automatically, and its form records
  // whether a person typed. So the tool sends nothing there: the button puts
  // the letter on the clipboard and opens DOU's own form for the owner.
  test.describe("a DOU card", () => {
    test.use({ applyFake: { outcome: "applied" }, permissions: ["clipboard-read", "clipboard-write"] });
    test.describe.configure({ mode: "default" });   // the system clipboard, as in copy-letter.spec

    // window.open, recorded instead of followed: the fixture's vacancy urls lead nowhere.
    const recordOpens = (page) => page.evaluate(() => { window.__opened = []; window.open = (url, target) => { window.__opened.push([String(url), target]); return {}; }; });
    const opened = (page) => page.evaluate(() => window.__opened);

    test("copies the letter as edited, opens the vacancy at DOU's reply form and sends nothing", async ({ dashboard, page, server }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await expect(acme.applyButton).toHaveCount(0);
      await acme.rewriteLetter("Вітаю!\n\nEdited for DOU.");
      await recordOpens(page);

      await acme.openApplyForm();

      await expect(acme.applyResult).toHaveText("Letter copied — paste it into the form, attach your resume and press Send");
      expect(await dashboard.clipboardText()).toBe("Вітаю!\n\nEdited for DOU.");
      expect(await opened(page)).toEqual([[JOBS.acme.url + "#apply", "_blank"]]);
      expect(server.applyCalls).toHaveLength(0);
      expect(server.readState()[JOBS.acme.url]?.status).not.toBe("applied");
    });

    test("Mark applied moves the card under the Applied tab and removes both buttons", async ({ dashboard, page, server }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await recordOpens(page);
      await acme.openApplyForm();

      await acme.markApplied();

      await expect(acme.heading).toHaveText(/, applied$/);
      await expect.poll(() => server.readState()[JOBS.acme.url]?.status).toBe("applied");
      await expect(acme.openApplyButton).toBeHidden();
      await expect(acme.markAppliedButton).toBeHidden();
      expect(server.applyCalls).toHaveLength(0);
    });

    test("an empty letter opens nothing", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await acme.rewriteLetter("   ");
      await recordOpens(page);
      await acme.openApplyForm();
      await expect(acme.applyResult).toHaveText("Letter is empty");
      expect(await opened(page)).toEqual([]);
    });

    test("a blocked pop-up says so: the letter is copied, the form is not open", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await page.evaluate(() => { window.open = () => null; });
      await acme.openApplyForm();
      await expect(acme.applyResult).toHaveText("Letter copied — the browser blocked the new tab: use Open job ↗");
      expect(await dashboard.clipboardText()).toBe(JOBS.acme.cover.replaceAll("\u200b", ""));
    });

    // Review 2026-12-18 #1: two clicks must not open two tabs.
    test("a double click opens one tab", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await recordOpens(page);
      await acme.openApplyButton.dblclick();
      await expect(acme.applyResult).toHaveText(/^Letter copied — paste/);
      expect(await opened(page)).toHaveLength(1);
      await expect(acme.openApplyButton).toBeEnabled();
    });

    test("the form hash replaces the url's own hash and keeps its query", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await recordOpens(page);
      await acme.root.evaluate((el) => { el.dataset.url = "https://jobs.example.test/v/1/?from=rss#reviews"; });
      await acme.openApplyForm();
      await expect(acme.applyResult).toHaveText(/^Letter copied — paste/);
      expect(await opened(page)).toEqual([["https://jobs.example.test/v/1/?from=rss#apply", "_blank"]]);
    });

    // Review 2026-12-18 #2: a url the page cannot parse must not leave the click silent.
    test("an unparsable vacancy link says so and opens nothing", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await recordOpens(page);
      await acme.root.evaluate((el) => { el.dataset.url = "https://"; });
      await acme.openApplyForm();
      await expect(acme.applyResult).toHaveText("Bad vacancy link — use Open job ↗ and Copy letter");
      expect(await opened(page)).toEqual([]);
    });

    test("a closed DOU card has neither button", async ({ dashboard }) => {
      await dashboard.toggleNewTab();
      await dashboard.toggleViewedTab();   // both off: the closed card shows
      const closed = dashboard.card(JOBS.umbrella.title);
      await closed.openCoverLetter();
      await expect(closed.copyButton).toBeVisible();
      await expect(closed.openApplyButton).toBeHidden();
      await expect(closed.markAppliedButton).toBeHidden();
    });
  });

  test.describe("a DOU card without a clipboard", () => {
    test("still opens the form and says the letter was not copied", async ({ dashboard, page }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await page.evaluate(() => {
        window.__opened = []; window.open = (url) => { window.__opened.push(String(url)); return {}; };
        Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) }, configurable: true });
      });
      await acme.openApplyForm();
      await expect(acme.applyResult).toHaveText("Form opened — the letter was not copied: use Copy letter");
      expect(await page.evaluate(() => window.__opened)).toEqual([JOBS.acme.url + "#apply"]);
    });
  });
});
