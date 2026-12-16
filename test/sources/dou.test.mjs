import { test } from "node:test";
import assert from "node:assert/strict";
import { assertLinear } from "../helpers/linear.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseRss, markRelisted } from "../../lib/sources/dou.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const fixture = readFileSync(join(__dir, "../fixtures/sources/dou-feed.xml"), "utf8");

test("parseRss returns one record per <item>", () => {
  assert.equal(parseRss(fixture).length, 3);
});

test("parseRss splits role/company on the last ' в ' and strips the url query", () => {
  const [first] = parseRss(fixture);
  assert.equal(first.source, "dou");
  assert.equal(first.title, "QA Engineer Dynamics Business Central ERP");
  assert.equal(first.company, "AVU SA");
  assert.equal(first.url, "https://jobs.dou.ua/companies/avu-sa/vacancies/236651/");
  assert.ok(!first.url.includes("?"), "url query should be stripped");
});

test("parseRss builds text as the raw title followed by the stripped description", () => {
  const [first] = parseRss(fixture);
  assert.ok(
    first.text.startsWith("QA Engineer Dynamics Business Central ERP в AVU SA"),
    "text should begin with the raw (unsplit) title",
  );
  assert.ok(first.text.length > first.title.length);
});

test("parseRss splits on the LAST ' в ' so a role containing ' в ' keeps its company", () => {
  const xml = `<rss><channel><item>
    <title>QA Engineer в Playwright в Acme Corp, Kyiv</title>
    <link>https://jobs.dou.ua/x/1/?utm=1</link>
    <description><![CDATA[<p>auto</p>]]></description>
  </item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.equal(job.title, "QA Engineer в Playwright");
  assert.equal(job.company, "Acme Corp");
  assert.equal(job.location, "Kyiv");
});

test("parseRss keeps a comma inside the company: location is the LAST part", () => {
  const xml = `<rss><channel><item>
    <title>QA в Маніфай, ТОВ, Київ</title>
    <link>https://jobs.dou.ua/x/3/</link>
    <description>d</description>
  </item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.equal(job.title, "QA");
  assert.equal(job.company, "Маніфай, ТОВ");
  assert.equal(job.location, "Київ");
});

test("parseRss decodes HTML entities and unwraps CDATA in the description", () => {
  const xml = `<rss><channel><item>
    <title>QA в Acme</title>
    <link>https://jobs.dou.ua/x/2/</link>
    <description><![CDATA[Build &amp; ship quality]]></description>
  </item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.ok(job.text.includes("Build & ship quality"), "entity decoded, CDATA unwrapped");
  assert.ok(!job.text.includes("CDATA"));
});

test("parseRss leaves no HTML tags in text (description is XML-escaped HTML)", () => {
  for (const j of parseRss(fixture)) assert.doesNotMatch(j.text, /<\/?[a-z][^>]*>/i, j.text.slice(0, 80));
});

test("parseRss drops a salary part from the company when the rest has 3+ parts", () => {
  const xml = `<rss><channel><item>
    <title>QA Engineer в Acme, $3000-5000, Київ</title>
    <link>https://jobs.dou.ua/x/4/</link>
    <description>d</description>
  </item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.equal(job.company, "Acme");
  assert.equal(job.location, "Київ");
});

test("parseRss keeps the company to the FIRST part when DOU lists several cities", () => {
  const xml = `<rss><channel><item><title>Senior Automation QA Engineer (4367) в Ciklum, Київ, Львів</title><link>https://jobs.dou.ua/companies/ciklum/vacancies/1/</link><description>x</description></item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.equal(job.company, "Ciklum");
  assert.equal(job.location, "Київ, Львів");
});

test("parseRss keeps 'за кордоном' in the location so the location filter sees it", () => {
  const xml = `<rss><channel><item><title>QA Engineer в WinWin.Travel, за кордоном, віддалено</title><link>https://jobs.dou.ua/companies/w/vacancies/2/</link><description>x</description></item></channel></rss>`;
  const [job] = parseRss(xml);
  assert.equal(job.company, "WinWin.Travel");
  assert.equal(job.location, "за кордоном, віддалено");
});

test("parseRss skips an item with no <link> so it cannot produce a blank '::title' identity", () => {
  const xml = `<rss><channel>
    <item><title>QA в Acme</title><description>d</description></item>
    <item><title>QA в Acme</title><link>https://jobs.dou.ua/x/1/</link><description>d</description></item>
  </channel></rss>`;
  const items = parseRss(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, "https://jobs.dou.ua/x/1/");
});

test("parseRss stays linear on a hostile item full of unclosed <title> openers", () => {
  assertLinear("tag() opener scan", (n) => parseRss(`<rss><channel><item>${"<title>".repeat(n)}</item></channel></rss>`), 15_000);
});

test("fetchDou is on unless explicitly disabled (matches jobs.mjs)", async () => {
  const { fetchDou } = await import("../../lib/sources/dou.mjs");
  // Stub fetch: the assertions are about WHETHER a feed is requested — the old
  // truthy guard passed a network-based version of this test unchanged.
  const calls = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(url); return { ok: false, status: 599 }; };
  try {
    assert.deepEqual(await fetchDou({ enabled: false, feeds: ["http://x/1"] }, () => {}), []);
    assert.equal(calls.length, 0, "disabled: no feed fetched");
    // enabled absent → runs (and, its only feed failing, reports the outage)
    await assert.rejects(fetchDou({ feeds: ["http://x/1"] }, () => {}), /all 1 DOU feed\(s\) failed/);
    assert.deepEqual(calls, ["http://x/1"]);
    assert.deepEqual(await fetchDou(undefined, () => {}), []);      // no `dou` section at all → no throw
  } finally { globalThis.fetch = realFetch; }
});

test("parseRss stays linear on a hostile feed full of unclosed <item> openers", () => {
  assert.deepEqual(parseRss(`<rss><channel>${"<item>".repeat(60_000)}</channel></rss>`), []);
  assertLinear("item scan", (n) => parseRss(`<rss><channel>${"<item>".repeat(n)}</channel></rss>`), 15_000);
});

test("fetchDou runs its feeds concurrently but keeps results and log in config order", async () => {
  const { fetchDou } = await import("../../lib/sources/dou.mjs");
  const feed = (n) => `<rss><channel><item><title>QA${n} в Acme</title><link>https://jobs.dou.ua/x/${n}/</link><description>d</description></item></channel></rss>`;
  // The first feed answers last: sequentially it would still be first in the
  // output, and the pooled version must not reorder it either.
  const delays = { "http://x/1": 30, "http://x/2": 0, "http://x/3": 0 };
  let inFlight = 0, peak = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, delays[url]));
    inFlight--;
    return { ok: true, headers: { get: () => "" }, text: async () => feed(url.slice(-1)) };
  };
  const lines = [];
  try {
    const out = await fetchDou({ feeds: Object.keys(delays) }, (l) => lines.push(l));
    assert.deepEqual(out.map((j) => j.url), ["https://jobs.dou.ua/x/1/", "https://jobs.dou.ua/x/2/", "https://jobs.dou.ua/x/3/"]);
    assert.deepEqual(lines.map((l) => l.replace(/^.*: /, "")), ["http://x/1", "http://x/2", "http://x/3"]);
    assert.ok(peak > 1, `feeds should overlap, peak in-flight was ${peak}`);
  } finally { globalThis.fetch = realFetch; }
});

test("parseRss strips a CDATA wrapper that is padded with whitespace", () => {
  const xml = `<rss><channel><item>
    <title>\n  <![CDATA[ QA Engineer \u0432 Acme ]]>\n  </title>
    <link>https://jobs.dou.ua/x/9/</link>
    <description><![CDATA[ hello ]]></description>
  </item></channel></rss>`;
  const [item] = parseRss(xml);
  assert.doesNotMatch(item.text, /CDATA|\]\]>/, "no wrapper markers leak into the scored text");
  assert.match(item.title, /QA Engineer/);
});

test("a location part whose digits are glued to letters survives the salary filter", () => {
  // `\\d{3,}` alone dropped the whole part for "\u0411\u0426 101A"; a bare figure is still a salary.
  const item = (rest) => parseRss(`<rss><channel><item><title>QA \u0432 ${rest}</title><link>https://jobs.dou.ua/x/1/</link><description>d</description></item></channel></rss>`)[0];
  assert.match(item("Acme, \u041a\u0438\u0457\u0432, \u0411\u0426 101A").location, /101A/, "a building number is location, not pay");
  assert.doesNotMatch(item("Acme, \u041a\u0438\u0457\u0432, 20000").location, /20000/, "a bare figure is still dropped");
});

test("parseRss keeps the item's pubDate as an ISO `posted`", () => {
  const [first] = parseRss(fixture);
  assert.equal(first.posted, "2026-06-13T07:45:36.000Z");
  assert.equal(parseRss(fixture.replace(/<pubDate>[^<]*<\/pubDate>/, "<pubDate>soon</pubDate>"))[0].posted, undefined, "an unparseable date is simply absent");
});

test("markRelisted moves the date of a vacancy DOU re-dated to `relisted`: a newer id with an earlier date proves it", () => {
  // Live feed, 2026-10-31: 358291 (months old) dated 29 Oct beside 377545 dated 22 Oct. DOU's ids follow
  // creation, so 358291 existed before 22 Oct and its 29 Oct is a re-publication; the page shows nothing else.
  const job = (id, posted) => ({ url: `https://jobs.dou.ua/companies/x/vacancies/${id}/`, ...(posted ? { posted } : {}) });
  const out = markRelisted([
    job(358291, "2026-10-29T09:09:44.000Z"),
    job(377545, "2026-10-22T10:03:00.000Z"),
    job(378361, "2026-10-30T09:02:08.000Z"),
    job(378086, "2026-10-28T08:37:26.000Z"),
    job(377000),
    { url: "https://jobs.dou.ua/no-id/", posted: "2026-10-30T00:00:00.000Z" },
  ]);
  assert.deepEqual(out.map((j) => [j.posted || "-", j.relisted || "-"]), [
    ["-", "2026-10-29T09:09:44.000Z"],
    ["2026-10-22T10:03:00.000Z", "-"],
    ["2026-10-30T09:02:08.000Z", "-"],
    ["2026-10-28T08:37:26.000Z", "-"],
    ["-", "-"],
    ["2026-10-30T00:00:00.000Z", "-"],
  ]);
});

test("markRelisted leaves a date less than a day after a newer id's alone: created in the evening, published the next morning", () => {
  const job = (id, posted) => ({ url: `https://jobs.dou.ua/companies/x/vacancies/${id}/`, posted });
  const out = markRelisted([job(100, "2026-10-30T07:00:00.000Z"), job(101, "2026-10-29T20:00:00.000Z")]);
  assert.deepEqual(out.map((j) => j.relisted), [undefined, undefined]);
});

test("fetchDou counts a 200 that is no feed (a block page) as a failed feed", async (t) => {
  const { fetchDou } = await import("../../lib/sources/dou.mjs");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "<html><title>Just a moment...</title></html>" });
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  await assert.rejects(fetchDou({ feeds: ["http://x/1"] }, (l) => lines.push(l)), /all 1 DOU feed\(s\) failed/);
  assert.match(lines.join("\n"), /not a feed/);
});

test("parseRss trims the link, so a pretty-printed feed keeps the urls the seen store knows", () => {
  const pretty = fixture.replace(/<link>([^<]+)<\/link>/g, "<link>\n      $1\n    </link>");
  assert.notEqual(pretty, fixture);
  assert.deepEqual(parseRss(pretty).map((j) => j.url), parseRss(fixture).map((j) => j.url));
});
