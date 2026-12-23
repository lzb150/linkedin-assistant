// One application sent on one click. The dashboard's Apply button posts
// { url, message } to the state server, which hands it here: check the request
// against the packages on disk, make sure the vacancy is not already applied
// to or being sent right now, open the board's saved browser profile, let the
// board's adapter (lib/apply/<board>.mjs) fill and submit the form, and record
// what happened. Nothing here runs on a schedule: no click, no send.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { launchBrowser, closeBounded, isProfileBusy } from "./browser.mjs";
import { readPackages } from "./packages.mjs";
import { readStore, writeStore, mergeEntry, MAX_URL_LENGTH, THREAD_ID } from "./job-state.mjs";
import { urlOnHost } from "./closed.mjs";

const { APPLY_SOURCES, MESSAGE_MAX } = createRequire(import.meta.url)("./dashboard-client-core.cjs");

// Where each board's own apply form lives. Test seam, like CLOSED_HOSTS:
// APPLY_HOSTS='{"djinni":"127.0.0.1:8123"}' points a board at a local server.
const HOSTS = { djinni: "djinni.co" };
function hostsFor(env) {
  try { return { ...HOSTS, ...JSON.parse(env.APPLY_HOSTS || "{}") }; }
  catch (e) { console.error(`apply: ignoring malformed APPLY_HOSTS — ${e.message}`); return HOSTS; }
}
export function onApplyHost(source, url, env = process.env) {
  return APPLY_SOURCES.includes(source) && urlOnHost(url, hostsFor(env)[source]);
}

// The request the button sent → what to send, or why not. The url must be one
// this tool wrote into a package itself: the server never opens a url, and
// never types into a page, that came only from the request.
export function validateApply(body, { packages, stateMap, env = process.env }) {
  const refuse = (error) => ({ ok: false, error });
  if (!body || typeof body !== "object") return refuse("bad body");
  const { url } = body;
  if (typeof url !== "string" || url.length > MAX_URL_LENGTH) return refuse("invalid url");
  const p = packages.find((x) => x.url === url);
  if (!p) return refuse("no package for this url");
  if (!onApplyHost(p.source, url, env)) return refuse("this board has no Apply");
  if (typeof body.message !== "string") return refuse("invalid message");
  const message = body.message.trim();
  if (!message) return refuse("the letter is empty");
  if (message.length > MESSAGE_MAX) return refuse(`the letter is longer than ${MESSAGE_MAX} characters`);
  if (Object.hasOwn(stateMap, url) && stateMap[url]?.status === "applied") return { ok: true, outcome: "already-applied" };
  return { ok: true, source: p.source, url, message };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Outcomes that change the card's status; every other one leaves the store alone.
const STATUS_FOR = { applied: "applied", "already-applied": "applied", closed: "closed" };

// A send for `url` that may have gone out with nobody confirming it: an
// "unverified" outcome not followed by a confirmed one, or a "started" line the
// server never wrote an outcome for (it was restarted mid-send). Read from the
// log, so it survives a restart and a page reload. While it holds, a click
// only CHECKS the vacancy's page (checkOnly) and never sends again.
export function sendUnconfirmed(logText, url) {
  let unverified = false, dangling = false;
  for (const line of logText.split("\n")) {
    let e;
    try { e = line ? JSON.parse(line) : null; } catch { continue; }
    if (!e || e.url !== url) continue;
    const confirmed = e.event === "applied" || e.event === "already-applied";
    // A check sends nothing: only its confirmation changes what is known.
    if (e.event === "check" || (e.check && !confirmed)) continue;
    if (e.event === "started") { dangling = true; continue; }
    dangling = false;
    if (e.event === "unverified") unverified = true;
    else if (confirmed) unverified = false;
  }
  return unverified || dangling;
}

// adapters: { <source>: { profile: "<dir under root>", run(page, { url, message, dryRun, checkOnly, onSubmitted, cancelled }) → outcome } }
export function createApplier({ root, statePath, adapters, launch = launchBrowser, env = process.env, log = console.log,
  lockWaitMs = 60_000, deadlineMs = 90_000, retryMs = 2_000 }) {
  const inFlight = new Map();   // url → the pending answer: a second click joins it instead of sending again
  const queues = new Map();     // profile → tail of its queue: one browser per profile at a time

  const logPath = join(root, "apply-log.jsonl");
  const unconfirmed = (url) => {
    try { return sendUnconfirmed(readFileSync(logPath, "utf8"), url); }
    catch (e) { if (e.code === "ENOENT") return false; throw e; }
  };
  const record = (line) => {
    try { appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...line }) + "\n"); }
    catch (e) { log(`apply: log write failed — ${e.message}`); }
  };

  async function launchWaiting(profileDir) {
    const giveUp = Date.now() + lockWaitMs;
    for (;;) {
      try { return await launch(profileDir); }
      catch (e) {
        if (!isProfileBusy(e)) throw e;
        if (Date.now() + retryMs > giveUp) return null;
        await sleepMs(retryMs);
      }
    }
  }

  // → outcome. Never throws: an error before the submit click means nothing
  // was sent; after it, nobody knows, and the card must say so.
  // checkOnly: nothing is sent, so "unknown" there means "still unconfirmed".
  async function send({ source, url, message, checkOnly, onThread }) {
    const adapter = adapters[source];
    let ctx, timer, submitted = checkOnly, cancelled = false;
    const unknown = () => (submitted ? "unverified" : "unrecognized");
    try {
      ctx = await launchWaiting(join(root, adapter.profile));
      if (!ctx) return "busy";
      const page = ctx.pages()[0] || (await ctx.newPage());
      const running = Promise.resolve().then(() => adapter.run(page, { url, message, checkOnly, dryRun: env.APPLY_DRY_RUN === "1", onSubmitted: () => { submitted = true; }, onThread, cancelled: () => cancelled }));
      running.catch(() => {});   // past the deadline nobody awaits it
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), deadlineMs); });
      const outcome = await Promise.race([running, deadline]);
      if (outcome === null) { cancelled = true; log(`apply: ${url} exceeded ${deadlineMs} ms`); return unknown(); }
      return outcome;
    } catch (e) {
      log(`apply: ${url} failed — ${e?.message || e}`);
      return unknown();
    } finally {
      cancelled = true;   // the adapter may still be running: it must not click after this
      clearTimeout(timer);
      await closeBounded(ctx, { log });
    }
  }

  function queued(profile, job) {
    const tail = (queues.get(profile) || Promise.resolve()).then(job, job);
    queues.set(profile, tail.catch(() => {}));
    return tail;
  }

  async function sendAndRecord(req) {
    const t0 = Date.now();
    const checkOnly = unconfirmed(req.url);   // read before this attempt's own "started" line
    record({ url: req.url, source: req.source, event: checkOnly ? "check" : "started" });
    // The board's conversation id, when the adapter read one off the page.
    let thread = null;
    const onThread = (id) => { if (typeof id === "string" && THREAD_ID.test(id)) thread = id; };
    const outcome = await queued(adapters[req.source].profile, () => send({ ...req, checkOnly, onThread }));
    record({ url: req.url, source: req.source, event: outcome, ms: Date.now() - t0, ...(checkOnly ? { check: true } : {}) });
    const body = { outcome };
    const status = STATUS_FOR[outcome];
    if (status) {
      const map = mergeEntry(readStore(statePath), req.url, status === "applied" && thread ? { status, thread } : { status });
      if (status === "applied") map[req.url].appliedAt = map[req.url].updatedAt;
      body.state = writeStore(statePath, map);
    }
    return { status: 200, body };
  }

  return function apply(body) {
    const pending = typeof body?.url === "string" && inFlight.get(body.url);
    if (pending) return pending;
    let req;
    try { req = validateApply(body, { packages: readPackages(join(root, "applications")), stateMap: readStore(statePath), env }); }
    catch (e) { return Promise.reject(e); }
    if (!req.ok) return Promise.resolve({ status: 400, body: { error: req.error } });
    if (req.outcome) return Promise.resolve({ status: 200, body: { outcome: req.outcome } });
    if (!adapters[req.source]) return Promise.resolve({ status: 400, body: { error: "this board has no Apply" } });
    const answer = sendAndRecord(req).finally(() => inFlight.delete(req.url));
    inFlight.set(req.url, answer);
    return answer;
  };
}
