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
