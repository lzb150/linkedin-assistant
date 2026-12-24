# Salary against the market on a card — design

Status: approved by the owner 2026-12-24.

## Why

A card shows the posting's salary as plain text. Whether `$1800–2200` is low or fair for a Senior AQA in Ukraine, the
owner has to remember. The weekly salary snapshot (`salary-watch/`, Djinni, QA Automation, Ukraine, 5+ years) already
holds the answer: on 2026-12-21 the median vacancy range was $3000–5000.

## Goal, non-goals, anti-goals

- Goal: where a posting states a monthly USD salary, the card and the Telegram message say how it stands against the
  market range: below, within, or above.
- Non-goal: a salary for postings that state none. Measured 2026-12-24: 2 of 82 live cards and 41 of 836 over all time
  carry a salary (DOU 30 of 285, LinkedIn 6 of 102, Djinni 3 of 362, Himalayas 0 of 28). The label is rare by nature.
- Non-goal: filtering, hiding, or re-scoring a card by salary. No change to the LLM gate, the tiers, or `salary-watch`.
- Non-goal: converting hourly, yearly, or non-USD salaries.
- Anti-goal: a label that reads as a fact when the figure was guessed. An unclear salary gets no label.

## Approaches

1. **A label only where the salary is stated (picked by the owner).** Cheap and honest; seen on about 1 card in 20.
2. A "below market" filter that moves such cards to Borderline or hides them. Touches the same 5 % and hides cards the
   owner may still want.
3. An LLM estimate where no salary is stated. Full coverage, but a guess that can be off several times over and would
   look like a fact.

## Design

### Market range

- New optional key in `jobs.config.json`: `market.csv`, a path (relative to the repo) to a CSV with a header row that
  has `date`, `median_low`, `median_high`. The last row is the market range.
- The tracked config points at `salary-watch/djinni-qa-automation-ukr-5y.csv`. That folder is local-only
  (`.git/info/exclude`), so another user of the repo has no such file.
- No key, no file, an unreadable last row, or `median_low > median_high` → no label anywhere; everything is as today.
  Never an error, never a notification.

### Reading the posting's salary

New function in `lib/salary.mjs`, working on the stored `salary:` string (what `extractSalary()` returned):
`monthlyUsd(salary)` → `{ lo, hi }` or `null`.

- USD only: a `$` or `USD` in the string; `€`, `£`, `₴`, `грн`, `EUR` → `null`.
- `null` when the string names an hour or a year (`hour`, `hr`, `year`, `yr`, `annual`, `annum`). A `k` is expanded to
  thousands (`$3k–5k` is 3000–5000); the bound below then drops yearly figures (`$85k`).
- Thousands separators are dropped (`$3,800` → 3800). Each number must be from 300 to 20000; anything else → `null`
  (`$30 – $80` is hourly, `$20,000 – $30,000` is yearly).
- A range → `{ lo, hi }`. A ceiling (`up to $2000`, `до $2000`) → `{ lo: null, hi }`. A single figure → `lo = hi`.

### The verdict

With the market range `mlo–mhi`:

- `hi < mlo` → `below market`
- `lo > mhi` → `above market` (a ceiling has no `lo`, so it is never "above")
- anything else → `within market`

### What the owner sees

Dashboard card, in the line under the title, right after the salary that is there today:

```
djinni  Acme · Remote · Ukraine · en · $1800–2200 · below market ($3000–5000)
```

Telegram message for a new vacancy:

```
💰 $1800–2200 — below market ($3000–5000)
```

- English, like the rest of the dashboard. The words carry the meaning; a colour is only an addition (muted red for
  below, green for above, none for within).
- The label is worked out when the dashboard is rendered and when the message is sent. Nothing new is stored in a
  package, so old cards get the label too and every card follows the latest snapshot.
- A hover title on the label names the source: `Djinni, QA Automation, Ukraine, 5+ years, median vacancy range,
  2026-12-21` — built from the CSV's last `date`; the wording of the source comes from a second optional key
  `market.label`.

### Texts

`docs/dashboard.md` + `docs/dashboard.uk.md`: one paragraph. `docs/job-discovery.md` + `.uk.md`: the two config keys.

## Changed after the branch review (2026-12-24)

The review showed that `extractSalary()` dropped context the verdict needs, so a label could state something false:

- A period per year, week or day was cut off ("$12,000 – $18,000 per year" read as monthly). `extractSalary()` now keeps
  it, and `monthlyUsd` gives no label for it.
- A lone ceiling under 1000 gets no label: "up to $300/year for English classes" (a real archived package) and
  "up to $500 for training" are perks.
- A decimal figure ("4.6k USD", "3.500 USD") was read from its tail; it now yields no salary.
- "from 2500 USD" was read as exactly 2500; `extractSalary()` keeps the "from", and a floor is never "below market".
- Not done: other dollars (`C$`, `A$`, `CAD`) still pass as USD; no stored package shows one.

## Constraints

- PR only; the owner merges. The live checkout stays on `main`; work happens in
  `.claude/worktrees/salary-vs-market` (branch `feature/salary-vs-market`).
- After the merge: pull the live checkout and restart the state server (it renders the dashboard).

## My calls (the owner did not decide these — correct any)

- The market range comes from the CSV through a config key, not from numbers typed into the config: the snapshot
  changes weekly.
- Hourly and yearly salaries get no label instead of a conversion.
- The label is computed at render time, not written into the package.
- One table-driven test for `monthlyUsd` and the verdict. The test policy allows new tests only for real bugs or
  money/vacancy-critical code; this one is here because a wrong "above market" would mislead a decision to apply.
  Drop it if the policy should hold strictly.
- `salary-watch/` stays out of `backup.mjs` and out of the repo.

## Left to the builder

- Where the CSV is read (once per dashboard render and once per run for Telegram) and how the range reaches
  `subLine()` and `jobMessage()`.
- The exact regular expressions of `monthlyUsd`; check them against the 31 distinct `salary:` values in
  `applications/` and `applications/archive/`.
- CSS class names and colours, in both themes.
