// Telegram copy of the alerts, for when you are away from the Mac. Opt-in and
// personal: telegram.json at the project root ({"token": "<BotFather token>",
// "chatId": <your chat id>}, gitignored, written by `node telegram-setup.mjs`)
// turns it on. Without it every call here is a no-op.
//
// Messages are queued as files in telegram-outbox/ and posted by a detached
// lib/telegram-send.mjs, never inline: every caller process.exit()s right after
// its banner, which would cut a fetch short, and a Mac that has just woken often
// has no network yet. A queued message waits for the next drain instead of
// being lost. The token lives only in telegram.json, never in the environment,
// so the LLM subprocess that reads untrusted job text never inherits it.
import { readFileSync, readdirSync, mkdirSync, unlinkSync, openSync, closeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as sleepMs } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeTextAtomic, readJson } from "./json-file.mjs";
import { isHttpUrl } from "./filters.mjs";
import { sourceInfo } from "./sources/registry.mjs";
import { shownDate } from "./job-dates.mjs";
import { marketNote } from "./market.mjs";
import { localDay, dayNumber, DAY_MS } from "./local-day.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(ROOT, "telegram.json");
export const OUTBOX = join(ROOT, "telegram-outbox");
const API = "https://api.telegram.org";
const MAX_AGE_MS = 2 * DAY_MS;   // an alert two days late is noise, not news
const TIMEOUT_MS = 15_000;
const MAX_429_RETRIES = 3;

import { log } from "./log.mjs";   // not notify.mjs's: notify.mjs imports this module

// Telegram HTML: these four are the only characters that need escaping.
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// One line, bounded: scraped fields carry newlines (raw RSS titles) and have no
// length limit, and a message over 4096 characters is rejected outright.
// Shared with the banner text (check.mjs, djinni-bump.mjs) for the same reason.
export const clip = (s, n) => cut(String(s ?? "").replace(/\s+/g, " ").trim(), n);
// The first n UTF-16 units, never half an emoji: a lone surrogate at the cut
// made the banner JSON unparseable, and Jobs.app deletes such a file unposted.
const cut = (s, n) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");

// { token, chatId, apiBase } or null (off). A missing file is the normal "off";
// a broken one is logged, because a typo must not silently stop the alerts.
export function readTelegramConfig(file = CONFIG, { log: say = log } = {}) {
  let c;
  try { c = readJson(file, null); } catch (e) {
    say(`telegram: ${file} unreadable (${e.message}) — Telegram alerts off`);
    return null;
  }
  if (!c?.token || !c?.chatId) return null;
  return { token: c.token, chatId: c.chatId, apiBase: c.apiBase || API };
}

// Queue one HTML message and kick the sender. false when Telegram is off or the
// queue write failed (logged). Never throws: an alert must not break a scan.
let seq = 0;   // keeps messages queued within one millisecond in order
export function queueTelegram(html, { config = CONFIG, dir = OUTBOX, start = startSender, log: say = log } = {}) {
  if (!readTelegramConfig(config, { log: say })) return false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${Date.now()}-${String(seq++).padStart(6, "0")}-${randomUUID()}.json`;
    writeTextAtomic(join(dir, name), JSON.stringify({ html }));
  } catch (e) {
    say("telegram: queueing failed:", e?.message);
    return false;
  }
  kickSender(start);
  return true;
}

// One sender per burst, not one per message: a scan with N matches used to
// spawn N `caffeinate node telegram-send.mjs`, N-1 of which only found the
// outbox lock busy. The first queue call arms an unref'd timer; the sender it
// starts re-checks the outbox after its drain, so one start after the last
// queue call delivers every message. Every caller process.exit()s right after
// its banner, which skips the timer: the exit hook starts the sender then
// (spawn is synchronous, so it is allowed there); beforeExit covers a process
// that just runs out of work, where the unref'd timer never fires.
const SENDER_DEBOUNCE_MS = 1000;
let flushSender = null;   // starts the pending sender now; null = none pending
function kickSender(start) {
  if (flushSender) return;
  const timer = setTimeout(() => flushSender?.(), SENDER_DEBOUNCE_MS);
  timer.unref();
  flushSender = () => { clearTimeout(timer); flushSender = null; start(); };
}
process.on("exit", () => flushSender?.());
process.on("beforeExit", () => flushSender?.());

// Queued message files, oldest first; [] when the outbox does not exist yet.
export function queuedFiles(dir = OUTBOX) {
  try { return readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { return []; }
}

// Post every queued message, oldest first, deleting each once Telegram accepts
// it. Stops (keeping the rest for the next drain) on a network failure or a
// 5xx ("network"), a bad token, blocked bot or wrong chat id ("config"), or a
// sent or dropped message it cannot delete ("fs" — re-draining would post it again).
// A message Telegram rejects for its content (any other 4xx) is dropped.
export async function drainOutbox({
  config = CONFIG, dir = OUTBOX, fetch: post = globalThis.fetch, now = Date.now,
  sleep = sleepMs, log: say = log, maxAgeMs = MAX_AGE_MS,
} = {}) {
  const r = { sent: 0, dropped: 0, stopped: null };
  const cfg = readTelegramConfig(config, { log: say });
  if (!cfg) return { ...r, stopped: "config" };
  const ctx = { cfg, r, post, now, sleep, say, maxAgeMs };
  for (const f of queuedFiles(dir)) {
    if (!(await drainFile(ctx, f, join(dir, f)))) return r;
  }
  return r;
}

const hideToken = (s, token) => String(s).split(token).join("<token>");

// Ends the drain (always false, the caller's "stop"); the rest stays queued.
function stopDrain({ cfg, r, say }, why, kind) {
  say(`telegram: ${hideToken(why, cfg.token)} — queued messages kept for the next drain`);
  r.stopped = kind;
  return false;
}

// false = the file is still there: the drain stops ("fs") like a sent
// message it cannot remove. Counting it as dropped anyway read as progress
// to the sender loop, which re-drained (and re-posted a rejected message)
// up to MAX_ROUNDS times without a pause.
function dropFile(ctx, f, path, why) {
  ctx.say(`telegram: dropped ${f} — ${hideToken(why, ctx.cfg.token)}`);
  try { unlinkSync(path); } catch (e) { return stopDrain(ctx, `dropped ${f} but could not remove it (${e.message})`, "fs"); }
  ctx.r.dropped++;
  return true;
}

// One queued file; true = on to the next one, false = the drain stops.
async function drainFile(ctx, f, path) {
  if (ctx.now() - Number(f.split("-")[0]) > ctx.maxAgeMs) return dropFile(ctx, f, path, "queued more than two days ago");
  let html;
  try { html = JSON.parse(readFileSync(path, "utf8")).html; } catch (e) {
    return e.code === "ENOENT" || dropFile(ctx, f, path, `unreadable (${e.message})`);
  }
  return sendFile(ctx, f, path, html);
}

async function sendFile(ctx, f, path, html) {
  for (let attempt = 0; ; attempt++) {
    let res, body;
    try {
      ({ res, body } = await postMessage(ctx, html));
    } catch (e) {
      return stopDrain(ctx, `send failed (${fetchFailure(e)})`, "network");
    }
    // A 429 is never res.ok: waiting it out first leaves settle() the same order.
    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      await ctx.sleep(retryAfterMs(body));
      continue;
    }
    return settle(ctx, f, path, res, body);
  }
}

// fetch() keeps the network reason (ECONNREFUSED, ENOTFOUND) in `cause`.
const fetchFailure = (e) => e?.cause?.message || e?.message;
// The wait a 429 asks for, capped at a minute; 1 s when it names none.
const retryAfterMs = (body) => Math.min(Number(body?.parameters?.retry_after) || 1, 60) * 1000;

async function postMessage({ cfg, post }, html) {
  const res = await post(`${cfg.apiBase}/bot${cfg.token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: cfg.chatId, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

// Telegram's final answer for one file; true = on to the next one.
function settle(ctx, f, path, res, body) {
  const what = `${res.status} ${body?.description || ""}`.trim();
  if (res.ok) {
    ctx.r.sent++;
    try { unlinkSync(path); } catch (e) { return stopDrain(ctx, `sent ${f} but could not remove it (${e.message})`, "fs"); }
    return true;
  }
  if (badConfig(res, body)) return stopDrain(ctx, `${what} — check telegram.json (re-run node telegram-setup.mjs)`, "config");
  if (res.status === 429 || res.status >= 500) return stopDrain(ctx, what, "network");
  return dropFile(ctx, f, path, what);
}

// A bad token, a blocked bot or a wrong chat id: no message gets through.
function badConfig(res, body) {
  return [401, 403, 404].includes(res.status) || /chat not found/i.test(body?.description || "");
}

// Detached, so the caller's process.exit() does not kill the send. Under
// caffeinate on macOS: a DarkWake run's Mac would otherwise sleep mid-send.
export function startSender({ root = ROOT, platform = process.platform, log: say = log } = {}) {
  let fd;
  try {
    mkdirSync(join(root, "logs"), { recursive: true, mode: 0o700 });
    fd = openSync(join(root, "logs", `telegram_${localDay().replaceAll("-", "")}.log`), "a", 0o600);
    const node = [process.execPath, join(root, "lib", "telegram-send.mjs")];
    const [cmd, ...args] = platform === "darwin" ? ["/usr/bin/caffeinate", "-i", ...node] : node;
    const p = spawn(cmd, args, { cwd: root, detached: true, stdio: ["ignore", fd, fd] });
    p.on("error", (e) => say("telegram: sender failed to start:", e?.message));
    p.unref();
  } catch (e) {
    say("telegram: sender failed to start:", e?.message);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

// One vacancy: the title links to it, then company · location · board,
// salary, the LLM verdict (or the keyword score when the LLM did not judge)
// its red flags, and a warning when the posting addressed the screener.
export function jobMessage({ title, company, location, source, url, salary, score, llmScore, why, redFlags, posted, relisted, updated, reposts, suspect, market }) {
  // Every scraped or model-written field is cut twice: to its own length, then
  // so its ESCAPED form fits a share of Telegram's 4096 characters (escFit) —
  // & < > " grow up to six times, and a posting made of them was a 400.
  const field = (v, n, max) => escFit(clip(v, n), max);
  const name = `<b>${field(title, 200, 500)}</b>`;
  const href = isHttpUrl(url) ? esc(url) : "";
  const lines = [href && href.length <= MAX_HREF ? `<a href="${href}">${name}</a>` : name];
  const age = dateAgo(shownDate({ posted, relisted, updated }));
  lines.push([field(company, 100, 200), field(location, 100, 200), esc(sourceInfo(source)?.label || clip(source, 30)), esc(age)].filter(Boolean).join(" · "));
  if (Number(reposts) > 0) lines.push(`🔁 reposted ×${Number(reposts)} — the board closed the earlier listing`);
  // The market standing (lib/market.mjs) is added after the salary is cut to
  // length, so a long salary cannot push it out; its text is ours, not scraped.
  const note = marketNote(salary, market);
  if (salary) lines.push(`💰 ${field(salary, 60, 100)}${note ? ` — ${esc(note.text)}` : ""}`);
  lines.push(llmScore != null ? `⭐ ${llmScore}${why ? ` — ${field(why, 300, 700)}` : ""}` : `⭐ keyword ${score}`);
  if (suspect) lines.push("⚠ posting addresses the screener — the score may be inflated");
  if (Array.isArray(redFlags) && redFlags.length) lines.push(`⚠ ${field(redFlags.join("; "), 600, 900)}`);
  return lines.join("\n");
}
// The longest escaped vacancy url a message links; a longer one leaves the title unlinked.
const MAX_HREF = 1000;

// "posted today" / "relisted N d ago"; "" when the board gave no usable date.
// Calendar days, as the dashboard counts them (ageLabel).
function dateAgo(date) {
  const t = Date.parse(date?.at || "");
  if (!Number.isFinite(t)) return "";
  const age = Math.max(0, dayNumber(Date.now()) - dayNumber(t));
  return age === 0 ? `${date.kind} today` : `${date.kind} ${age} d ago`;
}

// A banner's text, with an optional "Open" link (http(s) only).
export function alertMessage(title, message, link) {
  const open = isHttpUrl(link) ? `\n<a href="${esc(link)}">Open</a>` : "";
  return `<b>${esc(clip(title, 100))}</b>\n${escFit(String(message ?? ""), 3500)}${open}`;
}

// `text` escaped, cut so the ESCAPED form fits `max`: esc() grows every & < >
// and ", and an error message full of them went past Telegram's 4096 limit
// after the cut — a 400, and the alert was dropped.
function escFit(text, max) {
  let s = cut(text, max);
  for (let e = esc(s); e.length > max; e = esc(s)) s = cut(s, Math.max(0, s.length - (e.length - max)));
  return esc(s);
}
