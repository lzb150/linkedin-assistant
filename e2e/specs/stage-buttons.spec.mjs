// What happened after an application: the stage buttons of an Applied card.
// The status stays "applied"; each stage is a timestamp beside it in the store.
import { test, expect } from "../fixtures/dashboard.mjs";
import { JOBS, DEFAULT_STATE } from "../support/jobs.mjs";

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
const applied = (n, more = {}) => ({ status: "applied", appliedAt: daysAgo(n), ...more });

test.describe("stage buttons", () => {
  test.use({ seedState: { ...DEFAULT_STATE, [JOBS.globex.url]: applied(2) } });

  test("only an Applied card has them", async ({ dashboard }) => {
    await dashboard.toggleAppliedTab();
    await expect(dashboard.card(JOBS.globex.title).stageButtons).toBeVisible();
    await expect(dashboard.card(JOBS.globex.title).stageButtons.getByRole("button")).toHaveText(["Replied", "Interview", "Offer", "Rejected"].map((l) => new RegExp(`^${l}`)));
    await expect(dashboard.card(JOBS.acme.title).stageButtons).toBeHidden();
  });

  test("Interview implies a reply, lands in the store beside status applied, and a second click takes both back", async ({ dashboard, server }) => {
    await dashboard.toggleAppliedTab();
    const globex = dashboard.card(JOBS.globex.title);

    await globex.toggleStage("Interview");

    await expect(globex.stageButton("Interview")).toHaveAttribute("aria-pressed", "true");
    await expect(globex.stageButton("Replied")).toHaveAttribute("aria-pressed", "true");
    await expect(globex.heading).toHaveText(/, applied — interview$/);
    await expect(globex.stageLine).toHaveText("applied 2 d ago → replied today → interview today");
    await expect.poll(() => server.readState()[JOBS.globex.url]).toMatchObject({ status: "applied", repliedAt: expect.any(String), interviewAt: expect.any(String) });

    await globex.toggleStage("Interview");

    await expect(globex.stageButton("Interview")).toHaveAttribute("aria-pressed", "false");
    await expect(globex.stageButton("Replied")).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => Object.keys(server.readState()[JOBS.globex.url]).sort()).toEqual(["appliedAt", "status", "updatedAt"]);
    await expect(dashboard.appliedTab).toHaveText("Applied 1");
  });

  test("a stage survives a reload", async ({ dashboard }) => {
    await dashboard.toggleAppliedTab();
    await dashboard.card(JOBS.globex.title).toggleStage("Rejected");
    await expect(dashboard.card(JOBS.globex.title).heading).toHaveText(/, applied — rejected$/);

    await dashboard.reload();

    await expect(dashboard.card(JOBS.globex.title).stageButton("Rejected")).toHaveAttribute("aria-pressed", "true");
    await expect(dashboard.card(JOBS.globex.title).stageButton("Replied")).toHaveAttribute("aria-pressed", "false");
  });

  test.describe("two weeks of silence", () => {
    test.use({ seedState: { ...DEFAULT_STATE, [JOBS.globex.url]: applied(15) } });

    test("reads as no answer, with nothing stored for it", async ({ dashboard, server }) => {
      await dashboard.toggleAppliedTab();
      await expect(dashboard.card(JOBS.globex.title).heading).toHaveText(/, applied — no answer$/);
      expect(Object.keys(server.readState()[JOBS.globex.url]).sort()).toEqual(["appliedAt", "status"]);
    });
  });

  test.describe("order under the Applied tab", () => {
    test.use({ seedState: {
      ...DEFAULT_STATE,
      [JOBS.acme.url]: applied(3, { rejectedAt: daysAgo(1) }),
      [JOBS.globex.url]: applied(20),
      [JOBS.initech.url]: applied(1, { repliedAt: daysAgo(0) }),
    } });

    test("the cards waiting for the owner's move come first, a refusal last", async ({ dashboard }) => {
      await dashboard.toggleNewTab();
      await dashboard.toggleViewedTab();
      await dashboard.toggleAppliedTab();
      await expect(dashboard.cardTitles).toHaveText([JOBS.initech, JOBS.globex, JOBS.acme].map((j) => new RegExp(`^${j.title}`)));
    });

    test("a pressed button keeps the keyboard focus when its card moves down the list", async ({ dashboard }) => {
      await dashboard.toggleAppliedTab();
      const initech = dashboard.card(JOBS.initech.title);
      await initech.stageButton("Rejected").focus();
      await initech.stageButton("Rejected").press("Enter");
      await expect(dashboard.cardTitles.last()).toHaveText(new RegExp(`^${JOBS.initech.title}`));
      await expect(initech.stageButton("Rejected")).toBeFocused();
    });
  });
});
