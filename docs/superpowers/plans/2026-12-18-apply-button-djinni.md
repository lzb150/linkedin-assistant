# Apply Button (PR 1: Djinni) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One click on a Djinni card sends that card's cover letter through Djinni's own apply form and marks the card Applied.

**Architecture:** The dashboard posts `{ url, message }` to a new `POST /apply` route of the local state server. The route hands the request to `lib/apply.mjs` (validation, double-send guard, profile-lock retry, time bound, log), which drives a board adapter (`lib/apply/djinni.mjs`) on the saved `.djinni-profile` through the existing `launchBrowser`. The adapter submits only a form of exactly the known shape and reports one outcome string.

**Tech Stack:** Node.js ≥ 20 ESM, Playwright 1.65.1, `node --test` (no browser), `playwright test` (e2e, local fixtures only), oxlint.

**Spec:** `docs/superpowers/specs/2026-12-18-apply-button-design.md`

## Global Constraints

- Nothing is sent without a click on the dashboard. No schedule, no score rule.
- PR 1 sends for source `djinni` only, host `djinni.co`. DOU is PR 2 (blocked on `node login.mjs dou`).
- No test and no dev run submits to a real board. Adapters are tested against pages served on 127.0.0.1 through the `APPLY_HOSTS` seam.
- `APPLY_DRY_RUN=1`: everything except the submit click; outcome `dry-run`.
- `message`: string, 1–4000 characters after trim.
- Profile lock busy: retry for up to 60 s, then `busy`. Whole send bounded at 90 s. Browser closed with `closeBounded`.
- Outcome strings, exact: `applied`, `questions`, `external`, `closed`, `already-applied`, `logged-out`, `busy`, `unrecognized`, `unverified`, `dry-run`.
- Only `applied` and `already-applied` write `status: "applied"`; only `closed` writes `status: "closed"`. Every other outcome leaves state unchanged.
- Docs are English; every changed `docs/*.md` / `README.md` gets the same change in its `.uk.md` mirror.
- No new dependencies. Commits through the `cs-commit` skill, one per task, on `feature/apply-button`. No push to `main`; PR at the end through `cs-pr`.
- `npm test`, `npm run lint` and `npm run test:e2e` pass at the end of every task.

## Review Focus

1. **Double click / two tabs on the same card** → exactly one submit; the second request gets the first one's outcome. (Task 2 test)
2. **Letter edited down to nothing or only spaces** → 400, nothing opened. (Task 2 test)
3. **Vacancy closed or form changed between page build and click** → `closed` / `unrecognized`, no submit. (Task 3 tests)
4. **Hourly `djinni-check.mjs` holds the profile at click time** → waits, then sends; past 60 s `busy`, no submit. (Task 2 test)
5. **State server restarted while a send is in flight** → card stays non-Applied; `apply-log.jsonl` has the `started` line, so the owner can see a send may have happened. (Task 2 test: `started` is logged before the adapter runs)

## File Structure

| File | Responsibility |
|---|---|
| `lib/dashboard-client-core.cjs` (modify) | `applied` in `STATUSES`; `APPLY_SOURCES`; `MESSAGE_MAX` |
| `lib/closed.mjs` (modify) | archive Applied cards after `appliedDays` |
| `lib/apply.mjs` (create) | request validation, in-flight guard, lock retry, deadline, log, state write |
| `lib/apply/djinni.mjs` (create) | Djinni form: recognize, fill, submit, confirm |
| `state-server.mjs` (modify) | `POST /apply` route and its guards |
| `lib/dashboard-render.mjs`, `lib/dashboard-client-dom.js`, `lib/dashboard.css`, `dashboard.mjs` (modify) | Apply button, editable letter, Applied tab, outcome text |
| `backup.mjs`, `.gitignore`, `lib/report.mjs`, `report.mjs` (modify) | `apply-log.jsonl` kept, ignored, counted |
| `README*.md`, `docs/*.md`, `package.json` (modify) | the "never sends" promise |

---

### Task 1: Applied status

**Files:**
- Modify: `lib/dashboard-client-core.cjs`, `lib/closed.mjs`, `dashboard.mjs:65-68`, `lib/dashboard-client-dom.js`
- Test: `test/dashboard-client-core.test.mjs`, `test/closed.test.mjs`, `test/job-state.test.mjs`, `e2e/specs/status-tabs.spec.mjs`

**Interfaces:**
- Produces: `STATUSES = ["viewed", "closed", "applied"]`; exported constants `APPLY_SOURCES = ["djinni"]`, `MESSAGE_MAX = 4000` from `dashboard-client-core.cjs`; `planArchive({ …, appliedDays = 90 })`.

- [ ] **Step 1: Failing unit tests**
  - core: `statusOfEntry({ status: "applied" }) === "applied"`; `tabOf({ tier: "borderline", status: "applied" }) === "applied"`.
  - job-state: `validatePatch({ status: "applied" }) === true`.
  - closed: `mayClose({ [U]: { status: "applied" } }, U) === false`; `planArchive` returns an applied package whose `updatedAt` is 91 days old and not one 89 days old.
- [ ] **Step 2:** `node --test test/dashboard-client-core.test.mjs test/closed.test.mjs test/job-state.test.mjs` → the new cases FAIL.
- [ ] **Step 3:** Add `"applied"` to `STATUSES`, export the two constants, add `applied` to `cutoffFor` in `planArchive`.
- [ ] **Step 4:** Header tab `Applied <cnt-applied>` in `dashboard.mjs`, not selected by default, after Viewed. `autoStatus` in `dashboard-client-dom.js` must not move an `applied` card (same rule it has for `closed`). The New/Viewed buttons on an Applied card stay usable (the owner can undo a wrong mark).
- [ ] **Step 5:** e2e in `status-tabs.spec.mjs`: a card whose state is `applied` shows only under the Applied tab and its count is 1; opening its letter leaves it Applied.
- [ ] **Step 6:** `npm test && npm run lint && npm run test:e2e` → PASS. Commit: "Add the Applied status to the dashboard".

### Task 2: Apply orchestration (`lib/apply.mjs`)

**Files:**
- Create: `lib/apply.mjs`
- Test: `test/apply.test.mjs`

**Interfaces:**
- Consumes: `readPackages(dir)`, `readStore/writeStore/mergeEntry`, `launchBrowser`, `closeBounded`, `isProfileBusy`, `APPLY_SOURCES`, `MESSAGE_MAX`.
- Produces:
  - `validateApply(body, { packages, stateMap }) → { ok: true, source, url, message } | { ok: false, error } | { ok: true, outcome: "already-applied" }`
  - `createApplier({ root, statePath, adapters, launch = launchBrowser, now = Date.now, sleep, env = process.env }) → apply(body) → Promise<{ status: 200|400, body: { outcome?, error?, state? } }>`
  - Adapter contract: `adapter(page, { url, message, dryRun }) → Promise<outcome string>`; `adapters = { djinni: { profile: ".djinni-profile", run } }`.
  - `onApplyHost(source, url) → boolean` — real hosts `{ djinni: "djinni.co" }`, overridden by `APPLY_HOSTS='{"djinni":"127.0.0.1:PORT"}'` (same parsing and port rule as `onBoardHost` in `lib/closed.mjs`; reuse, do not copy, if it can be parameterized).
  - Log line shape in `<root>/apply-log.jsonl`: `{ at, url, source, event: "started" | "<outcome>", ms? }`.

- [ ] **Step 1: Failing tests** (`adapters` are fakes; no browser)
  - `validateApply`: rejects a url with no package in `applications/`; a package whose source is `dou` or `linkedin`; a `djinni` package whose host is not `djinni.co`; `message` of `""`, `"   "`, 4001 chars, a number; accepts 4000 chars. State `applied` → `{ ok: true, outcome: "already-applied" }` and the adapter is never called.
  - `apply`: adapter returns `applied` → state has `status: "applied"` and `appliedAt` (ISO), response carries the new state; returns `closed` → `status: "closed"`; returns each of `questions`, `logged-out`, `unrecognized`, `unverified`, `dry-run` → `job-state.json` bytes unchanged.
  - Two concurrent `apply` calls for one url → the fake adapter ran once, both got the same outcome.
  - Two urls on the same profile → run one after the other, never overlapping.
  - `launch` throws profile-busy 3 times then succeeds → outcome from the adapter; throws busy for 60 s of fake clock → `busy`, adapter never called.
  - Adapter never resolves → after 90 s of fake clock outcome `unverified` if the adapter reported it had clicked submit, else `unrecognized`; the context was closed.
  - The `started` line is in the log before the adapter is invoked; the outcome line after. `env.APPLY_DRY_RUN === "1"` passes `dryRun: true`.
- [ ] **Step 2:** `node --test test/apply.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement. The adapter signals "submit clicked" through a callback in its options (`onSubmitted()`), which is how the deadline picks `unverified` over `unrecognized`. `appliedAt` is stored on the state entry beside `status` (extend `validatePatch`/`mergeEntryLocal` only if they drop unknown keys — check first; an internal write may call `writeStore` directly).
- [ ] **Step 4:** `node --test test/apply.test.mjs` → PASS. `npm test && npm run lint`.
- [ ] **Step 5:** Commit: "Add the apply orchestrator with its send guards".

### Task 3: Djinni adapter

**Files:**
- Create: `lib/apply/djinni.mjs`, `e2e/fixtures/djinni-apply/` (HTML pages), `e2e/specs/apply-djinni.spec.mjs`
- Modify: `e2e/support/` (a tiny static server for the fixtures, if `dashboard-server.mjs` cannot serve them)

**Interfaces:**
- Consumes: `djinniLoggedIn`, `djinniLoginPage`, `gotoDjinni` from `lib/djinni-bump.mjs`; `isClosed` from `lib/closed.mjs`.
- Produces: `applyDjinni(page, { url, message, dryRun, onSubmitted, confirm = djinniConfirmed }) → outcome`; `djinniConfirmed(page) → Promise<boolean>` — **returns `false` in this task** (the real signal is fixed in Task 7), so production answers `unverified` until then.

Recognized form, all required: `form#apply_form`; inside it `textarea#message`, `select[name=cv_file_upload_id]` with a selected non-empty option, `button#job_apply`; and zero `textarea[name^=answer_]`. The form is hidden until `button.js-inbox-toggle-reply-form` is clicked. Leave the CV select, `salary_changed` and `save_msg_template` untouched.

- [ ] **Step 1: Fixtures** — pages copied in shape from the measured markup (spec, "What was measured"): `plain.html`, `questions.html` (3 `answer_*` textareas), `closed.html` (no form, Djinni's closed marker from `lib/sources/registry.mjs`), `login.html` (password form), `no-cv.html` (select with no selected value), `changed.html` (`#message` renamed). `plain.html` posts to a fixture endpoint that records the body and answers with a "sent" page.
- [ ] **Step 2: Failing e2e** — for each fixture the expected outcome: `plain` + `confirm: () => true` → `applied`, and the recorded POST body's `message` equals the input byte for byte (multi-line, Cyrillic, an emoji); `plain` with the default `confirm` → `unverified`; `plain` + `dryRun` → `dry-run` and **no POST recorded**; `questions` → `questions`, no POST; `closed` → `closed`; `login` → `logged-out`; `no-cv`, `changed` → `unrecognized`, no POST. `onSubmitted` is called exactly once and only on the paths that clicked.
- [ ] **Step 3:** `npx playwright test e2e/specs/apply-djinni.spec.mjs` → FAIL.
- [ ] **Step 4:** Implement `applyDjinni`. Order: load (`gotoDjinni`) → login check → no form: `isClosed` ? `closed` : `unrecognized` → shape check → open the form → fill `#message` → dry-run stop → click `#job_apply`, `onSubmitted()` → `confirm(page)` within 15 s → `applied` / `unverified`.
- [ ] **Step 5:** `npm run test:e2e && npm run lint` → PASS. Commit: "Add the Djinni apply adapter".

### Task 4: `POST /apply` route

**Files:**
- Modify: `state-server.mjs`, `test/helpers/e2e.mjs` (pass an `apply` fake through `startStateServer`)
- Test: `test/state-server.test.mjs`

**Interfaces:**
- Consumes: `createApplier` (Task 2), `applyDjinni` (Task 3).
- Produces: `createServer({ statePath, indexPath, apply })`; route `POST /apply` → `apply(body)`'s status and body. When run directly, `apply = createApplier({ root: dir, statePath, adapters: { djinni: { profile: ".djinni-profile", run: applyDjinni } } })`.

- [ ] **Step 1: Failing tests** — with a fake `apply` that records calls:
  - Foreign `Host` → 403; content-type not JSON → 415; body not an object → 400. (Same as `/state`.)
  - `Sec-Fetch-Site` absent, `none`, `same-site`, `cross-site` → 403 and `apply` not called; `same-origin` → `apply` called once with the body.
  - `apply` throws → 500 `{ error }`, server still answers `/health`.
  - `createServer` without `apply` → `POST /apply` is 404.
- [ ] **Step 2:** `node --test test/state-server.test.mjs` → new cases FAIL.
- [ ] **Step 3:** Add the route to `ROUTES`; share the content-type/body reading with `postState` instead of copying it.
- [ ] **Step 4:** `npm test && npm run lint` → PASS. Commit: "Serve POST /apply from the state server".

### Task 5: The button

**Files:**
- Modify: `lib/dashboard-render.mjs` (`coverLetter`), `lib/dashboard-client-dom.js`, `lib/dashboard.css`
- Test: `test/dashboard-render.test.mjs`, `e2e/specs/apply-button.spec.mjs`, `e2e/pages/dashboard-page.mjs`

**Interfaces:**
- Consumes: `POST /apply`, `APPLY_SOURCES`, `MESSAGE_MAX`, `patchEntry`/`renderCard` of the client.
- Produces: client function `applyJob(card, btn)`.

Copy, exact: button `Apply`; in flight `Sending…`; outcomes —
`applied` "Applied ✓"; `already-applied` "Already applied"; `questions` "Employer questions — apply on the site"; `closed` "Vacancy is closed"; `logged-out` "Session expired — run `node login.mjs djinni`"; `busy` "Browser busy — try again in a minute"; `unrecognized` "Form changed — nothing sent"; `unverified` "Sent? Check the site"; `dry-run` "Dry run — nothing sent"; network failure or 5xx "Not sent — state server unreachable". Every non-applied outcome is followed by the card's existing "Open job ↗" link.

- [ ] **Step 1: Failing render tests** — a live `djinni` card has `button.apply-send` after "Copy letter" and its `<pre>` carries `contenteditable="plaintext-only"`; a `dou`, `linkedin`, `himalayas` card and a non-live `djinni` card have neither. The button's accessible name includes the title and company (`which`).
- [ ] **Step 2: Failing e2e** (fake `/apply` answers per test)
  - Click → button disabled with "Sending…", one request, body `message` equals the `<pre>` text after the user typed an extra line; on `applied` the card shows "Applied ✓", moves to the Applied tab, and the button is gone after reload.
  - Each other outcome shows its copy in the card's `role=status` region, re-enables the button (except `already-applied`, `closed`), and leaves the tab unchanged.
  - Empty letter → no request, message "Letter is empty".
  - An Applied card renders no Apply button.
- [ ] **Step 3:** Run both → FAIL.
- [ ] **Step 4:** Implement. `applyJob` sends `fetch('/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body })` with a 120 s abort; on `applied`/`already-applied`/`closed` take the returned `state` entry into the client's `state` and call `renderCard`. `copyCover` must copy the edited text too.
- [ ] **Step 5:** `npm test && npm run lint && npm run test:e2e` → PASS. Commit: "Add the Apply button to Djinni cards".

### Task 6: Log, backup, report, docs

**Files:**
- Modify: `.gitignore`, `backup.mjs:30-36`, `lib/report.mjs`, `report.mjs`, `package.json` (description), `README.md`, `README.uk.md`, `docs/dashboard.md`, `docs/project-layout.md`, `docs/setup.md`, `docs/inbox.md` and their `.uk.md` mirrors, `docs/src/` if the banner or a README image says "never sends"
- Test: `test/backup.test.mjs`, `test/report.test.mjs`

- [ ] **Step 1: Failing tests** — backup's item list includes `apply-log.jsonl`; `buildReport({ applyLog: [...] })` prints `Applications sent: N` counting `event: "applied"` lines inside the window and omits the line when N is 0.
- [ ] **Step 2:** Implement; add `apply-log.jsonl` to `.gitignore`.
- [ ] **Step 3: Docs.** Replace the promise everywhere it is made (`grep -rniE "never send|never submit|auto-send|no auto-send|never applies" README* docs package.json *.mjs lib`) with: the scripts never send by themselves; the dashboard sends a Djinni application only when you press Apply on its card; LinkedIn and the inbox stay draft-only. README badge becomes `sends-only_on_your_click`. `docs/dashboard.md` gets an "Apply button" section: what it sends, the outcome table, `APPLY_DRY_RUN=1`, `apply-log.jsonl`, "the state server must be restarted after an update" (`launchctl kickstart -k gui/$UID/com.eugene.state-server`). If an image carries the old text, regenerate it with `docs/src/render.mjs`.
- [ ] **Step 4:** `npm test && npm run lint && npm run test:e2e` → PASS. Commit: "Document the Apply button and keep its log".

### Task 7: First live send (owner present) — fix the confirmation signal

Not automatable. Needs the owner and a Djinni vacancy he wants to apply to.

- [ ] **Step 1:** Restart the state server with `APPLY_DRY_RUN=1`; the owner presses Apply on a real card → card says "Dry run — nothing sent"; `apply-log.jsonl` has `started` and `dry-run`. Confirms shape detection on the live page.
- [ ] **Step 2:** Restart without the flag. The owner presses Apply on the vacancy he chose. Expected: "Sent? Check the site" (`unverified`). He confirms on djinni.co that the application is there with the right letter.
- [ ] **Step 3:** Read that vacancy's page in the logged-in profile (read-only) and record what marks an applied vacancy (e.g. the thread link / absence of `#apply_form` plus a marker). Write it into the spec's "What was measured".
- [ ] **Step 4:** Add fixture `applied.html` with that markup; failing e2e: `plain` → after submit the fixture serves `applied.html` → `applied` with the default `confirm`; opening `applied.html` directly → `already-applied`. Implement `djinniConfirmed` and the `already-applied` branch. Tests PASS.
- [ ] **Step 5:** The owner sets the first card to Applied by pressing Apply again → "Already applied", status Applied, **no second message on Djinni** (he checks the thread).
- [ ] **Step 6:** Commit: "Confirm a Djinni application from the page". Open the PR through `cs-pr`; the owner merges.
