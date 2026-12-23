// backfill-threads.mjs
// One-off: applications sent on Djinni before the funnel existed have no
// conversation id on their card, so a reply in the inbox cannot be tied to
// them (djinni-check.mjs marks a card Replied by that id). This opens each such
// vacancy page — never the conversation, which would mark it read — reads the
// "Open dialog" link Djinni shows on a vacancy already applied to, and stores
// the id as `thread`. It sends nothing and changes nothing on Djinni.
//   node backfill-threads.mjs --dry    print what would be stored
//   node backfill-threads.mjs          store it
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { launchBrowser, closeBounded, isProfileBusy } from "./lib/browser.mjs";
import { gotoDjinni, djinniLoggedIn } from "./lib/djinni-bump.mjs";
import { djinniThread } from "./lib/apply/djinni.mjs";
import { createStateClient } from "./lib/state-client.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const dry = process.argv.includes("--dry");
const log = (...a) => console.log(...a);
const onDjinni = (url) => { try { const u = new URL(url); return u.hostname === "djinni.co" && u.pathname.startsWith("/jobs/"); } catch { return false; } };

const store = await createStateClient({ statePath: join(dir, "job-state.json"), log });
const map = await store.read("nothing to backfill");
const todo = Object.entries(map).filter(([url, e]) => url !== "_meta" && e?.status === "applied" && !e.thread && onDjinni(url)).map(([url]) => url);
if (!todo.length) { log("No Djinni application without a thread id."); process.exit(0); }

let ctx;
try { ctx = await launchBrowser(join(dir, ".djinni-profile")); }
catch (e) {
  if (!isProfileBusy(e)) throw e;
  log("The Djinni browser profile is busy (the hourly check or a send is running) — run this again in a minute.");
  process.exit(0);
}
const edits = [];
try {
  const page = ctx.pages()[0] || (await ctx.newPage());
  for (const url of todo) {
    try {
      await gotoDjinni(page, url, "Djinni vacancy");
      if (!(await djinniLoggedIn(page))) { log("Logged out of Djinni — run `node login.mjs djinni`, then this again."); break; }
      const id = await djinniThread(page);
      log(`${url} → ${id || "no thread link"}`);
      if (id) edits.push({ url, patch: { thread: id } });
    } catch (e) { log(`${url} → failed (${e.message})`); }
    await page.waitForTimeout(1000);
  }
} finally { await closeBounded(ctx, { log }); }

if (dry) log(`Dry run: ${edits.length} of ${todo.length} would be stored.`);
else {
  await store.save(await store.read("thread ids not stored"), edits);
  // Counted from the store, not from what was sent: a state server still on
  // the old code answers 200 and keeps nothing, and a refused edit is skipped.
  const after = await store.read("could not check what was stored");
  const kept = edits.filter(({ url, patch }) => after[url]?.thread === patch.thread).length;
  log(`Stored ${kept} of ${todo.length}.${kept < edits.length ? " Some ids were not kept — restart the state server (it may run the old code) and run this again." : ""}`);
}
