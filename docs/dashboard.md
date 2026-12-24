<h1><img alt="Dashboard — dashboard.mjs" src="headers/dashboard.png" width="960"></h1>

> **//** Part of [linkedin-assistant](../README.md). Your HUD for the job market: every package on one local page, plus the daily closed-vacancy check and the weekly report.
>
> 🇺🇦 [Українською](dashboard.uk.md)

```bash
node dashboard.mjs          # rebuild applications/index.html
node dashboard.mjs --open   # rebuild and open it
```

Renders the packages in `applications/` as cards, sorted by score. Per-card
state (status, notes) is keyed by job URL and stored on disk by
the state server (see below), so it survives dashboard
regeneration and browser resets. Opening a job link or expanding its cover
letter marks the card Viewed automatically.

`applications/` is append-only, so the dashboard **collapses duplicate packages
by identity** (`company + title`) at render time, keeping the most recently
generated one. You see each vacancy once even when older packages linger on disk.

On Himalayas and Telegram-channel cards, a green **✓ UKRAINE LISTED** next to the
location means the employer named your country itself (`Remote · Poland,
Ukraine`), not just the whole world. Those roles were picked for your country,
so they are a better bet than a worldwide one. The country is the first
`candidateCountry` entry in `jobs.config.json`. Djinni and DOU cards are not
marked: naming Ukraine is the norm there.

A yellow **AI ?** badge marks a package with no LLM verdict while other cards
have one: the `claude` call failed twice (or the package predates the retry),
so the fit gate never ran and the cover note is the generic keyword template.
Read the posting yourself before applying. Those cards sort below every
LLM-scored one.

### State server, statuses & filters

**State server (`state-server.mjs`)** replaces in-browser localStorage as the
persistence layer. The dashboard is served by a tiny local HTTP server at
`http://127.0.0.1:7777/` (localhost only, never exposed), kept running by the
`state-server` launchd agent. Clicking the Jobs.app Dock icon runs
`open-dashboard.sh`, which regenerates the dashboard and opens the browser (it
finds `node` on `PATH`, in `/opt/homebrew/bin` or `/usr/local/bin`, or under
`~/.nvm`; launchd starts it with a bare `PATH`). Job state (status,
per-card notes, last-visit timestamp) is written to `job-state.json` on disk, so
it survives a browser reset or a full OS restart. If the server is unreachable
the dashboard falls back to `localStorage` and shows an **"offline — not saved
to disk"** badge. Before the first write of each day the store is snapshotted to
`job-state.YYYY-MM-DD.bak` (last 7 kept) — to roll back a bad day, copy a
snapshot over `job-state.json`. After pulling a new version restart the server
with `launchctl kickstart -k gui/$UID/com.<you>.state-server`. `com.<you>.…`
there is the plist's **`Label`**, not its filename — launchctl addresses
services by label, so renaming only the file leaves every agent registered as
`com.example.…` and this command fails.

**Statuses** — the tool is a radar: it finds and prepares, you apply
selectively, so the dashboard tracks only what it needs to stay
readable. A card is **New** until you open the job or expand its letter, which
marks it **Viewed** automatically; **Closed** is set by the closed-vacancy check
below and drops out of the New
and Viewed views (deselect both tabs to see everything). **Applied** is set only by the [Apply button](#apply-button) when the board
confirmed the application (or by **Mark applied** on a board you reply on by
hand), and has its own tab; what happens after it is the
[application funnel](#application-funnel). You can attach private notes to any card; they are
saved to disk via the state server. The header shows New / Viewed with live
counts, both selected by default. A third **Borderline** tab appears only while
there are borderline packages — LLM verdicts just under `llm.minScore`, or
packages the LLM failed to judge twice (see [Job discovery](job-discovery.md)).
It is off by default; an unseen borderline card shows under that tab alone, with
a dashed `borderline` tag. Mark it **Viewed** and it moves to the Viewed tab,
tag and all, like any other card. A borderline package is archived 30 days after it was
written — closed or not (the 14-day rule for closed cards does not apply to it) —
unless you applied to it: then it stays like any Applied card, 90 days after its
last change.

### Apply button

A Djinni card has an **Apply** button next to **Copy letter**. The letter on
such a card is editable: change it if you like (the edit stays on the page, the
package file keeps the generated text), then press Apply. The state server opens
the vacancy in your saved Djinni session (`.djinni-profile`, the one
`node login.mjs djinni` made), puts the letter into Djinni's own apply form with
the CV Djinni already has selected, submits it, and tells the card what happened:

| Card says | Meaning | Card status |
|-----------|---------|-------------|
| Applied ✓ | Djinni confirmed the application | **Applied** |
| Already applied | you had applied to this vacancy before | **Applied** |
| Sent? Check the site | the form was submitted but no confirmation was seen | unchanged |
| Employer questions — apply on the site | the form asks questions the letter does not answer | unchanged |
| Vacancy is closed | Djinni no longer takes applications | **Closed** |
| Page not found — nothing sent; the closed check will decide | Djinni answered 404 or 410. One such answer can be wrong, so the card is left alone; the closed-vacancy check closes it and looks again a day later | unchanged |
| No apply form found — nothing sent | the page is not the form this tool knows | unchanged |
| Session expired — run `node login.mjs djinni` | logged out of Djinni | unchanged |
| Browser busy — try again in a minute | another run held the Djinni profile for over a minute | unchanged |

Nothing is ever sent without that click: not on a schedule, not by score. A form
that differs from the known one in any way (employer questions, no CV chosen,
changed markup, a field the tool has not seen) is left alone. An Applied card has
no Apply button, and a second click while a send is under way does not send
again. After **Sent? Check the site** (or a server restart in the middle of a
send) the tool no longer knows whether Djinni has the application, so every
later click on that card only *looks* at the vacancy page and never sends a
second time: it turns the card Applied once Djinni shows the application, and
repeats "Sent? Check the site" until then. If you checked and Djinni has
nothing, delete that vacancy's lines from `apply-log.jsonl` to send again. Applied cards sit under
their own **Applied** header tab (off by default) and are archived 90 days after
the last change.

Every attempt is appended to `apply-log.jsonl` (time, url, outcome; never the
letter) and the weekly report counts the week's Apply-button sends
(applications you sent by hand, DOU included, are not in that count). To watch it work
without sending, start the server with `APPLY_DRY_RUN=1`: the letter is filled
in and the submit button is not pressed.

A DOU card has **Apply on DOU** instead, and it sends nothing. DOU's
[rules](https://dou.ua/applications-rules/) forbid tools that reply
automatically (a profile can be blocked for it), and its reply form records
whether a person typed into it. So the button copies the letter as it stands on
the card and opens the vacancy in a new tab with DOU's reply form already open:
paste the letter, attach your resume, press Send. Back on the card, **Mark
applied** moves it under the Applied tab. A vacancy that applies on the
company's site shows DOU's link there instead of the form.

LinkedIn, Himalayas and Telegram cards have neither button; **Copy letter** is
the way there.

### Application funnel

An Applied card shows what came next. The status stays **Applied**; each stage
is a date beside it in `job-state.json`:

| Stage | Who sets it |
|---|---|
| **Replied** | the Djinni inbox check, when the application's own thread turns unread ([how](inbox.md#djinni-inbox-combined-dock-badge)); you, on any other board |
| **Interview**, **Offer** | you. Either one also marks the card Replied if it was not |
| **Rejected** | you. It fills in nothing else, so a refusal without a conversation stays visible as one |
| **No answer** | nobody: the card reads so after 14 days without a reply, and becomes Replied if one comes later |

Press a stage button again to take it back. Taking back Interview or Offer
also takes back the Replied it implied. Replied taken back on a Djinni card
stays off even while its thread is unread — the tool will not set it again; you
do. The line beside the buttons gives
the path: `applied 4 d ago → replied 2 d ago → interview today`. Under the
Applied tab the cards waiting for your move come first (Replied, Interview,
Offer), then the ones still waiting for an answer, oldest first, then No answer
and Rejected. Moving a card out of Applied (New or Viewed) drops its stages.

An application sent only to try the Apply button can be marked a **trial**: it
stays Applied on its card, but the report's funnel leaves it out of every count
and says how many it left out ("· 2 trial not counted"). There is no button for
it; set or clear it through the state server:

```bash
curl -s -X POST http://127.0.0.1:7777/state -H 'Content-Type: application/json' \
  -d '{"url":"<the vacancy url>","patch":{"trial":true}}'
```

The server answers 200 whether or not anything was marked, so read the reply:
the card's entry must show `"trial": true`. Nothing is marked when the url is
not the card's exact url (a missing trailing slash is enough), when the card is
not Applied, or when the state server was started before this feature and has
not been restarted. Moving the card out of Applied drops the mark with the
stages.

The tool tells that *something* arrived in a Djinni thread, not what: it never
opens the thread (that would mark it read on Djinni), so an invitation and a
refusal both read Replied until you say which. It also sees only what is
unread at the hourly check: a reply you opened on Djinni before that never
marks the card, so press Replied yourself. Only applications sent by the
Apply button carry the thread; for the ones sent before this existed, run
`node backfill-threads.mjs --dry`, then without `--dry`. It opens each vacancy
page, reads the "Open dialog" link and stores its id. Nothing here notifies you
of anything: silence only changes the label.

![Card expanded in the Night City skin — cover letter, private note](card.png)

**Find & freshness** — a search box filters cards by title, company, or skill
keywords; the source chips (All, plus one per board that has cards in the selected New /
Viewed tabs; a selected chip always stays) narrow the list to a single board. Cards that arrived since your last visit are highlighted with a
**NEW** ribbon. A card's subtitle says when the board posted it ("posted 3 d
ago", from the package's `posted`) and, in the hazard colour, **reposted ×N**
when the board closed an earlier listing of the same vacancy and listed it
again (see [Job discovery](job-discovery.md)). When the posting states a monthly salary in US dollars and `jobs.config.json` names a market file (`market.csv`), the salary is followed by **below market**, **within market** or **above market** and the market range, e.g. "$1800–2200 · below market ($3000–5000)"; hovering shows where the range comes from. Hourly, daily, weekly, yearly and non-USD salaries get no such label. Viewed cards you have not touched for 30 days are archived by the
closed-check run (see "Closed-vacancy check (`closed-check.mjs`)" below).

![The Djinni chip and a search query narrowing the list](filters.png)

**Theme** — a cyberpunk "Night City" skin: neon cyan, magenta and signal yellow
on near-black in dark mode, the same hues deepened in light mode. It follows the
system light/dark preference; the **Dark** button pins one or the other (per
browser). Every text/background pair is ≥ 4.5:1 in both modes. Neon halos and
scanlines are dark-mode only; `prefers-reduced-motion` stops the title glitch
and the NEW-ribbon pulse.

![Light theme — the same neon hues, deepened for daylight](dashboard-light.png)

**Closed-vacancy check (`closed-check.mjs`)** — a launchd job
(`com.eugene.closed-check.plist`, ships as `.example`, every 3 hours from 08:30 to 20:30; it
stops when the Mac is in a DarkWake on battery and the next run takes over) probes the DOU,
Djinni and LinkedIn vacancies that are still **New** or **Viewed** (plain GET, one per
second, each url at most every 3 days, 150 per run) and marks the ones the board
reports inactive ("вакансія неактивна", LinkedIn's public "No longer accepting
applications") as **Closed**. Closed cards leave the
New and Viewed views (with both tabs deselected they show a muted " // closed" cue) and are never
auto-reopened by clicking them. Closed packages are moved to
`applications/archive/` after a 14-day grace period, Viewed packages you have not
touched for 30 days go the same way. The dashboard skips that folder; `jobs.mjs`
reads it for closed priors (repost detection) and `report.mjs` for its counts.
`run.sh` deletes archived packages older than 180 days. It never posts a banner — closures show up as the muted
" // closed" cue on the dashboard. While the state server answers, closures and
prunes go through it (`POST /state`, the same payload a dashboard click sends),
so a click landing mid-run is never overwritten; with the server down the
script writes `job-state.json` directly, as before. Install like the weekly
report below, with `com.example.closed-check.plist.example`.

**Weekly report (`report.mjs`)** — the weekly debrief, one command that sums up the last 7 days:
runs and new vacancies considered, packages written per source, LLM verdicts
(dropped / failed / scored, plus the top match) and the
median per-run yield of every source. `node report.mjs` prints it;
`--notify` also posts a one-line macOS notification and, with
[Telegram alerts](setup.md#phone-alerts-telegram-optional) set up, sends the whole digest to your phone — which is what the weekly
launchd job (`com.eugene.jobs-report.plist`, ships as `.example`, Monday
09:00) does. `REPORT_DAYS=14` widens the window. The run and LLM counts come from
`run-stats.jsonl`; for runs older than that file they fall back to the run logs in
`logs/`, which cover only what the log rotation still holds. While anything is
Applied, the digest ends with the [funnel](#application-funnel) — over every
application in the store except the trials, not the week, because a week's worth is too few to
read:

```
Funnel: 12 applied → 4 replied (33%) → 2 interview → 0 offer · 1 rejected · 5 no answer · 2 waiting
  by source: djinni 9→4 · dou 3→0
  by LLM score: 85+ 5→3 · 70–84 4→1 · <70 3→0
  median days to reply: 2
```

`9→4` is applications → replies. `<70` is a Borderline card you applied to
anyway. Applied cards are archived 90 days after their last change, so the
funnel covers about the last three months. Install:

```bash
cp com.example.jobs-report.plist.example \
   ~/Library/LaunchAgents/com.eugene.jobs-report.plist   # edit the paths and the Label inside
launchctl load ~/Library/LaunchAgents/com.eugene.jobs-report.plist
```
