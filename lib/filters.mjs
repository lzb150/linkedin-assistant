// Global job filters applied in jobs.mjs after gathering, before dedup/scoring.
import { sourceInfo, SOURCE_REGISTRY } from "./sources/registry.mjs";

// Boards also list vacancies physically located abroad ("Краків, Польща",
// "за кордоном", "Tbilisi"). config.excludeLocation (top-level) lists
// case-insensitive substrings; a job whose location contains any of them is
// dropped across ALL sources — except DOU listings that are remote or name a
// Ukrainian office: DOU lists every OFFICE plus "віддалено" ("Київ, Варшава
// (Польща), віддалено"), spells a foreign office "Місто (Країна)" and a
// Ukrainian one bare. 8 on-profile remote vacancies per run were dropped for a
// foreign office, and "Київ, Львів, за кордоном" (204 drops) for "за кордоном".
//
// Djinni is different and gets its own rule: its metadata line is
// "<format> · <countries> · N років досвіду · …", and <countries> is where
// candidates must LIVE — "Тільки віддалено · Канада, Польща, Сербія" is remote
// but closed to Ukraine (844082 @ PAR Retail got a package on 2026-09-11).
// Observed values: "Україна", "Україна (Київ)", "Країни Європи та Україна",
// "Весь світ" (eligible); "Польща", "Країни ЄС", foreign lists (not). No
// country segment at all (e.g. "Part-time · 3 роки досвіду") → nothing to
// judge, keep.
// Himalayas records carry the same shape ("Remote · Ukraine", "Remote ·
// Worldwide", see lib/sources/himalayas.mjs) and share the rule: its countries
// are where candidates must live too, and a plain substring exclude would drop
// "Remote · Poland, Ukraine" for naming Poland.
// Telegram channel records too ("Remote · Europe or Ukraine", see
// lib/sources/tgchannels.mjs): the post's Location field is where candidates
// may live. A region alone ("Europe", "EMEA") names no country and is
// dropped, like Djinni's "Країни Європи".
// `candidateCountry` (jobs.config.json) lists every spelling of the candidate's
// country; the whole-world markers are board wording and stay generic.
const REMOTE = /віддалено|дистанційно|remote/i;
export const WORLDWIDE = /весь світ|worldwide|будь-яка країна|any country/i;
// The English words stand alone: "Ukraine (offices in Kyiv)" or "Ukraine,
// remotely" is a countries segment, not a format one. (\b is ASCII-only, so the
// Cyrillic words stay substrings.)
const FORMAT = /віддалено|офіс|гібрид|part-time|full-time|\bremote\b|\boffice\b|\bhybrid\b/i;
// "рок" needs a boundary: unanchored it matches Ма[рок]ко, and that turned a
// country segment into "nothing to judge" — the eligibility filter then passed
// a vacancy closed to the candidate. \b is ASCII-only in JS, so match the space.
const NOT_A_COUNTRY = /досвіду|(?:^|\s)рок|англійська|english|experience/i;
export const DEFAULT_CANDIDATE_COUNTRY = ["Ukraine", "Україна"];

// jobs.config.json is hand-edited, so its lists arrive unvalidated. A bare
// string where an array belongs used to throw inside .map()/.some() and take
// the whole run down (no packages, no dedup, no digest) instead of degrading
// the way every other reader here does (seen-store quarantine, job-state
// normalize, source-health normalizeHistory). An EMPTY array was worse: [] is
// truthy, so `config.candidateCountry || undefined` handed it straight through
// and the country gate rejected every Djinni vacancy but "Весь світ", while the
// LLM prompt read `?.[0]` -> undefined and still said Ukraine — two gates
// disagreeing on eligibility inside one run. Both lists normalize here so every
// caller, and both gates, see the same value.
export function candidateCountryList(v) {
  const list = toStringList(v);
  return list.length ? list : DEFAULT_CANDIDATE_COUNTRY;
}
export function excludeList(v) {
  return toStringList(v).map((s) => s.toLowerCase());
}
function toStringList(v) {
  return (Array.isArray(v) ? v : []).map((s) => String(s).trim()).filter(Boolean);
}
// The numeric knobs arrive just as untyped. A comparison against a non-number
// is always false — `score < "abc"`, `0 < "abc"` — so a typo'd minScore did
// not fail, it switched the gate OFF and every keyword-passer got a package;
// `.slice(0, "abc")` gave every Djinni search a clean "ok (0 over 0 pages)".
// A number or numeric string is clamped to [lo, hi]; anything else → fallback.
export function numberIn(v, fallback, [lo, hi] = [-Infinity, Infinity]) {
  if (typeof v !== "number" && (typeof v !== "string" || !v.trim())) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}
// numberIn for a named jobs.config.json knob: the same fallback, plus one line
// in the log the owner already reads when the value was ignored. The silent
// fallback is what kept a typo'd gate invisible in the first place.
// A value that IS a number but sits outside the knob's range is clamped, which
// is right — but doing it silently meant the file said one thing and the run did
// another (llm.minScore 500 → 100, concurrency 0 → 1) with nothing in the log.
// Both cases are now reported; a value that needs no correction stays quiet.
export function knob(name, v, fallback, range = [-Infinity, Infinity], log = console.log) {
  const out = numberIn(v, fallback, range);
  if (v == null) return out;
  if (Number.isNaN(numberIn(v, NaN, range))) {
    log(`⚠ jobs.config.json: ${name} is ${JSON.stringify(v)}, not a number — using ${fallback}`);
  } else if (out !== Number(v)) {
    log(`⚠ jobs.config.json: ${name} is ${JSON.stringify(v)}, outside [${range[0]}, ${range[1]}] — using ${out}`);
  }
  return out;
}

// A source's numeric knob: key name and default live in its registry row.
export const sourceKnob = (source, key, config, log, range = [1, Infinity]) =>
  knob(`${source}.${key}`, config?.[key], SOURCE_REGISTRY[source].knobs[key], range, log);
// Its on/off key (normalizeJobsConfig has made a present one a boolean), same row.
export const sourceFlag = (source, key, config) => config?.[key] ?? SOURCE_REGISTRY[source].flags[key];

// The on/off switches arrive just as untyped, and they were only ever read for
// truthiness: `"enabled": "false"` (a string) turned the source ON, the same
// silent inversion knob() exists to prevent for numbers. A boolean passes; the
// strings "true"/"false" are read as meant and reported; anything else falls
// back to the default and is reported.
export function flag(name, v, fallback, log = console.log) {
  if (v == null || typeof v === "boolean") return v ?? fallback;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  const out = s === "true" ? true : s === "false" ? false : fallback;
  log(`⚠ jobs.config.json: ${name} is ${JSON.stringify(v)}, not true/false — using ${out}`);
  return out;
}

// The sources' own lists — dou.feeds, djinni.searches, himalayas.searches,
// tgchannels.channels, linkedin.searches — were iterated as they came. A bare string walked its characters, and a
// LinkedIn item without keywords ("searches": ["SDET"], the Djinni/DOU shape)
// built a filterless ?sortBy=DD search: LinkedIn's whole newest-jobs feed was
// scraped and clicked as if it matched, logged as "undefined / undefined". A
// non-list becomes [], an item `valid` rejects is dropped, each reported.
export function sourceList(name, v, valid, want, log = console.log) {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    log(`⚠ jobs.config.json: ${name} is ${JSON.stringify(v)}, not a list — ignored`);
    return [];
  }
  return v.filter((item) => valid(item) || (log(`⚠ jobs.config.json: ${name} item ${JSON.stringify(item)} is not ${want} — skipped`), false));
}
export const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);
export const isSearchPhrase = (v) => typeof v === "string" && v.trim() !== "" && !isHttpUrl(v.trim());
// A public channel's username (5–32 letters, digits, underscores; a letter
// first), with or without the leading @.
export const isChannelName = (v) => typeof v === "string" && /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v.trim());
export const isLinkedInSearch = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.keywords === "string" && v.keywords.trim() !== "";

// The countries segment of a "<format> · <countries> · …" location, or "" when
// there is none to judge.
function countriesSegment(location) {
  const parts = String(location || "").split(" · ").map((s) => s.trim()).filter(Boolean);
  let i = 0;
  while (i < parts.length && FORMAT.test(parts[i])) i++;
  return parts[i] && !NOT_A_COUNTRY.test(parts[i]) ? parts[i] : "";
}
// The countries segment names the candidate's country itself — not just the
// whole world. The dashboard marks those cards: an employer that picked the
// country is a better bet than one open to everyone.
// The exported pair takes the raw config value; the *In forms take a list
// candidateCountryList() already normalized, so filterByLocation does that once
// per run instead of once per job.
export function namesCountry(location, candidateCountry) {
  return namesCountryIn(location, candidateCountryList(candidateCountry));
}
function namesCountryIn(location, list) {
  const c = countriesSegment(location).toLowerCase();
  return Boolean(c) && list.some((name) => c.includes(name.toLowerCase()));
}
export function djinniEligible(location, candidateCountry) {
  return djinniEligibleIn(location, candidateCountryList(candidateCountry));
}
function djinniEligibleIn(location, list) {
  const countries = countriesSegment(location);
  if (!countries) return true;
  return WORLDWIDE.test(countries) || namesCountryIn(location, list);
}
// `countryOnly`: sources set to `worldwide: false` in jobs.config.json. Their
// countries segment must name the candidate's country itself; a job open to the
// whole world is dropped too. A worldwide role draws applicants from
// everywhere, one that names the country was picked for it.
export const filterByLocation = (jobs, ...rule) => jobs.filter(makeLocationFilter(...rule));
// The rule as a keep(job) predicate, its lists normalized once: jobs.mjs asks
// it per listing item (before a description is fetched) and again in bulk.
export function makeLocationFilter(excludeLocation, candidateCountry, { countryOnly = new Set() } = {}) {
  const patterns = excludeList(excludeLocation);
  const countries = candidateCountryList(candidateCountry);
  return (j) => {
    // The country check does not depend on the exclude list.
    if (sourceInfo(j.source)?.countrySegment) return countryOnly.has(j.source) ? namesCountryIn(j.location, countries) : djinniEligibleIn(j.location, countries);
    if (!patterns.length) return true;
    const loc = (j.location || "").toLowerCase();
    if (!patterns.some((p) => loc.includes(p))) return true;
    return j.source === "dou" && loc.split(",").some((part) => douKeeps(part, patterns));
  };
}
// One comma part of a DOU location that keeps the job: remote, or a bare
// (Ukrainian) office no exclude term names.
const douKeeps = (part, patterns) => REMOTE.test(part) || (!part.includes("(") && !patterns.some((p) => part.includes(p)));
