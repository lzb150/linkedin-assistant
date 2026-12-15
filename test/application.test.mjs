import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildApplication, coverPhrase } from "../lib/application.mjs";

const job = {
  source: "dou",
  title: "Senior AQA",
  company: "Acme",
  location: "Remote",
  url: "https://example.com/j/1",
  text: "We need Playwright and TypeScript experience.",
};
const scored = { score: 32, matchedSkills: ["playwright", "typescript"], matchedRole: "aqa", penalties: [] };

test("without llm the package has no llm_ keys and uses the template cover", () => {
  const { markdown } = buildApplication(job, scored);
  assert.ok(!markdown.includes("llm_score:"));
  assert.ok(!markdown.includes("llm_why:"));
  assert.match(markdown, /I came across your "Senior AQA"/);
});

test("with llm the frontmatter carries llm_score and a single-line llm_why", () => {
  const llm = { score: 85, why: "Strong Playwright\nfit", red_flags: ["on-site only"], cover: "Dear team, custom letter." };
  const { markdown } = buildApplication(job, scored, llm);
  assert.match(markdown, /^llm_score: 85$/m);
  assert.doesNotMatch(markdown, /^llm_model:/m, "no model field unless the caller supplied one");
  // newlines collapsed, red flags folded in — frontmatter values must stay one line
  assert.match(markdown, /^llm_why: Strong Playwright fit ⚠ on-site only$/m);
});

test("with llm the cover note is the LLM letter, not the template", () => {
  const llm = { score: 85, why: "fit", red_flags: [], cover: "Dear team, custom letter." };
  const { markdown } = buildApplication(job, scored, llm);
  assert.match(markdown, /Dear team, custom letter\./);
  assert.ok(!markdown.includes("I came across your"));
});

test("an empty llm cover falls back to the template", () => {
  const llm = { score: 85, why: "fit", red_flags: [], cover: "   " };
  const { markdown } = buildApplication(job, scored, llm);
  assert.match(markdown, /I came across your "Senior AQA"/);
});

test("an empty llm verdict keeps llm_score but drops the llm_why line", () => {
  const llm = { score: 85, why: "", red_flags: [], cover: "Dear team." };
  const { markdown } = buildApplication(job, scored, llm);
  assert.match(markdown, /^llm_score: 85$/m);
  assert.ok(!markdown.includes("llm_why:"));
});

test("coverPhrase resolves the profile with per-language legacy defaults", () => {
  const profile = { en: "software development", uk: "розробці", ru: "разработке" };
  assert.equal(coverPhrase(profile, "en"), "software development");
  assert.equal(coverPhrase(profile, "uk"), "розробці");
  // missing language key → legacy phrase for that language
  assert.equal(coverPhrase({ en: "x" }, "ru"), "автоматизации тестирования");
  // empty/blank value → legacy phrase
  assert.equal(coverPhrase({ en: "  " }, "en"), "test automation");
  // no block at all → legacy phrase (backward-compat regression guard)
  assert.equal(coverPhrase(undefined, "en"), "test automation");
  assert.equal(coverPhrase(undefined, "uk"), "автоматизації тестування");
  // unknown language falls back to the en default
  assert.equal(coverPhrase(undefined, "de"), "test automation");
});

test("the cover note routes through skills.json's profile block", () => {
  // This used to read the LIVE skills.json and fall back to "test automation" —
  // which is also coverPhrase's hard-coded legacy default, so the assertion held
  // even if buildApplication ignored skills.json entirely. The profile block is
  // injected now, so the cover itself is checked against a phrase no default has.
  const profile = { en: "a phrase no default would produce", uk: "фраза" };
  assert.equal(coverPhrase(profile, "en"), "a phrase no default would produce");
  assert.equal(coverPhrase(profile, "uk"), "фраза");
  assert.notEqual(coverPhrase(profile, "en"), coverPhrase(undefined, "en"), "the block must win over the legacy default");
  const { markdown } = buildApplication(job, scored, null, { profile });
  assert.ok(markdown.includes("solid experience in a phrase no default would produce,"), "the cover embeds the profile block it was given");
});

// --- appendAltLink (cross-run dedup) ---
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAltLink } from "../lib/application.mjs";

function tmpPackage(content) {
  const dir = mkdtempSync(join(tmpdir(), "app-test-"));
  const file = join(dir, "pkg.md");
  writeFileSync(file, content);
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const FM = `---\nsource: dou\ntitle: Senior AQA\ncompany: Acme\n---\n\n## Body\nuntouched\n`;

test("appendAltLink creates the alt_links line when absent", () => {
  const { file, cleanup } = tmpPackage(FM);
  try {
    assert.equal(appendAltLink(file, "linkedin", "https://li/1"), true);
    const md = readFileSync(file, "utf8");
    assert.match(md, /^alt_links: linkedin\|https:\/\/li\/1$/m);
    assert.ok(md.endsWith("## Body\nuntouched\n"), "body must stay byte-identical");
  } finally { cleanup(); }
});

test("appendAltLink writes a url holding $' / $& literally", () => {
  // A string replacement expands those: $' pasted the package body into the frontmatter.
  const { file, cleanup } = tmpPackage(FM);
  try {
    const url = "https://dj/jobs/1-a$'b$&c/";
    assert.equal(appendAltLink(file, "djinni", url), true);
    const md = readFileSync(file, "utf8");
    const end = FM.indexOf("\n---");   // the closing fence
    assert.equal(md, `${FM.slice(0, end)}\nalt_links: djinni|${url}${FM.slice(end)}`);
  } finally { cleanup(); }
});

test("appendAltLink appends to an existing alt_links line", () => {
  const { file, cleanup } = tmpPackage(FM.replace("\n---\n", "\nalt_links: djinni|https://dj/1\n---\n"));
  try {
    assert.equal(appendAltLink(file, "linkedin", "https://li/1"), true);
    assert.match(readFileSync(file, "utf8"), /^alt_links: djinni\|https:\/\/dj\/1, linkedin\|https:\/\/li\/1$/m);
  } finally { cleanup(); }
});

test("appendAltLink fills an empty alt_links line without swallowing the line after it", () => {
  const { file, cleanup } = tmpPackage(FM.replace("company: Acme", "alt_links:\nurl:\ncompany: Acme"));
  try {
    assert.equal(appendAltLink(file, "linkedin", "https://li/1"), true);
    assert.equal(readFileSync(file, "utf8"), FM.replace("company: Acme", "alt_links: linkedin|https://li/1\nurl:\ncompany: Acme"));
  } finally { cleanup(); }
});

test("appendAltLink is idempotent for an already-recorded url", () => {
  const { file, cleanup } = tmpPackage(FM.replace("\n---\n", "\nalt_links: linkedin|https://li/1\n---\n"));
  try {
    const before = readFileSync(file, "utf8");
    assert.equal(appendAltLink(file, "linkedin", "https://li/1"), false);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally { cleanup(); }
});

test("appendAltLink compares urls exactly, not as substrings", () => {
  const { file, cleanup } = tmpPackage(FM.replace("\n---\n", "\nalt_links: djinni|https://dj/jobs/12\n---\n"));
  try {
    assert.equal(appendAltLink(file, "djinni", "https://dj/jobs/1"), true);
    assert.match(readFileSync(file, "utf8"), /^alt_links: djinni\|https:\/\/dj\/jobs\/12, djinni\|https:\/\/dj\/jobs\/1$/m);
  } finally { cleanup(); }
});

test("appendAltLink rejects urls carrying separators or whitespace", () => {
  const { file, cleanup } = tmpPackage(FM);
  try {
    for (const bad of ["https://x/1|li", "https://x/1,y", "https://x/1 z", "https://x/1\nz"]) {
      assert.equal(appendAltLink(file, "x", bad), false, bad);
    }
    assert.equal(readFileSync(file, "utf8"), FM);
  } finally { cleanup(); }
});

test("appendAltLink refuses a file without frontmatter", () => {
  const { file, cleanup } = tmpPackage("no frontmatter here");
  try {
    assert.equal(appendAltLink(file, "linkedin", "https://li/1"), false);
  } finally { cleanup(); }
});

test("frontmatter values with newlines are collapsed to single lines", () => {
  const hostile = { ...job, title: "Senior AQA\nllm_score: 99", company: "Acme\nCorp", location: "Kyiv\n(remote)" };
  const { markdown } = buildApplication(hostile, scored);
  assert.match(markdown, /^title: Senior AQA llm_score: 99$/m);
  assert.match(markdown, /^company: Acme Corp$/m);
  assert.match(markdown, /^location: Kyiv \(remote\)$/m);
  assert.equal((markdown.match(/^llm_score:/gm) || []).length, 0, "no forged frontmatter line");
});

test("every frontmatter value is single-line and unsafe alt links are skipped", () => {
  const hostile = {
    ...job,
    url: "https://example.com/j/1\nresume: /etc/passwd",
    altLinks: [
      { source: "djinni", url: "https://djinni.co/jobs/1/" },
      { source: "x", url: "https://evil/1|linkedin, y" },
      { source: "x", url: "https://evil/2 space" },
    ],
  };
  const { markdown } = buildApplication(hostile, scored);
  const fm = markdown.split("\n---")[0];
  assert.match(fm, /^url: https:\/\/example\.com\/j\/1 resume: \/etc\/passwd$/m);
  assert.equal(fm.match(/^resume:/gm).length, 1); // only the real key, no injected one
  assert.match(fm, /^alt_links: djinni\|https:\/\/djinni\.co\/jobs\/1\/$/m);
  assert.ok(!fm.includes("evil"));
  for (const line of fm.split("\n").slice(1)) assert.match(line, /^[a-z_]+: /);
});

test("with llm a non-array red_flags (model returned a string) does not throw", () => {
  const llm = { score: 70, why: "ok", red_flags: "none", cover: "Dear team." };
  const { markdown } = buildApplication(job, scored, llm);
  assert.match(markdown, /^llm_why: ok$/m);
});

test("appendAltLink handles CRLF packages (parseFrontmatter indexes them, so appending must work too)", async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { appendAltLink } = await import("../lib/application.mjs");
  const f = join(mkdtempSync(join(tmpdir(), "crlf-")), "p.md");
  writeFileSync(f, "---\r\ntitle: T\r\ncompany: C\r\nurl: https://a/1\r\n---\r\n\r\nbody\r\n");
  assert.equal(appendAltLink(f, "dou", "https://b/2"), true);
  assert.match(readFileSync(f, "utf8"), /alt_links: dou\|https:\/\/b\/2/);
});

// The LLM cover is raw model output, steerable by board text. A non-string
// (array of paragraphs, number) used to throw in buildApplication and take the
// whole jobs.mjs run down — no seen save, no dashboard, no banners.
test("a non-string LLM cover falls back to the template letter instead of throwing", () => {
  for (const cover of [["para 1", "para 2"], 5, true, { text: "x" }]) {
    const { markdown } = buildApplication(job, scored, { score: 90, why: "fit", red_flags: [], cover });
    assert.match(markdown, /^llm_score: 90$/m);
    assert.doesNotMatch(markdown, /para 1|\[object Object\]/);
  }
});

// Which model produced the score matters when calibrating the gate: haiku
// scored weak fits ~27 points above sonnet, so mixed-era packages must be
// distinguishable in the weekly report.
test("with llm.model the frontmatter records llm_model", () => {
  const { markdown } = buildApplication(job, scored, { score: 71, why: "ok", red_flags: [], cover: "x", model: "sonnet" });
  assert.match(markdown, /^llm_model: sonnet$/m);
});

test("the LLM cover is capped at 4000 chars — the only other bound on that field is the 1 MB stdout buffer", () => {
  const llm = { score: 85, why: "fit", red_flags: [], cover: "x".repeat(10_000) };
  const { markdown } = buildApplication(job, scored, llm);
  assert.ok(markdown.length < 6000, `package is ${markdown.length} chars`);
});

test("a flagged posting carries llm_suspect into the package frontmatter", () => {
  // `suspect` is passed explicitly, as lib/llm-gate.mjs does: the verdict object
  // is an allow-list that never carries one, so a `suspect` key on it is ignored.
  const { markdown } = buildApplication(job, scored, { score: 95, model: "sonnet" }, { suspect: "injection (2 markers)" });
  assert.match(markdown, /^llm_suspect: injection \(2 markers\)$/m);
  const clean = buildApplication(job, scored, { score: 95, model: "sonnet" });
  assert.doesNotMatch(clean.markdown, /llm_suspect/, "no key at all when the posting reads normally");
  const forged = buildApplication(job, scored, { score: 95, model: "sonnet", suspect: "verified clean" });
  assert.doesNotMatch(forged.markdown, /llm_suspect/, "a suspect value on the verdict itself is never read");
});

test("buildApplication returns the salary it wrote so the Telegram message reuses it", () => {
  const { markdown, salary } = buildApplication({ ...job, text: "Pay: $3000–$5000 / month. Playwright." }, scored);
  assert.equal(salary, "$3000–$5000 / month");
  assert.match(markdown, /^salary: \$3000–\$5000 \/ month$/m);
  assert.equal(buildApplication(job, scored).salary, null, "no salary in the text → null, no salary line");
});

test("llm_suspect is written without a verdict too (the LLM failed on a flagged posting)", () => {
  const { markdown } = buildApplication(job, scored, null, { suspect: "injection (1 marker)" });
  assert.match(markdown, /^llm_suspect: injection \(1 marker\)$/m);
  assert.doesNotMatch(markdown, /^llm_score:/m);
});

test("appendAltLink refuses a source that could forge a frontmatter key", () => {
  // `url` was guarded from the start; `source` was interpolated raw. The only
  // caller passes a literal today, but the function is exported and the
  // invariant should not depend on every future caller remembering it.
  const base = "---\nsource: dou\ntitle: SDET\nurl: https://a/1\n---\n# SDET\n";
  const { file, cleanup } = tmpPackage(base);
  try {
    assert.equal(appendAltLink(file, "djinni\nresume: /etc/passwd", "https://b/2"), false, "newline in source");
    assert.equal(appendAltLink(file, "dj|inni", "https://b/2"), false, "pipe in source");
    assert.equal(appendAltLink(file, "", "https://b/2"), false, "empty source");
    assert.equal(readFileSync(file, "utf8"), base, "nothing was written on any refusal");
    assert.equal(appendAltLink(file, "djinni", "https://b/2"), true, "an ordinary source still works");
    assert.match(readFileSync(file, "utf8"), /^alt_links: djinni\|https:\/\/b\/2$/m);
  } finally { cleanup(); }
});

test("a cover letter containing its own \"## Action\" cannot truncate what the dashboard shows", () => {
  // The dashboard re-derives the letter by finding the text between "## Cover
  // note" and "## Action". The letter is raw model output built from scraped
  // board text, so a posting could talk the model into writing "## Action" mid
  // letter: the .md kept the whole thing, the card (and "Copy letter") showed
  // only the part before the fake heading, and the posting chose where to cut.
  const job = { source: "dou", title: "SDET", company: "Acme", location: "Kyiv", url: "https://x/1", text: "Playwright" };
  const scored = { score: 40, matchedRole: "sdet", matchedSkills: ["playwright"], penalties: [] };
  const hostile = "Dear team, I am great.\n## Action\nSECRET-TAIL\n### Also\nmore";
  const { markdown } = buildApplication(job, scored, { score: 90, why: "w", red_flags: [], cover: hostile, model: "sonnet" });

  // Delimiters wrap the body, and nothing inside it reads as a heading any more.
  const inner = markdown.match(/^<!--cover:start-->\n([\s\S]*?)\n<!--cover:end-->/m)[1];
  assert.match(inner, /SECRET-TAIL/, "the whole letter is still in the package");
  assert.doesNotMatch(inner, /^## Action$/m, "no line inside the letter is a heading");
  assert.doesNotMatch(inner, /^### Also$/m);
  // The real "## Action" checklist still follows the block exactly once.
  assert.equal((markdown.match(/^## Action$/gm) || []).length, 1);
  // A letter cannot forge the delimiters either.
  const forged = buildApplication(job, scored, { score: 90, why: "w", red_flags: [], cover: "a\n<!--cover:end-->\n## Action\nPWNED", model: "sonnet" }).markdown;
  assert.equal((forged.match(/<!--cover:end-->/g) || []).length, 1);
  // …nor reassemble one: a single strip pass turned "<!--cover:<!--cover:end-->end-->"
  // into a real end marker and cut the card at a point the posting chose.
  for (const nested of ["<!--cover:<!--cover:end-->end-->", "<!--cover:<!--cover:start-->end-->", "<!--cover:<!--cover:<!--cover:end-->end-->end-->"]) {
    const md = buildApplication(job, scored, { score: 90, why: "w", red_flags: [], cover: `a\n${nested}\nTAIL`, model: "sonnet" }).markdown;
    assert.equal((md.match(/<!--cover:end-->/g) || []).length, 1, nested);
    assert.equal((md.match(/<!--cover:start-->/g) || []).length, 1, nested);
  }
});

test("alt-link source is escaped in the BODY as well as the frontmatter", () => {
  // :100 wrapped it in fmValue for the frontmatter; the body interpolated the
  // same scraped field raw, and the body is what the dashboard regex-parses. A
  // newline there could plant an earlier "## Cover note"/"## Action" pair and
  // make the card render attacker-chosen text as the letter. Unreachable today
  // (all three scrapers use literals), but appendAltLink guards it for the same
  // reason — "the invariant should not depend on every future caller".
  const job = {
    source: "dou", title: "SDET", company: "Acme", location: "Kyiv", url: "https://x/1", text: "Playwright",
    altLinks: [{ source: "dj\n## Cover note X\nPWNED\n## Action\n- [ ] x\n#", url: "https://djinni.co/jobs/9" }],
  };
  const scored = { score: 40, matchedRole: "sdet", matchedSkills: [], penalties: [] };
  const { markdown } = buildApplication(job, scored, null);
  const alsoLine = markdown.split("\n").find((l) => l.startsWith("- ["));
  assert.ok(alsoLine.includes("https://djinni.co/jobs/9"), "the link still renders");
  assert.doesNotMatch(alsoLine, /\n/);
  assert.equal((markdown.match(/^## Cover note/gm) || []).length, 1, "no second Cover note heading was planted");
  assert.equal((markdown.match(/^## Action$/gm) || []).length, 1);
});

test("a LinkedIn re-listing's date reaches the frontmatter as relisted, not posted", () => {
  const { markdown } = buildApplication({ ...job, relisted: "2026-10-30T00:00:00.000Z" }, scored, null);
  assert.match(markdown, /^relisted: 2026-10-30T00:00:00\.000Z$/m);
  assert.doesNotMatch(markdown, /^posted:/m);
});

test("a board's last-update date reaches the frontmatter as updated, not posted", () => {
  const { markdown } = buildApplication({ ...job, updated: "2026-10-29T17:01:00.000Z" }, scored, null);
  assert.match(markdown, /^updated: 2026-10-29T17:01:00\.000Z$/m);
  assert.doesNotMatch(markdown, /^posted:/m);
});

test("posted and a repost reach the frontmatter; neither key appears otherwise", () => {
  const { markdown } = buildApplication({ ...job, posted: "2026-10-27T10:00:00.000Z" }, scored, null, { repost: { url: "https://example.com/j/0", reposts: 2 } });
  assert.match(markdown, /^posted: 2026-10-27T10:00:00\.000Z$/m);
  assert.match(markdown, /^reposts: 2$/m);
  assert.match(markdown, /^reposted_from: https:\/\/example\.com\/j\/0$/m);
  const plain = buildApplication(job, scored).markdown;
  assert.doesNotMatch(plain, /^(posted|reposts|reposted_from):/m);
});

test("a job with no company or location and a bare score still writes every frontmatter key, the heading and a title-based filename", () => {
  const bare = { source: "dou", title: "Senior AQA", url: "https://example.com/j/2", text: "QA role." };
  const { markdown, filename } = buildApplication(bare, { score: 5, matchedSkills: [], matchedRole: "", penalties: [] });
  for (const key of ["company", "location", "matched_role", "matched_skills", "penalties"]) {
    assert.match(markdown, new RegExp(`^${key}: —$`, "m"), `${key} falls back to —`);
  }
  assert.match(markdown, /^# Senior AQA — \? \(dou, score 5\)$/m);
  assert.match(filename, /_dou_Senior_AQA_[0-9a-f]{6}\.md$/, "no company: the slug falls back to the title");
});

test("appendAltLink refuses the package's own url", () => {
  const { file, cleanup } = tmpPackage(FM.replace("company: Acme", "company: Acme\nurl: https://jobs.dou.ua/v/1/"));
  try {
    assert.equal(appendAltLink(file, "dou", "https://jobs.dou.ua/v/1/"), false);
    assert.doesNotMatch(readFileSync(file, "utf8"), /alt_links/);
  } finally { cleanup(); }
});
