// The apply orchestrator (lib/apply.mjs) with fake adapters and a fake
// browser: what it refuses, what it writes, and that one click is one send.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpDir, pkg } from "./helpers/e2e.mjs";
import { validateApply, createApplier, onApplyHost } from "../lib/apply.mjs";

const U = "https://djinni.co/jobs/101-sdet/";
const U2 = "https://djinni.co/jobs/102-aqa/";
const DOU = "https://jobs.dou.ua/companies/acme/vacancies/1/";
const packages = [
  { source: "djinni", url: U, file: "a.md" },
  { source: "djinni", url: U2, file: "b.md" },
  { source: "dou", url: DOU, file: "c.md" },
  { source: "linkedin", url: "https://www.linkedin.com/jobs/view/1/", file: "d.md" },
  { source: "djinni", url: "https://evil.example/jobs/1/", file: "e.md" },
];
const busy = () => Object.assign(new Error("profile busy"), { code: "EPROFILEBUSY" });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("validateApply: only a Djinni package on djinni.co with a letter of 1–4000 characters passes", () => {
  const v = (body, stateMap = {}) => validateApply(body, { packages, stateMap });
  assert.deepEqual(v({ url: U, message: " Hello \n" }), { ok: true, source: "djinni", url: U, message: "Hello" });
  assert.equal(v({ url: U, message: "x".repeat(4000) }).ok, true);
  for (const [name, body] of Object.entries({
    "no package": { url: "https://djinni.co/jobs/999-none/", message: "Hi" },
    "dou package": { url: DOU, message: "Hi" },
    "linkedin package": { url: "https://www.linkedin.com/jobs/view/1/", message: "Hi" },
    "djinni package off djinni.co": { url: "https://evil.example/jobs/1/", message: "Hi" },
    "empty letter": { url: U, message: "" },
    "blank letter": { url: U, message: "   \n " },
    "long letter": { url: U, message: "x".repeat(4001) },
    "letter not a string": { url: U, message: 5 },
    "url not a string": { url: { href: U }, message: "Hi" },
    "no body": null,
  })) {
    const r = v(body);
    assert.equal(r.ok, false, name);
    assert.equal(typeof r.error, "string", name);
  }
  assert.deepEqual(v({ url: U, message: "Hi" }, { [U]: { status: "applied" } }), { ok: true, outcome: "already-applied" });
});

test("onApplyHost: the real host, or the APPLY_HOSTS seam with its port", () => {
  assert.equal(onApplyHost("djinni", U, {}), true);
  assert.equal(onApplyHost("djinni", "https://djinni.co:8443/jobs/1/", {}), false);
  assert.equal(onApplyHost("dou", DOU, {}), false, "no DOU adapter yet");
  const env = { APPLY_HOSTS: '{"djinni":"127.0.0.1:8123"}' };
  assert.equal(onApplyHost("djinni", "http://127.0.0.1:8123/plain.html", env), true);
  assert.equal(onApplyHost("djinni", "http://127.0.0.1:9/plain.html", env), false);
});

// A project folder with packages on disk, a fake browser and a recording adapter.
function setup(t, { run, launch, env = {}, state = { _meta: {} }, ...opts } = {}) {
  const root = tmpDir(t);
  mkdirSync(join(root, "applications"));
  writeFileSync(join(root, "applications", "a.md"), pkg({ source: "djinni", url: U }));
  writeFileSync(join(root, "applications", "b.md"), pkg({ source: "djinni", url: U2 }));
  const statePath = join(root, "job-state.json");
  writeFileSync(statePath, JSON.stringify(state));
  const calls = [], closed = [];
  const ctx = { pages: () => [{}], newPage: async () => ({}), close: async () => { closed.push(1); } };
  const apply = createApplier({
    root, statePath, env, log: () => {},
    launch: launch || (async () => ctx),
    adapters: { djinni: { profile: ".djinni-profile", run: async (page, o) => { calls.push(o); return run ? run(page, o) : "applied"; } } },
    retryMs: 5, ...opts,
  });
  const logLines = () => (existsSync(join(root, "apply-log.jsonl")) ? readFileSync(join(root, "apply-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { root, statePath, apply, calls, closed, ctx, logLines, stateText: () => readFileSync(statePath, "utf8") };
}

test("apply: a refused request is a 400 and opens nothing", async (t) => {
  const s = setup(t);
  const r = await s.apply({ url: U, message: "  " });
  assert.equal(r.status, 400);
  assert.equal(typeof r.body.error, "string");
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.logLines(), []);
});

test("apply: applied writes status and appliedAt and answers with the store; the browser is closed", async (t) => {
  const s = setup(t);
  const r = await s.apply({ url: U, message: "Hello" });
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome, "applied");
  const stored = JSON.parse(s.stateText())[U];
  assert.equal(stored.status, "applied");
  assert.match(stored.appliedAt, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.deepEqual(r.body.state[U], stored);
  assert.equal(s.calls[0].message, "Hello");
  assert.equal(s.calls[0].url, U);
  assert.equal(s.calls[0].dryRun, false);
  assert.equal(s.closed.length, 1);
});

test("apply: an Applied card is not sent again", async (t) => {
  const s = setup(t, { state: { _meta: {}, [U]: { status: "applied" } } });
  const r = await s.apply({ url: U, message: "Hello" });
  assert.equal(r.body.outcome, "already-applied");
  assert.equal(s.calls.length, 0);
});

test("apply: closed and already-applied from the board are recorded; every other outcome leaves the state file untouched", async (t) => {
  const closed = setup(t, { run: () => "closed" });
  assert.equal((await closed.apply({ url: U, message: "Hi" })).body.outcome, "closed");
  assert.equal(JSON.parse(closed.stateText())[U].status, "closed");
  const already = setup(t, { run: () => "already-applied" });
  await already.apply({ url: U, message: "Hi" });
  assert.equal(JSON.parse(already.stateText())[U].status, "applied");
  for (const outcome of ["questions", "logged-out", "unrecognized", "unverified", "dry-run", "external"]) {
    const s = setup(t, { run: () => outcome });
    const before = s.stateText();
    const r = await s.apply({ url: U, message: "Hi" });
    assert.equal(r.body.outcome, outcome);
    assert.equal(r.body.state, undefined, outcome);
    assert.equal(s.stateText(), before, outcome);
  }
});

test("apply: a second click while the first is in flight sends nothing more and gets the same answer", async (t) => {
  let release;
  const s = setup(t, { run: () => new Promise((r) => { release = () => r("applied"); }) });
  const first = s.apply({ url: U, message: "Hello" });
  const second = s.apply({ url: U, message: "Hello again" });
  await tick(20);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(s.calls.length, 1);
  assert.equal(a.body.outcome, "applied");
  assert.deepEqual(b, a);
});

test("apply: two vacancies on one profile are sent one after the other", async (t) => {
  let active = 0, peak = 0;
  const s = setup(t, { run: async () => { active++; peak = Math.max(peak, active); await tick(20); active--; return "unverified"; } });
  await Promise.all([s.apply({ url: U, message: "A" }), s.apply({ url: U2, message: "B" })]);
  assert.equal(s.calls.length, 2);
  assert.equal(peak, 1);
});

test("apply: waits for a busy profile, and gives up with `busy` past lockWaitMs without sending", async (t) => {
  let n = 0;
  const waited = setup(t, { launch: async () => { if (++n <= 3) throw busy(); return waited.ctx; } });
  assert.equal((await waited.apply({ url: U, message: "Hi" })).body.outcome, "applied");
  assert.equal(n, 4);

  const stuck = setup(t, { launch: async () => { throw busy(); }, lockWaitMs: 40 });
  const r = await stuck.apply({ url: U, message: "Hi" });
  assert.equal(r.body.outcome, "busy");
  assert.equal(stuck.calls.length, 0);
});

test("apply: a browser that will not start sends nothing", async (t) => {
  const s = setup(t, { launch: async () => { throw new Error("no chromium"); } });
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "unrecognized");
});

test("apply: past the deadline the answer is unverified once submit was clicked, unrecognized before; the browser is closed", async (t) => {
  const before = setup(t, { run: () => new Promise(() => {}), deadlineMs: 30 });
  assert.equal((await before.apply({ url: U, message: "Hi" })).body.outcome, "unrecognized");
  assert.equal(before.closed.length, 1);
  const after = setup(t, { run: (page, o) => { o.onSubmitted(); return new Promise(() => {}); }, deadlineMs: 30 });
  assert.equal((await after.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
  const thrown = setup(t, { run: (page, o) => { o.onSubmitted(); throw new Error("navigation"); } });
  assert.equal((await thrown.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
});

test("apply: `started` is logged before the adapter runs, the outcome after", async (t) => {
  let seenAtRun;
  const s = setup(t, { run: () => { seenAtRun = s.logLines().map((l) => l.event); return "applied"; } });
  await s.apply({ url: U, message: "Hi" });
  assert.deepEqual(seenAtRun, ["started"]);
  const lines = s.logLines();
  assert.deepEqual(lines.map((l) => l.event), ["started", "applied"]);
  assert.equal(lines[1].url, U);
  assert.equal(lines[1].source, "djinni");
  assert.equal(typeof lines[1].ms, "number");
  assert.ok(!JSON.stringify(lines).includes("Hi\""), "the letter is not logged");
});

test("apply: APPLY_DRY_RUN=1 reaches the adapter as dryRun", async (t) => {
  const s = setup(t, { env: { APPLY_DRY_RUN: "1" }, run: (page, o) => (o.dryRun ? "dry-run" : "applied") });
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "dry-run");
});

// Review 2026-12-18 #1: a send nobody confirmed must not be followed by a second send.
test("apply: after an unverified send the next click only checks the page, and so does every click after it", async (t) => {
  const outcomes = ["unverified", "unverified", "already-applied"];
  const s = setup(t, { run: () => outcomes.shift() });
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
  assert.equal(s.calls[0].checkOnly, false);
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
  assert.equal(s.calls[1].checkOnly, true, "the second click must not send");
  const third = await s.apply({ url: U, message: "Hi" });
  assert.equal(s.calls[2].checkOnly, true);
  assert.equal(third.body.outcome, "already-applied");
  assert.equal(JSON.parse(s.stateText())[U].status, "applied");
  await s.apply({ url: U2, message: "Hi" });
  assert.equal(s.calls[3].checkOnly, false, "another vacancy is not held back");
});

test("apply: a send the server never finished (a `started` line with no outcome) is only checked, not repeated", async (t) => {
  const s = setup(t, { run: () => "unverified" });
  writeFileSync(join(s.root, "apply-log.jsonl"), JSON.stringify({ at: "2026-12-18T10:00:00Z", url: U, source: "djinni", event: "started" }) + "\n{torn line\n");
  await s.apply({ url: U, message: "Hi" });
  assert.equal(s.calls[0].checkOnly, true);
});

test("apply: an attempt that sent nothing does not hold the next one back", async (t) => {
  const outcomes = ["unrecognized", "questions", "busy", "dry-run", "applied"];
  const s = setup(t, { run: () => outcomes.shift() });
  for (let i = 0; i < 5; i++) await s.apply({ url: U, message: "Hi" });
  assert.deepEqual(s.calls.map((c) => c.checkOnly), [false, false, false, false, false]);
});

test("apply: a check that fails or runs out of time still answers unverified, never `nothing sent`", async (t) => {
  const s = setup(t, { run: (page, o) => { if (o.checkOnly) throw new Error("page crashed"); return "unverified"; } });
  await s.apply({ url: U, message: "Hi" });
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
  assert.equal((await s.apply({ url: U, message: "Hi" })).body.outcome, "unverified");
  assert.equal(s.calls[2].checkOnly, true);
});

// Review #3: the adapter outlives the deadline; it must be told not to click any more.
test("apply: past the deadline the adapter is told it was cancelled", async (t) => {
  let options;
  const s = setup(t, { run: (page, o) => { options = o; return new Promise(() => {}); }, deadlineMs: 30 });
  const pending = s.apply({ url: U, message: "Hi" });
  await tick(5);
  assert.equal(options.cancelled(), false);
  await pending;
  assert.equal(options.cancelled(), true);
});

test("apply: a check that could not look (busy, logged out) leaves the send unconfirmed", async (t) => {
  const outcomes = ["unverified", "logged-out", "unverified"];
  const s = setup(t, { run: () => outcomes.shift() });
  for (let i = 0; i < 3; i++) await s.apply({ url: U, message: "Hi" });
  assert.deepEqual(s.calls.map((c) => c.checkOnly), [false, true, true]);
});

test("apply: the board's conversation id is stored with the application, and only a numeric one", async (t) => {
  const s = setup(t, { run: async (_page, o) => { o.onThread("777"); return "applied"; } });
  await s.apply({ url: U, message: "Hello" });
  const stored = JSON.parse(s.stateText())[U];
  assert.equal(stored.status, "applied");
  assert.equal(stored.thread, "777");

  const bad = setup(t, { run: async (_page, o) => { o.onThread("../x"); return "applied"; } });
  await bad.apply({ url: U, message: "Hello" });
  assert.ok(!("thread" in JSON.parse(bad.stateText())[U]));
});

test("apply: a thread id read on a send nobody confirmed is not stored", async (t) => {
  const s = setup(t, { run: async (_page, o) => { o.onThread("777"); return "unverified"; } });
  const before = s.stateText();
  await s.apply({ url: U, message: "Hello" });
  assert.equal(s.stateText(), before);
});
