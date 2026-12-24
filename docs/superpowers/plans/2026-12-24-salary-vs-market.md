# Salary Against the Market Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Where a posting states a monthly USD salary, the dashboard card and the Telegram message say whether it is below, within, or above the market range.

**Architecture:** One new pure module, `lib/market.mjs`, reads the market range from a CSV named in `jobs.config.json` and turns a stored `salary:` string into a short note. `lib/salary.mjs` gains the parser of that string. `dashboard.mjs` and `jobs.mjs` each read the range once and hand it down; `subLine()` and `jobMessage()` only print the note.

**Tech Stack:** Node ≥ 20, ES modules, `node:test`, oxlint. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-24-salary-vs-market-design.md`

## Global Constraints

- Work only in `.claude/worktrees/salary-vs-market` (branch `feature/salary-vs-market`). The live checkout stays on `main`.
- PR only; the owner merges. No push to `main`, no force push.
- Every commit goes through the `cs-committer` agent, by path.
- No key, no file, an unreadable last row, or `median_low > median_high` → no label anywhere, no error, no notification.
- USD monthly salaries only. Hourly, yearly, `€ £ ₴ грн EUR UAH GBP` → no label.
- Each number must be from 300 to 20000 after expanding separators and `k`.
- Label words, exactly: `below market`, `within market`, `above market`, followed by ` ($<lo>–<hi>)` with an en dash and no thousands separators.
- Nothing new is written into a package; no change to the LLM gate, tiers, `salary-watch/`, or `backup.mjs`.
- New tests: only `test/market.test.mjs`, plus one assertion in each of two existing tests (Tasks 2 and 3). Nothing else.
- Docs are English; each `docs/*.md` edit is mirrored in its `*.uk.md`.

## Review Focus

1. A CSV ending in a blank line or with CRLF line ends → the last non-empty row is used (Task 1, `readMarket`).
2. A CSV with only the header row → `null`, no label (Task 1).
3. `$3 000 – $5 000` and `$3k–5k` → 3000–5000, a monthly salary; `€85K - €110K` and `$85k–110k` → `null` (Task 1, `monthlyUsd`).
4. A ceiling equal to the market floor (`up to $3000` against 3000–5000) → `within market`, not below (Task 1).
5. `market.label` holding `"` or `<` → escaped in the card's `title` attribute (Task 2).

## One correction to the spec

The spec says a `K` in the string gives no label. `extractSalary()` also returns `$3k–5k`, a plain monthly salary. This plan expands `k` to thousands and lets the 300–20000 bound decide: `$3k–5k` is labelled, `€85K` and `$85k` are not. Task 1 updates the spec line.

---

### Task 1: Parse the salary, read the market, give the verdict

**Files:**
- Modify: `lib/salary.mjs` (add `monthlyUsd`)
- Create: `lib/market.mjs`
- Create: `test/market.test.mjs`
- Modify: `docs/superpowers/specs/2026-12-24-salary-vs-market-design.md` (status → approved 2026-12-24; the `K` line, as above)

**Interfaces:**
- Produces: `monthlyUsd(salary: string) → { lo: number|null, hi: number } | null` in `lib/salary.mjs`.
- Produces, in `lib/market.mjs`:
  - `readMarket(config: object, baseDir: string) → { lo: number, hi: number, date: string, label: string } | null`. Reads `config.market.csv` (relative to `baseDir`) and `config.market.label` (`""` when unset or not a string). Never throws.
  - `marketNote(salary: string|undefined, market: object|null) → { verdict: "below"|"within"|"above", text: string, title: string } | null`. `text` is `below market ($3000–5000)`; `title` is `<label>, <date>` or just `<date>` when the label is empty.

- [ ] **Step 1: Write the failing tests in `test/market.test.mjs`**

One table for `monthlyUsd`, with these rows (input → expected):

```js
["$1800–2200", { lo: 1800, hi: 2200 }],
["$3,800 – $6,400 USD / month", { lo: 3800, hi: 6400 }],
["$3 000 – $5 000", { lo: 3000, hi: 5000 }],
["$3k–5k", { lo: 3000, hi: 5000 }],
["3000-5000 USD", { lo: 3000, hi: 5000 }],
["$2800–3500,", { lo: 2800, hi: 3500 }],
["up to $4,000", { lo: null, hi: 4000 }],
["до $2000,", { lo: null, hi: 2000 }],
["$4,000/month", { lo: 4000, hi: 4000 }],
["$30 - $80/hour", null],
["$55-57/hr", null],
["up to $40", null],
["Up to $300", { lo: null, hi: 300 }],
["$20,000 - $30,000", null],
["€85K - €110K", null],
["$85k–110k", null],
["40000–60000 UAH", null],
["", null],
```

One table for `marketNote` with `market = { lo: 3000, hi: 5000, date: "2026-12-21", label: "Djinni, QA Automation, Ukraine, 5+ years, median vacancy range" }`:

```js
["$1800–2200", "below", "below market ($3000–5000)"],
["$2800–3500", "within", "within market ($3000–5000)"],
["$4500–5500", "within", "within market ($3000–5000)"],
["$5500–7000", "above", "above market ($3000–5000)"],
["up to $3000", "within", "within market ($3000–5000)"],
["up to $2000", "below", "below market ($3000–5000)"],
["$30 - $80/hour", null, null],
[undefined, null, null],
```

Also assert: `title` is `Djinni, QA Automation, Ukraine, 5+ years, median vacancy range, 2026-12-21`; with `label: ""` it is `2026-12-21`; `marketNote("$1800–2200", null)` is `null`.

`readMarket` cases, each writing a CSV into a `mkdtemp` folder:

```js
// header: date,candidates,vacancies,expect_low,expect_high,avg_low,avg_high,median_low,median_high,hired_median
// two data rows, the last "2026-12-21,15116,242,2000,4000,3000,5000,3000,5000,3000"
//   → { lo: 3000, hi: 5000, date: "2026-12-21", label: "" }
// the same file with "\r\n" line ends and a trailing blank line → the same result
// header only → null
// last row with median_low 5000, median_high 3000 → null
// last row with median_low "n/a" → null
// config {} → null;  config { market: { csv: "missing.csv" } } → null
// config { market: { csv: 5 } } → null
// config { market: { csv: "m.csv", label: 7 } } → label ""
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test test/market.test.mjs`
Expected: FAIL, `lib/market.mjs` not found.

- [ ] **Step 3: Implement `monthlyUsd` in `lib/salary.mjs`**

Order of the checks: a foreign currency mark (`€ £ ₴ грн EUR UAH GBP`) → `null`; no `$` and no `USD` → `null`; an hour or year word (`hour`, `hr`, `year`, `yr`, `annual`, `annum`) → `null`. Then take the numbers with their separators (`,` or a space before a group of three digits) and an optional `k`; any number outside 300–20000 → `null`. A string starting with `up to`, `до`, or `не більше` → `{ lo: null, hi }`. Two numbers → `{ lo, hi }`; one → `lo = hi`. Keep each regular expression linear (no nested quantifiers), like the ones above it in the file.

- [ ] **Step 4: Implement `lib/market.mjs`**

`readMarket`: columns are found by header name (`date`, `median_low`, `median_high`), not by position. Any failure returns `null`.
`marketNote`: `hi < market.lo` → below; `lo != null && lo > market.hi` → above; else within.

- [ ] **Step 5: Run the tests and the linter**

Run: `node --test test/market.test.mjs test/salary.test.mjs && npm run lint`
Expected: all pass, no lint findings.

- [ ] **Step 6: Check `monthlyUsd` against the real data**

Run, from the worktree (the live packages are in the main checkout):

```bash
grep -h '^salary:' ~/linkedin-assistant/applications/*.md ~/linkedin-assistant/applications/archive/*.md | sort -u | node -e '
import("./lib/salary.mjs").then(({ monthlyUsd }) => {
  for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
    const s = l.slice(8); console.log(JSON.stringify(monthlyUsd(s)), "<=", s);
  }
});'
```

Expected: every hourly line (`/hour`, `/hr`, `up to $40`), `€85K - €110K` and `$20,000 - $30,000` print `null`; every `$NNNN–NNNN` line prints its two numbers. Read all the lines; a wrong one gets a row in the table and a fix.

- [ ] **Step 7: Update the spec and commit**

Spec: status line → `approved by the owner 2026-12-24`; the `K` rule → "a `k` is expanded to thousands; the 300–20000 bound then drops yearly figures".
Commit through `cs-committer`: `lib/salary.mjs`, `lib/market.mjs`, `test/market.test.mjs`, the spec. Subject: `Add the market verdict for a stated salary`.

---

### Task 2: The label on the dashboard card

**Files:**
- Modify: `dashboard.mjs` (read the range, pass it in the render options)
- Modify: `lib/dashboard-render.mjs` (`subLine`)
- Modify: `lib/dashboard.css`
- Modify: `lib/jobs-config.mjs` (`market` is a known top-level key)
- Modify: `jobs.config.json`
- Modify: `test/dashboard-render.test.mjs` (one assertion in the existing test `ageLabel and the card's posted / reposted cues`)
- Modify: `docs/dashboard.md`, `docs/dashboard.uk.md`, `docs/job-discovery.md`, `docs/job-discovery.uk.md`

**Interfaces:**
- Consumes: `readMarket(config, baseDir)`, `marketNote(salary, market)` from Task 1.
- Produces: `renderCard(it, idx, { countries, llmInUse, market })` — `market` is `readMarket`'s result or `null`/absent.

- [ ] **Step 1: Add the failing assertion**

In the existing test, render a card whose frontmatter has `salary: "$1800–2200"` with `market: { lo: 3000, hi: 5000, date: "2026-12-21", label: 'A "quoted" <label>' }` and assert the HTML contains:

```
<span class="salary">$1800–2200</span> · <span class="market market-below" title="A &quot;quoted&quot; &lt;label&gt;, 2026-12-21">below market ($3000–5000)</span>
```

and that the same card rendered without `market` contains no `class="market`.

- [ ] **Step 2: Run it and see it fail**

Run: `node --test test/dashboard-render.test.mjs`
Expected: FAIL on the new assertion.

- [ ] **Step 3: Implement**

- `subLine`: after the salary span, when `marketNote(f.salary, opts?.market)` is not `null`, add ` · <span class="market market-<verdict>" title="<esc(title)>"><esc(text)></span>`.
- `dashboard.mjs`: the config is already read at line 44 for `candidateCountry`; read it once into a variable, call `readMarket(config, __dir)` inside the same `try`, pass `market` to `renderCard`.
- `lib/dashboard.css`, next to `.repost`: `.market` takes the muted text colour; `.market-below` the existing `--warn-text`; `.market-above` the colour the stylesheet already uses for a good score. No new colour variables; check both themes.
- `lib/jobs-config.mjs`: add `market` to `KNOWN_TOP`, so the run does not log an unknown-key warning.
- `jobs.config.json`: after the `llm` block,

```json
"_marketComment": "Optional. A CSV with a header row holding date, median_low, median_high; its last row is the market range a stated monthly USD salary is compared with (below / within / above market on the card and in the Telegram message). No file — no label. `label` names the source in the label's hover text.",
"market": {
  "csv": "salary-watch/djinni-qa-automation-ukr-5y.csv",
  "label": "Djinni, QA Automation, Ukraine, 5+ years, median vacancy range"
},
```

- [ ] **Step 4: Run the tests and the linter**

Run: `node --test test/dashboard-render.test.mjs test/dashboard-build.test.mjs test/jobs-config.test.mjs && npm run lint`
Expected: all pass.

- [ ] **Step 5: See it on real data**

The worktree has no packages and no `salary-watch/`. Find in `dashboard.mjs` how the packages folder and the output file are chosen, then build a page from the live packages into the scratchpad without touching the live checkout (copy `~/linkedin-assistant/applications/*.md` and `~/linkedin-assistant/salary-watch/*.csv` into the worktree's ignored folders if the script has no override). Open the page and check: the two live cards with a salary (`$3,800 – $6,400 USD / month`, `$1000–1600`) read `within market ($3000–5000)` and `below market ($3000–5000)`; a card without a salary is unchanged; both themes are readable. Remove the copies afterwards and confirm `git status` shows only intended files.

- [ ] **Step 6: Docs and commit**

`docs/dashboard.md` near line 163 (the posted / reposted cues): one paragraph on the label, its three values, and when it is absent. `docs/job-discovery.md`: the `market.csv` and `market.label` keys. Mirror both in the `.uk.md` files.
Commit through `cs-committer`. Subject: `Show the salary against the market on a card`.

---

### Task 3: The label in the Telegram message

**Files:**
- Modify: `lib/telegram.mjs` (`jobMessage`)
- Modify: `lib/llm-gate.mjs` (`ctx.market` → `fileMatch` → `jobMessage`)
- Modify: `jobs.mjs` (read the range once, pass it to the gate)
- Modify: `test/telegram.test.mjs` (one assertion in the existing test `jobMessage: the posting's age joins the company line and a repost gets its own line`)
- Modify: `docs/job-discovery.md`, `docs/job-discovery.uk.md` (one sentence: the Telegram message carries the same label)

**Interfaces:**
- Consumes: `readMarket`, `marketNote` from Task 1.
- Produces: `jobMessage({ …, salary, market })` — with a note, the salary line is `💰 <salary> — <text>`; without one it is as today.

- [ ] **Step 1: Add the failing assertion**

`jobMessage({ …, salary: "$1800–2200", market: { lo: 3000, hi: 5000, date: "2026-12-21", label: "" } })` contains the line `💰 $1800–2200 — below market ($3000–5000)`; the same call without `market` contains the line `💰 $1800–2200` and no `market`.

- [ ] **Step 2: Run it and see it fail**

Run: `node --test test/telegram.test.mjs`
Expected: FAIL on the new assertion.

- [ ] **Step 3: Implement**

- `jobMessage`: append ` — ${esc(note.text)}` to the 💰 line. The note is added after the salary's own length cut, so a long salary cannot push it out.
- `jobs.mjs`: `readMarket(rawConfig, __dir)` once after the config is normalized; pass `market` where the LLM gate gets its options.
- `lib/llm-gate.mjs`: carry `market` in `ctx` (line 44) and into the `jobMessage` call in `fileMatch`.

- [ ] **Step 4: Run the whole suite and the linter**

Run: `npm test && npm run lint`
Expected: all pass. A failure in a `jobs-pipeline*.test.mjs` file means the gate's options changed shape: `market` must be optional.

- [ ] **Step 5: Docs and commit**

Commit through `cs-committer`. Subject: `Say the salary's market standing in the Telegram message`.

---

### After the tasks

- Review the branch diff with the `cs-reviewer` agent (diff only, per the review policy); fix what it confirms.
- Open the PR with the `cs-pr` skill. The owner merges.
- After the merge: `git pull` in the live checkout, `launchctl kickstart -k gui/$(id -u)/com.eugene.state-server`, remove the worktree and the local branch.
