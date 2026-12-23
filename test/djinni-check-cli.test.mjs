// djinni-check.mjs as a black box, through the fake `playwright` seam. Two
// behaviours that only a whole-script run can show: the exit code launchd reads,
// and the drift guard that stops an empty scrape from wiping the seen store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { makeProject, spawnScript, waitFor, QUIET_BINS, startBotApi, waitForBotText } from "./helpers/e2e.mjs";

const waitForBanner = (p) => waitFor(p.path("notify.log"), /Session expired/);

const quiet = QUIET_BINS;
const SEEN = ["111", "222"];

// A logged-in Djinni whose unread bucket the evaluate reads as `threads`.
// `emptyBlock`: the page renders Djinni's empty-state block (.threads-empty).
const playwrightWith = (threads, { close = "async () => {}", emptyBlock = false, status = 200, loginForm = false } = {}) => `
const page = {
  url: () => "https://djinni.co/my/inbox?bucket=unread",
  goto: async () => ({ status: () => ${status} }),
  waitForTimeout: async () => {},
  waitForSelector: async () => ({}),
  $: async (sel) => (sel === "a[href='/logout']"${loginForm ? " || sel === 'input[type=password]'" : ""}${emptyBlock ? ' || sel === ".threads-empty"' : ""} ? {} : null),
  $$: async () => [],
  evaluate: async () => ${JSON.stringify(threads)},
  locator: () => ({ first: () => ({ innerText: async () => "", isVisible: async () => false }) }),
};
export const chromium = {
  launchPersistentContext: async () => ({ pages: () => [page], newPage: async () => page, close: ${close} }),
};
`;
const throwing = `export const chromium = { launchPersistentContext: async () => { throw new Error("boom"); } };`;

function project(t, playwright) {
  const p = makeProject(t, { scripts: ["djinni-check.mjs"], bins: quiet, playwright });
  writeFileSync(p.path("djinni-seen.json"), JSON.stringify(SEEN));
  return p;
}

test("djinni-check.mjs: an empty scrape never wipes the seen store", async (t) => {
  // A selector drift reads as an honest zero. Truncating the file to [] would
  // re-banner every conversation the moment the selector is repaired.
  const p = project(t, playwrightWith([]));
  await spawnScript(p, "djinni-check.mjs").done;
  assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-seen.json"), "utf8")), SEEN);
  // Nor zeroes the badge: the last known state stays untouched.
  assert.ok(!existsSync(p.path("djinni-notify-state.json")), "no badge write from an unexplained zero");
});

test("djinni-check.mjs: Djinni's own empty state clears the seen store", async (t) => {
  // A read thread left in the store would never banner again when the
  // recruiter replies in it: freshThreads would call it already known.
  const p = project(t, playwrightWith([], { emptyBlock: true }));
  await spawnScript(p, "djinni-check.mjs").done;
  assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-seen.json"), "utf8")), []);
  assert.equal(JSON.parse(readFileSync(p.path("djinni-notify-state.json"), "utf8")).count, 0, "an explained zero clears the badge");
});

test("djinni-check.mjs: a real scrape does rewrite the seen store", async (t) => {
  const p = project(t, playwrightWith([{ id: "333", label: "Acme" }]));
  await spawnScript(p, "djinni-check.mjs").done;
  assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-seen.json"), "utf8")), ["333"]);
});

test("djinni-check.mjs: a thrown run exits 1", async (t) => {
  const p = project(t, throwing);
  await assert.rejects(spawnScript(p, "djinni-check.mjs").done, /djinni-check\.mjs exit 1/);
});

test("djinni-check.mjs: a browser that fails to close does not turn a finished scan into exit 1", async (t) => {
  const p = project(t, playwrightWith([{ id: "333", label: "Acme" }], { close: 'async () => { throw new Error("close exploded"); }' }));
  const out = await spawnScript(p, "djinni-check.mjs").done;   // exit 0
  assert.match(out, /browser close failed: close exploded/);
  assert.match(out, /Done\. Djinni unread: 1/);
});

test("djinni-check.mjs: a busy profile is a benign overlap — exit 0, no banner, badge untouched", async (t) => {
  // The lock is held by a live pid (this process), as when `node login.mjs
  // djinni` or a manual run overlaps the hourly agent. check.mjs and
  // closed-check.mjs already treat this as exit 0 with no banner.
  const p = makeProject(t, { scripts: ["djinni-check.mjs"], bins: {}, playwright: playwrightWith([{ id: "1", label: "x" }]) });
  mkdirSync(p.path(".djinni-profile.lock"), { recursive: true });
  writeFileSync(p.path(".djinni-profile.lock", "pid"), String(process.pid));
  const out = await spawnScript(p, "djinni-check.mjs").done;   // resolves only on exit 0
  assert.match(out, /Skipped \(profile busy\)/);
  assert.ok(!existsSync(p.path("notify.log")), "no banner for a busy profile");
  assert.ok(!existsSync(p.path("djinni-notify-state.json")), "badge state not rewritten");
});

test("djinni-check.mjs: with telegram.json set up, new messages reach Telegram linked to the thread, or to the unread list when several", async (t) => {
  const api = await startBotApi(t);
  const telegram = JSON.stringify({ token: "1:test", chatId: 7, apiBase: api.base });
  const one = project(t, playwrightWith([{ id: "333", label: "Acme HR" }]));
  writeFileSync(one.path("telegram.json"), telegram);
  await spawnScript(one, "djinni-check.mjs").done;
  assert.match(await waitForBotText(api, /Acme HR/), /^<b>Djinni<\/b>\nNew message: Acme HR\n<a href="https:\/\/djinni\.co\/my\/inbox\/333\/">Open<\/a>$/);

  const two = project(t, playwrightWith([{ id: "333", label: "Acme HR" }, { id: "444", label: "Beta" }]));
  writeFileSync(two.path("telegram.json"), telegram);
  await spawnScript(two, "djinni-check.mjs").done;
  assert.match(await waitForBotText(api, /2 new messages/), /\n<a href="https:\/\/djinni\.co\/my\/inbox\?bucket=unread">Open<\/a>$/);
});

test("djinni-check.mjs: a logged-out Djinni exits 2 after the normal finish — badge and seen store untouched", async (t) => {
  // The session-expired exit used to be a process.exit(2) from inside the scan,
  // past runScan's finally; now the scan hands the outcome back and the CLI exits.
  const p = makeProject(t, { scripts: ["djinni-check.mjs"], playwright: playwrightWith([], { loginForm: true }).replace("sel === \"a[href='/logout']\" ||", "") });   // default fakes log banners
  writeFileSync(p.path("djinni-seen.json"), JSON.stringify(SEEN));
  const prev = { count: 2, pending: [{ id: "111", label: "Acme" }] };
  writeFileSync(p.path("djinni-notify-state.json"), JSON.stringify(prev));
  await assert.rejects(spawnScript(p, "djinni-check.mjs").done, /djinni-check\.mjs exit 2/);
  assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-seen.json"), "utf8")), SEEN);
  assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-notify-state.json"), "utf8")), prev, "the last known badge count stays");
  assert.match(await waitForBanner(p), /Session expired — run `node login\.mjs djinni`/);
});

test("djinni-check.mjs: a 5xx or a page with neither /logout nor a login form is a failed scan, not a session expiry", async (t) => {
  // Both used to read as "logged out": a banner and a phone alert every hour of a Djinni / Cloudflare outage.
  for (const [name, opts, strip] of [["HTTP 503", { status: 503 }, false], ["no logout link, no login form", {}, true]]) {
    let pw = playwrightWith([], opts);
    if (strip) pw = pw.replace("sel === \"a[href='/logout']\"", "false");
    const p = makeProject(t, { scripts: ["djinni-check.mjs"], playwright: pw });
    const prev = { count: 2, pending: [{ id: "111", label: "Acme" }] };
    writeFileSync(p.path("djinni-notify-state.json"), JSON.stringify(prev));
    await assert.rejects(spawnScript(p, "djinni-check.mjs").done, /djinni-check\.mjs exit 1/, name);
    assert.deepEqual(JSON.parse(readFileSync(p.path("djinni-notify-state.json"), "utf8")), prev, `${name}: badge kept`);
    const log = existsSync(p.path("notify.log")) ? readFileSync(p.path("notify.log"), "utf8") : "";
    assert.doesNotMatch(log, /Session expired/, name);
  }
});

test("djinni-check.mjs: an unread thread marks its application Replied, once, and touches no other card", async (t) => {
  const U = "https://djinni.co/jobs/1-qa/", OTHER = "https://djinni.co/jobs/2-qa/";
  const p = makeProject(t, {
    scripts: ["djinni-check.mjs"], bins: quiet, playwright: playwrightWith([{ id: "333", label: "Acme" }]),
    state: { _meta: {}, [U]: { status: "applied", appliedAt: "2026-12-18T10:00:00.000Z", thread: "333" }, [OTHER]: { status: "applied", appliedAt: "2026-12-18T10:00:00.000Z", thread: "444" } },
  });
  const OFF = { STATE_SERVER: "http://127.0.0.1:1" };   // never the live server's store
  await spawnScript(p, "djinni-check.mjs", OFF).done;
  const first = p.json("job-state.json");
  assert.match(first[U].repliedAt, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(first[U].status, "applied");
  assert.ok(!("repliedAt" in first[OTHER]));
  await spawnScript(p, "djinni-check.mjs", OFF).done;
  assert.equal(p.json("job-state.json")[U].repliedAt, first[U].repliedAt);
});

test("djinni-check.mjs: an unreadable job-state.json does not fail the inbox check", async (t) => {
  const p = project(t, playwrightWith([{ id: "333", label: "Acme" }]));
  writeFileSync(p.path("job-state.json"), "{ not json");
  await spawnScript(p, "djinni-check.mjs", { STATE_SERVER: "http://127.0.0.1:1" }).done;   // exit 0
  assert.equal(p.json("djinni-notify-state.json").count, 1);
  assert.equal(p.read("job-state.json"), "{ not json");
});
