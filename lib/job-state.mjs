// Pure model + atomic store for dashboard job state. State is keyed by vacancy
// URL. A missing entry (or an entry with no status) means status "new".
// Shape: { _meta: { lastVisit? }, "<url>": { status?, note?, updatedAt? } }
// An applied entry also carries appliedAt, the stage stamps (repliedAt,
// interviewAt, offerAt, rejectedAt — dashboard-client-core.cjs STAGES) and,
// for an application sent on Djinni, the conversation id as `thread`;
// `repliedUndone` while the owner has taken Replied back (lib/funnel.mjs);
// `trial: true` when it was sent only to try the Apply button (not counted in the funnel).
import { copyFileSync, readdirSync, renameSync, unlinkSync, existsSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { createRequire } from "node:module";
import { writeJsonAtomic, readJson } from "./json-file.mjs";
import { localDay } from "./local-day.mjs";

// One merge implementation for server and browser: the dashboard client core
// is DOM-free classic JS, so it is require()-able here as well as inlined.
const core = createRequire(import.meta.url)("./dashboard-client-core.cjs");
const { mergeEntryLocal } = core;
export const { NOTE_MAX, FUTURE_SLACK_MS } = core;

// Longest vacancy url the state server stores. The dashboard renders a card
// with a longer url read-only, so its controls never hit a guaranteed 400.
export const MAX_URL_LENGTH = 2048;

const STATUSES = new Set(core.STATUSES); // single source of truth: dashboard-client-core.cjs ("new" is virtual, never stored)

// A status this build does not know (written by a newer closed-check/dashboard
// while an older state server is still running) is kept verbatim, not dropped:
// dropping it once deleted 448 entries. The dashboard reads it as "new" meanwhile.
const hasStatus = (e) => typeof e.status === "string" && e.status.length > 0 && e.status !== "new";
const nonEmpty = (e) =>
  e && (hasStatus(e) || (typeof e.note === "string" && e.note.length));

export function normalize(raw) {
  const out = { _meta: {} };
  if (!raw || typeof raw !== "object") return out;
  if (raw._meta && typeof raw._meta === "object") out._meta = { ...raw._meta };
  for (const [key, val] of Object.entries(raw)) {
    if (key === "_meta") continue;
    // JSON.parse makes "__proto__" a real own key, but `out[key] = e` runs the
    // prototype setter instead of storing it: the entry vanishes from every
    // later JSON.stringify and `out` is left with a corrupted prototype chain.
    // The HTTP path already rejects it (state-server validates ^https?://), so
    // this only bites on a hand-edited or corrupt job-state.json — the same
    // reason lib/closed.mjs guards its status lookup with Object.hasOwn.
    if (key === "__proto__") continue;
    const e = cleanEntry(val);
    if (e) out[key] = e;
  }
  return out;
}

// One stored entry without its "new"/empty status and empty note; null when
// nothing is left (or it was never an object), so the url drops out.
function cleanEntry(val) {
  if (!val || typeof val !== "object") return null;
  const e = { ...val };
  if (!hasStatus(e)) delete e.status;
  if (typeof e.note === "string" && !e.note.length) delete e.note;
  return nonEmpty(e) ? e : null;
}

export function mergeEntry(map, url, patch) {
  const out = { ...map };
  const e = mergeEntryLocal(out[url], patch);
  if (e) {
    out[url] = { ...e, updatedAt: new Date().toISOString() };
    // Whoever marked it (the Apply button, or "Mark applied" on a board the
    // owner replies on by hand): the funnel counts its days from here. Only on
    // the edit that makes it Applied: a card applied to before the funnel
    // existed has no date, and a note typed on it today is not one.
    if (e.status === "applied" && map[url]?.status !== "applied" && !e.appliedAt) out[url].appliedAt = out[url].updatedAt;
  }
  else delete out[url];
  return out;
}

export function validatePatch(patch) {
  if (!patch || typeof patch !== "object") return false;
  if ("status" in patch && patch.status !== "new" && !STATUSES.has(patch.status)) return false;
  if ("note" in patch && (typeof patch.note !== "string" || patch.note.length > NOTE_MAX)) return false;
  if ("stamps" in patch && !validStamps(patch.stamps)) return false;
  if ("thread" in patch && !(typeof patch.thread === "string" && THREAD_ID.test(patch.thread))) return false;
  if ("trial" in patch && typeof patch.trial !== "boolean") return false;
  return true;
}

// A Djinni conversation id (/my/inbox/<id>/), as read off the board's page.
export const THREAD_ID = /^\d{1,20}$/;

// Stage stamps: only the known keys, each null (clear) or a real time that is
// not in the future — the report counts days between them. In the one form the
// page sends (toISOString): Date.parse alone also reads "1" as a date and
// rolls 31 February over to March, and the value is stored as it came.
function validStamps(stamps, now = Date.now()) {
  if (!stamps || typeof stamps !== "object" || Array.isArray(stamps)) return false;
  return Object.entries(stamps).every(([k, v]) => {
    if (!core.STAMP_KEYS.includes(k)) return false;
    if (v === null) return true;
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isFinite(t) && new Date(t).toISOString() === v && t <= now + FUTURE_SLACK_MS;
  });
}

// _meta patch → the one known key, canonicalized to toISOString() form so the
// dashboard's newer/older comparison of two lastVisit values is well-defined.
// null = reject — a time in the future too: lastVisit never moves backwards on
// the client, so one would hide every later NEW ribbon.
export function normalizeMeta(meta, now = Date.now()) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const t = Date.parse(String(meta.lastVisit ?? ""));
  return Number.isFinite(t) && t <= now + FUTURE_SLACK_MS ? { lastVisit: new Date(t).toISOString() } : null;
}

// Where state-server.mjs listens. Test seam: STATE_SERVER points at a server on another port.
export const STATE_SERVER_URL = process.env.STATE_SERVER || "http://127.0.0.1:7777";

export function readStore(path) {
  // Only a missing file is "empty store". A corrupt/unreadable file must
  // throw (readJson does): swallowing it made the next writeStore truncate real data.
  return normalize(readJson(path, {}));
}

// CLI entry points (closed-check): a corrupt state file must stop the run
// instead of acting on an empty store — one message, one exit code.
export function readStoreOrExit(path, reason) {
  try { return readStore(path); }
  catch (e) { console.error(`job-state.json unreadable (${e.message}) — ${reason}`); process.exit(1); }
}

// Daily snapshot before the first write of a (local) day: <path minus .json>.YYYY-MM-DD.bak,
// keep the last KEEP_SNAPSHOTS. Rolling back a bad write (a stale server once
// wiped 448 entries) means copying yesterday's snapshot over job-state.json. A
// single .bak would not do: the next dashboard click would overwrite it.
const KEEP_SNAPSHOTS = 7;
function snapshot(path, now) {
  if (!existsSync(path)) return;
  const stem = path.replace(/\.json$/, "");
  const day = localDay(now);                             // YYYY-MM-DD, local calendar day
  const target = `${stem}.${day}.bak`;
  if (existsSync(target)) return;                          // one per day, never overwritten
  // Copy, then rename: a copy cut short (disk full, power loss) left a
  // truncated .bak under the final name, and the check above then took it for
  // the day's snapshot.
  const tmp = `${target}.${process.pid}.tmp`;
  try { copyFileSync(path, tmp); renameSync(tmp, target); }
  catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  const dir = dirname(stem), prefix = `${basename(stem)}.`;
  const snaps = readdirSync(dir).filter((f) => f.startsWith(prefix) && /\.\d{4}-\d{2}-\d{2}\.bak$/.test(f)).sort();
  for (const f of snaps.slice(0, Math.max(0, snaps.length - KEEP_SNAPSHOTS))) { try { unlinkSync(join(dir, f)); } catch {} }
}

export function writeStore(path, map, { now = new Date(), warn = console.warn } = {}) {
  const clean = normalize(map);
  // A failed backup must never block the write — but it must not be invisible
  // either: swallowed whole, the daily safety net could be dead for weeks with
  // nothing to notice it by.
  try { snapshot(path, now); } catch (e) { warn(`job-state: snapshot of ${path} failed — ${e.message}`); }
  writeJsonAtomic(path, clean, 2);
  return clean;
}
