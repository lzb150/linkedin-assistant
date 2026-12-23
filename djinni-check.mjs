// The scheduled Djinni job. Reuses the session saved by `node login.mjs djinni` and
// counts UNREAD conversations using Djinni's own unread filter
// (/my/inbox?bucket=unread), then writes the count to djinni-notify-state.json.
// The Jobs.app Dock badge sums this with the LinkedIn count (notify-state.json).
// COUNT ONLY: it never opens a thread, never drafts, never sends — so it does
// not change Djinni's read state.
//
// Run:  node djinni-check.mjs              (headless)
//       HEADFUL=1 node djinni-check.mjs    (watch it work)

import { runScan, sessionExpired, LOGGED_OUT, exitCodeFor } from "./lib/scan-run.mjs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { updateState } from "./lib/notify-state.mjs";
import { writeJsonAtomic, readJson } from "./lib/json-file.mjs";
import { log, notify, ensureJobsApp, stampHeartbeat } from "./lib/notify.mjs";
import { readStore } from "./lib/job-state.mjs";
import { createStateClient } from "./lib/state-client.mjs";
import { repliedEdits } from "./lib/funnel.mjs";
import { readBumpState, dueForCheck, nextBumpState, bumpProfile, djinniLoggedIn, djinniLoginPage, gotoDjinni, freshThreads } from "./lib/djinni-bump.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const PROFILE = join(__dir, ".djinni-profile");
const STATE_FILE = join(__dir, "djinni-notify-state.json");
const HEARTBEAT_FILE = join(__dir, "last-success.json");
// Thread ids we have already posted a banner for. Persisted across runs so a
// given unread conversation only notifies once. A network error never touches
// this file, so a transient blip can't trigger a spurious re-notification.
const SEEN_FILE = join(__dir, "djinni-seen.json");
// "Bump My Profile" throttle state (see lib/djinni-bump.mjs).
const BUMP_STATE_FILE = join(__dir, "djinni-bump-state.json");
// The dashboard's store: applications sent on Djinni carry their thread id here.
const JOB_STATE_FILE = join(__dir, "job-state.json");

// Djinni's own "unread" inbox bucket. Counting the conversation threads listed
// here is the most reliable unread signal (verified against the live DOM):
// each thread is a link of the form /my/inbox/<id>/.
const UNREAD_URL = "https://djinni.co/my/inbox?bucket=unread";

let scanned = false; // true once we have a real count from a loaded page
let unreadThreads = []; // [{ id, label }] persisted so Jobs.app can open them

const outcome = await runScan({ profile: PROFILE, app: "Djinni assistant", scan });

async function scan(page, signal) {
  if (await openUnread(page) === LOGGED_OUT) return LOGGED_OUT;
  // Keep the Dock-badge daemon (Jobs.app) alive.
  ensureJobsApp();
  const { threads, bucketEmpty } = await listUnread(page);
  unreadThreads = threads;
  // An unexplained empty list (selector drift, or a list still rendering) is not
  // a count: zeroing the badge on it hid a real unread thread for an hour. Same
  // rule as the seen-store write in bannerFresh and check.mjs's drift verdict.
  scanned = threads.length > 0 || bucketEmpty;
  log(`Djinni unread threads: ${threads.length}`);
  if (!scanned) log("⚠️  Empty list without .threads-empty — selector may have drifted; badge left unchanged.");
  else writeBadge();   // before the banner: a click on it reads this state (check.mjs does the same)
  bannerFresh(threads, bucketEmpty);
  await markReplied(threads);
  await bumpIfDue(page, signal);
}

async function openUnread(page) {
  // An HTTP error throws: the run ends as "failed" (exit 1, badge kept, no banner).
  await gotoDjinni(page, UNREAD_URL, "Djinni page");
  // Wait for the list or Djinni's empty-state block, not a fixed 1.5 s: a list
  // that rendered later read as an unexplained zero (and, in scan, no badge write).
  await page.waitForSelector("a[href*='/my/inbox/'], .threads-empty", { timeout: 10000 }).catch(() => {});

  // Logged out: `scanned` stays false, so nothing rewrites the badge's last
  // known count alone, and runScan exits 2 after the bounded close.
  // Expired only when Djinni shows its login page; any other page without the
  // /logout link (error page, challenge) is a failed load, not a session.
  if (!(await djinniLoggedIn(page))) {
    if (await djinniLoginPage(page)) return sessionExpired("Djinni assistant", "node login.mjs djinni");
    throw new Error("Djinni page failed to load (no /logout link and no login form)");
  }
}

async function listUnread(page) {
  // Collect distinct unread conversation threads. Each thread in the unread
  // bucket is one or more links of the form /my/inbox/<id>/...; dedupe by the
  // numeric id and keep the first non-empty link label (recruiter/company name).
  const threads = await page.evaluate(() => {
    const byId = new Map();
    for (const a of document.querySelectorAll("a[href*='/my/inbox/']")) {
      const m = (a.getAttribute("href") || "").match(/\/my\/inbox\/(\d+)\//);
      if (!m) continue;
      const id = m[1];
      const label = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (!byId.has(id) || (!byId.get(id) && label)) byId.set(id, label);
    }
    return [...byId.entries()].map(([id, label]) => ({ id, label }));
  });
  // Djinni's own empty-state block (verified live 2026-09-29: `.threads-empty`,
  // with an illustration and "Nothing found"). A class, not the text: the UI
  // also ships in Ukrainian. Tells a truly empty bucket from a selector drift.
  const bucketEmpty = !threads.length && (await page.$(".threads-empty").then(Boolean));
  return { threads, bucketEmpty };
}

// Banner only for threads we have not already notified about (see freshThreads).
function bannerFresh(threads, bucketEmpty) {
  // A corrupt seen file reads as "nothing known", which re-banners every open
  // thread once. That is noisy but harmless, and the write below replaces the
  // file anyway — so recover, but do not do it silently.
  let seenIds = [];
  try { seenIds = readJson(SEEN_FILE, []); }
  catch (e) { log(`⚠ ${SEEN_FILE} unreadable (${e.message}) — treating every current thread as new for this run`); }
  const { fresh, message } = freshThreads(threads, seenIds);

  // Persist BEFORE the banner, not after: the two used to be the other way
  // round, so a crash or a kill in between left the ids unrecorded and the next
  // run bannered the same threads a second time.
  // Never rewrite the seen store from an UNEXPLAINED empty result. A selector
  // drift reads as an honest zero here, and truncating the file to [] means
  // every existing conversation banners again the moment the selector is
  // repaired. Only Djinni's own empty-state block makes zero trustworthy — and
  // it must clear the store: a read thread that stays in it never banners
  // again when the recruiter replies (freshThreads finds it "already known").
  if (threads.length || bucketEmpty) {
    try {
      writeJsonAtomic(SEEN_FILE, threads.map((t) => t.id));
    } catch (e) { log("notify: writing seen file failed:", e?.message); }
  }

  if (fresh.length) {
    // The phone copy opens the one new thread, or the unread list for several.
    notify("Djinni", message, { link: fresh.length === 1 ? `https://djinni.co/my/inbox/${fresh[0].id}/` : UNREAD_URL });
    log(`notify: banner for ${fresh.length} new thread(s)`);
  }
}

// The application funnel: an unread thread that belongs to an application sent
// by the dashboard's Apply button marks that card Replied. Ids only — the
// thread is not opened, so Djinni's read state is untouched, and nothing is
// announced (the unread banner above already was). The file is looked at
// first: with no application waiting on a thread there is nothing to ask the
// state server. Whatever goes wrong here is logged and left for the next run;
// it must never cost the unread count, the banner or the bump.
async function markReplied(threads) {
  if (!threads.length) return;
  try {
    const ids = threads.map((t) => t.id);
    const now = new Date().toISOString();
    if (!repliedEdits(readStore(JOB_STATE_FILE), ids, now).length) return;
    const store = await createStateClient({ statePath: JOB_STATE_FILE, log, exitOnCorrupt: false });
    const map = await store.read();
    const edits = repliedEdits(map, ids, now);   // against the fresh copy: a click may have landed
    await store.save(map, edits);
    if (edits.length) log(`funnel: replied ×${edits.length}`);
  } catch (e) { log("funnel: marking replied failed:", e?.message); }
}

// Profile bump: Djinni allows one per 7 days (button state is the truth). One
// /my/profile/ visit a day, hourly around the expected cooldown end
// (state-throttled); a bump failure never breaks the unread scan above.
async function bumpIfDue(page, signal) {
  try {
    const bumpState = readBumpState(BUMP_STATE_FILE);
    if (!dueForCheck(bumpState) || signal?.aborted) return;
    const result = await bumpProfile(page, signal);
    if (result === "aborted") return;   // nothing was pressed: the next run checks again
    writeJsonAtomic(BUMP_STATE_FILE, nextBumpState(bumpState, result));
    log(`bump: ${result}`);
    if (result === "bumped") notify("Djinni", "Profile bumped — back to the top of search results.");
    if (result === "unverified" || result === "clicked") notify("Djinni assistant", "Bump attempt could not be verified — check djinni.co/my/profile/ manually.");
  } catch (e) { log("bump failed:", e?.message); }
}

function writeBadge() {
  try {
    // Persist the unread threads (id + label) too, so Jobs.app can open the
    // conversation on a Dock click: a single unread opens that thread, several
    // open the unread bucket. Under `<path>.lock/` — the lock Jobs.app
    // clearBadge takes for its own rewrite of this file — so a Dock click and
    // this write never interleave; the previous state is not consulted.
    updateState(STATE_FILE, () => ({
      count: unreadThreads.length,
      pending: unreadThreads,
    }));
  } catch (e) {
    log("notify: writeState failed:", e?.message);
  }
}

if (outcome === "busy") log("Skipped (profile busy) — badge left unchanged.");
else log(
  scanned
    ? `Done. Djinni unread: ${unreadThreads.length} -> ${STATE_FILE}`
    : `Scan failed; badge left unchanged.`,
);
if (outcome === "ok" && scanned) stampHeartbeat(HEARTBEAT_FILE, "djinni-check");
// launchd must see a failed run as failed; a busy profile is a benign overlap; logged out = 2, like check.mjs.
process.exit(exitCodeFor(outcome));
