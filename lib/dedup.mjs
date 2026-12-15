// Cross-source job de-duplication. No network; its one import is the pure-data
// source registry. Not pure:
// dedupeJobs mutates the matched records in place (altLinks, text) rather than
// cloning, so the caller's own job objects come back enriched — deliberate, and
// pinned by the idempotence test.
// The same vacancy posted on DOU/Djinni/LinkedIn arrives with a
// different URL per board; we collapse those into one record using an
// identity key built from the normalized company + title, or — for a repost
// under a title of its own — the link it shares with the board.

import { SOURCE_REGISTRY } from "./sources/registry.mjs";
import { DATE_KINDS } from "./job-dates.mjs";

// Company legal-form suffixes to drop so "SoftServe LLC" == "SoftServe".
// Latin and Cyrillic forms; Cyrillic ones (ТОВ/ООО) usually lead the name.
const COMPANY_SUFFIXES = [
  "llc", "inc", "ltd", "limited", "gmbh", "corp", "corporation",
  "co", "company", "group", "llp", "plc", "ag", "sa", "srl", "bv",
  "ооо", "тов", "пп", "фоп",
];

// Case/punctuation/whitespace only. A parenthetical qualifier like
// "(Playwright)" survives as the token "playwright", so distinct roles at the
// same company do not merge. Also the first step of normalizeCompany.
export function normalizeTitle(s) {
  // NFC first: the class below strips combining marks, so a decomposed "й"
  // would otherwise split into "и" + space. Keep + and #: C++ / C# / C differ.
  return (s || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#\s]+/gu, " ") // strip punctuation/symbols («»“”’®™ …)
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCompany(s) {
  // "—" is the empty-company placeholder written to package frontmatter;
  // treat it as empty so package-index keys match live jobs.
  const t = normalizeTitle(s === "—" ? "" : s);
  // Drop legal-form tokens wherever they appear (lead or trail).
  const tokens = t.split(" ").filter((tok) => tok && !COMPANY_SUFFIXES.includes(tok));
  // A name made only of legal-form tokens ("Group", "Group LLC") is still a
  // name: keep its FIRST token so "Group" and "Group LLC" normalize alike.
  // (Order-sensitive by design: "LLC Group" → "llc"; rare enough to accept.)
  return tokens.length ? tokens.join(" ") : t.split(" ")[0];
}

function urlKey(url) {
  try { const u = new URL(url); return u.host + u.pathname; } catch { return String(url || ""); }
}

// Query parameters that only say where a click came from, never which posting.
const TRACKING_PARAM = /^(utm|ref|refid|ref_src|trk|trkinfo|trackingid|gclid|fbclid|msclkid|igshid|mc_cid|mc_eid|_hsenc|_hsmi)(_|$)/i;

// The same posting under any board's title: a Telegram channel reposts a
// Djinni vacancy as "QA Automation Engineer" where Djinni says "Strong
// Junior/Middle QA Automation Engineer", but links Djinni's own page. Host
// without "www.", path without the trailing slash (the channel writes both);
// a board's own id rule (registry `linkId`) where the path says more than the id.
// The query stays minus tracking parameters, sorted: a careers site that
// names the posting there (?gh_jid=111 vs ?gh_jid=222) is two postings, and
// dropping it merged them. A link without a query keeps its old key.
// "" for a value that is not a URL, which matches nothing.
const LINK_IDS = Object.fromEntries(Object.values(SOURCE_REGISTRY).filter((s) => s.linkId).map((s) => [s.linkId.host, s.linkId.path]));
export function linkKey(url) {
  let u;
  try { u = new URL(url); } catch { return ""; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  const id = Object.hasOwn(LINK_IDS, host) ? LINK_IDS[host](path) : "";   // a board whose path is more than the vacancy's identity
  if (id) return host + id;
  const query = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).map(([k, v]) => `${k}=${v}`).sort().join("&");
  return host + path + (query ? `?${query}` : "");
}

// Company component of identityKey: a blank company would make every
// "QA Engineer" from unrelated employers one identity (seen-set, dashboard
// collapse), so scope it to the posting's own host+path. canonicalKey does the
// same with the company's first token.
function companyKey(job) {
  return normalizeCompany(job.company) || urlKey(job.url);
}

export function identityKey(job) {
  return `${companyKey(job)}::${normalizeTitle(job.title)}`;
}

// Title-token aliases: boards reword the same role ("AQA Engineer" vs
// "Automation QA Engineer"); each alias expands to its canonical tokens.
const TITLE_ALIASES = { aqa: ["automation", "qa"] };
// Multi-word spellings folded before tokenizing: madappgang reposted one
// vacancy weekly as "Quality Assurance Automation Engineer" and "QA Automation
// Engineer" — four packages for one job.
const TITLE_PHRASES = [
  [/\bquality assurance\b/g, "qa"],
  [/\bsoftware development engineer in test\b/g, "sdet"],
];

// Looser identity for cross-source matching: req-number tokens dropped
// (Ciklum's "(3282)"), aliases expanded, token order ignored. Seniority tokens
// survive, so Lead vs Senior never merges. identityKey stays the strict form
// used by the seen set and the dashboard collapse.
// Company: first token only — boards spell the same employer differently
// ("EPAM" / "EPAM Systems", "NIX" / "NIX Solutions", "DIGIS" / "DIGIS, a Fiverr
// company"): 92 same-title pairs in the seen store differed only that way, each
// a duplicate package. ponytail: two employers sharing a first word AND a
// title across boards would merge into one card with an alt-link; accepted.
export function canonicalKey(job) {
  const tokens = TITLE_PHRASES.reduce((t, [re, to]) => t.replace(re, to), normalizeTitle(job.title))
    .split(" ")
    .filter((t) => t && !/^#?\d{3,}$/.test(t)) // req IDs are 3+ digits, "(3282)" or "(#3282)"; "Engineer 2" keeps its level
    .flatMap((t) => TITLE_ALIASES[t] || [t]);
  const company = normalizeCompany(job.company);
  return `${company ? company.split(" ")[0] : urlKey(job.url)}::${[...new Set(tokens)].sort().join(" ")}`;
}

/**
 * Collapse duplicate jobs by canonical key, or by link (linkKey) across boards.
 * Same-source records with the same key stay separate — the board itself
 * distinguishes them (distinct req numbers = distinct positions). Records from
 * other sources fold into the kept ones as `altLinks: [{ source, url }]`,
 * round-robin. The group's longest `text` is kept on the richest keeper so
 * scoring never degrades.
 * @returns { deduped: Job[], mergedCount: number }
 */
export function dedupeJobs(jobs) {
  const deduped = [];
  let mergedCount = 0;
  for (const { jobs: group } of groupJobs(jobs)) {
    const { keepers, merged } = mergeGroup(group);
    mergedCount += merged;
    deduped.push(...keepers);
  }

  return { deduped, mergedCount };
}

// A job whose keys reach two groups (its title matches one, its link the
// other) joins them into one.
function groupJobs(jobs) {
  const groupOf = new Map();   // key → { jobs, keys }
  const groups = [];
  for (const job of jobs) {
    const link = linkKey(job.url);
    const keys = [canonicalKey(job), ...(link ? [`link:${link}`] : [])]; // blank companies are url-scoped inside canonicalKey
    const found = [...new Set(keys.map((k) => groupOf.get(k)).filter(Boolean))];
    const g = found[0] || { jobs: [], keys: [] };
    if (!found.length) groups.push(g);
    for (const other of found.slice(1)) {
      g.jobs.push(...other.jobs);
      g.keys.push(...other.keys);
      groups.splice(groups.indexOf(other), 1);
    }
    g.jobs.push(job);
    g.keys.push(...keys);
    for (const k of g.keys) groupOf.set(k, g);
  }
  return groups;
}

// First of the records with the longest `text`.
const withLongestText = (list) => list.reduce((a, b) => ((b.text || "").length > (a.text || "").length ? b : a));

function mergeGroup(group) {
  const longest = withLongestText(group);
  const keepers = pickKeepers(group, longest);
  const others = group.filter((j) => !keepers.includes(j));
  const folded = new Map(keepers.map((k) => [k, []]));
  others.forEach((j, i) => { const k = keepers[i % keepers.length]; foldInto(k, j); folded.get(k).push(j); });
  // Richest description wins for scoring.
  const richest = withLongestText(keepers);
  if ((longest.text || "").length > (richest.text || "").length) richest.text = longest.text;
  // Only from the copies folded into THIS keeper: same-source distinct reqs
  // that merged nothing are separate vacancies and keep their own dates.
  for (const [k, copies] of folded) {
    const first = copies.length && earliestStamp([k, ...copies]);
    if (!first) continue;
    for (const kind of DATE_KINDS) delete k[kind];
    k[first.kind] = first.at;
  }
  return { keepers, merged: others.length };
}

// The earliest stamp any copy carries is when the vacancy really appeared, kept
// under its own name. A re-listing or last update dated before every posting
// date proves the vacancy older than those postings, so it wins: a later
// `posted` from another board must not hide it.
function earliestStamp(group) {
  let best = null;
  for (const j of group) {
    for (const kind of DATE_KINDS) if (j[kind] && (!best || j[kind] < best.at)) best = { kind, at: j[kind] };
  }
  return best;
}

// Keepers = every record of the source with the most entries in the group
// (tie broken toward the source holding the longest text).
function pickKeepers(group, longest) {
  const bySource = new Map();
  for (const j of group) {
    const list = bySource.get(j.source) || [];
    list.push(j);
    bySource.set(j.source, list);
  }
  const maxCount = Math.max(...[...bySource.values()].map((l) => l.length));
  const tied = [...bySource.entries()].filter(([, l]) => l.length === maxCount);
  return (tied.find(([s]) => s === longest.source) || tied[0])[1];
}

function foldInto(k, j) {
  (k.altLinks = k.altLinks || []).push({ source: j.source, url: j.url });
  // The folded copy's own identity key ("EPAM" vs "EPAM Systems") must be
  // stamped seen with its keeper: otherwise the next run that gathers it
  // alone (an hourly DOU-only run) scores it — and pays the LLM — again.
  const id = identityKey(j);
  if (id !== identityKey(k)) (k.mergedIds = k.mergedIds || []).push(id);
  // A copy joined by link can carry a title the keeper's lacks ("Junior"):
  // the excludeTitle gate reads both. Its canonical key differs too, and
  // may match a package the keeper's cannot (Djinni's title packaged from
  // LinkedIn): the package gate looks it up with the copy's own source.
  if (normalizeTitle(j.title) !== normalizeTitle(k.title)) (k.mergedTitles = k.mergedTitles || []).push(j.title);
  const key = canonicalKey(j);
  if (key !== canonicalKey(k)) (k.mergedKeys = k.mergedKeys || []).push({ key, source: j.source, url: j.url });
}
