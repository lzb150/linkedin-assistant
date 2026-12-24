// A browser whose close() hangs must not keep its profile for good. A script
// exits and takes Chromium with it; the state server lives on, and every later
// Apply click then answered "Browser busy" until the server was restarted.
// A real Chromium on a scratch profile: nothing here opens a page.
import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser, closeBounded } from "../../lib/browser.mjs";

test("a close that hangs frees the profile: the browser is killed and the next launch gets in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "close-hang-"));
  const profile = join(dir, "profile");
  let second;
  try {
    const first = await launchBrowser(profile, { headful: false });
    first.close = () => new Promise(() => {});   // the hang: close() never settles
    const lines = [];
    await closeBounded(first, { log: (...a) => lines.push(a.join(" ")), budgetMs: 300 });
    expect(lines).toEqual(["browser close timed out", "browser killed: its profile is free again"]);
    expect(existsSync(`${profile}.lock`)).toBe(false);
    second = await launchBrowser(profile, { headful: false });
    expect(second.pages().length).toBeGreaterThanOrEqual(0);
  } finally {
    await second?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// The lock is all that keeps a second browser out of the profile (Chromium did
// not refuse one in a live run), so it is given back only once the kill worked.
test("a kill that fails keeps the profile locked: no second browser beside a live one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "close-hang-"));
  const profile = join(dir, "profile");
  const path = process.env.PATH;
  let first;
  try {
    first = await launchBrowser(profile, { headful: false });
    first.close = () => new Promise(() => {});
    const lines = [];
    process.env.PATH = join(dir, "no-such-bin");   // ps cannot be started
    try { await closeBounded(first, { log: (...a) => lines.push(a.join(" ")), budgetMs: 300 }); }
    finally { process.env.PATH = path; }
    expect(lines[0]).toBe("browser close timed out");
    expect(lines[1]).toMatch(/^browser kill failed: /);
    expect(existsSync(`${profile}.lock`)).toBe(true);
    await expect(launchBrowser(profile, { headful: false })).rejects.toMatchObject({ code: "EPROFILEBUSY" });
  } finally {
    process.env.PATH = path;
    // Kill it for real now, and let the runner see the context go before the
    // test ends: its teardown fails on a context that vanishes under it.
    if (first) {
      const gone = new Promise((resolve) => { first.once("close", resolve); setTimeout(resolve, 5_000); });
      try { first.kill(); } catch {}
      await gone;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
