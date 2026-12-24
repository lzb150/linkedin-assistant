// Shared Playwright launcher (previously copy-pasted in check.mjs, jobs.mjs,
// djinni-check.mjs, and login.mjs).
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const HEADFUL = process.env.HEADFUL === "1";

// LinkedIn urls that mean "session gone": /login, a 2FA /checkpoint, or the
// /authwall (three inline copies drifted — login.mjs's lacked /authwall).
export const LINKEDIN_LOGGED_OUT = /\/login|\/checkpoint|\/authwall/;
// The profile lock moved to run-lock.mjs (browserless scripts take it too).
// Imported AND re-exported: launchBrowser below calls it, and a bare
// `export … from` would re-export the name without binding it in this scope.
import { acquireProfileLock, isProfileBusy } from "./run-lock.mjs";
export { acquireProfileLock, isProfileBusy };

// A Playwright upgrade expects a new browser build (1.60→1.63 moved chromium
// 1223→1243); every browser script then fails at launch. Name the fix in the
// error so the "Browser launch failed" banner is actionable.
const BUILD_MISSING = /Executable doesn't exist/;
export function explainLaunchError(e) {
  const msg = e?.message || "";
  if (msg.startsWith("Playwright browser build missing")) return e;   // already explained (launchWithRepair → launchBrowser)
  return BUILD_MISSING.test(msg)
    ? new Error(`Playwright browser build missing — run: npx playwright install chromium (after every playwright upgrade). ${msg.split("\n")[0]}`)
    : e;
}

// The build also vanishes without an upgrade: on 2026-09-24 something wiped
// ~/Library/Caches/ms-playwright and every hourly browser run failed for a day
// while the "Browser launch failed" banner went unnoticed. Run the install
// ourselves — once per process — and relaunch. The install is the package's
// own CLI (no npx, so no registry round-trip); 5 minutes covers ~100 MB on a
// slow link. A failed install names itself in the error; the banner is the same.
// The package does not export ./cli.js, so resolve its entry and step over.
export function chromiumInstallCommand() {
  const cli = join(dirname(createRequire(import.meta.url).resolve("playwright")), "cli.js");
  return [process.execPath, cli, "install", "chromium"];
}

function installChromium() {
  const [bin, ...args] = chromiumInstallCommand();
  execFileSync(bin, args, { stdio: "inherit", timeout: 5 * 60_000 });
}

// launch() and install() are injected so tests can drive the repair path
// without a real browser or a 100 MB download.
export async function launchWithRepair({ launch, install = installChromium, log = console.log }) {
  try {
    return await launch();
  } catch (e) {
    if (!BUILD_MISSING.test(e?.message || "")) throw e;
    log("browser: Playwright build missing — installing chromium…");
    try {
      install();
    } catch (ie) {
      throw explainLaunchError(new Error(`${e.message.split("\n")[0]} (install failed: ${ie?.message || ie})`));
    }
    try {
      return await launch();
    } catch (e2) {
      throw explainLaunchError(e2);
    }
  }
}

// Visible browser when headful (login scripts always; scheduled jobs with
// HEADFUL=1), headless "new" mode otherwise.
export async function launchBrowser(profileDir, { headful = HEADFUL } = {}) {
  const release = acquireProfileLock(profileDir);
  // Loaded here, not at the top: ~0.2 s that the browserless hourly run never needs.
  const launch = async () => (await import("playwright")).chromium.launchPersistentContext(profileDir, {
    headless: !headful,
    viewport: { width: 1280, height: 900 },
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disk-cache-size=52428800",   // 50 MB: hourly LinkedIn visits grew .browser-profile/ to 889 MB of cache
      ...(headful ? [] : ["--headless=new", "--no-first-run", "--no-default-browser-check"]),
    ],
  });
  let ctx;
  try {
    ctx = await launchWithRepair({ launch });
  } catch (e) {
    release();
    throw e;   // launchWithRepair already explained a missing build
  }
  const close = ctx.close.bind(ctx);
  ctx.close = async (...a) => { try { return await close(...a); } finally { release(); } };
  // For closeBounded, when close() hangs: kill the browser, then give the lock
  // back. In that order, and only when the kill did not fail — a lock released
  // over a live Chromium would let the next launch into a profile that is
  // still in use (Chromium itself did not refuse a second one). A failed kill
  // throws, and the profile stays busy until this process exits.
  ctx.kill = () => { const killed = killProfileBrowser(profileDir); release(); return killed; };
  return ctx;
}

// SIGKILL the Chromium this process started on `profileDir`. Playwright offers
// no handle on a persistent context's process, so it is found the way it was
// started: a child of ours whose command line carries the profile as its
// --user-data-dir. Its helper processes exit with it. → how many were killed.
// Throws when ps cannot be read or a kill fails for any reason but "no such
// process": the browser may then still be alive. ps and kill are injected for
// the tests.
function listProcesses() {
  const out = execFileSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 5_000 });
  return out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}
export function killProfileBrowser(profileDir, { ps = listProcesses, kill = (pid) => process.kill(pid, "SIGKILL"), ownPid = process.pid } = {}) {
  const flag = `--user-data-dir=${profileDir}`;
  // The flag must end there: ".djinni-profile" is not ".djinni-profile-2".
  const mine = ps().filter((p) => p.ppid === ownPid && (p.command.endsWith(flag) || p.command.includes(`${flag} `)));
  let killed = 0;
  for (const p of mine) {
    try { kill(p.pid); killed++; }
    catch (e) { if (e?.code !== "ESRCH") throw e; }   // ESRCH: already gone
  }
  return killed;
}

// Closes a browser context within `budgetMs`. The browser that hung a scan can
// hang its own close too, and an unbounded await then kept the process — and
// with it the profile and run locks, whose heartbeat stays fresh — alive
// forever: every later run reported "profile busy". Never throws; exiting
// afterwards kills Chromium (Playwright kills its process group on exit).
// A process that does not exit — the state server, whose Apply button opens a
// browser per click — would keep the hung browser and its profile lock until it
// was restarted, and every later click answered "Browser busy". So a close that
// times out ends with ctx.kill() (launchBrowser): the browser is killed and the
// lock released.
const CLOSE_BUDGET_MS = 15_000;
export async function closeBounded(ctx, { log = console.log, budgetMs = CLOSE_BUDGET_MS } = {}) {
  if (!ctx) return;
  let timer;
  const closing = Promise.resolve().then(() => ctx.close()).catch((e) => log("browser close failed:", e?.message));
  const giveUp = new Promise((resolve) => { timer = setTimeout(() => { log("browser close timed out"); resolve(); }, budgetMs); });
  const timedOut = await Promise.race([closing.then(() => false), giveUp.then(() => true)]);
  clearTimeout(timer);
  if (!timedOut || typeof ctx.kill !== "function") return;
  try { log(ctx.kill() ? "browser killed: its profile is free again" : "no browser process found: profile lock released"); }
  catch (e) { log("browser kill failed:", e?.message); }
}
