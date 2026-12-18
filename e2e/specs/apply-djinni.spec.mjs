// The Djinni apply adapter against local copies of Djinni's apply form (shape
// measured on live pages 2026-12-18, see the design doc). The pages are served
// on 127.0.0.1 and the POST lands in this file: nothing here reaches Djinni.
import { test, expect } from "@playwright/test";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { applyDjinni, djinniConfirmed } from "../../lib/apply/djinni.mjs";

const DIR = fileURLToPath(new URL("../fixtures/djinni-apply/", import.meta.url));
const LETTER = "Вітаю!\n\nI build Playwright suites that stay green 🚀\n  — Eugene";

let srv, base, posts;
test.beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const file = join(DIR, req.url.replace(/^\//, "").replace(/[^\w.-]/g, ""));
    if (req.url === "/gone.html") { res.writeHead(404, { "content-type": "text/html" }); return res.end("<h1>404</h1>"); }
    if (req.url === "/broken.html") { res.writeHead(503, { "content-type": "text/html" }); return res.end("<h1>503</h1>"); }
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        posts.push({ url: req.url, form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")) });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<!doctype html><title>Sent</title><a href="/logout">Log out</a><p>Thread</p>');
      });
      return;
    }
    if (!existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
test.afterAll(() => new Promise((r) => srv.close(r)));
test.beforeEach(() => { posts = []; });

// What Djinni's confirmation looks like in these fixtures: the page the POST answers with.
const sentPage = async (page) => (await page.title()) === "Sent";

// → { outcome, submitted } for one fixture page.
async function run(page, name, opts = {}) {
  let submitted = 0;
  const outcome = await applyDjinni(page, { url: `${base}/${name}`, message: LETTER, dryRun: false, onSubmitted: () => { submitted++; }, confirmMs: 300, ...opts });
  return { outcome, submitted };
}

test("a plain form is submitted once with the letter as typed, and the other fields as the site had them", async ({ page }) => {
  const r = await run(page, "plain.html", { confirm: sentPage });

  expect(r).toEqual({ outcome: "applied", submitted: 1 });
  expect(posts).toHaveLength(1);
  const { form } = posts[0];
  expect(form.get("message").replace(/\r\n/g, "\n")).toBe(LETTER);
  expect(form.get("cv_file_upload_id")).toBe("12");
  expect(form.get("csrfmiddlewaretoken")).toBe("tok");
  expect(form.get("salary_changed")).toBe("");
  expect(form.has("save_msg_template")).toBe(false);
});

test("without a confirmation from the page the answer is unverified, never applied", async ({ page }) => {
  expect(await djinniConfirmed(page)).toBe(false);
  expect(await run(page, "plain.html")).toEqual({ outcome: "unverified", submitted: 1 });
  expect(posts).toHaveLength(1);
});

test("a dry run fills the form and stops before the submit", async ({ page }) => {
  expect(await run(page, "plain.html", { dryRun: true })).toEqual({ outcome: "dry-run", submitted: 0 });
  await expect(page.locator("#message")).toHaveValue(LETTER);
  expect(posts).toHaveLength(0);
});

for (const [name, outcome] of Object.entries({
  "questions.html": "questions",
  "closed.html": "closed",
  "gone.html": "closed",
  "login.html": "logged-out",
  "anonymous.html": "logged-out",
  "no-cv.html": "unrecognized",
  "changed.html": "unrecognized",
  "no-form.html": "unrecognized",
  "radio-question.html": "questions",
  "extra-field.html": "unrecognized",
})) {
  test(`${name} → ${outcome}, nothing is posted`, async ({ page }) => {
    expect(await run(page, name, { confirm: sentPage })).toEqual({ outcome, submitted: 0 });
    expect(posts).toHaveLength(0);
  });
}

test("a page that fails to load throws before anything is sent", async ({ page }) => {
  await expect(run(page, "broken.html")).rejects.toThrow(/HTTP 503/);
  expect(posts).toHaveLength(0);
});

// Review 2026-12-18 #1: a vacancy Djinni already holds an application for is never sent to again.
test("a page that already shows the application answers already-applied and posts nothing", async ({ page }) => {
  expect(await run(page, "plain.html", { confirm: async () => true })).toEqual({ outcome: "already-applied", submitted: 0 });
  expect(posts).toHaveLength(0);
});

test("a check-only run reads the page and never fills or submits the form", async ({ page }) => {
  expect(await run(page, "plain.html", { checkOnly: true })).toEqual({ outcome: "unverified", submitted: 0 });
  await expect(page.locator("#message")).toHaveValue("");
  expect(posts).toHaveLength(0);
  expect(await run(page, "plain.html", { checkOnly: true, confirm: async () => true })).toEqual({ outcome: "already-applied", submitted: 0 });
});

// Review #2: "submitted" must be raised before the click, or a click that fails half-way reads as "nothing sent".
test("the submit is announced before the click, so a click that fails is not reported as nothing sent", async ({ page }) => {
  page.setDefaultTimeout(700);
  let submitted = 0;
  await expect(applyDjinni(page, { url: `${base}/stuck.html`, message: LETTER, onSubmitted: () => { submitted++; } })).rejects.toThrow();
  expect(submitted).toBe(1);
});

// Review #3: a run the server gave up on must not click afterwards.
test("a cancelled run stops before the submit", async ({ page }) => {
  expect(await run(page, "plain.html", { cancelled: () => true })).toEqual({ outcome: "unrecognized", submitted: 0 });
  expect(posts).toHaveLength(0);
});
