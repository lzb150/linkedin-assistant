// Shared scaffolding for the black-box CLI tests. (node --test test/ also runs
// this file as an empty test — one harmless "ok" line.) (jobs.mjs, closed-check.mjs):
// a throwaway project dir with the script, a COPY of lib/ (not
// a symlink — Node resolves ESM through realpath, and a symlinked notify.mjs
// would compute ROOT as the real repo and queue banners into the user's
// Jobs.app), a node_modules symlink, fixture packages/state and fake binaries
// on PATH. notify.mjs falls back to osascript on macOS and notify-send on
// Linux (CI runs both), so both fakes are always present and log to notify.log.
import { mkdtempSync, rmSync, writeFileSync, copyFileSync, cpSync, symlinkSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "../../state-server.mjs";

// Remove a throwaway dir. The fire-and-forget notify children keep writing for
// a few ms after the script exits, so macOS CI hits ENOTEMPTY here — and a
// failure to tidy up must never fail the test that already passed: it reported
// as a hookFailed on a green assertion, which reads like a real regression.
// The retries stay (they usually win); what changes is that losing is not
// fatal. These dirs live in the OS temp directory, which the OS reaps.
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
}

// A throwaway dir, removed after the test.
export function tmpDir(t, prefix = "t-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => cleanup(dir));
  return dir;
}

// A state server on a random loopback port over a fresh temp dir, closed after
// the test. statePath/indexPath point it at a prepared store (corrupt,
// unwritable); by default index.html is a stub so GET / has a body.
export async function startStateServer(t, { statePath, indexPath, apply } = {}) {
  const dir = tmpDir(t, "srv-");
  if (!indexPath) writeFileSync((indexPath = join(dir, "index.html")), "<html></html>");
  statePath ??= join(dir, "job-state.json");
  const srv = createServer({ statePath, indexPath, apply });
  t.after(() => new Promise((r) => srv.close(() => r())));
  const port = await new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
  return { dir, srv, port, base: `http://127.0.0.1:${port}`, statePath, indexPath };
}

export const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
// Frozen QA skill profile. The live skills.json is USER config (README says
// "edit freely"), so tests must never read it — scores below are pinned to this.
export const SKILLS_FIXTURE = readFileSync(join(ROOT, "test", "fixtures", "skills.json"), "utf8");

// A minimal application package (frontmatter + heading).
export const pkg = ({ source = "dou", title = "SDET", company = "Acme", url, generated = "2026-09-01T00:00:00Z" }) =>
  `---\nsource: ${source}\ntitle: ${title}\ncompany: ${company}\nurl: ${url}\ngenerated: ${generated}\n---\n# ${title}\n`;

// A local server playing the Telegram Bot API, closed after the test.
// `reply(n, path)` answers the n-th request (1-based) with [status, json];
// `calls` collects { path, type, body } per request.
export async function startBotApi(t, reply = () => [200, { ok: true }]) {
  const calls = [];
  const srv = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      calls.push({ path: req.url, type: req.headers["content-type"], body: JSON.parse(body || "{}") });
      const [status, json] = reply(calls.length, req.url);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return { calls, base: `http://127.0.0.1:${srv.address().port}` };
}

// Wait for a Bot API message whose text matches: the detached sender posts it
// after the script has exited. Returns that text, or every text seen so far
// (for the failing assertion's message) once `ms` runs out.
export async function waitForBotText(api, re, ms = 10_000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) {
    const hit = api.calls.find((c) => re.test(c.body.text || ""));
    if (hit) return hit.body.text;
    await new Promise((r) => setTimeout(r, 50));
  }
  return api.calls.map((c) => c.body.text).join("\n---\n");
}

// Fake notifiers that log nothing, for tests that do not assert on banners.
export const QUIET_BINS = { osascript: "#!/bin/sh\nexit 0\n", "notify-send": "#!/bin/sh\nexit 0\n" };

const LOG_ARGS = (dir, file) => `#!/bin/sh\necho "$*" >> "${dir}/${file}"\n`;

/**
 * @param t node:test context (for cleanup)
 * @param scripts  root files to copy in (e.g. ["jobs.mjs", "dashboard.mjs", "skills.json"])
 * @param packages { "a.md": "<markdown>" } written under applications/
 * @param state    object written as job-state.json (omit for none)
 * @param files    { "resume.txt": "..." } extra root files
 * @param bins     { claude: "<sh script>" } extra/override fake binaries; osascript + notify-send default to logging into notify.log
 * @param playwright ESM source for a fake `playwright` module. When given, the project gets its own
 *                   node_modules holding only that stub instead of a symlink to the real one — the
 *                   seam for testing check.mjs / djinni-check.mjs / login.mjs, which import it at
 *                   module scope and therefore cannot be covered any other way.
 */
export function makeProject(t, { scripts = [], packages = {}, state, files = {}, bins = {}, playwright = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-"));
  t.after(() => cleanup(dir));
  for (const f of scripts) copyFileSync(join(ROOT, f), join(dir, f));
  cpSync(join(ROOT, "lib"), join(dir, "lib"), { recursive: true });
  if (playwright) {
    // A project-local node_modules holding nothing but a fake `playwright`, so
    // the browser entrypoints can be driven as black boxes. They import it at
    // module scope through lib/browser.mjs, which is exactly why they had no
    // tests: this replaces the module instead of the code.
    mkdirSync(join(dir, "node_modules", "playwright"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "playwright", "package.json"),
      JSON.stringify({ name: "playwright", version: "0.0.0-stub", type: "module", main: "index.mjs" }));
    writeFileSync(join(dir, "node_modules", "playwright", "index.mjs"), playwright);
  } else {
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  }
  mkdirSync(join(dir, "applications"));
  for (const [name, md] of Object.entries(packages)) writeFileSync(join(dir, "applications", name), md);
  if (state) writeFileSync(join(dir, "job-state.json"), JSON.stringify(state));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const bin = join(dir, "bin"); mkdirSync(bin);
  const all = { osascript: LOG_ARGS(dir, "notify.log"), "notify-send": LOG_ARGS(dir, "notify.log"), ...bins };
  for (const [name, body] of Object.entries(all)) { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); }
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  return { dir, bin, env, path: (...p) => join(dir, ...p), read: (...p) => readFileSync(join(dir, ...p), "utf8"), json: (...p) => JSON.parse(readFileSync(join(dir, ...p), "utf8")) };
}

// Run a project script. Async on purpose: a sync spawn would block this
// process's event loop, and fixture HTTP servers live in it.
//   const run = spawnScript(p, "closed-check.mjs");
//   await run.output(/probing/);   // resolve once stdout+stderr matches
//   const out = await run.done;    // resolves with the combined output on exit 0
//   spawnScript(p, "make-skills.mjs", {}, ["--print"])   // CLI args
export function spawnScript(p, script, env = {}, args = []) {
  // A hung script (the very regression these tests exist for) must fail the
  // test, not hang CI until the runner kills it — hence the hard timeout.
  const child = spawn(process.execPath, [p.path(script), ...args], { cwd: p.dir, env: { ...p.env, ...env }, timeout: 120_000, killSignal: "SIGKILL" });
  let out = "";
  const waiters = [];
  const onData = (d) => { out += d; for (const w of waiters) if (w.re.test(out)) w.res(); };
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  const done = new Promise((res, rej) => child.on("exit", (code, signal) => {
    const err = code === 0 ? null : new Error(`${script} exit ${code === null ? `signal ${signal}` : code}\n${out}`);
    for (const w of waiters) w.rej(err || new Error(`${script} exited before output matched ${w.re}\n${out}`));   // never leave an output() waiter hanging
    if (err) rej(err); else res(out);
  }));
  return { done, output: (re) => (re.test(out) ? Promise.resolve() : new Promise((res, rej) => waiters.push({ re, res, rej }))) };
}
export const runScript = (p, script, env) => spawnScript(p, script, env).done;

// Wait until a file exists AND matches — fire-and-forget notifiers write it a
// few ms after the script has exited, sometimes in several writes.
export async function waitFor(path, re, ms = 3000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) {
    try { const s = readFileSync(path, "utf8"); if (re.test(s)) return s; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}
