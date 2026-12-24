// The LLM gate of jobs.mjs, step 5b: strongest keyword matches first, LLM
// re-score + tailored letter (capped per run), then the package write.
//
//   judgeMatches(matches, deps) → { written, borderline, writtenList, llmFailed, llmDropped, llmDeferred, llmFallback, llmCalls, llmMs }
//
// LLM fit below llm.minScore → dropped, unless it is at or above
// llm.borderlineMin: then a `tier: borderline` package (a muted dashboard tab,
// no Telegram message). LLM failure → deferred once, borderline package on the
// second failure (keyword-only when the gate is advisory); past the per-run cap,
// or in a DarkWake on battery → deferred to the next run (not written, not marked
// seen) so the weakest matches — the likeliest false positives — never bypass
// the LLM gate. `judge` is injectable (defaults to the hardened claude -p
// wrapper) so the gate can be exercised without a CLI.
import { join } from "node:path";
import { llmJSON, buildJobPrompt, numericScore, llmRejects, injectionMarkers, vacancyBlock } from "./llm.mjs";
import { detectLang } from "./lang.mjs";
import { buildApplication } from "./application.mjs";
import { writeTextAtomic } from "./json-file.mjs";
import { marker, firstTime } from "./keyword-gate.mjs";
import { pool } from "./sources/html.mjs";
import { recordOutcome, recordTop } from "./run-summary.mjs";
import { queueTelegram, jobMessage } from "./telegram.mjs";
import { darkWakeWatch } from "./wake.mjs";

const label = (job) => `${job.title} @ ${job.company}`;

export async function judgeMatches(matches, {
  llm: { on, minScore, borderlineMin = 0, maxPerRun, concurrency, model = "sonnet", resume, country, timeoutMs },
  seen, stamp, titleOnlyNo, summary, appsDir, log, judge = llmJSON, market = null,
}) {
  // llmCalls/llmMs: every judge() call, verdict or not, for the digest's average latency.
  const run = { written: 0, borderline: 0, writtenList: [], llmFailed: 0, llmDropped: 0, llmDeferred: 0, llmFallback: 0, llmCalls: 0, llmMs: 0 };
  // The band exists only under a real gate: with minScore 0 nothing is ever
  // dropped, so there is nothing to be borderline to.
  const bandOn = minScore > 0 && borderlineMin > 0 && borderlineMin < minScore;
  const toScore = capPerRun(matches, { on, maxPerRun }, log);
  // Score a few CLI calls at a time (~20 s each on sonnet, ~55 s on haiku; 15 in
  // sequence used to take 14 min) while the loop below consumes verdicts in score
  // order and writes each package as soon as its verdict is in — so a crash or a
  // sleeping Mac mid-scoring keeps every package already paid for, exactly like
  // the old sequential loop.
  const verdict = new Map();   // m → { promise: Promise<llm result | null>, resolve }
  const scoring = on ? scoreInPool(toScore, verdict, { concurrency, resume, country, coverMin: bandOn ? borderlineMin : minScore, model, timeoutMs, log, judge }, run) : Promise.resolve();
  const ctx = { minScore, borderlineMin, bandOn, model, seen, stamp, titleOnlyNo, summary, appsDir, log, run, market };
  for (const m of toScore) {
    const judged = on ? takeVerdict(m, await verdict.get(m).promise, ctx) : { llm: null, suspect: null, tier: undefined };
    if (judged) gate(m, judged, ctx);
  }
  await scoring;   // every worker has finished (all verdicts were consumed above; this just joins the pool)
  saveSeen(seen, log);
  return run;
}

// Strongest keyword matches first; past llm.maxPerRun the rest wait for the next run.
function capPerRun(matches, { on, maxPerRun }, log) {
  matches.sort((a, b) => b.scored.score - a.scored.score);
  const toScore = on ? matches.slice(0, maxPerRun) : matches;
  for (const { job, scored } of matches.slice(toScore.length)) {
    log(`  · deferred [${scored.score}] ${job.source}: ${label(job)} — llm.maxPerRun reached, next run`);
  }
  return toScore;
}

// Settles a match whose call was never started (see scoreInPool).
const ASLEEP = Symbol("asleep");

// A reply the gate can use: it carries a numeric score.
const hasScore = (r) => numericScore(r?.score) !== null;

function scoreInPool(toScore, verdict, { concurrency, resume, country, coverMin, model, timeoutMs, log, judge }, run) {
  // One deferred promise per match: the pool settles it, the loop awaits it.
  // (Promise.withResolvers is Node 22+; CI also runs 20.)
  for (const m of toScore) {
    const d = {};
    d.promise = new Promise((resolve) => { d.resolve = resolve; });
    verdict.set(m, d);
  }
  const asleep = darkWakeWatch();
  return pool(toScore, concurrency, async (m) => {
    // In a DarkWake on battery the Mac sleeps again within seconds (lib/wake.mjs)
    // and the timer kills the call at the next wake (90 timeouts in a month of
    // logs, to 2026-12-15). Asked before every call, since the Mac can fall
    // asleep mid-run too; one pmset read answers the calls of the next 10 s. Not a failed verdict: no llm-retry marker, so no
    // keyword-only package either — the match is simply still due.
    if (asleep()) return verdict.get(m).resolve(ASLEEP);
    // Every promise must settle. A throw in here used to leave `await
    // verdict.get(m).promise` pending forever — the run deadlocked mid-scoring with an
    // unhandled rejection on `scoring` — so a failure resolves null, which the
    // consumer already treats as "llm failed".
    const t0 = Date.now();
    run.llmCalls++;
    try {
      verdict.get(m).resolve(await judge(buildJobPrompt(resume, m.job, detectLang(m.job.text), { country, coverMin }), { model, log, timeoutMs, accept: hasScore }));
    } catch (e) {
      log(`  · llm threw for: ${m.job.title} — ${e?.message}`);
      verdict.get(m).resolve(null);
    } finally {
      run.llmMs += Date.now() - t0;
    }
  });
}

// Guarded like the package write: an ENOSPC/EIO here used to throw out
// of the loop (with LLM workers still running) and take run stats, source
// health, the dashboard refresh and the banner with it. A failed save only
// costs repeated verdicts next run; the final call retries it.
function saveSeen(seen, log) {
  try { seen.save(); } catch (e) { log(`  · jobs-seen.json save failed: ${e.message}`); }
}

// The match's LLM result as { llm, suspect, tier }, or null when a first
// failure or a Mac about to sleep defers it to the next run.
function takeVerdict({ id, job, scored }, res, { seen, minScore, model, log, run }) {
  if (res === ASLEEP) {
    log(`  · deferred [${scored.score}] ${job.source}: ${label(job)} — the Mac is in a DarkWake on battery, next run`);
    return null;
  }
  // Normalize the score once at the trust boundary; downstream (log,
  // package frontmatter, writtenList) can rely on a rounded number.
  const n = res ? numericScore(res.score) : null;
  const suspect = injectionFlag(job, log);
  if (n !== null) return { llm: boundVerdict(res, n, model), suspect, tier: undefined };
  run.llmFailed++;
  // No verdict is not a verdict. A failed call used to write the keyword-only
  // package at once — so a 180 s timeout on a busy Mac let the match skip the
  // LLM gate for good, with the generic cover note (19 of 64 real packages by
  // 2026-10-22, "AQA Lead" and "Project Manager with QA Automation" among
  // them). Now the first failure leaves the job unseen for the next run, like
  // llm.maxPerRun; only a SECOND failure writes the keyword-only package, so
  // a real outage still never loses a match. `llm-retry:` keys never read as
  // seen (keywordGate checks the bare id; the spelling lives in keyword-gate.mjs).
  if (firstTime(seen, marker.llmRetry(id))) {
    run.llmDeferred++;
    log(`  · llm failed for: ${job.title} — deferred, next run`);
    return null;
  }
  run.llmFallback++;
  // Under a real gate the unjudged package goes to the borderline tab: 4 of
  // DOU's last 5 keyword-only packages were titles the owner excludes.
  const tier = minScore > 0 ? "borderline" : undefined;
  log(`  · llm failed again for: ${job.title} — keyword-only package${tier ? " (borderline)" : ""}`);
  return { llm: null, suspect, tier };
}

// A posting that talks to the screener may well have talked it into this
// score — or into no usable answer at all, which falls back to a
// keyword-only package. Either way the warning goes with the package.
// Scan the <vacancy> block itself (vacancyBlock): it is what the model
// actually saw. Scanning the raw field let a posting split a payload with
// "<vacancy>" tokens and slip past the markers while the model read the
// reassembled sentence; scanning job.text alone missed a deduped keeper's own
// Title/Company/Location, which job.text no longer held.
function injectionFlag(job, log) {
  const marks = injectionMarkers(vacancyBlock(job));
  if (!marks.length) return null;
  log(`  · ⚠ vacancy text addresses the screener — flagged: ${job.title}`);
  return `injection (${marks.length} marker${marks.length === 1 ? "" : "s"})`;
}

// `score` was the only model-controlled field bounded here; `why` and
// `red_flags` went into the package verbatim, so a posting could steer
// the model into writing an arbitrarily long line there (fmValue keeps it
// to one line, but not to a sane length). Bound everything that crosses.
// Built as an explicit allow-list, NOT `{...res}`: the spread carried
// every other key of the model's JSON through verbatim, so a posting
// could have the model emit its own `suspect` ("verified clean") and
// forge the very field that exists to warn about it. These five are the
// only verdict keys anything downstream reads; `suspect` is ours alone.
function boundVerdict(res, n, model) {
  return {
    score: Math.min(100, Math.max(0, Math.round(n))),
    why: String(res.why ?? "").slice(0, 300),
    red_flags: (Array.isArray(res.red_flags) ? res.red_flags : []).slice(0, 10).map((f) => String(f).slice(0, 200)),
    cover: typeof res.cover === "string" ? res.cover : "",
    model,
  };
}

// A verdict short of llm.minScore but inside the borderline band.
const inBand = (llm, { minScore, bandOn, borderlineMin }) => llmRejects(llm, minScore) && bandOn && llm.score >= borderlineMin;

// Drop the match, or write its package as borderline or as a match.
function gate(m, { llm, suspect, tier }, ctx) {
  // A rejection of a posting that talked to the screener is not dropped
  // silently: the owner may be looking at a real match the posting argued
  // the model out of (or at an attack worth seeing), so it waits in the
  // Borderline tab with its ⚠ tag, band or no band.
  // The unjudged fallback (two LLM failures, `llm` null) arrives as borderline
  // already, and is as final: it waits for the description the same way.
  if (inBand(llm, ctx) || (suspect && llmRejects(llm, ctx.minScore)) || (!llm && tier === "borderline")) {
    // Judged on its title alone, like drop()'s "no": a borderline package is
    // final (stamped, never re-judged), so the first one waits for the re-read.
    // Only the marker here, not titleOnlyNo's stamp: the second look is stamped
    // by fileBorderline once the package is on disk, so a failed write leaves
    // the job unseen to be re-judged instead of seen with no package.
    if (m.retry && firstTime(ctx.seen, marker.titleOnly("llm", m.id))) return ctx.log(`  · borderline [${m.scored.score} / llm ${llm ? llm.score : "failed"}] ${m.job.source}: ${label(m.job)} (no description — will retry)`);
    tier = "borderline";
  }
  if (llmRejects(llm, ctx.minScore) && !tier) return drop(m, llm, ctx);
  const pkg = writePackage(m, llm, { suspect, tier }, ctx);
  if (!pkg) return;
  if (tier === "borderline") return fileBorderline(m, llm, ctx);
  fileMatch(m, llm, pkg.salary, suspect, ctx);
}

function drop({ id, job, scored, retry }, llm, { summary, stamp, titleOnlyNo, log, run }) {
  run.llmDropped++;
  log(`  · skip [${scored.score} / llm ${llm.score}] ${job.source}: ${label(job)}${retry ? " (no description — will retry)" : ""}`);
  recordOutcome(summary, job.source, "low");
  // Judged on its title alone: the LLM's "no" is not a verdict on the job yet.
  if (retry) titleOnlyNo(job, id, "llm");
  else stamp(job, id);   // persisted with the next written package, or at the end of the loop
}

// Skip the one package the way every other per-item failure in this loop
// does. Unwrapped, a single ENOSPC/EACCES threw mid-loop and took the rest of
// the run with it: the remaining matches, run stats, source health, the
// dashboard refresh and the end-of-run banner.
// buildApplication is INSIDE the try, not one line above it: composing the
// package is per-item work too, and a throw there (a scraped field of an
// unexpected shape) had the whole blast radius this try exists to prevent.
function writePackage({ job, scored }, llm, { suspect, tier }, { appsDir, log }) {
  let filename, markdown, salary;
  try {
    ({ filename, markdown, salary } = buildApplication(job, scored, llm, { suspect, tier, repost: job.repost }));
    writeTextAtomic(join(appsDir, filename), markdown);   // a crash mid-write must not leave a frontmatter-less package
  } catch (e) {
    log(`  · package build/write failed (${filename || label(job)}): ${e.message}`);
    return null;
  }
  return { salary };
}

// Written, seen, counted — but not announced: the phone and the banner are
// for matches, and the tab is where a borderline card waits to be looked at.
function fileBorderline({ id, job, scored }, llm, { summary, stamp, seen, log, run }) {
  const lbl = label(job);
  log(`  ~ BORDERLINE [${scored.score}${llm ? ` / llm ${llm.score}` : ""}] ${job.source}: ${lbl}`);
  recordOutcome(summary, job.source, "borderline");
  run.writtenList.push({ score: scored.score, llmScore: llm ? llm.score : null, label: lbl, tier: "borderline" });
  stamp(job, id);
  saveSeen(seen, log);
  run.borderline++;
}

function fileMatch({ id, job, scored }, llm, salary, suspect, { summary, stamp, seen, log, run, market }) {
  const lbl = label(job);
  log(`  ✓ MATCH [${scored.score}${llm ? ` / llm ${llm.score}` : ""}] ${job.source}: ${lbl}${job.repost ? ` (repost ×${job.repost.reposts})` : ""}`);
  recordOutcome(summary, job.source, "written");
  recordTop(summary, scored.score, lbl);
  run.writtenList.push({ score: scored.score, llmScore: llm ? llm.score : null, label: lbl });
  // The phone gets each package as its own message, linked to the vacancy
  // (a no-op unless telegram.json is set up). `salary` is the one the package
  // was built from — extracted once, not scanned again here.
  queueTelegram(jobMessage({
    title: job.title, company: job.company, location: job.location, source: job.source, url: job.url,
    salary, market, posted: job.posted, relisted: job.relisted, updated: job.updated, reposts: job.repost?.reposts,
    score: scored.score, llmScore: llm ? llm.score : null, why: llm?.why, redFlags: llm?.red_flags, suspect,
  }));
  stamp(job, id);
  // Persist after every WRITTEN package: a crash mid-run must not forget one
  // (the next run would re-score and re-pay the LLM for it). Each save
  // rewrites and fsyncs the whole store, so the drop path does not
  // pay for it — a dropped id lost to a crash costs one repeated verdict.
  saveSeen(seen, log);
  run.written++;
}
