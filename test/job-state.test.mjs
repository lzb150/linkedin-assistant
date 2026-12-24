import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeMeta } from "../lib/job-state.mjs";
import { tmpDir } from "./helpers/e2e.mjs";
import {
  normalize, mergeEntry, validatePatch, readStore, writeStore,
} from "../lib/job-state.mjs";

const U = "https://example.com/jobs/1/";
// creates a temp dir and registers its removal via t.after so cleanup
// runs even when an assert throws
test("normalize preserves _meta and drops fully-empty entries", () => {
  const out = normalize({ _meta: { lastVisit: "2026-06-20T00:00:00Z" }, [U]: {} });
  assert.equal(out._meta.lastVisit, "2026-06-20T00:00:00Z");
  assert.equal(out[U], undefined);
});

test("normalize keeps a note-only entry (status defaults to new)", () => {
  const out = normalize({ [U]: { note: "call Anna" } });
  assert.equal(out[U].note, "call Anna");
  assert.equal(out[U].status, undefined);
});

test("mergeEntry sets status without mutating the input", () => {
  const before = {};
  const after = mergeEntry(before, U, { status: "closed" });
  assert.equal(after[U].status, "closed");
  assert.ok(after[U].updatedAt);
  assert.deepEqual(before, {}); // unchanged
});

test("mergeEntry with status new deletes the entry when nothing else remains", () => {
  const after = mergeEntry({ [U]: { status: "viewed" } }, U, { status: "new" });
  assert.equal(after[U], undefined);
});

test("mergeEntry keeps the entry when a note remains after clearing status", () => {
  const after = mergeEntry({ [U]: { status: "viewed", note: "x" } }, U, { status: "new" });
  assert.equal(after[U].status, undefined);
  assert.equal(after[U].note, "x");
});

test("trial: a boolean on an applied entry, set and cleared by a patch, gone when the card leaves Applied", () => {
  assert.equal(validatePatch({ trial: true }), true);
  assert.equal(validatePatch({ trial: false }), true);
  assert.equal(validatePatch({ trial: "yes" }), false);
  const url = "https://djinni.co/jobs/1-x/";
  let map = mergeEntry({}, url, { status: "applied" });
  map = mergeEntry(map, url, { trial: true });
  assert.equal(map[url].trial, true);
  assert.equal(mergeEntry(map, url, { note: "n" })[url].trial, true, "another edit keeps it");
  assert.equal("trial" in mergeEntry(map, url, { trial: false })[url], false);
  assert.equal("trial" in mergeEntry(map, url, { status: "viewed" })[url], false);
  assert.equal("trial" in mergeEntry({}, url, { status: "viewed", trial: true })[url], false, "only an application can be a trial");
});

test("validatePatch rejects an unknown status and accepts a valid one", () => {
  assert.equal(validatePatch({ status: "offer" }), false);
  assert.equal(validatePatch({ status: "applied" }), true);
  assert.equal(validatePatch({ status: "closed" }), true);
  assert.equal(validatePatch({ note: "ok" }), true);
  assert.equal(validatePatch({ appliedAt: "2026-06-15T10:00:00Z" }), true, "unknown patch keys are ignored, not rejected");
  assert.equal(validatePatch({ note: 5 }), false);
});

test("readStore round-trips through writeStore atomically", (t) => {
  const dir = tmpDir(t);
  const p = join(dir, "job-state.json");
  writeStore(p, mergeEntry({ _meta: { lastVisit: "t" } }, U, { status: "closed" }));
  const back = readStore(p);
  assert.equal(back[U].status, "closed");
  assert.equal(back._meta.lastVisit, "t");
});

test("readStore returns an empty store for a missing file", () => {
  assert.deepEqual(readStore("/no/such/job-state.json"), { _meta: {} });
});

test("readStore throws on malformed JSON (a corrupt store must never be silently emptied)", (t) => {
  const dir = tmpDir(t);
  const p = join(dir, "job-state.json");
  writeFileSync(p, "{ not json");
  assert.throws(() => readStore(p), SyntaxError);
});

test("normalize keeps every stored status", () => {
  for (const st of ["viewed", "closed"]) {
    const out = normalize({ [U]: { status: st } });
    assert.equal(out[U].status, st, st);
  }
});

// Radar mode dropped answered/interview ("applied" came back with the Apply button); an old store may still hold
// them (or a newer build may add one). Keep the entry, read it as "new".
test("normalize keeps an unknown (legacy/newer) status verbatim; validatePatch rejects it", () => {
  const out = normalize({ [U]: { status: "answered", appliedAt: "2026-07-01T00:00:00Z" } });
  assert.equal(out[U].status, "answered");
  assert.equal(out[U].appliedAt, "2026-07-01T00:00:00Z");
  assert.equal(validatePatch({ status: "answered" }), false);
  assert.equal(validatePatch({ status: "ghosted" }), false);
});

test("normalizeMeta keeps only lastVisit and canonicalizes it to toISOString() form", () => {
  assert.deepEqual(normalizeMeta({ lastVisit: "2026-06-20T09:00:00Z", junk: 1 }), { lastVisit: "2026-06-20T09:00:00.000Z" });
  assert.deepEqual(normalizeMeta({ lastVisit: "2026-06-20T09:00:00.123Z" }), { lastVisit: "2026-06-20T09:00:00.123Z" });
  for (const bad of [{}, { lastVisit: "t" }, { lastVisit: "" }, [], null, "x"]) assert.equal(normalizeMeta(bad), null);
  // A future time would pin lastVisit (it never moves backwards): refused beyond 5 minutes of clock skew.
  const now = Date.parse("2026-11-09T10:00:00Z");
  assert.equal(normalizeMeta({ lastVisit: "2026-11-09T10:04:00Z" }, now).lastVisit, "2026-11-09T10:04:00.000Z");
  assert.equal(normalizeMeta({ lastVisit: "2026-11-09T10:06:00Z" }, now), null);
});

// A long-running state server (started before a deploy) must not delete
// entries whose status it does not know yet: on 2026-09-07 the old server's
// first POST normalized 448 fresh "closed" entries away. Unknown statuses are
// kept verbatim on disk and merely read as "new" until the server restarts.
test("normalize keeps entries with a status this build does not know", () => {
  const out = normalize({ _meta: {}, "u1": { status: "from-the-future", updatedAt: "2026-09-07T00:00:00Z" }, "u2": { status: "viewed" } });
  assert.equal(out.u1.status, "from-the-future");
  assert.equal(out.u2.status, "viewed");
});

// Daily snapshots: the first writeStore of a day copies the previous file to
// job-state.<YYYY-MM-DD>.bak (never overwritten that day), keeping the last 7.
// A single ".bak" would be replaced by the next dashboard click seconds after
// a bad write — as happened on 2026-09-07, when a stale server wiped 448 entries.
test("writeStore keeps one snapshot per day, never overwrites it, prunes to 7", (t) => {
  const dir = tmpDir(t);
  const p = join(dir, "job-state.json");
  const day = (n) => new Date(Date.UTC(2026, 8, n, 12));   // Sep n, 2026
  const snaps = () => readdirSync(dir).filter((f) => /^job-state\.\d{4}-\d{2}-\d{2}\.bak$/.test(f)).sort();

  writeStore(p, { _meta: {}, u1: { status: "viewed" } }, { now: day(1) });
  assert.deepEqual(snaps(), [], "nothing to snapshot before the first file exists");

  writeStore(p, { _meta: {}, u1: { status: "closed" } }, { now: day(2) });
  assert.deepEqual(snaps(), ["job-state.2026-09-02.bak"]);
  assert.equal(JSON.parse(readFileSync(join(dir, "job-state.2026-09-02.bak"), "utf8")).u1.status, "viewed", "snapshot holds the file as it was before the day's first write");

  writeStore(p, { _meta: {} }, { now: day(2) });   // second write the same day (a wipe, say)
  assert.equal(JSON.parse(readFileSync(join(dir, "job-state.2026-09-02.bak"), "utf8")).u1.status, "viewed", "same-day writes never touch the snapshot");

  for (let n = 3; n <= 10; n++) writeStore(p, { _meta: {}, u1: { status: "viewed" } }, { now: day(n) });
  assert.equal(snaps().length, 7);
  assert.deepEqual(snaps()[0], "job-state.2026-09-04.bak", "oldest snapshots pruned");
});

test("normalize ignores a __proto__ key instead of letting it replace the prototype", () => {
  // JSON.parse makes "__proto__" a genuine own key, so `out[key] = e` used to
  // run the prototype setter: the entry disappeared from JSON.stringify and the
  // store was left answering out.status through its corrupted prototype chain.
  const raw = JSON.parse('{"__proto__":{"status":"closed"},"https://x/1":{"status":"viewed"}}');
  assert.ok(Object.hasOwn(raw, "__proto__"), "JSON.parse really does make it an own key");
  const out = normalize(raw);
  assert.equal(Object.getPrototypeOf(out), Object.prototype, "prototype untouched");
  assert.equal(out.status, undefined, "nothing leaks in through the prototype");
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { _meta: {}, "https://x/1": { status: "viewed" } });
});

test("validatePatch: stage stamps and thread", () => {
  assert.ok(validatePatch({ stamps: { repliedAt: "2026-12-20T00:00:00.000Z", offerAt: null } }));
  assert.ok(!validatePatch({ stamps: { repliedAt: "soon" } }));
  assert.ok(!validatePatch({ stamps: { repliedAt: "2999-01-01T00:00:00.000Z" } }));
  assert.ok(!validatePatch({ stamps: { status: "x" } }));
  assert.ok(!validatePatch({ stamps: [] }));
  assert.ok(!validatePatch({ stamps: null }));
  assert.ok(validatePatch({ thread: "1234567" }));
  assert.ok(!validatePatch({ thread: "12/../3" }));
  assert.ok(!validatePatch({ thread: 5 }));
});

test("mergeEntry: marking applied writes appliedAt once", () => {
  const m = mergeEntry({}, "https://jobs.dou.ua/x", { status: "applied" });
  assert.equal(m["https://jobs.dou.ua/x"].appliedAt, m["https://jobs.dou.ua/x"].updatedAt);
  const again = mergeEntry({ u: { status: "applied", appliedAt: "old" } }, "u", { note: "n" });
  assert.equal(again.u.appliedAt, "old");
});

// Review #4: any edit of an applied entry without appliedAt (one marked before
// the funnel existed) stamped it with the time of that edit, and the 14-day
// "no answer" clock started from a note.
test("mergeEntry: appliedAt is written when the card becomes Applied, not on a later edit", () => {
  const noted = mergeEntry({ u: { status: "applied" } }, "u", { note: "n" });
  assert.ok(!("appliedAt" in noted.u));
  const reapplied = mergeEntry(mergeEntry({ u: { status: "applied", appliedAt: "2026-12-01T00:00:00.000Z" } }, "u", { status: "viewed" }), "u", { status: "applied" });
  assert.equal(reapplied.u.appliedAt, reapplied.u.updatedAt);
});

// Review #5: Date.parse reads "1" and rolls 31 February over, and the value was stored as sent.
test("validatePatch: a stage stamp must be a canonical ISO time", () => {
  for (const bad of ["1", "garbage 1", "2026-02-31T00:00:00.000Z", "2026-12-20", "2026-12-20T00:00:00Z"]) {
    assert.ok(!validatePatch({ stamps: { repliedAt: bad } }), bad);
  }
  assert.ok(validatePatch({ stamps: { repliedAt: new Date("2026-12-20T10:00:00Z").toISOString() } }));
});
