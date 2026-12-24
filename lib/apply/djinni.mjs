// Djinni's apply form, driven for lib/apply.mjs. It submits only a form of
// exactly the shape measured on live pages (2026-12-18): #apply_form with a
// #message textarea, a CV already chosen in select[name=cv_file_upload_id]
// and the #job_apply button — and no employer questions. Anything else is
// reported and left alone: a letter sent into a form this file does not
// understand cannot be taken back.
//
// → "applied" | "already-applied" | "unverified" | "dry-run" | "questions" | "closed" | "gone" | "logged-out" | "unrecognized"
// Throws when the page does not load (HTTP 5xx, timeout): nothing was sent.
import { djinniLoggedIn, djinniLoginPage } from "../djinni-bump.mjs";
import { isClosed } from "../closed.mjs";

const FORM = "form#apply_form";
const MESSAGE = `${FORM} textarea#message`;
const SUBMIT = `${FORM} button#job_apply`;
const QUESTIONS = `${FORM} [name^="answer_"]`;   // textarea, radio, select: any employer question
const CV = `${FORM} select[name="cv_file_upload_id"]`;
const TOGGLE = "button.js-inbox-toggle-reply-form";
// Every named field of the measured form. One this list does not know means
// Djinni changed the form: the letter stays unsent until someone looks.
const KNOWN_FIELDS = ["apply", "quiz_id", "message", "save_msg_template", "msg_template_name", "cv_file_upload_id", "salary_changed", "job_apply", "csrfmiddlewaretoken"];

// Did Djinni take the application? Read off the page of a vacancy applied to
// on 2026-12-18: the apply form is gone and in its place stands "You've
// applied to this job already. Open dialog →", a link to /my/inbox/<id>/.
// The link is the signal (its text changes with the interface language), and
// only without an apply form beside it: a recruiter who wrote first leaves a
// dialog too. Landing in the dialog itself after the submit counts as well.
const DIALOG = /^\/my\/inbox\/\d+\/?$/;
export async function djinniConfirmed(page) {
  if (DIALOG.test(new URL(page.url()).pathname)) return true;
  if (await page.$(FORM).then(Boolean)) return false;
  const links = await page.$$eval("a[href^='/my/inbox/']", (as) => as.map((a) => a.getAttribute("href")));
  return links.some((href) => DIALOG.test(href));
}

// The id of the conversation Djinni opened for the application, off the same
// two signs djinniConfirmed reads; null when the page shows neither. It ties
// the card to its inbox thread, so a reply there can mark the card Replied.
// The thread itself is never opened: that would mark it read on Djinni.
const DIALOG_ID = /^\/my\/inbox\/(\d+)\/?$/;
export async function djinniThread(page) {
  const own = DIALOG_ID.exec(new URL(page.url()).pathname);
  if (own) return own[1];
  if (await page.$(FORM).then(Boolean)) return null;
  const links = await page.$$eval("a[href^='/my/inbox/']", (as) => as.map((a) => a.getAttribute("href")));
  for (const href of links) { const m = DIALOG_ID.exec(href); if (m) return m[1]; }
  return null;
}
// Best effort: the application stands whether or not its thread id was read.
async function reportThread(page, onThread) {
  try { const id = await djinniThread(page); if (id) onThread(id); } catch {}
}

// checkOnly: look whether Djinni already holds the application and touch
// nothing (lib/apply.mjs asks for it after a send nobody confirmed).
// onSubmitted: called right BEFORE the submit click, so "it may have been
// sent" is known even when the click itself fails half-way.
// cancelled: asked right before that click; the caller gave up on this run.
// onThread: called with the conversation id once Djinni shows the application.
export async function applyDjinni(page, { url, message, dryRun = false, checkOnly = false, onSubmitted = () => {}, onThread = () => {}, cancelled = () => false, confirm = djinniConfirmed, confirmMs = 15_000 }) {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const status = res ? res.status() : 200;
  // Not "closed": that outcome marks the card Closed for good, and one 404 can
  // be wrong (a deploy, a soft block). The closed check owns that call: it
  // closes on a 404 too, but looks again a day later (lib/closed.mjs).
  // While checking a send nobody confirmed, a 404 settles nothing either: the
  // letter may have gone out, so the card keeps saying so.
  if (status === 404 || status === 410) return checkOnly ? "unverified" : "gone";
  if (status >= 400) throw new Error(`Djinni vacancy failed to load (HTTP ${status})`);
  if (await djinniLoginPage(page) || !(await djinniLoggedIn(page))) return "logged-out";
  // Before anything else: the page of a vacancy already applied to may still
  // carry a message form (the thread's reply), and must never be typed into.
  if (await confirm(page)) { await reportThread(page, onThread); return "already-applied"; }
  if (checkOnly) return "unverified";

  if (!(await page.$(FORM).then(Boolean))) return isClosed({ source: "djinni", status: 200, html: await page.content() }) ? "closed" : "unrecognized";
  if (await page.$(QUESTIONS).then(Boolean)) return "questions";
  if (!(await recognized(page))) return "unrecognized";

  // The form sits collapsed behind "Apply for the job".
  if (!(await page.isVisible(MESSAGE))) {
    const toggle = page.locator(TOGGLE).first();
    if (!(await toggle.count())) return "unrecognized";
    await toggle.click();
    await page.waitForSelector(MESSAGE, { state: "visible", timeout: 5_000 });
  }
  await page.fill(MESSAGE, message);
  if ((await page.inputValue(MESSAGE)) !== message) return "unrecognized";
  if (dryRun) return "dry-run";

  if (cancelled()) return "unrecognized";
  onSubmitted();
  await page.click(SUBMIT);
  if (!(await confirmed(page, confirm, confirmMs))) return "unverified";
  await reportThread(page, onThread);
  return "applied";
}

// One of each field, and a CV actually chosen.
async function recognized(page) {
  for (const sel of [MESSAGE, SUBMIT, CV]) if ((await page.locator(sel).count()) !== 1) return false;
  const names = await page.$eval(FORM, (f) => [...f.elements].map((e) => e.name).filter(Boolean));
  if (names.some((n) => !KNOWN_FIELDS.includes(n))) return false;
  return Boolean(await page.$eval(CV, (s) => s.value));
}

// Poll: the answer page may still be loading when the click returns.
async function confirmed(page, confirm, budgetMs) {
  const until = Date.now() + budgetMs;
  for (;;) {
    try { if (await confirm(page)) return true; } catch {}   // mid-navigation: the context was destroyed, ask again
    if (Date.now() >= until) return false;
    await page.waitForTimeout(250);
  }
}
