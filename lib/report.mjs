// Pure aggregation for the weekly digest (report.mjs). No I/O — every input is
// already-parsed data, so this is unit-testable without touching the disk.
//
//   buildReport({ now, days, packages, logText, health, runStats, applyLog, stateMap })
//     → { text, notification }   (runStats = run-stats.mjs entries, the primary
//       source of the run counts; logText is the pre-#247 fallback)
//   countRunStats(logText, { since, until }) → { runs, considered, written, dropped, failed }
//
// The run-stats FILE these numbers now come from lives in run-stats.mjs — this
// module stays pure so it can be tested without touching the disk.

import { median } from "./source-health.mjs";   // same median as the degradation alert, so the report and the alert agree
import { localDay, DAY_MS } from "./local-day.mjs";
import { funnelLines } from "./funnel.mjs";

// Not toLocaleDateString("sv-SE"): a small-ICU Node build has only en-US and
// silently returns "9/15/2026", which breaks every consumer of this string —
// in job-state it made copyFileSync fail on the slashes and disabled snapshots.
const day = (d) => localDay(new Date(d));                   // YYYY-MM-DD, local calendar day
const inWindow = (iso, since) => { const t = Date.parse(iso || ""); return Number.isFinite(t) && t >= since; };
const join = (pairs) => pairs.map(([k, v]) => `${k} ${v}`).join(" · ") || "—";

// Run counts and LLM outcomes from the run logs, for the days before the first
// run-stats.jsonl entry (see runCounts).
// Anchored to the exact lines jobs.mjs writes — log() puts the ISO timestamp
// first, then console.log's separator space, then the message (skip/failed
// lines carry two leading spaces of their own, hence 3) — so a job title that
// happens to contain "Considered 500 new" or "· skip [...]" is not counted.
// `since` (ms) drops lines older than the reporting window. Without it the same
// digest mixed two windows: log FILES were picked by mtime, so the oldest file
// in range contributed every line it held, including runs from before the
// window, while package counts were filtered exactly. Omit it to count all.
// The digest parses the run logs with ^-anchored patterns, and those logs carry
// scraped board text (titles, companies, locations). oneLine() collapses that
// text upstream, but this parser is the thing being attacked, so it defends
// itself too: CR, U+2028 and U+2029 are line starts for /m just like \n, and a
// stray C0 character has no business in a log line either. Strip them (never
// \n — that is what separates the real lines) and require each counted line to
// begin with an ISO stamp the runner itself would have written.
// oxlint-disable-next-line no-control-regex
const FORGEABLE = /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]+/g;
const STAMP = String.raw`(\d{4}-\d{2}-\d{2}T[\d:.]+Z)`;
// `tail` carries its own leading separator: the skip/failed lines are
// indented by exactly three spaces, the Done line by one.
const anchored = (tail) => new RegExp(`^${STAMP}${tail}`, "gm");

export function countRunStats(rawLogText, { since = null, until = null } = {}) {
  const logText = String(rawLogText ?? "").replace(FORGEABLE, " ");
  const hits = (tail) => [...logText.matchAll(anchored(tail))].filter((m) => stampInWindow(m[1], since, until));
  const done = hits(String.raw` Done\. Considered (\d+) new, wrote (\d+)`);
  const sum = (i) => done.reduce((n, m) => n + Number(m[i]), 0);
  return {
    runs: done.length, considered: sum(2), written: sum(3),
    dropped: hits(String.raw` {3}· skip \[\d+ \/ llm \d+\]`).length,
    failed: hits(String.raw` {3}· llm failed(?: again)? for:`).length,
  };
}

// A log line's stamp within [since, until); a null bound is open.
function stampInWindow(stamp, since, until) {
  if (since === null && until === null) return true;
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return true;        // an unparsable stamp is kept, as before
  return (since === null || at >= since) && (until === null || at < until);
}

export function buildReport({ now = new Date(), days = 7, packages = [], logText = "", health = {}, runStats = [], applyLog = [], stateMap = {} }) {
  const since = now.getTime() - days * DAY_MS;
  const run = runCounts(runStats, logText, since);
  const pk = packages.filter((p) => inWindow(p.generated, since));

  const text = [
    `Weekly job report — ${day(since)} → ${day(now)} (${days} days)`,
    runsLine(run),
    `Packages by source: ${join(sourceCounts(pk))}`,
    scoresLine(pk),
    yieldLine(health),
    ...appliedLine(applyLog, since),
    // Every application in the store, not this window's (lib/funnel.mjs).
    ...funnelLines({ stateMap, packages, now }),
  ].join("\n");

  // No "strong" count: a scored match package always clears llm.minScore, so
  // any bar at or below the gate counted every one of them (the scored total
  // also holds borderline packages, between llm.borderlineMin and the gate).
  // What the gate did shows as the drops instead.
  const notification = `${run.written} packages (LLM dropped ${run.dropped}) · ${run.considered} new considered`;
  return { text, notification };
}

// The Apply button's log (apply-log.jsonl, lib/apply.mjs) → one line, or none
// in a week nothing was sent. Applications the owner sent by hand (a DOU
// card's "Mark applied") are not in that log and not in this count. "unconfirmed" = submitted, but the board's
// confirmation was not seen: worth a look on the site.
function appliedLine(applyLog, since) {
  const inside = applyLog.filter((e) => Date.parse(e?.at) >= since);
  const count = (event) => inside.filter((e) => e.event === event).length;
  const applied = count("applied"), unverified = count("unverified");
  if (!applied && !unverified) return [];
  return [`Sent by the Apply button: ${applied}${unverified ? ` (${unverified} unconfirmed)` : ""}`];
}

const sumOf = (stats, key) => stats.reduce((n, e) => n + (Number(e[key]) || 0), 0);

function runCounts(runStats, logText, since) {
  // The stats file covers everything from its first entry onward; the log parser
  // fills in only the days before that, so switching to the file does not lose
  // the history written while it did not exist, and nothing is counted twice.
  // readRunStats attaches atMs, but this is an exported boundary: an entry
  // parsed straight from the file has only `at`, and NaN >= since is false, so
  // it would be dropped silently rather than counted.
  const stats = runStats
    .map((e) => ({ ...e, atMs: Number.isFinite(e.atMs) ? e.atMs : Date.parse(e.at) }))
    .filter((e) => Number.isFinite(e.atMs) && e.atMs >= since);
  const firstStat = stats.length ? Math.min(...stats.map((e) => e.atMs)) : null;
  const fromLog = countRunStats(logText, { since, until: firstStat });
  return {
    runs: fromLog.runs + stats.length,
    considered: fromLog.considered + sumOf(stats, "considered"),
    // What the runs wrote, not what is still on disk: closed-check archives
    // closed packages after 14 days, so a longer window undercounted from `pk`.
    written: fromLog.written + sumOf(stats, "written"),
    borderline: sumOf(stats, "borderline"),   // only the stats file knows it (added 2026-10-28)
    dropped: fromLog.dropped + sumOf(stats, "dropped"),
    failed: fromLog.failed + sumOf(stats, "failed"),
    // Only the stats file knows these (the log parser predates them).
    llmCalls: sumOf(stats, "llmCalls"),
    llmMs: sumOf(stats, "llmMs"),
  };
}

function runsLine(run) {
  const latency = run.llmCalls ? ` · ${run.llmCalls} matches judged, avg ${Math.round(run.llmMs / run.llmCalls / 1000)} s` : "";
  return `${run.runs} runs · ${run.considered} new vacancies considered · ${run.written} packages written${run.borderline ? ` (+${run.borderline} borderline)` : ""} · LLM dropped ${run.dropped}, failed ${run.failed}${latency}`;
}

// [source, packages] pairs, most packages first.
function sourceCounts(pk) {
  const bySource = {};
  for (const p of pk) bySource[p.source || "?"] = (bySource[p.source || "?"] || 0) + 1;
  return Object.entries(bySource).sort((a, b) => b[1] - a[1]);
}

function scoresLine(pk) {
  const scored = pk.filter((p) => /^\d+$/.test(String(p.llm_score ?? "")));   // same gate as the dashboard badge
  const top = scored.reduce((best, p) => (!best || Number(p.llm_score) > Number(best.llm_score) ? p : best), null);
  return `LLM scores: ${scored.length} scored${modelsNote(scored)} · top: ${top ? `${top.llm_score} ${top.title} @ ${top.company} (${top.source})` : "—"}`;
}

function modelsNote(scored) {
  const byModel = {};
  for (const p of scored) { const m = String(p.llm_model || "unknown"); byModel[m] = (byModel[m] || 0) + 1; }
  return Object.keys(byModel).length > 1 || (scored.length && !byModel.unknown) ? ` (${Object.entries(byModel).sort().map(([m, n]) => `${m} ${n}`).join(", ")})` : "";
}

function yieldLine(health) {
  const yields = Object.entries(health).map(([src, runs]) => [src, median(runs || [])]);
  return `Source yield, median per run (last ${Math.max(0, ...Object.values(health).map((r) => (r || []).length))}): ${join(yields)}`;
}
