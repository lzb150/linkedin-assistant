# Apply button for Djinni and DOU — design

Date: 2026-12-18. Status: approved by the owner 2026-12-18. Amended the same
day for DOU: the tool sends on Djinni only; a DOU card opens DOU's own form
(see "DOU (second phase)"). Where the text below says "Djinni and DOU", read it so.

## Intent

Applying to a vacancy from the dashboard is four manual steps today: open the
vacancy, copy the letter, attach the resume, press the board's apply button.
The owner still wants to decide each application himself, but wants those four
steps done by the tool on one click.

## Goals

- An **Apply** button on dashboard cards for Djinni and DOU vacancies.
- One click sends the card's cover letter through the board's own apply form,
  in the owner's saved logged-in session, and the card becomes **Applied**.
- The result (sent, or why not) is visible on the card within about 20 s.

## Non-goals

- LinkedIn, Himalayas, Telegram channels: no button. "Copy letter" stays.
- DOU vacancies whose apply link leaves DOU (`a.replied-external`): no send.
- Answering Djinni employer questions (the form's `answer_*` fields): no send.
- Sending on a schedule or by score. Nothing is sent without a click.
- The inbox assistant (`check.mjs`) keeps drafting only.

## Anti-goals

- A letter sent twice to one vacancy.
- A letter sent to a form the tool did not fully recognize.
- "Applied" shown on a card when the board did not confirm the application.
- Any web page other than the local dashboard being able to trigger a send.

## What was measured (2026-12-18, live pages, nothing submitted)

- Djinni, 11 open vacancies: every one has `form#apply_form` with
  `textarea#message`, `select[name=cv_file_upload_id]` (3 uploaded CVs, one
  preselected) and `button#job_apply`. 3 of 11 also carry employer questions
  (`textarea[name^=answer_]`). `#message` is `required` on 1 of 11. A closed
  vacancy has no `#apply_form`.
- DOU, last 14 packages: 7 external (`a.replied-external`), 3 closed, 4 with
  DOU's own reply block. That block needs a DOU login; its form is not yet seen.
- Saved sessions: `.djinni-profile` exists; DOU has none.
- Djinni after an application (first live send, 2026-12-18): the vacancy page
  has no `#apply_form`; in its place stands "You've applied to this job
  already. Open dialog →" with `a[href="/my/inbox/<id>/"]`. That link without an
  apply form beside it is the confirmation signal (`djinniConfirmed`).
- A Djinni vacancy can also show neither form nor marker (seen on 861140):
  the tool answers "No apply form found" there.

## Approaches

1. **The state server sends at once (chosen by the owner).** The button calls
   the state server; it drives a headless browser on the saved profile, submits,
   verifies, records the status. Immediate result, no new launchd agent.
2. **Queue + launchd sender.** Sturdier against a busy profile, but the result
   arrives minutes later and it adds an agent. Not needed: a short retry on the
   profile lock covers the overlap with the hourly Djinni check.
3. **Visible browser, owner presses the board's button.** Survives markup
   changes, but leaves a window and a click, so the routine is not removed.
   Kept only as the fallback: on any refusal the card offers "Open vacancy".

## Design

### Decided by the owner

- Button, not automation; Djinni and DOU only; the state server sends at once.
- A Djinni vacancy with employer questions is not sent: the card says so and
  opens the vacancy.

### Flow

1. Card (source `djinni` or `dou`, status New or Viewed) shows **Apply** next
   to "Copy letter". The letter on the card is editable before sending; edits
   are not written back to the package file. *(builder's call: editable text)*
2. Click → confirm-free `POST /apply` `{ url, message }` to the state server.
   The button shows "Sending…" and is disabled.
3. Server validates, then runs the board adapter:
   open url → check logged in → check the form is exactly the known shape →
   fill → submit → wait for the board's confirmation.
4. Outcome goes back as JSON and onto the card:

   | Outcome | Card | State |
   |---|---|---|
   | `applied` | "Applied ✓" + time | `status: "applied"`, `appliedAt` |
   | `questions` | "Employer questions — apply on the site" + Open vacancy | unchanged |
   | `external` (DOU) | "Applies on the company site" + Open vacancy | unchanged |
   | `closed` / `already-applied` | says so | `closed` / `applied` |
   | `logged-out` | "Run `node login.mjs <site>`" | unchanged |
   | `busy` | "Browser busy, try again in a minute" | unchanged |
   | `unrecognized` / `unverified` | "Form changed — nothing sent" / "Sent? Check the site" + Open vacancy | unchanged |

   `unverified` (clicked submit, no confirmation seen) never becomes Applied
   and never retries by itself; the owner checks the site.

### Server (`state-server.mjs` + new `lib/apply.mjs`, `lib/apply/djinni.mjs`, `lib/apply/dou.mjs`)

- Route `POST /apply`. Same guards as `POST /state` (loopback Host, JSON
  content-type) plus `Sec-Fetch-Site: same-origin` required, because this
  action cannot be undone.
- The url must belong to an existing package in `applications/` with source
  `djinni` or `dou`, and its host must be `djinni.co` or `jobs.dou.ua`. The
  server never navigates to a url it did not itself produce.
- `message`: string, 1–4000 chars.
- Refuse when state already says `applied`. One send at a time per profile;
  a second click on the same url while in flight gets the same pending answer.
- Profile lock busy → retry for up to 60 s, then `busy`.
- Whole send bounded at 90 s; browser closed with `closeBounded`.
- Every attempt appended to `apply-log.jsonl` (time, url, outcome; gitignored,
  added to `backup.mjs`).
- `APPLY_DRY_RUN=1`: do everything except the submit click, answer `dry-run`.

### Djinni adapter

Recognized form = `#apply_form` with `#message`, the CV select with a selected
option, `#job_apply`, and **no** `textarea[name^=answer_]`. Leaves the CV
choice, salary and "save template" untouched. Confirmation signal is to be
fixed on the first real send (expected: the apply form is replaced by the
thread / "you applied" state); until fixed in code the adapter must answer
`unverified`, not `applied`.

### DOU (second phase): no adapter, by the owner's decision of 2026-12-18

Read on live pages in a logged-in session, nothing submitted:

- The reply form is `form#replied-id` (multipart: `csrfmiddlewaretoken`, `rt`,
  `rs`, `descr`, `user_cv`), revealed by `a#reply-btn-id`; the page opens it by
  itself on the hash `#apply`. A resume file, or a link in the letter, is required.
- DOU's [rules](https://dou.ua/applications-rules/): "Не використовуйте
  інструменти для автоматичних відгуків на вакансії"; breaking them "може
  спричинити блокування вашого профілю".
- The form measures it: its script writes `k` into the hidden `rs` field on a
  trusted keyboard/paste event and `c` on a trusted click of Send. A form
  filled by a script carries no `k`.

An adapter was built and dry-run on live pages, then dropped: sending through it
would break the rules and put the owner's profile at risk, and typing "like a
person" to hide it from DOU's check was never an option. What ships instead:
**Apply on DOU** copies the card's letter and opens the vacancy at `#apply` in
the owner's own browser; the owner pastes, attaches the resume and sends, then
presses **Mark applied**. No DOU login for the tool, no `.dou-profile`.

### Status model

`applied` joins `STATUSES` in `lib/dashboard-client-core.cjs`; the dashboard
gets an Applied tab/count next to Viewed and Closed. `closed-check.mjs` leaves
Applied cards alone (it probes New/Viewed only) *(builder's call)*. The weekly
report counts applications *(builder's call)*.

### Docs

The "never sends" promise changes to "sends only on your click, Djinni only": README badge and Key principles, `docs/dashboard.md`,
`docs/project-layout.md`, `docs/setup.md` (DOU login), and the `.uk.md` mirrors.

### Tests

This is vacancy-critical and irreversible, so it gets tests: `POST /apply`
validation and guards (unit); each adapter against a local fixture page served
on 127.0.0.1 (seam like `CLOSED_HOSTS`) covering every outcome in the table;
one e2e for the button states. No test ever touches a real board.

## Delivery

Two PRs: (1) server route, Djinni adapter, button, Applied status, docs;
(2) DOU: the open-form button (see above). First real Djinni send is done by the owner's click
on a vacancy he actually wants, with the builder watching the log.

## Left to the builder

Button placement and wording, the Applied tab's look, file names inside
`lib/apply/`, retry timing inside the 60 s / 90 s bounds.
