# Application Funnel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An applied card carries a stage (Applied → Replied → Interview → Offer / Rejected, "No answer" after 14 days), Djinni replies set Replied by themselves, and the weekly report prints the funnel by source and LLM score.

**Architecture:** `status` stays `"applied"`; four stage timestamps and a Djinni `thread` id sit beside it in the same job-state.json entry. The stage rules are pure functions in `lib/dashboard-client-core.cjs` (shared by page and server); `lib/funnel.mjs` holds the two server-only pure functions (thread match, report lines). `djinni-check.mjs` writes `repliedAt` through the same server-first path closed-check uses, extracted to `lib/state-client.mjs`.

**Tech Stack:** Node.js ≥ 20 ESM, Playwright 1.65.1, `node --test`, `playwright test` (local fixtures), oxlint.

**Spec:** `docs/superpowers/specs/2026-12-23-application-funnel-design.md`

## Global Constraints

- No new notification of any kind. No Telegram, no banner, no badge change.
- The tool never opens a Djinni thread (`/my/inbox/<id>/`). Nothing is sent anywhere.
- Readers of `status === "applied"` keep their behaviour: `lib/apply.mjs` dedupe, `mayClose`, `planArchive` (90 days), the dashboard tabs.
- "No answer" = applied, no stage stamp, `appliedAt` older than 14 days. Derived, never stored. One constant: `NO_ANSWER_DAYS = 14`.
- Stage precedence, highest first: `rejected`, `offer`, `interview`, `replied`.
- Score bands in the report: `85+`, `70–84`.
- New tests only for: stage patch merge/validation, the thread match, the report numbers, one e2e for the buttons (repo policy).
- Docs are English; every changed `docs/*.md` gets the same change in its `.uk.md` mirror.
- No new dependencies. Work in a git worktree on branch `feature/application-funnel` (the live install runs from the main checkout). Commits through the `cs-commit` skill, one per task; PR at the end through `cs-pr`; the owner merges.
- `npm test`, `npm run lint` and `npm run test:e2e` pass at the end of every task.

## Review Focus

1. **Owner un-applies a card** (presses New/Viewed on an applied card) → the four stage stamps and `appliedAt` are removed, so the report does not count it. (Task 1 test)
2. **The same thread is unread on every hourly run** → `repliedAt` is written once and never moved. (Task 3 test)
3. **A reply arrives after Rejected was pressed, or after 14 silent days** → `repliedAt` is set; a rejected card stays Rejected, a "no answer" card becomes Replied. (Task 1 + Task 3 tests)
4. **An applied entry whose package is gone or has no score** → counted in the totals under source `?`, left out of the score bands; no crash. (Task 5 test)
5. **A stage stamp that is garbage or in the future reaches `POST /state`** → 400, store untouched. (Task 1 test)

## File Structure

| File | Responsibility |
|---|---|
| `lib/dashboard-client-core.cjs` (modify) | stage constants, `stageOf`, `stagePatch`, `stageRank`; `stamps`/`thread` in `mergeEntryLocal` and `entryToPatch` |
| `lib/job-state.mjs` (modify) | validate `stamps`/`thread` patches; write `appliedAt` |
| `lib/apply/djinni.mjs`, `lib/apply.mjs` (modify) | read the thread id at apply time and store it |
| `lib/state-client.mjs` (create) | server-first read/save of job-state, moved out of `closed-check.mjs` |
| `lib/funnel.mjs` (create) | `repliedEdits`, `funnelLines` (pure) |
| `djinni-check.mjs`, `closed-check.mjs` (modify) | use the state client; set `repliedAt` |
| `lib/dashboard-render.mjs`, `lib/dashboard-client-dom.js`, `lib/dashboard.css` (modify) | stage buttons, stage cue, stage line, order |
| `lib/report.mjs`, `report.mjs` (modify) | funnel lines in the digest |
| `backfill-threads.mjs` (create) | one-off: thread ids for applications sent before this change |
| `docs/dashboard.md`, `docs/inbox.md`, `docs/project-layout.md` + `.uk.md` (modify) | the funnel, auto-Replied, new files |

---

### Task 0: Worktree

- [ ] **Step 1:** Create the worktree and branch `feature/application-funnel` from `main` (superpowers:using-git-worktrees); `npm ci` there.
- [ ] **Step 2:** Move the two untracked files from the main checkout into it: `docs/superpowers/specs/2026-12-23-application-funnel-design.md`, `docs/superpowers/plans/2026-12-23-application-funnel.md`. Commit them (cs-commit).
- [ ] **Step 3:** Run `npm test && npm run lint && npm run test:e2e`. Expected: all pass (baseline).

### Task 1: Stage model

**Files:**
- Modify: `lib/dashboard-client-core.cjs`, `lib/job-state.mjs`
- Test: `test/dashboard-client-core.test.mjs`, `test/job-state.test.mjs`, `test/state-server.test.mjs`

**Interfaces — Produces** (all exported from `dashboard-client-core.cjs`):
- `STAGES = ["replied", "interview", "offer", "rejected"]`; `STAMP_KEYS = ["repliedAt", "interviewAt", "offerAt", "rejectedAt"]` (stamp of stage `s` is `s + "At"`); `NO_ANSWER_DAYS = 14`.
- `stageOf(entry, now = Date.now())` → `null` when `entry.status !== "applied"`, else `"rejected" | "offer" | "interview" | "replied" | "noanswer" | "applied"`.
- `stagePatch(entry, stage, nowIso)` → `{ stamps: { … } }`: the stage's stamp present → `{ [stamp]: null }`; absent → `{ [stamp]: nowIso }`, plus `repliedAt: nowIso` when `stage` is `interview` or `offer` and `repliedAt` is missing.
- `stageRank(stage)` → `replied 0, interview 1, offer 2, applied 3, noanswer 4, rejected 5`.
- Patch shape accepted everywhere a status patch is: `{ stamps: { <STAMP_KEY>: "<ISO>" | null, … } }` and `{ thread: "<digits>" }`.
- `mergeEntryLocal(entry, patch)`: `stamps` → set or delete each key; `thread` → set. After the merge, when `status !== "applied"`, delete the four stamps and `appliedAt` (keep `thread`).
- `entryToPatch(entry, fields)`: field `"stamps"` → `{ stamps: { all four keys: value or null } }`.
- `job-state.mjs` `mergeEntry`: when the merged entry is `applied` and has no `appliedAt`, `appliedAt = updatedAt`.
- `job-state.mjs` `validatePatch`: `stamps` must be a plain object whose keys are all in `STAMP_KEYS` and whose values are `null` or a string `Date.parse` reads, not later than `now + FUTURE_SLACK_MS`; `thread` must match `/^\d{1,20}$/`.

- [ ] **Step 1: Failing tests**

```js
// test/dashboard-client-core.test.mjs
const A = { status: "applied", appliedAt: "2026-12-01T10:00:00.000Z" };
const at = (iso) => Date.parse(iso);
test("stageOf: precedence and the derived no-answer", () => {
  assert.equal(stageOf({ status: "viewed" }), null);
  assert.equal(stageOf(A, at("2026-12-10T10:00:00Z")), "applied");
  assert.equal(stageOf(A, at("2026-12-15T10:00:01Z")), "noanswer");          // 14 days and a second
  assert.equal(stageOf({ ...A, repliedAt: "2026-12-20T00:00:00Z" }, at("2026-12-25T00:00:00Z")), "replied");
  assert.equal(stageOf({ ...A, repliedAt: "x", interviewAt: "x", rejectedAt: "x" }), "rejected");
  assert.equal(stageOf({ ...A, offerAt: "x", interviewAt: "x" }), "offer");
});
test("stagePatch: sets, back-fills only repliedAt, toggles off", () => {
  const now = "2026-12-23T09:00:00.000Z";
  assert.deepEqual(stagePatch(A, "interview", now), { stamps: { interviewAt: now, repliedAt: now } });
  assert.deepEqual(stagePatch({ ...A, repliedAt: "r" }, "offer", now), { stamps: { offerAt: now } });
  assert.deepEqual(stagePatch(A, "rejected", now), { stamps: { rejectedAt: now } });
  assert.deepEqual(stagePatch({ ...A, repliedAt: "r" }, "replied", now), { stamps: { repliedAt: null } });
});
test("mergeEntryLocal: stamps set and cleared; leaving applied drops them", () => {
  const e = mergeEntryLocal(A, { stamps: { repliedAt: "r", offerAt: null } });
  assert.equal(e.repliedAt, "r"); assert.ok(!("offerAt" in e));
  const back = mergeEntryLocal({ ...e, thread: "42" }, { status: "viewed" });
  assert.deepEqual(back, { status: "viewed", thread: "42" });               // Review Focus 1
});
test("entryToPatch: stamps field pushes all four, null for the missing", () => {
  assert.deepEqual(entryToPatch({ ...A, repliedAt: "r" }, ["stamps"]),
    { stamps: { repliedAt: "r", interviewAt: null, offerAt: null, rejectedAt: null } });
});
```

```js
// test/job-state.test.mjs
test("validatePatch: stamps and thread", () => {
  assert.ok(validatePatch({ stamps: { repliedAt: "2026-12-20T00:00:00.000Z", offerAt: null } }));
  assert.ok(!validatePatch({ stamps: { repliedAt: "soon" } }));
  assert.ok(!validatePatch({ stamps: { repliedAt: "2999-01-01T00:00:00.000Z" } }));   // Review Focus 5
  assert.ok(!validatePatch({ stamps: { status: "x" } }));
  assert.ok(!validatePatch({ stamps: [] }));
  assert.ok(validatePatch({ thread: "1234567" }));
  assert.ok(!validatePatch({ thread: "12/../3" }));
});
test("mergeEntry: Mark applied writes appliedAt once", () => {
  const m = mergeEntry({}, "https://jobs.dou.ua/x", { status: "applied" });
  assert.equal(m["https://jobs.dou.ua/x"].appliedAt, m["https://jobs.dou.ua/x"].updatedAt);
  const again = mergeEntry({ u: { status: "applied", appliedAt: "old" } }, "u", { note: "n" });
  assert.equal(again.u.appliedAt, "old");
});
```

`test/state-server.test.mjs`: `POST /state` with `{ url, patch: { stamps: { repliedAt: "2999-01-01T00:00:00.000Z" } } }` → 400 and the store file unchanged.

- [ ] **Step 2:** `node --test test/dashboard-client-core.test.mjs test/job-state.test.mjs test/state-server.test.mjs` → the new tests FAIL.
- [ ] **Step 3:** Implement the Interfaces block. The core file stays classic script (no imports, no DOM); add the new names to its `module.exports`.
- [ ] **Step 4:** `npm test && npm run lint` → PASS.
- [ ] **Step 5:** Commit (cs-commit): "Add application stages beside the applied status".

### Task 2: Thread id at apply time

**Files:**
- Modify: `lib/apply/djinni.mjs`, `lib/apply.mjs`
- Test: `test/apply.test.mjs`, `e2e/specs/apply-djinni.spec.mjs`

**Interfaces:**
- Produces: `djinniThread(page)` → `string | null` (exported from `lib/apply/djinni.mjs`): the id from the page's own `/my/inbox/<id>/` path, else from the single such link on a page with no apply form; `null` otherwise. `djinniConfirmed` keeps its boolean contract.
- `applyDjinni(page, { …, onThread = () => {} })`: calls `onThread(id)` once when the outcome is `applied` or `already-applied` and an id was read.
- `lib/apply.mjs`: `send` passes `onThread` to the adapter; `sendAndRecord` stores it as `thread` on the entry when it writes `status: "applied"`. An id that is not `/^\d{1,20}$/` is dropped.

- [ ] **Step 1: Failing tests**
  - `test/apply.test.mjs`: a fake adapter `run: async (_p, o) => { o.onThread("777"); return "applied"; }` → the store entry is `{ status: "applied", appliedAt, updatedAt, thread: "777" }`; with `o.onThread("../x")` → no `thread` key; with outcome `unverified` and `onThread("777")` → state unchanged.
  - `e2e/specs/apply-djinni.spec.mjs` (existing local fixture pages): after a confirmed send on the fixture whose applied page links `/my/inbox/555/`, `onThread` was called with `"555"`.
- [ ] **Step 2:** Run both → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:e2e -- apply-djinni` → PASS.
- [ ] **Step 5:** Commit: "Store the Djinni thread id with an application".

### Task 3: Replied set by the Djinni inbox check

**Files:**
- Create: `lib/state-client.mjs`, `lib/funnel.mjs`
- Modify: `closed-check.mjs`, `djinni-check.mjs`
- Test: `test/funnel.test.mjs` (new), existing `test/closed-check.test.mjs`, `test/djinni-check-cli.test.mjs`

**Interfaces:**
- Consumes: Task 1 patch shape `{ stamps: { repliedAt } }`.
- Produces: `createStateClient({ statePath, serverUrl = STATE_SERVER_URL, log })` → `{ read(reason), save(map, edits) }` — `serverRead`, `serverPatch`, `readLive`, `save`, `saveViaServer` and the server-probe/`direct` fallback moved from `closed-check.mjs` unchanged. `read` differs in one point for callers that must not exit: option `{ exitOnCorrupt = true }`; with `false` it throws.
- Produces: `repliedEdits(stateMap, unreadIds, nowIso)` → `[{ url, patch: { stamps: { repliedAt: nowIso } } }]` for every entry with `status === "applied"`, `thread` in `unreadIds`, and no `repliedAt`.

- [ ] **Step 1: Failing test**

```js
// test/funnel.test.mjs
const now = "2026-12-23T09:00:00.000Z";
const map = {
  _meta: {},
  a: { status: "applied", thread: "1" },
  b: { status: "applied", thread: "2", repliedAt: "2026-12-20T00:00:00.000Z" },     // Review Focus 2
  c: { status: "applied", thread: "3", rejectedAt: "2026-12-19T00:00:00.000Z" },    // Review Focus 3
  d: { status: "viewed", thread: "4" },
  e: { status: "applied" },
};
test("repliedEdits: only applied entries whose thread is unread and not yet replied", () => {
  assert.deepEqual(repliedEdits(map, ["1", "2", "3", "4", "9"], now), [
    { url: "a", patch: { stamps: { repliedAt: now } } },
    { url: "c", patch: { stamps: { repliedAt: now } } },
  ]);
  assert.deepEqual(repliedEdits(map, [], now), []);
});
```

- [ ] **Step 2:** `node --test test/funnel.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Extract `lib/state-client.mjs`; `closed-check.mjs` uses it. `node --test test/closed-check.test.mjs test/closed.test.mjs` → PASS with no test edited.
- [ ] **Step 4:** Implement `repliedEdits`. In `djinni-check.mjs`, after `writeBadge()` and only when `threads.length > 0`: read the store with `exitOnCorrupt: false`, compute edits from the unread ids, save them, log `funnel: replied ×N`. The whole block sits in one `try/catch` that logs and continues: a failure here must never change the unread count, the banner, the bump or the exit code.
- [ ] **Step 5:** `npm test && npm run lint` → PASS.
- [ ] **Step 6:** Commit: "Mark an application Replied when its Djinni thread turns unread".

### Task 4: Dashboard stage buttons

**Files:**
- Modify: `lib/dashboard-render.mjs`, `lib/dashboard-client-dom.js`, `lib/dashboard.css`
- Test: `e2e/specs/stage-buttons.spec.mjs` (new), `e2e/pages/dashboard-page.mjs`, `test/dashboard-render.test.mjs`

**Interfaces:**
- Consumes: `stageOf`, `stagePatch`, `stageRank`, `STAGES`, `ageLabel` (Task 1 / existing core).
- Markup, rendered on every live card, `hidden` unless the card is applied:
  `<div class="stage-seg" role="group" aria-label="Stage — {which}">` with four `<button data-stage="replied|interview|offer|rejected" aria-pressed="false" onclick="setStage(this.closest('.card'), '<stage>')">` labelled `Replied`, `Interview`, `Offer`, `Rejected`; and `<div class="stage-line"></div>`.
- `setStage(card, stage)`: `patchEntry(url, stagePatch(entryOf(url), stage, new Date().toISOString()))`, then `renderAll(); applyFilter()`. The offline path records the edited field as `"stamps"`.
- `renderCard`: a button is pressed when its stamp is present; `.card-status` (sr-only) reads `, applied — <label>`; the CSS cue reads from `data-stage` on the card: `// applied`, `// replied`, `// interview`, `// offer`, `// rejected`, `// no answer`; the stage line reads e.g. `applied 3 d ago → replied today` (each present stamp in ladder order, through `ageLabel`).
- Order: applied cards follow all other cards and are sorted among themselves by `stageRank`, then oldest `appliedAt` first. Real DOM order (not CSS `order`); other cards keep their build order.

- [ ] **Step 1: Failing e2e** (`stage-buttons.spec.mjs`, the existing fixture server and page object):
  - an applied card shows four stage buttons; a New card shows none;
  - click `Interview` → `Interview` and `Replied` pressed; the stored entry has `interviewAt` and `repliedAt`, `status` still `applied`;
  - click `Interview` again → only `Replied` pressed;
  - an entry with `appliedAt` 15 days old and no stamps → the card's `data-stage` is `noanswer`;
  - with two applied cards (one `replied`, one `rejected`) under the Applied tab, the replied one comes first.
- [ ] **Step 2:** `npm run test:e2e -- stage-buttons` → FAIL.
- [ ] **Step 3:** Implement. `test/dashboard-render.test.mjs`: one assertion that a live card's HTML contains the four `data-stage` buttons and a read-only card none.
- [ ] **Step 4:** `npm test && npm run lint && npm run test:e2e` → PASS.
- [ ] **Step 5:** Commit: "Add stage buttons to applied cards".

### Task 5: Funnel in the weekly report

**Files:**
- Modify: `lib/funnel.mjs`, `lib/report.mjs`, `report.mjs`
- Test: `test/funnel.test.mjs`, `test/report.test.mjs`

**Interfaces:**
- Produces: `funnelLines({ stateMap, packages, now })` → `string[]` (empty when no entry is applied). `packages` are `readPackages` items; source and `llm_score` are looked up by `url`.
- `buildReport({ …, stateMap = {} })` appends `funnelLines` after the "Sent by the Apply button" line. `report.mjs` passes `readStore(job-state.json)`; an unreadable store prints one `⚠` line to stderr and passes `{}`.

Exact output for the test fixture below:

```
Funnel: 6 applied → 3 replied (50%) → 2 interview → 1 offer · 1 rejected · 1 no answer · 2 waiting
  by source: djinni 4→3 · dou 1→0 · ? 1→0
  by LLM score: 85+ 2→2 · 70–84 3→1
  median days to reply: 2
```

Rules: `replied` / `interview` / `offer` / `rejected` count entries that have that stamp; `no answer` and `waiting` are `stageOf` = `noanswer` / `applied`; percent is replied ÷ applied, rounded; sources ordered by applied count, then name; a band with no applications is left out, an entry without a numeric `llm_score` is in no band; the median line is left out when nobody replied; days are whole days between `appliedAt` and `repliedAt`, median rounded.

- [ ] **Step 1: Failing test** — `test/funnel.test.mjs`, `now = 2026-12-23T12:00:00Z`:

| url | source / llm_score | appliedAt | stamps |
|---|---|---|---|
| dj1 | djinni / 90 | 12-10 | repliedAt 12-11, interviewAt 12-14, offerAt 12-20 |
| dj2 | djinni / 88 | 12-10 | repliedAt 12-12, interviewAt 12-15 |
| dj3 | djinni / 75 | 12-10 | repliedAt 12-13, rejectedAt 12-13 |
| dj4 | djinni / 72 | 12-20 | — (waiting) |
| dou1 | dou / 80 | 12-01 | — (no answer) |
| gone | no package | 12-22 | — (waiting) |

  Assert `funnelLines(...)` deep-equals the four lines; assert `funnelLines({ stateMap: { _meta: {}, x: { status: "viewed" } }, packages: [], now })` is `[]` (Review Focus 4 is the `gone` row).
  - `test/report.test.mjs`: `buildReport` with that `stateMap` contains the `Funnel:` line; without `stateMap` it does not.
- [ ] **Step 2:** `node --test test/funnel.test.mjs test/report.test.mjs` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run lint` → PASS; `node report.mjs` in the worktree prints without error.
- [ ] **Step 5:** Commit: "Print the application funnel in the weekly report".

### Task 6: Backfill, docs, PR

**Files:**
- Create: `backfill-threads.mjs`
- Modify: `docs/dashboard.md`, `docs/inbox.md`, `docs/project-layout.md` and their `.uk.md` mirrors; `docs/superpowers/specs/2026-12-23-application-funnel-design.md` (status line → approved 2026-12-23)

**Interfaces:**
- Consumes: `djinniThread` (Task 2), `createStateClient` (Task 3), `launchBrowser`, `closeBounded`, `gotoDjinni`.
- `node backfill-threads.mjs [--dry]`: for every entry with `status === "applied"`, a `djinni.co/jobs/` url and no `thread`: open the vacancy page (never the thread), read `djinniThread`, save `{ thread }`. Prints one line per url (`<url> → <id>` / `→ no thread link`). A busy profile ends the run with exit 0 and a message to run it again. `--dry` prints and saves nothing.

- [ ] **Step 1:** Write the script (no test: one-off, read-only on the board, guarded by `validatePatch`).
- [ ] **Step 2:** Docs: `dashboard.md` — the stages, who sets each, "No answer" after 14 days, the order under Applied, the report lines; `inbox.md` — the Djinni check marks a linked application Replied and still never opens a thread; `project-layout.md` — `lib/funnel.mjs`, `lib/state-client.mjs`, `backfill-threads.mjs`. Mirror each in `.uk.md`.
- [ ] **Step 3:** `npm test && npm run lint && npm run test:e2e` → PASS.
- [ ] **Step 4:** Commit: "Document the application funnel; add the thread backfill". Open the PR (cs-pr). Review the diff (cs-reviewer on the branch diff only).
- [ ] **Step 5 (after the owner merges):** in the live checkout `git pull`, kickstart `com.eugene.state-server`, run `node backfill-threads.mjs --dry`, show the owner the four lines, then run it without `--dry`.
