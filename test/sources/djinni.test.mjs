import { test } from "node:test";
import assert from "node:assert/strict";
import { assertLinear } from "../helpers/linear.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { splitCards, parseCard, fetchDjinni, publishedOf } from "../../lib/sources/djinni.mjs";
import { extractDivByClass } from "../../lib/sources/html.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const listing = readFileSync(join(__dir, "../fixtures/sources/djinni-listing.html"), "utf8");
const detail = readFileSync(join(__dir, "../fixtures/sources/djinni-detail.html"), "utf8");

test("splitCards splits the listing into one block per job-item", () => {
  assert.equal(splitCards(listing).length, 3);
});

test("parseCard extracts title, company, absolute query-stripped url, location, snippet, text", () => {
  const job = parseCard(splitCards(listing)[0]);
  assert.equal(job.source, "djinni");
  assert.equal(job.title, "Senior Python Automation QA Engineer");
  assert.equal(job.company, "GlobalLogic");
  assert.equal(job.url, "https://djinni.co/jobs/810011-senior-python-automation-qa-engineer/");
  assert.ok(!job.url.includes("?"), "url query should be stripped");
  assert.ok(job.location.includes("Full Remote"));
  assert.ok(job.snippet.length > 0);
  assert.ok(job.text.includes(job.title));
});

test("parseCard returns null when the card has no job href", () => {
  assert.equal(parseCard(`<div>no link here</div>`), null);
});

test("parseCard returns null when the card has an href but no title", () => {
  assert.equal(parseCard(`<a href="/jobs/123-x/"></a>`), null);
});

test("extractDivByClass captures the full nested description block, not truncated to EOF", () => {
  const desc = extractDivByClass(detail, "job-post__description");
  assert.ok(desc.length > 0);
  assert.ok(desc.length < detail.length, "depth counter found the real closing </div>");
});

test("extractDivByClass returns empty string when the class is absent", () => {
  assert.equal(extractDivByClass(`<div class="other-thing">x</div>`, "job-post__description"), "");
});

test("parseCard stays fast on a 1.5 MB card of unclosed openers (bounded captures)", () => {
  const opener = '<a href="/jobs/1/">x</a><h2 class="job-item__position"><span class="small text-gray-800"><span class="js-truncated-text">';
  assertLinear("parseCard openers", (n) => parseCard(opener.repeat(n)), 2_500);
});

// Djinni is not newest-first: a fresh vacancy can live on page 2 (847039 @
// DevPulse, 2026-09-07, never on page 1). Each search reads up to `pages`
// pages and stops at the first empty one; detail pages are fetched only for
// jobs the caller does not already know.
test("fetchDjinni reads several pages per search, stops at an empty page, and fetches details only for unknown jobs", async (t) => {
  const cards = splitCards(listing);                      // 3 fixture cards
  const page = (...blocks) => `<html>${blocks.join("")}</html>`;
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(url);
    const body = url.endsWith("page=2") ? page(cards[2]) : url.includes("page=") ? page() : url.includes("/jobs/?") ? page(cards[0], cards[1]) : detail;
    return { ok: true, status: 200, text: async () => body };
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  const known = "https://djinni.co/jobs/810011-senior-python-automation-qa-engineer/";
  const jobs = await fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?primary_keyword=QA+Automation"], pages: 3 }, (l) => lines.push(l), { skip: (j) => j.url === known });
  assert.deepEqual(urls.filter((u) => u.includes("/jobs/?")), [
    "https://djinni.co/jobs/?primary_keyword=QA+Automation",
    "https://djinni.co/jobs/?primary_keyword=QA+Automation&page=2",
    "https://djinni.co/jobs/?primary_keyword=QA+Automation&page=3",   // empty → stop (pages=3 anyway)
  ]);
  assert.equal(jobs.length, 3, "cards from both pages");
  // 2, not 3: page 3 was probed and came back empty, so only two pages yielded jobs.
  assert.match(lines.join("\n"), /Djinni search ok \(3 over 2 pages\)/);
  const detailUrls = urls.filter((u) => !u.includes("/jobs/?"));
  assert.equal(detailUrls.length, 2, "only the two unknown jobs get a detail fetch");
  // The posting date comes from the detail page ("Published 9 March"), so only the enriched jobs carry one.
  assert.deepEqual(jobs.map((j) => (j.posted || "").slice(4)), ["", "-03-08T22:00:00.000Z", "-03-08T22:00:00.000Z"]);
  assert.ok(!detailUrls.includes(known));
  assert.match(lines.join("\n"), /fetching 2 full description\(s\) \(1 already known — skipped\)/);
  const k = jobs.find((j) => j.url === known);
  assert.ok(k && k.text.length > 0, "known job is still returned (with its snippet) so the seen store re-stamps it");
});

test("splitCards and parseCard accept single-quoted attributes", () => {
  const card = `<div id='job-item-848732' class='job-item'>`
    + `<h2 class='job-item__position'>QA Automation Engineer</h2>`
    + `<a href='/jobs/848732-qa-automation-engineer/?from=x'>link</a>`
    + `<span class='small text-gray-800'>Flamingo</span>`
    + `<span class='js-truncated-text'>Role Overview</span></div>`;
  const cards = splitCards(card);
  assert.equal(cards.length, 1, "the job-item id is found with either quote style");
  const job = parseCard(cards[0]);
  assert.equal(job.url, "https://djinni.co/jobs/848732-qa-automation-engineer/");
  assert.equal(job.title, "QA Automation Engineer");
  assert.equal(job.company, "Flamingo");
});

test("the title scan is bounded by the TAG, not by a character budget or the distance to a match", () => {
  // The old single regex was `<h2[^>]{0,2048}class=…[^>]{0,2048}>([\s\S]{0,4096}?)</h2>`:
  // at EVERY "<h2" it walked up to 2048 chars looking for class=, which cost
  // ~1.3 s per MB on a card that never matches — 6.4 s of blocked event loop at
  // the 5 MB body cap. Those budgets were also silent correctness limits.
  const card = (h2) => `<a href="/jobs/1">x</a>${h2}`;

  // 1) Attributes further from "<h2" than the old 2048-char budget allowed.
  const padded = `<h2 ${"data-x='y' ".repeat(300)}class="job-item__position">Senior SDET</h2>`;
  assert.equal(parseCard(card(padded))?.title, "Senior SDET", "a long attribute list no longer hides the class");

  // 2) Inner text longer than the old 4096-char capture budget.
  const long = "S".repeat(6000);
  assert.equal(parseCard(card(`<h2 class="job-item__position">${long}</h2>`))?.title, long);

  // 3) Tags that do NOT match are skipped without being rescanned, so a flood of
  //    them cannot dominate: linear in the number of tags.
  assertLinear("djinni title scan", (n) => parseCard(card(`${"<h2 ".repeat(n)}<h2 class="job-item__position">T</h2>`)), 20_000);

  // 4) An unterminated tag ends the scan instead of looping.
  assert.equal(parseCard(card("<h2 class=")), null);
});

test("parseCard strips control characters and bidi overrides from title, company and location", () => {
  const card = `<div id="job-item-1"><a href="/jobs/1-x/">x</a>`
    + `<h2 class="job-item__position">QA‮Eng\u0007x</h2>`
    + `<span class="small text-gray-800">Acme Corp</span>`
    + `<div class="fw-medium d-flex flex-wrap">Remote\u0000 · Ukraine</div></div>`;
  const job = parseCard(card);
  assert.equal(job.title, "QA Eng x");
  assert.equal(job.company, "Acme Corp");
  assert.equal(job.location, "Remote · Ukraine");
});

test("fetchDjinni: a page whose cards split but none parse is a cut (markup drift), not the end of the results", async (t) => {
  // Every card with its title tag renamed: parseCard returns null for all of them.
  const drifted = `<html>${splitCards(listing).map((c) => c.replace(/job-item__position/g, "job-item__headline")).join("")}</html>`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => drifted });
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  await assert.rejects(fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?a=1"] }, (l) => lines.push(l)), /all 1 Djinni search\(es\) failed/, "cut on page 1 of every search is the outage");
  assert.match(lines.join("\n"), /Djinni search partial \(0 over 0 pages\).*no parsable cards/);
});

test("fetchDjinni throws when every search failed to load its first page (an outage, not a quiet run)", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => "" });
  t.after(() => { globalThis.fetch = realFetch; });
  await assert.rejects(fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?a=1", "https://djinni.co/jobs/?a=2"] }, () => {}), /all 2 Djinni search\(es\) failed/);
});

test("fetchDjinni stops when a later page redirects to the unfiltered /jobs/ listing", async (t) => {
  // Past a search's last page Djinni 302s to /jobs/ — every vacancy on the
  // board — which was read as this search's page 2: recruiters, marketers…
  const cards = splitCards(listing);
  const page = (...blocks) => `<html>${blocks.join("")}</html>`;
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(url);
    if (url.endsWith("page=2")) return { ok: false, status: 302, headers: { get: (h) => (h === "location" ? "/jobs/" : null) }, body: null };
    if (url === "https://djinni.co/jobs/") return { ok: true, status: 200, text: async () => page(cards[2]) };
    return { ok: true, status: 200, text: async () => page(cards[0], cards[1]) };
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  const jobs = await fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?all_keywords=SDET"], pages: 3, fullDescription: false }, (l) => lines.push(l));
  assert.equal(jobs.length, 2, "page 1 only");
  assert.ok(!urls.includes("https://djinni.co/jobs/"), "the all-jobs listing is never fetched");
  assert.ok(!urls.some((u) => u.endsWith("page=3")), "no page after the end");
  assert.match(lines.join("\n"), /Djinni search ok \(2 over 1 page\)/);
});

test("parseCard sets no `posted`: the listing tooltip is the last update, which a bump re-stamps", () => {
  assert.equal("posted" in parseCard(splitCards(listing)[0]), false);
});

test("publishedOf reads the posting date from the detail page, in Kyiv time, both languages", () => {
  const uk = '<div id="job-publication-info" class="mb-1"><div><span class="font-weight-500">Опубліковано 1 жовтня</span><span class="middot"> · </span>Оновлено 30 жовтня</div>';
  assert.equal(publishedOf(uk, Date.parse("2026-10-30T15:00:00Z")), "2026-09-30T21:00:00.000Z");   // 1 Oct 00:00 Kyiv, UTC+3
  assert.equal(publishedOf(detail, Date.parse("2026-06-12T12:00:00Z")), "2026-03-08T22:00:00.000Z");   // "Published 9 March", UTC+2
});

test("publishedOf takes the latest year that is not in the future, or the one the page states", () => {
  const page = (d) => `<div id="job-publication-info"><span class="font-weight-500">${d}</span>`;
  assert.equal(publishedOf(page("Опубліковано 20 грудня"), Date.parse("2026-01-05T12:00:00Z")), "2025-12-19T22:00:00.000Z");
  assert.equal(publishedOf(page("Published 9 March 2025"), Date.parse("2026-06-12T12:00:00Z")), "2025-03-08T22:00:00.000Z");
});

test("publishedOf is undefined without the publication block, an unknown month or an impossible day", () => {
  const now = Date.parse("2026-10-30T15:00:00Z");
  assert.equal(publishedOf("<p>Published 9 March</p>", now), undefined, "only the publication block counts");
  assert.equal(publishedOf('<div id="job-publication-info"><span>Опубліковано 1 брюмера</span>', now), undefined);
  assert.equal(publishedOf('<div id="job-publication-info"><span>Published 31 February</span>', now), undefined);
});

test("fetchDjinni follows a redirect on a search's first page: only a later page's redirect is the end", async (t) => {
  // A first page that redirects (a renamed keyword, a canonical url) is still
  // this search; reading it as the end would drop every job of it in silence.
  const cards = splitCards(listing);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "https://djinni.co/jobs/?keywords=SDET") return { ok: false, status: 301, headers: { get: (h) => (h === "location" ? "/jobs/?primary_keyword=SDET" : null) }, body: null };
    if (url === "https://djinni.co/jobs/?primary_keyword=SDET") return { ok: true, status: 200, text: async () => `<html>${cards[0]}${cards[1]}</html>` };
    return { ok: true, status: 200, text: async () => "<html></html>" };
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  const jobs = await fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?keywords=SDET"], pages: 1, fullDescription: false }, (l) => lines.push(l));
  assert.equal(jobs.length, 2);
  assert.match(lines.join("\n"), /Djinni search ok \(2 over 1 page\)/);
});

test("fetchDjinni reads a 200 without the search page's filter column as a cut, a real empty result as none", async (t) => {
  const realFetch = globalThis.fetch;
  let body = "<html><title>Just a moment...</title></html>";
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => body });
  t.after(() => { globalThis.fetch = realFetch; });
  await assert.rejects(fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?a=1"] }, () => {}), /all 1 Djinni search\(es\) failed/);
  body = '<html><div class="jobs-filter__set"></div></html>';
  assert.deepEqual(await fetchDjinni({ enabled: true, searches: ["https://djinni.co/jobs/?a=1"] }, () => {}), []);
});

// Djinni changed the card markup between 2026-11-12 and 2026-12-16: the company span and the
// meta line got new classes, and every package since had company "—" and location "—", which
// also let every Djinni job through the country filter (an empty location is eligible).
const listing2026 = readFileSync(join(__dir, "../fixtures/sources/djinni-listing-2026-12.html"), "utf8");

test("parseCard reads company and location from the card markup of 2026-12", () => {
  const [office, remote] = splitCards(listing2026).map(parseCard);
  assert.equal(office.title, "Junior Automation Engineer / Web Automation Specialist");
  assert.equal(office.company, "SoftSvit");
  assert.match(office.location, /^Тільки офіс · Україна \(Київ\)/);
  assert.equal(remote.company, "StellarTech");
  assert.match(remote.location, /^Тільки віддалено · Країни ЄС · 5 років досвіду/);
});

test("fetchDjinni: a page whose cards all lack company and location is a cut (markup drift), not jobs that pass the country filter", async (t) => {
  const bare = (id) => `<div id="job-item-${id}"><a href="/jobs/${id}-x/">x</a><h2 class="job-item__position">QA ${id}</h2></div>`;
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => ({ ok: true, status: 200, url: String(url), headers: { get: () => null }, text: async () => `<html><div class="jobs-filter"></div>${bare(1)}${bare(2)}</html>` });
  const lines = [];
  const two = { enabled: true, fullDescription: false, pages: 1, searches: ["https://djinni.co/jobs/?a=1", "https://djinni.co/jobs/?a=2"] };
  await assert.rejects(fetchDjinni(two, (l) => lines.push(l)), /all 2 Djinni search\(es\) failed/);
  assert.match(lines.join("\n"), /no company or location on any card \(Djinni markup changed\?\)/);
});
