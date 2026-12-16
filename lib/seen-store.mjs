// Persistent "already processed" set with a TTL, so seen files stop growing
// forever. On disk: { key: lastSeenISO }. Entries older than ttlDays are dropped
// on load. In memory it is Set-like (has/add/size) so call sites stay tiny.
import { renameSync } from "node:fs";
import { writeJsonAtomic, readJson } from "./json-file.mjs";
import { DAY_MS } from "./local-day.mjs";

export function loadSeenStore(file, { ttlDays = 90, now = Date.now(), warn = console.warn } = {}) {
  const entries = new Map();
  const cutoff = now - ttlDays * DAY_MS;
  const stamp = () => new Date(now).toISOString();
  try {
    const raw = readJson(file, {}) ?? {};
    // Valid JSON, wrong shape: Object.entries of an array or a string is its indices, which
    // loaded as keys "0", "1", … and saved back over the file. Corrupt, like a file that does not parse.
    if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
    for (const [k, iso] of Object.entries(raw)) {
      if (Date.parse(iso) >= cutoff) entries.set(k, iso);
    }
  } catch (e) {
    // A missing file is a fresh start (readJson's fallback). Anything that
    // lands here is a corrupt file: keep it aside for inspection instead of
    // silently overwriting it on save.
    // Rename first, then say what actually happened: the old order announced
    // a quarantine that a failed rename silently skipped, and the next save()
    // then overwrote the very file the message promised was kept. The suffix
    // carries a timestamp so a second corruption cannot clobber the first.
    const kept = `${file}.corrupt-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
    let moved = true;
    try { renameSync(file, kept); } catch { moved = false; }
    warn(moved
      ? `seen-store: ${file} unreadable (${e.message}) — moved to ${kept}, starting fresh`
      : `seen-store: ${file} unreadable (${e.message}) and could not be moved aside — starting fresh, it will be overwritten on save`);
  }
  return {
    has: (k) => entries.has(k),
    add(k) { entries.set(k, stamp()); return this; },
    get size() { return entries.size; },
    save() { writeJsonAtomic(file, Object.fromEntries(entries)); },
  };
}
