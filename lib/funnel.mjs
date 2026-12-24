// The application funnel, server side: pure functions over job-state entries.
// The stage rules themselves (stageOf, the stamps) live in
// dashboard-client-core.cjs, shared with the page.
import { createRequire } from "node:module";
import { DAY_MS } from "./local-day.mjs";

const { stageOf } = createRequire(import.meta.url)("./dashboard-client-core.cjs");

// Unread Djinni threads → the edits that mark their applications Replied.
// Only an applied entry that carries the thread id (stored when the Apply
// button sent it, lib/apply.mjs) and has no repliedAt yet: the thread stays
// unread across hourly runs, and the stamp must not move with each of them.
// A reply after "Rejected" was pressed is still a reply; the card stays Rejected.
export function repliedEdits(stateMap, unreadIds, nowIso) {
  const unread = new Set(unreadIds);
  const edits = [];
  for (const [url, e] of Object.entries(stateMap || {})) {
    // repliedUndone: the owner took Replied back (mergeEntryLocal); theirs to set again.
    if (url === "_meta" || e?.status !== "applied" || e.repliedAt || e.repliedUndone) continue;
    if (typeof e.thread === "string" && unread.has(e.thread)) edits.push({ url, patch: { stamps: { repliedAt: nowIso } } });
  }
  return edits;
}

// The weekly report's funnel lines; none while nothing is applied.
//   Funnel: 6 applied → 3 replied (50%) → 2 interview → 1 offer · 1 rejected · 1 no answer · 2 waiting
//     by source: djinni 4→3 · dou 1→0
//     by LLM score: 85+ 2→2 · 70–84 3→1
//     median days to reply: 2
// Over every applied entry in the store, not the report's week: a week's worth
// is too few to read. "replied" and the steps after it count the entries that
// carry that stamp (an interview is also a reply); "no answer" and "waiting"
// are what stageOf derives for an entry with no stamp. Source and score come
// from the entry's package; an application whose package is gone is still one
// (source "?"), and one without a numeric score is in no band.
// "<70" is a borderline card the owner applied to anyway: whether those get
// answers is exactly what tells if the gate at 70 is too strict.
// A trial application (`trial: true`: sent to try the Apply button) is in no
// count — it was not a choice, so its answer says nothing about the gate — and
// the first line names how many were left out.
const BANDS = [["85+", (n) => n >= 85], ["70–84", (n) => n >= 70 && n < 85], ["<70", (n) => n < 70]];
export function funnelLines({ stateMap = {}, packages = [], now = new Date() }) {
  const at = now.getTime();
  const info = packageInfo(packages);
  const sent = Object.entries(stateMap).filter(([url, e]) => url !== "_meta" && e?.status === "applied");
  const trials = sent.filter(([, e]) => e.trial === true).length;
  const left = trials ? ` · ${trials} trial not counted` : "";
  const apps = sent
    .filter(([, e]) => e.trial !== true)
    .map(([url, e]) => ({ e, stage: stageOf(e, at), ...(info.get(url) || { source: "?", score: null }) }));
  if (!apps.length) return trials ? [`Funnel: no applications yet${left}`] : [];

  const has = (key) => apps.filter((a) => a.e[key]).length;
  const inStage = (stage) => apps.filter((a) => a.stage === stage).length;
  const replied = has("repliedAt");
  const lines = [
    `Funnel: ${apps.length} applied → ${replied} replied (${Math.round((100 * replied) / apps.length)}%) → ${has("interviewAt")} interview → ${has("offerAt")} offer`
      + ` · ${has("rejectedAt")} rejected · ${inStage("noanswer")} no answer · ${inStage("applied")} waiting${left}`,
    `  by source: ${ratios(groupBy(apps, (a) => a.source))}`,
  ];
  const bands = BANDS.map(([label, fits]) => [label, apps.filter((a) => a.score !== null && fits(a.score))]).filter(([, list]) => list.length);
  if (bands.length) lines.push(`  by LLM score: ${bands.map(ratio).join(" · ")}`);
  const days = apps.map((a) => Math.floor((Date.parse(a.e.repliedAt) - Date.parse(a.e.appliedAt)) / DAY_MS)).filter((n) => Number.isFinite(n) && n >= 0);
  if (days.length) lines.push(`  median days to reply: ${middle(days)}`);
  return lines;
}

// url → { source, score }. A vacancy can have several packages (live and
// archived): the one with a verdict wins.
function packageInfo(packages) {
  const info = new Map();
  for (const p of packages) {
    if (!p?.url) continue;
    const score = /^\d+$/.test(String(p.llm_score ?? "")) ? Number(p.llm_score) : null;   // same gate as the dashboard badge
    const prev = info.get(p.url);
    if (!prev || (prev.score === null && score !== null)) info.set(p.url, { source: p.source || "?", score });
  }
  return info;
}

const ratio = ([label, list]) => `${label} ${list.length}→${list.filter((a) => a.e.repliedAt).length}`;
// Most applications first, then by name; the unknown source last.
function ratios(groups) {
  return [...groups].sort(([a, la], [b, lb]) => lb.length - la.length || (a === "?") - (b === "?") || a.localeCompare(b)).map(ratio).join(" · ");
}
function groupBy(list, keyOf) {
  const groups = new Map();
  for (const item of list) { const k = keyOf(item); groups.set(k, [...(groups.get(k) || []), item]); }
  return groups;
}
function middle(numbers) {
  const s = [...numbers].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
