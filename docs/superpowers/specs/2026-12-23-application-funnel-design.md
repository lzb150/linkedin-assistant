# Application funnel — design

Date: 2026-12-23. Status: approved by the owner 2026-12-23.

## Intent

After a card turns Applied the tool knows nothing more about it. Of 74 tracked
vacancies 4 are applied, and there is no way to tell which sources and which
LLM scores lead to a recruiter's answer. The funnel records what happened after
the application, so the weekly report can show conversion by source and by score.

## Goals

- A card that was applied to carries a stage: Applied → Replied → Interview →
  Offer, or Rejected. "No answer" is shown after 14 days without a reply.
- On Djinni, Replied is set by the tool when the linked thread turns unread.
- The dashboard's existing Applied tab orders its cards by stage, the ones
  waiting for the owner's move first.
- The weekly report prints the funnel, by source and by LLM score band.

## Non-goals

- Reading the text of a conversation, or telling an invitation from a refusal.
- Reading e-mail; detecting replies on DOU, LinkedIn, Himalayas, Telegram.
- Follow-up drafts or follow-up sending.
- Linking threads a recruiter started without an application.

## Anti-goals

- No new notification of any kind (owner decision 2026-12-23: silence is quiet;
  a stale application only changes its label and the report number).
- The tool never opens a Djinni thread: opening one marks it read on Djinni.
- Nothing is sent anywhere.

## Constraints

- `status: "applied"` is read by the Apply dedupe (`lib/apply.mjs`), by
  closed-check (`mayClose`), by the archive (`planArchive`, 90 days) and by the
  dashboard client. Their behaviour must not change.
- An older state server must not lose the new fields (it keeps unknown entry
  keys today: `appliedAt` survives).
- Tests: only for code where a mistake loses data — the thread match, the
  stage patch validation, the report numbers (repo policy).
- PR only; the owner merges.

## Approaches

1. **Stages as new statuses** (`replied`, `interview`, …in `STATUSES`). One
   field, but every reader of `status === "applied"` has to learn five more
   values, and only the current stage survives: a Rejected card no longer says
   whether there had been a reply.
2. **Status stays `applied`; stage timestamps beside it** — picked (my call,
   the owner left the how to me). Nothing that reads `status` changes, and the
   report gets the full path and the days between steps.
3. **Append-only event log as the source of truth**, state derived from it.
   Survives pruning, but adds a second store to keep consistent with
   job-state.json for a number the report needs over 90 days at most.

## Design

### Data (job-state.json entry)

```json
{ "status": "applied", "appliedAt": "…", "thread": "1234567",
  "repliedAt": "…", "interviewAt": "…", "offerAt": "…", "rejectedAt": "…" }
```

- Current stage = the latest of: rejected, offer, interview, replied, applied.
- "No answer" is derived, never stored: applied, no later stamp, `appliedAt`
  older than 14 days. A reply after that simply sets `repliedAt`.
- Setting a later stage fills the earlier stamps that are missing with the same
  time only for `repliedAt` (an interview implies a reply). Rejected fills
  nothing: a refusal without a conversation stays visible as such.
- Pressing the active stage button again clears that stamp (undo). Undoing
  Interview or Offer also clears the `repliedAt` it filled in. Replied undone
  by its own button sets `repliedUndone`, and the inbox check then leaves the
  card alone (added after the review, 2026-12-23).
- `appliedAt` is also written when the owner presses "Mark applied" (today only
  the Apply button writes it; a DOU card has none).
- Any stage change bumps `updatedAt`, so the 90-day archive clock restarts.

### Thread link (Djinni)

- `lib/apply/djinni.mjs` already finds the `/my/inbox/<id>/` link to confirm a
  send; it returns the id too, and `lib/apply.mjs` stores it as `thread`.
- `djinni-check.mjs` already lists unread thread ids. For each id that equals
  an applied entry's `thread` with no `repliedAt`, it sets `repliedAt`. The
  write goes the way closed-check writes (fresh read, then save); a failed
  write is logged and never breaks the unread count.
- Backfill: a one-off script visits the four vacancy pages applied to on
  2026-12-18 in check-only mode and stores their thread ids. It reads only.

### Dashboard

```
[ New 12 ] [ Viewed 37 ] [ Applied 4 ]            ← existing tab
┌──────────────────────────────────────────────────────────┐
│ QA Automation Engineer @ Acme      // replied · 2 d      │
│ applied 18.12 → replied 20.12                            │
│ [Replied✓] [Interview] [Offer] [Rejected]                │
└──────────────────────────────────────────────────────────┘
```

- Stage buttons appear only on an applied card. Replied is a button on every
  board (on Djinni the tool usually presses it first).
- Order inside the tab: Replied, Interview, Offer, Applied (oldest first),
  No answer, Rejected.
- The existing "// applied" cue shows the stage instead.

### Weekly report

Over every applied entry in the store (not the 7-day window: weekly numbers
are too small to read):

```
Funnel: 12 applied → 4 replied (33%) → 2 interview → 0 offer · 1 rejected · 5 no answer · 2 waiting
  by source: djinni 9→4 · dou 3→0
  by LLM score: 85+ 5→3 · 70–84 7→1
  median days to reply: 2
```

The lines are omitted while nothing is applied.

## My calls (not the owner's)

- 14 days to "No answer"; a constant in one place.
- Report covers all applied entries, not the week.
- Score bands 70–84 and 85+; `<70` added while building: all four real
  applications were sent from Borderline cards and would have been in no band.
- Replied back-fills only itself; Rejected back-fills nothing.

## Left to the builder

- Where the stage logic lives (a pure module shared by client and server, like
  `dashboard-client-core.cjs`).
- The patch shape for a stage click and its validation.
- Styling of the stage buttons within the existing skin.
- Docs: `docs/dashboard.md`, `docs/inbox.md` and their `.uk.md` mirrors.
