// Djinni's apply form, driven for lib/apply.mjs. It submits only a form of
// exactly the shape measured on live pages (2026-12-18): #apply_form with a
// #message textarea, a CV already chosen in select[name=cv_file_upload_id]
// and the #job_apply button — and no employer questions. Anything else is
// reported and left alone: a letter sent into a form this file does not
// understand cannot be taken back.
//
// → "applied" | "unverified" | "dry-run" | "questions" | "closed" | "logged-out" | "unrecognized"
// Throws when the page does not load (HTTP 5xx, timeout): nothing was sent.
import { djinniLoggedIn, djinniLoginPage } from "../djinni-bump.mjs";
import { isClosed } from "../closed.mjs";

const FORM = "form#apply_form";
const MESSAGE = `${FORM} textarea#message`;
const SUBMIT = `${FORM} button#job_apply`;
const QUESTIONS = `${FORM} textarea[name^="answer_"]`;
const CV = `${FORM} select[name="cv_file_upload_id"]`;
const TOGGLE = "button.js-inbox-toggle-reply-form";

// Did Djinni take the application? The signal is read off the first real send
// (plan task 7); until then nothing counts as confirmed, so a send is reported
// as "unverified" and the card never claims Applied on a guess.
export async function djinniConfirmed() {
  return false;
}

export async function applyDjinni(page, { url, message, dryRun = false, onSubmitted = () => {}, confirm = djinniConfirmed, confirmMs = 15_000 }) {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const status = res ? res.status() : 200;
  if (status === 404 || status === 410) return "closed";
  if (status >= 400) throw new Error(`Djinni vacancy failed to load (HTTP ${status})`);
  if (await djinniLoginPage(page) || !(await djinniLoggedIn(page))) return "logged-out";

  if (!(await page.$(FORM))) return isClosed({ source: "djinni", status: 200, html: await page.content() }) ? "closed" : "unrecognized";
  if (await page.$(QUESTIONS)) return "questions";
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

  await page.click(SUBMIT);
  onSubmitted();
  return (await confirmed(page, confirm, confirmMs)) ? "applied" : "unverified";
}

// One of each field, and a CV actually chosen.
async function recognized(page) {
  for (const sel of [MESSAGE, SUBMIT, CV]) if ((await page.locator(sel).count()) !== 1) return false;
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
