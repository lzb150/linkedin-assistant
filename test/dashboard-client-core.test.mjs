import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../lib/dashboard-client-core.cjs");

test("statusOfEntry: stored statuses pass through, everything else is new", () => {
  for (const st of ["viewed", "closed", "applied"]) {
    assert.equal(core.statusOfEntry({ status: st }), st, st);
  }
  assert.equal(core.statusOfEntry(undefined), "new");
  assert.equal(core.statusOfEntry({}), "new");
  assert.equal(core.statusOfEntry({ status: "ghosted" }), "new");
});

const baseFilters = { statusSel: [], srcSel: [], query: "" };
const baseCard = { status: "new", source: "dou", search: "sdet acme playwright", detailsOpen: false };

test("cardMatches: empty selections mean All", () => {
  assert.equal(core.cardMatches(baseCard, baseFilters), true);
});

test("cardMatches: an unseen borderline card answers to the borderline tab alone; a viewed one moves to Viewed", () => {
  const b = { ...baseCard, status: "new", tier: "borderline" };
  assert.equal(core.cardMatches(b, { ...baseFilters, statusSel: ["new", "viewed"] }), false, "hidden under the default tabs");
  assert.equal(core.cardMatches(b, { ...baseFilters, statusSel: ["borderline"] }), true);
  const seen = { ...b, status: "viewed" };
  assert.equal(core.cardMatches(seen, { ...baseFilters, statusSel: ["borderline"] }), false, "Viewed takes it off the borderline tab");
  assert.equal(core.cardMatches(seen, { ...baseFilters, statusSel: ["viewed"] }), true);
  assert.equal(core.cardMatches({ ...b, status: "closed" }, { ...baseFilters, statusSel: ["borderline"] }), false, "closed leaves it too");
  assert.equal(core.cardMatches({ ...baseCard, status: "new" }, { ...baseFilters, statusSel: ["borderline"] }), false, "a match never shows under the borderline tab");
  assert.equal(core.cardMatches(b, { ...baseFilters, statusSel: [] }), true, "All shows everything");
  assert.equal(core.cardMatches({ ...b, detailsOpen: true }, { ...baseFilters, statusSel: ["new"] }), true, "an open card never hides");
});

test("cardMatches: status multi-select, details-open override", () => {
  const filters = { ...baseFilters, statusSel: ["closed"] };
  assert.equal(core.cardMatches(baseCard, filters), false);
  assert.equal(core.cardMatches({ ...baseCard, status: "closed" }, filters), true);
  assert.equal(core.cardMatches({ ...baseCard, detailsOpen: true }, filters), true); // open card never hides
});

test("cardMatches: source and query narrow the list", () => {
  assert.equal(core.cardMatches(baseCard, { ...baseFilters, srcSel: ["linkedin"] }), false);
  assert.equal(core.cardMatches(baseCard, { ...baseFilters, query: "acme" }), true);
  assert.equal(core.cardMatches(baseCard, { ...baseFilters, query: "golang" }), false);
});

test("isNew: baseline rules", () => {
  assert.equal(core.isNew("2026-07-30T10:00:00Z", ""), false);            // no baseline yet
  assert.equal(core.isNew("2026-07-30T10:00:00Z", "2026-07-29T00:00:00Z"), true);
  assert.equal(core.isNew("2026-07-28T10:00:00Z", "2026-07-29T00:00:00Z"), false);
  assert.equal(core.isNew("junk", "2026-07-29T00:00:00Z"), false);
});

test("offlinePatches: dirty urls push full-override patches, deletions clear", () => {
  const local = {
    _meta: { lastVisit: "x" },
    "https://a/": { status: "closed", note: "hi" },
    "https://b/": { status: "viewed" },
    "https://c/": { status: "viewed" },
  };
  const server = { _meta: {}, "https://a/": { status: "viewed" }, "https://d/": { status: "closed" } };
  // Dirty tracking: only a (edited existing) and d (deleted offline) go out; b/c untouched.
  assert.deepEqual(core.offlinePatches(local, ["https://a/", "https://d/"]), [
    { url: "https://a/", patch: { status: "closed", note: "hi" } },
    { url: "https://d/", patch: { status: "new", note: "" } },
  ]);
  assert.deepEqual(core.offlinePatches(local, []), []);
  // Field-level: a note edited offline must not push the mirrored status back
  // over one closed-check set meanwhile; a deletion clears only what was edited.
  assert.deepEqual(core.offlinePatches(local, ["https://a/", "https://d/"], { "https://a/": ["note"], "https://d/": ["status"] }), [
    { url: "https://a/", patch: { note: "hi" } },
    { url: "https://d/", patch: { status: "new" } },
  ]);
  // The clearing patch really empties an entry via the shared merge.
  assert.equal(core.mergeEntryLocal(server["https://d/"], core.entryToPatch(undefined)), null);
  // A status this build does not know (newer closed-check/dashboard) survives a
  // note edit through this client — locally and in the patch pushed on reconnect.
  assert.deepEqual(core.mergeEntryLocal({ status: "from-the-future" }, { note: "x" }), { status: "from-the-future", note: "x" });
  assert.deepEqual(core.entryToPatch({ status: "from-the-future", note: "x" }), { note: "x" }, "unknown status is left out, not pushed as new");
});

test("visitedUpTo: the newest package on the page, never now, never backwards", () => {
  const page = ["2026-10-01T10:00:00.000Z", "2026-10-03T08:00:00.000Z", "garbage"];
  assert.equal(core.visitedUpTo(page, "2026-10-02T00:00:00.000Z"), "2026-10-03T08:00:00.000Z");
  assert.equal(core.visitedUpTo(page, "2026-10-05T00:00:00.000Z"), "2026-10-05T00:00:00.000Z", "an older page does not move it back");
  assert.equal(core.visitedUpTo([], ""), new Date(0).toISOString(), "an empty first visit: every later package is new");
  // A future `generated` (or a stored value from one) must not pin lastVisit.
  const now = Date.parse("2026-10-04T00:00:00Z");
  assert.equal(core.visitedUpTo([...page, "2027-01-01T00:00:00Z"], "2026-10-02T00:00:00.000Z", now), "2026-10-03T08:00:00.000Z");
  assert.equal(core.visitedUpTo(page, "2027-01-01T00:00:00.000Z", now), "2026-10-03T08:00:00.000Z", "a stored future value heals");
});

test("applied: a borderline card that was applied to answers to the Applied tab", () => {
  assert.equal(core.tabOf({ tier: "borderline", status: "applied" }), "applied");
  assert.deepEqual(core.APPLY_SOURCES, ["djinni"]);
  assert.deepEqual(core.APPLY_OPEN_HASH, { dou: "#apply" }, "DOU forbids automated replies: its card only opens the form");
  assert.equal(core.MESSAGE_MAX, 4000);
});

// Application funnel: stage stamps beside status "applied".
const A = { status: "applied", appliedAt: "2026-12-01T10:00:00.000Z" };
const at = (iso) => Date.parse(iso);
test("stageOf: precedence and the derived no-answer", () => {
  assert.equal(core.stageOf({ status: "viewed" }), null);
  assert.equal(core.stageOf(undefined), null);
  assert.equal(core.stageOf(A, at("2026-12-10T10:00:00Z")), "applied");
  assert.equal(core.stageOf(A, at("2026-12-15T10:00:01Z")), "noanswer");          // 14 days and a second
  assert.equal(core.stageOf({ ...A, repliedAt: "2026-12-20T00:00:00Z" }, at("2026-12-25T00:00:00Z")), "replied");
  assert.equal(core.stageOf({ ...A, repliedAt: "x", interviewAt: "x", rejectedAt: "x" }), "rejected");
  assert.equal(core.stageOf({ ...A, offerAt: "x", interviewAt: "x" }), "offer");
});
test("stagePatch: sets, back-fills only repliedAt, toggles off", () => {
  const now = "2026-12-23T09:00:00.000Z";
  assert.deepEqual(core.stagePatch(A, "interview", now), { stamps: { interviewAt: now } });   // the merge fills repliedAt, against the stored entry
  assert.deepEqual(core.stagePatch({ ...A, repliedAt: "r" }, "offer", now), { stamps: { offerAt: now } });
  assert.deepEqual(core.stagePatch(A, "rejected", now), { stamps: { rejectedAt: now } });
  assert.deepEqual(core.stagePatch({ ...A, repliedAt: "r" }, "replied", now), { stamps: { repliedAt: null } });
});
test("stageRank: the owner's move first, rejected last", () => {
  assert.deepEqual(["replied", "interview", "offer", "applied", "noanswer", "rejected"].map(core.stageRank), [0, 1, 2, 3, 4, 5]);
});
test("mergeEntryLocal: stamps set and cleared; leaving applied drops them", () => {
  const e = core.mergeEntryLocal(A, { stamps: { repliedAt: "r", offerAt: null } });
  assert.equal(e.repliedAt, "r"); assert.ok(!("offerAt" in e));
  const back = core.mergeEntryLocal({ ...e, thread: "42" }, { status: "viewed" });
  assert.deepEqual(back, { status: "viewed", thread: "42" });
  assert.equal(core.mergeEntryLocal(A, { thread: "7" }).thread, "7");
});
// Review 2026-12-23: a stage click from a tab whose copy of the store is old
// (the inbox check stamped repliedAt meanwhile) moved the real reply date.
test("mergeEntryLocal: a stamp already set is never moved; an interview or an offer fills a missing repliedAt", () => {
  const replied = { ...A, repliedAt: "2026-12-05T08:00:00.000Z" };
  const later = "2026-12-10T08:00:00.000Z";
  assert.equal(core.mergeEntryLocal(replied, { stamps: { repliedAt: later } }).repliedAt, replied.repliedAt);
  assert.deepEqual(core.mergeEntryLocal(replied, { stamps: { interviewAt: later } }), { ...replied, interviewAt: later });
  assert.deepEqual(core.mergeEntryLocal(A, { stamps: { offerAt: later } }), { ...A, offerAt: later, repliedAt: later });
  assert.deepEqual(core.mergeEntryLocal(A, { stamps: { rejectedAt: later } }), { ...A, rejectedAt: later });
  assert.deepEqual(core.mergeEntryLocal(replied, { stamps: { repliedAt: null } }), { ...A, repliedUndone: true });   // taken back by its own button: remembered
});

// Review 2026-12-23: an offline stage click replayed all four stamps, null for
// the ones this tab did not have, and cleared a repliedAt set meanwhile.
test("offline stage clicks replay only the stamps that were clicked", () => {
  assert.deepEqual(core.patchFields({ stamps: { rejectedAt: "x" } }), ["stamps.rejectedAt"]);
  assert.deepEqual(core.patchFields({ status: "viewed", note: "n" }), ["status", "note"]);
  assert.deepEqual(core.entryToPatch({ ...A, rejectedAt: "x" }, ["stamps.rejectedAt"]), { stamps: { rejectedAt: "x" } });
  assert.deepEqual(core.entryToPatch(A, ["stamps.rejectedAt", "note"]), { note: "", stamps: { rejectedAt: null } });
});

// Review #6: Interview pressed by mistake and taken back left the Replied it
// had implied, and the report counted a reply that never happened.
test("stagePatch: taking back an interview or an offer takes back the reply it implied, and only that one", () => {
  const t = "2026-12-10T08:00:00.000Z";
  assert.deepEqual(core.stagePatch({ ...A, repliedAt: t, interviewAt: t }, "interview", "now"), { stamps: { interviewAt: null, repliedAt: null } });
  assert.deepEqual(core.stagePatch({ ...A, repliedAt: "2026-12-05T08:00:00.000Z", interviewAt: t }, "interview", "now"), { stamps: { interviewAt: null } }, "a reply of its own stays");
  assert.deepEqual(core.stagePatch({ ...A, repliedAt: t, interviewAt: t, offerAt: "2026-12-12T08:00:00.000Z" }, "interview", "now"), { stamps: { interviewAt: null } }, "the offer still implies it");
});

// Review #7: Replied taken back on a card whose Djinni thread is still unread
// came back with the next hourly check.
test("mergeEntryLocal: Replied taken back by its own button is remembered until the owner sets it again or un-applies", () => {
  const replied = { ...A, thread: "42", repliedAt: "2026-12-05T08:00:00.000Z" };
  const undone = core.mergeEntryLocal(replied, { stamps: { repliedAt: null } });
  assert.deepEqual(undone, { ...A, thread: "42", repliedUndone: true });
  assert.ok(!("repliedUndone" in core.mergeEntryLocal(undone, { stamps: { repliedAt: "2026-12-06T08:00:00.000Z" } })));
  assert.ok(!("repliedUndone" in core.mergeEntryLocal(undone, { status: "viewed" })));
  // Cleared together with the interview that implied it: that is not a word about the thread.
  const both = core.mergeEntryLocal({ ...replied, interviewAt: replied.repliedAt }, { stamps: { interviewAt: null, repliedAt: null } });
  assert.ok(!("repliedUndone" in both));
});
