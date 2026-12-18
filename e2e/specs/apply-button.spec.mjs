// The Apply button on a card of a board with an apply adapter (Djinni): one
// click posts the letter as it stands on the card to /apply and the card shows
// what came back. The server side is the real applier over a fake adapter
// (e2e/support/dashboard-server.mjs): no board is opened.
import { test, expect, cardsTitled } from "../fixtures/dashboard.mjs";
import { JOBS, DEFAULT_STATE } from "../support/jobs.mjs";

const TEXT = {
  questions: "Employer questions — apply on the site",
  closed: "Vacancy is closed",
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

    test("only the Djinni card has the button; the others keep a read-only letter", async ({ dashboard }) => {
      const acme = dashboard.card(JOBS.acme.title);
      await acme.openCoverLetter();
      await expect(acme.copyButton).toBeVisible();
      await expect(acme.applyButton).toHaveCount(0);
      await expect(acme.coverLetter).toHaveCount(0);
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
});
