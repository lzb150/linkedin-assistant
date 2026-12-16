// Public Telegram job channels via their web preview (https://t.me/s/<channel>):
// plain HTML, no login, no bot, no browser. Only channels have a preview —
// groups redirect to their join page, which is reported, not parsed.
//
// Posts follow a "Field: value" template, one field per line — the one
// @remote_qa_jobs uses:
//   Company name: Tether · Title: Automation QA Engineer (QVAC) · Grades: senior
//   Job description: … · Location: Worldwide · Anywhere: Yes · Remote: Yes
//   Forbidden locations: … · 👉 ( Job Description & Apply ) → link · Tags: #qa …
// A post without a Title field (ads, announcements) is not a job and is skipped.
//
// Where the candidate may live comes from the post, not the job page: the
// channel's Location / Anywhere fields were right on every post checked
// (2026-10-17), while the pages' JSON-LD country lists often name the
// employer's office instead (join.com: "Netherlands" for a worldwide role). The
// record's location reads "Remote · <Location>" ("Remote · Worldwide[, <Location>]"
// when Anywhere: Yes) so filterByLocation applies the Djinni countries rule; a
// Forbidden locations list naming the candidate's country drops the post here.
//
// The post's description is a 1–3 sentence summary, too thin for the LLM gate
// (Jooble's snippets never cleared it). With fullDescription (default true)
// the apply link is fetched for new jobs and its JSON-LD JobPosting description
// replaces the summary: 24 of 40 reachable job pages carried one. The link is
// third-party text, so only a public https host on the default port is
// fetched, and redirects stay on that host (fetchFollow).
//
// One page is ~20 posts, newest last on the page; jobs are returned newest
// first, since jobs.mjs spends its LLM budget in list order. `pages` (default
// 1) pages per channel.
// Returns [{ source, title, company, url, location, text }]

import { stripHtml, oneLine, composeText, decodeEntities, fetchText, pagedSearch, enrich, extractDivByClass, isoDate } from "./html.mjs";
import { sourceKnob, sourceFlag, candidateCountryList } from "../filters.mjs";
import { lookup as dnsLookup } from "node:dns/promises";
import { lookup as dnsLookupCb } from "node:dns";
import { BlockList } from "node:net";
import { request } from "node:https";
import { Readable } from "node:stream";
import { createGunzip, createBrotliDecompress } from "node:zlib";

// Test seam: TGCHANNELS_BASE points the source at a local server (the pipeline test).
const BASE = process.env.TGCHANNELS_BASE || "https://t.me/s/";
const CHANNEL_CONCURRENCY = 2;
// Job pages sit on different hosts, so a few at a time is still polite.
const PAGE_CONCURRENCY = 3;

const channelName = (c) => String(c ?? "").trim().replace(/^@/, "");

export function channelUrl(channel, before) {
  const u = new URL(encodeURIComponent(channelName(channel)), BASE);
  if (before) u.searchParams.set("before", String(before));
  return u.toString();
}

// The apply link is whatever the channel posted. A plain GET to it must not
// reach this Mac's own services (the state server listens on loopback) or
// the LAN: https only (the loopback services speak plain http), no explicit
// port, no credentials, and a dotted public-looking hostname rather than an
// IP literal or a local name. The URL parser has already normalised "127.1"
// and "0x7f.1" to dotted decimal, so the digits check covers those spellings.
export function isPublicHttps(link) {
  let u;
  try { u = new URL(link); } catch { return false; }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return false;
  // A trailing dot is the same host in DNS ("localhost." resolves to 127.0.0.1).
  const h = u.hostname.replace(/\.$/, "");
  return h.includes(".") && !/^[\d.]+$/.test(h) && !h.startsWith("[") && !/(^|\.)(localhost|local|internal|lan|home)$/i.test(h);
}

// isPublicHttps reads only the spelling: "127.0.0.1.nip.io" or "fritz.box" is
// a dotted public-looking name that resolves to loopback or the LAN. So the
// name is resolved before the page is fetched, and a host with any private,
// loopback or link-local address (or none) is not fetched. The fetch itself
// (publicFetch) repeats the check on the addresses it connects to.
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) PRIVATE.addSubnet(net, bits, "ipv4");
// No ::ffff:0:0/96 rule: BlockList matches an IPv4 address against it too, and
// it already checks an IPv4-mapped IPv6 address against the IPv4 rules above.
// 6to4 (2002::/16), the old site-local range and multicast are never a job page.
for (const [net, bits] of [["::", 127], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) PRIVATE.addSubnet(net, bits, "ipv6");
// NAT64 (64:ff9b::/96) carries an IPv4 address in its last 32 bits, and the
// gateway connects to that one: 64:ff9b::7f00:1 is the gateway's loopback. On
// an IPv6-only network every IPv4 site resolves into this range, so it is
// judged by the address inside, not refused whole.
const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");
function embeddedV4(address) {
  const groups = address.split(":"), last = groups.at(-1);
  if (last.includes(".")) return last;
  const hi = parseInt(groups.at(-2) || "0", 16), lo = parseInt(last || "0", 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}
function isPrivate({ address, family }) {
  if (family !== 6) return PRIVATE.check(address, "ipv4");
  return NAT64.check(address, "ipv6") ? PRIVATE.check(embeddedV4(address), "ipv4") : PRIVATE.check(address, "ipv6");
}
const allPublic = (addrs) => addrs.length > 0 && !addrs.some(isPrivate);
export async function resolvesPublic(link, lookup = dnsLookup) {
  try { return allPublic(await lookup(new URL(link).hostname, { all: true })); }
  catch { return false; }
}

// The socket's own lookup: the addresses checked are the ones connected to.
// resolvesPublic alone left a gap — fetch resolved the name a second time, and
// a name that answered public first and 127.0.0.1 next (DNS rebinding) got
// through. `resolve` is a test seam.
export function publicLookup(host, options, cb, resolve = dnsLookupCb) {
  resolve(host, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!allPublic(addrs)) return cb(new Error(`${host} does not resolve to a public address`));
    if (options.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
  });
}

// fetch() for an apply link, as far as fetchFollow and bodyText use it: one
// GET, no redirect following (fetchFollow vets each hop and calls again), the
// body as a stream. node:https rather than the built-in fetch, which has no
// lookup hook; https only, so an http: url throws.
// The response callback runs in a socket event, outside the promise: whatever
// it throws there is uncaught and ends the whole run — a host answering
// status 600, or "Content-Encoding: constructor" read off a plain object, did
// exactly that, on every run that met the post. So the answer is vetted
// first, and anything else thrown rejects. `transport` is a test seam.
const DECODERS = new Map([["gzip", createGunzip], ["x-gzip", createGunzip], ["br", createBrotliDecompress]]);
export function publicFetch(url, { headers = {}, signal } = {}, transport = { request, lookup: publicLookup }) {
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { headers: { ...headers, "Accept-Encoding": "gzip, br" }, signal, lookup: transport.lookup }, (res) => {
      try { resolve(toResponse(res)); }
      catch (e) { res.destroy(); reject(e); }
    });
    req.on("error", reject);
    req.end();
  });
}

function toResponse(res) {
  const status = res.statusCode;
  if (!(status >= 200 && status <= 599)) throw new Error(`unusable status ${status}`);
  const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
  const decoder = DECODERS.get(encoding);
  // Bytes in an encoding nobody asked for would be scored as text.
  if (encoding && encoding !== "identity" && !decoder) throw new Error(`unsupported content-encoding ${encoding.slice(0, 40)}`);
  const out = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (decoder && /^content-(encoding|length)$/.test(k)) continue;
    for (const one of [v].flat()) out.append(k, one);
  }
  if ([204, 205, 304].includes(status)) {   // Response refuses a body with these
    res.resume();
    return new Response(null, { status, headers: out });
  }
  if (!decoder) return new Response(Readable.toWeb(res), { status, headers: out });
  const body = res.pipe(decoder());
  res.on("error", (e) => body.destroy(e));
  // A body cancelled unread (error status, redirect, over the cap) closes the
  // decoder only: the response behind it kept its socket until the timeout.
  body.on("close", () => res.destroy());
  return new Response(Readable.toWeb(body), { status, headers: out });
}

// "Field: value" lines of one post, keys lower-cased; the first of a repeated
// field wins.
export function postFields(textHtml) {
  const fields = {};
  for (const seg of String(textHtml).split(/<br\s*\/?>/i)) {
    const m = /^([A-Za-z][A-Za-z ]{0,30}):\s*(.*)$/.exec(stripHtml(seg));
    const key = m?.[1].trim().toLowerCase();
    if (key && !(key in fields)) fields[key] = m[2].trim();
  }
  return fields;
}

// The template's "( Job Description & Apply )" link, else the first real one;
// tag links are relative ("?q=%23qa"). Telegram auto-links any URL in the
// text, so a company named "Coderslab.io" comes first in its post (4 of 113
// posts checked, 2026-10-18). Only an explicit Apply link is the job's
// identity (`explicit`): the fallback is often a company domain that every
// post of that company shares, and as the url it made uniqueByUrl and the seen
// store hide all but the first of them for good — such a post keeps its
// permalink as url and the link only for the description fetch (toJob).
const applyLink = (textHtml) => {
  const links = [...String(textHtml).matchAll(/<a\s[^>]{0,512}?href="(https?:\/\/[^"]{1,2048})"[^>]{0,1024}>([\s\S]{0,2048}?)<\/a>/gi)];
  const explicit = links.find((l) => /\bapply\b/i.test(stripHtml(l[2])));
  const m = explicit || links[0];
  return { href: m ? decodeEntities(m[1]) : "", explicit: Boolean(explicit) };
};

// The Location value as a countries segment for filterByLocation. Format words
// go: the record's first segment already says Remote/Office, and a segment
// carrying one is skipped as "no countries", so "Ukraine (Remote)" named no
// country at all.
// A format word goes with the connector after it ("Remote or Ukraine",
// "Remote — Ukraine", "Remote-first, Ukraine"); one at the end leaves its
// connector behind, which the trim takes.
export function placeOf(location) {
  return oneLine(location)
    .replace(/\s·\s/g, ", ")   // " · " separates the segments; a value carrying one must not open its own
    .replace(/(?:100\s*%\s*)?\b(?:fully\s+|in-)?(?:remote|office|hybrid|full-time|part-time)\b(?:-(?:first|friendly|only))?(?:\s*(?:\bor\b|\band\b|[-–—/,;+]))?\s*/gi, "")
    .replace(/\(\s*(?:[,;/]|or|and)?\s*\)/gi, "")
    .replace(/\(\s*[,;/]\s*/g, "(")
    .replace(/\s*[,;/]\s*\)/g, ")")
    .replace(/^[\s,;/+\-–—]+|[\s,;/+\-–—]+$/g, "")
    .replace(/\s+(?:or|and)$/i, "")
    .replace(/\s{2,}/g, " ");
}

// Forbidden locations that name the candidate's country. The channel writes
// the field as an allow-list ("Outside Europe and Ukraine" on every post
// checked, 2026-10-18), and an "except" reads the same way: only a plain list
// of countries is a ban.
export function forbidsCountry(forbidden, countries) {
  const f = String(forbidden || "").toLowerCase();
  if (!f || /\b(?:outside|except|but|other than)\b/.test(f)) return false;
  return candidateCountryList(countries).some((c) => f.includes(c.toLowerCase()));
}

// The record's "Remote · <place>" (or "Office · …") from the post's fields.
function locationOf(f) {
  const where = placeOf(f.location);
  const format = /^no\b/i.test(f.remote || "") ? "Office" : "Remote";
  // Anywhere: Yes reads "Worldwide", followed by any place the post names
  // ("Ukraine, Poland"): a worldwide: false source keeps only jobs that name the
  // candidate's country, and the dashboard marks them.
  const named = where && !/worldwide|anywhere/i.test(where) ? where : "";
  const place = /^yes\b/i.test(f.anywhere || "") ? (named ? `Worldwide, ${named}` : "Worldwide") : where;
  return place ? `${format} · ${place}` : format;
}

// Grades, description, forbidden locations and tags as one line.
function summaryOf(f, textHtml) {
  // Tags as words ("#test_automation" → "test automation") for the keyword
  // gate; only after the Tags label, so a "#1 in fintech" in the text is not one.
  const tagLine = stripHtml(textHtml).split(/\bTags\s*:/i).slice(1).join(" ");
  const tags = (tagLine.match(/#[\p{L}\p{N}_]+/gu) || []).map((t) => t.slice(1).replace(/_/g, " "));
  return [
    f.grades && `Grades: ${f.grades}.`,
    f["job description"],
    f["forbidden locations"] && `Forbidden locations: ${f["forbidden locations"]}.`,
    tags.length && `Tags: ${tags.join(", ")}.`,
  ].filter(Boolean).map(oneLine).join(" ");
}

// One post → the shared record, or null when it is not a job post.
export function toJob(channel, id, textHtml, posted) {
  const f = postFields(textHtml);
  // oneLine on every field that reaches a log line (see html.mjs).
  const title = oneLine(f.title);
  if (!title) return null;
  const permalink = `https://t.me/${channelName(channel)}/${id}`;
  const link = applyLink(textHtml);
  // The parsed href, not the decoded text: an "&#10;" in the post's link is a
  // real newline after decodeEntities, which the URL parser drops but a log
  // line would print — forging a digest line (see oneLine in html.mjs).
  const apply = isPublicHttps(link.href) ? new URL(link.href).href : "";
  const summary = summaryOf(f, textHtml);
  const job = { source: "tgchannels", title, company: oneLine(f["company name"]), url: link.explicit && apply ? apply : permalink, location: locationOf(f), ...(posted ? { posted } : {}) };
  job.text = composeText(job, summary);
  return { ...job, summary, apply, forbidden: oneLine(f["forbidden locations"]) };
}

// One message block of a preview page → its job, or a falsy value when it
// has no id or text, or is not a job post.
function readPost(chunk, channel) {
  const id = /data-post="[^"/]{1,64}\/(\d{1,12})"/.exec(chunk)?.[1];
  // `js-message_text`, not `tgme_widget_message_text`: a reply carries the post it answers
  // in a div of that class too (`… js-message_reply_text`), ahead of its own text, and the
  // quoted vacancy was read as this post.
  const text = id && extractDivByClass(chunk, "js-message_text");
  // The post's own stamp: <time datetime="…"> in the message footer.
  const posted = isoDate(/<time[^>]{0,256}\bdatetime="([^"]{1,64})"/.exec(chunk)?.[1]);
  return text && toJob(channel, id, text, posted);
}

// null = not a channel preview at all (a group's or a missing channel's page,
// an error page), which the caller reports; { jobs: [] } = a real, empty page.
export function parseChannel(html, channel) {
  if (!/class="tgme_channel_history\b/.test(html)) return null;
  const jobs = [];
  for (const chunk of html.split(/(?=<div class="tgme_widget_message_wrap\b)/).slice(1)) {
    const job = readPost(chunk, channel);
    if (job) jobs.push(job);
  }
  return { jobs: jobs.reverse(), before: /class="tme_messages_more[^"]*"[^>]{0,256}data-before="(\d{1,12})"/.exec(html)?.[1] || "" };
}

// A page's <script> blocks as { attrs, body }, found by a forward scan (no
// backtracking on a junk page full of unterminated "<script", see html.mjs).
function* scriptBlocks(html) {
  const open = /<script\b/gi, close = /<\/script/gi;
  let m;
  while ((m = open.exec(html))) {
    const gt = html.indexOf(">", m.index);
    if (gt < 0) return;
    close.lastIndex = gt;
    const end = close.exec(html);
    if (!end) return;
    open.lastIndex = end.index;
    yield { attrs: html.slice(m.index, gt), body: html.slice(gt + 1, end.index) };
  }
}

// One JSON-LD block's JobPosting description as plain text, or "".
function postingText(json) {
  let data;
  try { data = JSON.parse(json); } catch { return ""; }
  const posting = jobPostingNode(data);
  if (typeof posting?.description !== "string") return "";
  // Some boards put entity-escaped HTML in the JSON ("&lt;p&gt;…"): decode it
  // into markup first, or stripHtml would decode it into visible tags.
  const d = /&lt;\/?[a-z]/i.test(posting.description) ? decodeEntities(posting.description) : posting.description;
  return stripHtml(d);
}

// The JobPosting node of a JSON-LD document (one node, an array, or an @graph), if any.
function jobPostingNode(data) {
  const nodes = Array.isArray(data) ? data : [data, ...(Array.isArray(data?.["@graph"]) ? data["@graph"] : [])];
  return nodes.find((n) => n && typeof n === "object" && [].concat(n["@type"]).includes("JobPosting"));
}

// The JSON-LD JobPosting description of a job page as plain text, or "".
export function jobPostingText(html) {
  for (const { attrs, body } of scriptBlocks(html)) {
    const text = /application\/ld\+json/i.test(attrs) ? postingText(body) : "";
    if (text) return text;
  }
  return "";
}

// The channel's page older than `prev` (its newest page without one),
// answered the way pagedSearch (html.mjs) reads it: its jobs and `before`
// cursor, or a cut when the fetch failed or the page is no channel preview.
async function readPage(channel, prev, say, { doFetch }) {
  const html = await fetchText(channelUrl(channel, prev?.before), say, "Telegram channel", { doFetch });
  const page = html ? parseChannel(html, channel) : null;
  if (!page) return { cut: html ? "not a public channel preview (groups have none)" : "fetch failed" };
  return { items: page.jobs, more: Boolean(page.before), before: page.before };   // no `before`: the channel's first post is on this page
}

// `countries`: candidateCountry; a post whose Forbidden locations names one of
// them is dropped here, since filterByLocation only reads the Location field.
export async function fetchTgChannels(config, log = console.log, { skip = () => false, doFetch, countries, lookup } = {}) {
  if (!config?.enabled) return [];
  const pages = sourceKnob("tgchannels", "pages", config, log);
  // The shared paged-search loop (html.mjs); every channel failing (network
  // down, t.me unreachable) is an outage it throws. A channel pages by the
  // `before` cursor of the page just read, handed back as `prev`.
  const found = await pagedSearch(config.channels || [], {
    limit: CHANNEL_CONCURRENCY, pages, label: "Telegram channel", plural: "Telegram channel(s)", unit: "job",
    name: (channel) => `@${channelName(channel)}`,
    page: (channel, _p, say, prev) => readPage(channel, prev, say, { doFetch }),
  }, log);
  const out = found.filter((job) => {
    if (!forbidsCountry(job.forbidden, countries)) return true;
    log(`  Telegram: dropped, forbidden locations name the candidate's country [${job.forbidden}]: ${job.title}`);
    return false;
  });

  // Full descriptions only for jobs the caller does not already know (see djinni.mjs).
  if (sourceFlag("tgchannels", "fullDescription", config)) {
    // All at once: one name at a time made a slow resolver cost a second per new post.
    const linked = out.filter((job) => job.apply && !skip(job));
    const reachable = await Promise.all(linked.map((job) => resolvesPublic(job.apply, lookup)));
    linked.forEach((job, i) => {
      if (reachable[i]) return;
      log(`  Telegram: apply link does not resolve to a public address, not fetched: ${job.apply}`);
      job.apply = "";
    });
    await enrich(out, {
      label: "Telegram job page", skip, doFetch: doFetch || publicFetch, limit: PAGE_CONCURRENCY,
      fetching: (n) => `  Telegram: fetching ${n} job page(s)...`,
      enriched: (ok, n) => `  Telegram: enriched ${ok}/${n} with the full description`,
      url: (job) => job.apply,
      extract: jobPostingText,
      text: (job, full) => composeText(job, `${job.summary} ${full}`),
    }, log);
  }
  return out.map(({ summary, apply, forbidden, ...job }) => job);
}
