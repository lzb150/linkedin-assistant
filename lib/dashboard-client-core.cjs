// Pure logic for the dashboard client. This file is INLINED as plain text
// into the generated HTML's <script> by dashboard.mjs, so it must be valid
// classic-script JS with zero DOM/network references (document, fetch,
// localStorage, window are all off-limits) — that same property makes it
// require()-able by node:test. The DOM glue (dashboard-client-dom.js) calls
// these functions as script-scope globals.

// Radar mode: the tool finds, you look. "viewed" is set automatically when a
// card is opened, "closed" is set by closed-check.mjs (board reports the
// vacancy inactive), never by a card button. "applied" is set by the state
// server when the board confirmed an application sent by the card's Apply
// button (lib/apply.mjs), or by "Mark applied" on a card whose board the
// owner replies on by hand (APPLY_OPEN_HASH).
const STATUSES = ["viewed", "closed", "applied"];

// Boards whose cards carry the Apply button (each needs an adapter in
// lib/apply/), and the longest letter it sends. One list and one number for
// the page, the client and the server.
const APPLY_SOURCES = ["djinni"];
const MESSAGE_MAX = 4000;

// Boards the tool must not reply on: the card's button copies the letter and
// opens the vacancy at the board's own reply form, and the owner sends it.
// DOU's rules (dou.ua/applications-rules) forbid tools that reply
// automatically, on pain of a blocked profile, and its form records whether a
// person typed into it. "#apply" is DOU's own hash: the page opens the form on it.
const APPLY_OPEN_HASH = { dou: "#apply" };

// Longest private note: the server refuses a longer one (lib/job-state.mjs
// validatePatch), the textarea and the client cut to it. One number for all three.
const NOTE_MAX = 10000;

// "posted today" / "relisted 3 d ago" / "updated 6 w ago". Calendar days (the
// machine's local ones), not elapsed 24 h blocks: a vacancy posted at 23:50 is
// "1 d ago" at 00:30, not "today". Rendered into the page when it is built and
// again when it is opened — a page built before midnight said "today" all night.
function ageLabel(kind, iso, now = Date.now()) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const day = (ms) => { const d = new Date(ms); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000; };
  const days = Math.max(0, day(now) - day(t));
  return days === 0 ? `${kind} today` : days < 14 ? `${kind} ${days} d ago` : `${kind} ${Math.floor(days / 7)} w ago`;
}

function statusOfEntry(entry) {
  const s = (entry || {}).status;
  return STATUSES.includes(s) ? s : "new";
}

// Apply a status/note patch to an entry. Shared with the server
// (lib/job-state.mjs wraps it and adds updatedAt). Returns the new entry, or
// null when it became empty.
function mergeEntryLocal(entry, patch) {
  const e = { ...entry };
  if ("status" in patch) {
    if (patch.status === "new") delete e.status;
    else e.status = patch.status;
  }
  if ("note" in patch) {
    if (!patch.note) delete e.note;
    else e.note = patch.note;
  }
  // Application stages (see STAGES below): a stamp is set to an ISO time or
  // cleared with null. They belong to an application: once the card is no
  // longer Applied they go, and appliedAt with them, so an un-applied card is
  // not counted in the funnel. The Djinni thread id stays: it is still the
  // card's conversation if the owner applies again.
  // A stamp that is already set is never moved: the click may come from a tab
  // whose copy of the store is old (the inbox check stamped repliedAt
  // meanwhile), and the first date is the true one. null is the only way to
  // change one. An interview or an offer implies a reply, so a missing
  // repliedAt is filled in here — against this entry, not the clicking tab's.
  if (patch.stamps) {
    // Replied taken back by its own button (the one stamp cleared, nothing
    // with it) is the owner saying "that was no reply": remembered, so the
    // inbox check does not set it again while the thread is still unread
    // (lib/funnel.mjs repliedEdits). Setting Replied again forgets it.
    const cleared = STAMP_KEYS.filter((k) => k in patch.stamps && !patch.stamps[k]);
    if (cleared.length === 1 && cleared[0] === "repliedAt" && (e.repliedAt || e.repliedUndone)) e.repliedUndone = true;
    for (const k of STAMP_KEYS) {
      if (!(k in patch.stamps)) continue;
      const v = patch.stamps[k];
      if (!v) { delete e[k]; continue; }
      if (!e[k]) e[k] = v;
      if ((k === "interviewAt" || k === "offerAt") && !e.repliedAt) e.repliedAt = v;
    }
    if (e.repliedAt) delete e.repliedUndone;
  }
  if ("thread" in patch) e.thread = patch.thread;
  // A trial application: really sent, but to try the Apply button, not because
  // the vacancy was wanted. The report's funnel leaves it out (lib/funnel.mjs).
  // Like the stamps, it belongs to an application and goes with it.
  if ("trial" in patch) { if (patch.trial === true) e.trial = true; else delete e.trial; }
  if (e.status !== "applied") { for (const k of STAMP_KEYS) delete e[k]; delete e.appliedAt; delete e.repliedUndone; delete e.trial; }
  // Any non-empty status counts (like the server's normalize): an unknown one from a
  // newer build must survive a note edit through an older client, not get deleted.
  const empty = !((typeof e.status === "string" && e.status) || (e.note && e.note.length));
  return empty ? null : e;
}

// What happened after the application. The status stays "applied" (the Apply
// dedupe, closed-check and the archive read it); each stage is a timestamp
// beside it, so the report sees the whole path. The current stage is the
// highest one stamped, in this order: a refusal ends it whatever came before.
const STAGES = ["replied", "interview", "offer", "rejected"];
const STAMP_KEYS = STAGES.map((s) => s + "At");
const STAGE_PRECEDENCE = ["rejected", "offer", "interview", "replied"];
// Days of silence after which an application reads "no answer". Derived on
// every read, never stored: a late reply simply makes the card Replied.
const NO_ANSWER_DAYS = 14;

// null for a card that is not Applied; else its stage, "noanswer", or "applied".
function stageOf(entry, now = Date.now()) {
  const e = entry || {};
  if (e.status !== "applied") return null;
  for (const s of STAGE_PRECEDENCE) if (e[s + "At"]) return s;
  const sent = Date.parse(e.appliedAt || "");
  return Number.isFinite(sent) && now - sent > NO_ANSWER_DAYS * 86400000 ? "noanswer" : "applied";
}

// The patch a click on a stage button sends: the stamp set to `nowIso`, or
// cleared when it was set (the click is the undo). Only the clicked stamp: the
// reply an interview or an offer implies is filled in by the merge
// (mergeEntryLocal), which sees the stored entry. A refusal implies nothing —
// one without a conversation must stay visible as such.
// Taking an interview or an offer back also takes back the reply it implied
// (the same instant, filled in by the merge) unless the other of the two still
// implies it: pressed by mistake on a silent application, it must not leave a
// reply behind for the report to count.
function stagePatch(entry, stage, nowIso) {
  const e = entry || {};
  const key = stage + "At";
  if (!e[key]) return { stamps: { [key]: nowIso } };
  const stamps = { [key]: null };
  const other = stage === "interview" ? "offerAt" : stage === "offer" ? "interviewAt" : null;
  if (other && e.repliedAt === e[key] && !e[other]) stamps.repliedAt = null;
  return { stamps };
}

// The fields a patch edits, as the offline replay remembers them: a stage
// click is "stamps.<key>", one stamp at a time, so replaying it cannot clear
// the stamps this tab never touched (entryToPatch).
function patchFields(patch) {
  return Object.keys(patch).flatMap((k) => (k === "stamps" ? Object.keys(patch.stamps || {}).map((s) => "stamps." + s) : [k]));
}

// Order under the Applied tab: the cards waiting for the owner's move first.
const STAGE_ORDER = ["replied", "interview", "offer", "applied", "noanswer", "rejected"];
function stageRank(stage) {
  const i = STAGE_ORDER.indexOf(stage);
  return i === -1 ? STAGE_ORDER.length : i;
}

// The header tab a card answers to. An unseen borderline card waits under the
// "borderline" tab, not New: the New tab is for matches, and a 62 must not sit
// between two 85s. Once marked Viewed (or Closed) it leaves that tab like any
// other card, keeping its borderline tag.
function tabOf(card) {
  return card.tier === "borderline" && card.status === "new" ? "borderline" : card.status;
}

// The applyFilter predicate. card = { status, tier, source, search, detailsOpen };
// filters = { statusSel: string[], srcSel: string[], query }. Empty selections
// mean "All"; an open card never hides under it.
function cardMatches(card, filters) {
  const matchFind =
    (filters.srcSel.length === 0 || filters.srcSel.includes(card.source)) &&
    (!filters.query || card.search.includes(filters.query));
  const matchStatus =
    filters.statusSel.length === 0 ||
    filters.statusSel.includes(tabOf(card)) ||
    card.detailsOpen;
  return matchFind && matchStatus;
}

// Boards with a card under the status tabs alone (no source chip, no search):
// a source chip shows only while its board has something there, so a board
// with no New jobs has no chip in the New view.
function sourcesShown(cards, statusSel) {
  const out = new Set();
  for (const card of cards) if (cardMatches(card, { statusSel, srcSel: [], query: "" })) out.add(card.source);
  return out;
}

// A job is "new since last visit" when generated after the stored lastVisit.
function isNew(generatedISO, lastVisitISO) {
  if (!lastVisitISO) return false;
  const g = Date.parse(generatedISO), v = Date.parse(lastVisitISO);
  if (!isFinite(g) || !isFinite(v)) return false;
  return g > v;
}

// lastVisit after a visit: the newest package ON THIS PAGE, never "now". A page
// can be older than the visit (a reload during a jobs.mjs run, a failed
// rebuild), and "now" then swallowed the NEW ribbon of every package written
// after the build, which this page never showed. Never moves backwards.
// A time in the future (a package `generated` on a clock that ran ahead, or a
// stored value from one) is ignored: it would pin lastVisit there and no later
// package could be NEW again. The server refuses such a lastVisit too.
const FUTURE_SLACK_MS = 5 * 60_000;
function visitedUpTo(generatedList, stored, now = Date.now()) {
  const ok = (t) => isFinite(t) && t <= now + FUTURE_SLACK_MS;
  const s = Date.parse(stored);
  let best = ok(s) ? s : 0;
  for (const g of generatedList) { const t = Date.parse(g); if (ok(t) && t > best) best = t; }
  return new Date(best).toISOString();
}

// Override patch for the `fields` of one local entry that were edited, so
// pushing it makes the server's copy of those fields identical (a missing field
// clears the server's value too) and leaves the others alone: a status set
// meanwhile (closed-check) must not be rolled back by a note edited offline.
// A status this build does not know (newer closed-check / dashboard) was never
// edited here, so it is left out of the patch rather than pushed as "new"
// (which would delete it).
function entryToPatch(entry, fields = ["note", "status"]) {
  const e = entry || {};
  const p = {};
  if (fields.includes("note")) p.note = e.note || "";
  if (fields.includes("status") && (!e.status || STATUSES.includes(e.status))) p.status = statusOfEntry(e);
  for (const k of STAMP_KEYS) if (fields.includes("stamps." + k)) (p.stamps = p.stamps || {})[k] = e[k] || null;
  return p;
}

// What to push to the server on reconnect. `dirty` lists urls edited while
// offline (including deletions — a dirty url with no local entry pushes a
// clearing patch); `fields` maps a url to the fields edited, a url without one
// (recorded by an older build) pushes both.
function offlinePatches(local, dirty, fields = {}) {
  return dirty.map((url) => ({ url, patch: entryToPatch(local[url], fields[url]) }));
}

// In the browser this file is a plain inlined script — `module` is undefined
// and the tail is skipped; under node:test it exposes the API.
if (typeof module !== "undefined") {
  module.exports = {
    STATUSES, APPLY_SOURCES, APPLY_OPEN_HASH, MESSAGE_MAX, NOTE_MAX, FUTURE_SLACK_MS, statusOfEntry, mergeEntryLocal, tabOf, cardMatches, sourcesShown, isNew, visitedUpTo,
    entryToPatch, offlinePatches, ageLabel,
    STAGES, STAMP_KEYS, NO_ANSWER_DAYS, stageOf, stagePatch, stageRank, patchFields,
  };
}
