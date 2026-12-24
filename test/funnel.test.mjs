// The application funnel's server-side pure functions (lib/funnel.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { repliedEdits, funnelLines } from "../lib/funnel.mjs";

const now = "2026-12-23T09:00:00.000Z";

test("repliedEdits: only applied entries whose thread is unread and not yet replied", () => {
  const map = {
    _meta: {},
    a: { status: "applied", thread: "1" },
    b: { status: "applied", thread: "2", repliedAt: "2026-12-20T00:00:00.000Z" },     // already known: the stamp never moves
    c: { status: "applied", thread: "3", rejectedAt: "2026-12-19T00:00:00.000Z" },    // a reply after a refusal still counts
    d: { status: "viewed", thread: "4" },
    e: { status: "applied" },
  };
  assert.deepEqual(repliedEdits(map, ["1", "2", "3", "4", "9"], now), [
    { url: "a", patch: { stamps: { repliedAt: now } } },
    { url: "c", patch: { stamps: { repliedAt: now } } },
  ]);
  assert.deepEqual(repliedEdits(map, [], now), []);
  // Review #7: the owner took Replied back; a thread that is still unread must not set it again.
  assert.deepEqual(repliedEdits({ u: { status: "applied", thread: "1", repliedUndone: true } }, ["1"], now), []);
  assert.deepEqual(repliedEdits({ _meta: { thread: "1", status: "applied" } }, ["1"], now), []);
});

// The weekly report's funnel. Six applications: three answered (one offer, one
// interview, one refusal after a talk), one silent for three weeks, two fresh.
const reportNow = new Date("2026-12-23T12:00:00Z");
const d = (day) => `2026-12-${day}T12:00:00.000Z`;
const applied = (day, more = {}) => ({ status: "applied", appliedAt: d(day), ...more });
const funnelState = {
  _meta: {},
  dj1: applied("10", { repliedAt: d("11"), interviewAt: d("14"), offerAt: d("20") }),
  dj2: applied("10", { repliedAt: d("12"), interviewAt: d("15") }),
  dj3: applied("10", { repliedAt: d("13"), rejectedAt: d("13") }),
  dj4: applied("20"),
  dou1: applied("01"),
  gone: applied("22"),                       // its package was archived and pruned: still an application
  seen: { status: "viewed" },
};
const funnelPackages = [
  { url: "dj1", source: "djinni", llm_score: "90" },
  { url: "dj2", source: "djinni", llm_score: "88" },
  { url: "dj3", source: "djinni", llm_score: "75" },
  { url: "dj4", source: "djinni", llm_score: "72" },
  { url: "dou1", source: "dou", llm_score: "80" },
  { url: "seen", source: "dou", llm_score: "99" },
];

test("funnelLines: totals, by source, by score band, median days to reply", () => {
  assert.deepEqual(funnelLines({ stateMap: funnelState, packages: funnelPackages, now: reportNow }), [
    "Funnel: 6 applied → 3 replied (50%) → 2 interview → 1 offer · 1 rejected · 1 no answer · 2 waiting",
    "  by source: djinni 4→3 · dou 1→0 · ? 1→0",
    "  by LLM score: 85+ 2→2 · 70–84 3→1",
    "  median days to reply: 2",
  ]);
});

// A trial application (sent to try the Apply button, not a real choice) is real on
// the board but says nothing about which vacancies get answers.
test("funnelLines: trial applications are left out of every count and named once", () => {
  const withTrials = { ...funnelState, t1: applied("18", { trial: true, repliedAt: d("19") }), t2: applied("18", { trial: true }) };
  const packages = [...funnelPackages, { url: "t1", source: "djinni", llm_score: "55" }, { url: "t2", source: "djinni", llm_score: "55" }];
  assert.deepEqual(funnelLines({ stateMap: withTrials, packages, now: reportNow }), [
    "Funnel: 6 applied → 3 replied (50%) → 2 interview → 1 offer · 1 rejected · 1 no answer · 2 waiting · 2 trial not counted",
    "  by source: djinni 4→3 · dou 1→0 · ? 1→0",
    "  by LLM score: 85+ 2→2 · 70–84 3→1",
    "  median days to reply: 2",
  ]);
  assert.deepEqual(funnelLines({ stateMap: { t1: applied("18", { trial: true }) }, packages: [], now: reportNow }), [
    "Funnel: no applications yet · 1 trial not counted",
  ]);
});

test("funnelLines: nothing applied prints nothing; nobody replied leaves the median out; an unscored application is in no band", () => {
  assert.deepEqual(funnelLines({ stateMap: { _meta: {}, x: { status: "viewed" } }, packages: [], now: reportNow }), []);
  assert.deepEqual(funnelLines({ stateMap: {}, packages: [], now: reportNow }), []);
  assert.deepEqual(funnelLines({ stateMap: { u: applied("22") }, packages: [{ url: "u", source: "dou" }], now: reportNow }), [
    "Funnel: 1 applied → 0 replied (0%) → 0 interview → 0 offer · 0 rejected · 0 no answer · 1 waiting",
    "  by source: dou 1→0",
  ]);
});

test("funnelLines: an application to a borderline card (a verdict under 70) has its own band", () => {
  const lines = funnelLines({
    stateMap: { a: applied("20", { repliedAt: d("21") }), b: applied("21") },
    packages: [{ url: "a", source: "djinni", llm_score: "55" }, { url: "b", source: "djinni", llm_score: "70" }],
    now: reportNow,
  });
  assert.equal(lines[2], "  by LLM score: 70–84 1→0 · <70 1→1");
});
