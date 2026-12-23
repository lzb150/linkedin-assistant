import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startStateServer, tmpDir } from "./helpers/e2e.mjs";

test("POST /state persists a patch and GET /state reads it back", async (t) => {
  const { base } = await startStateServer(t);
  const U = "https://example.com/jobs/9/";

  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.ok, true);

  const post = await fetch(`${base}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: U, patch: { status: "closed", note: "not remote" } }),
  });
  assert.equal(post.status, 200);

  const state = await fetch(`${base}/state`).then((r) => r.json());
  assert.equal(state[U].status, "closed");
  assert.equal(state[U].note, "not remote");

  const meta = await fetch(`${base}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ _meta: { lastVisit: "2026-06-20T09:00:00Z" } }),
  }).then((r) => r.json());
  assert.equal(meta._meta.lastVisit, "2026-06-20T09:00:00.000Z"); // stored canonical (normalizeMeta), not verbatim

  const bad = await fetch(`${base}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: U, patch: { status: "offer" } }),
  });
  assert.equal(bad.status, 400);
});

test("rejects cross-origin shaped requests: foreign Host and non-JSON POST", async (t) => {
  const { base } = await startStateServer(t);

  // DNS-rebinding shape: request reaches the server with a foreign Host header.
  // (fetch strips a custom Host — it's a forbidden header — so use node:http.)
  const { request } = await import("node:http");
  const rebindStatus = await new Promise((resolve, reject) => {
    const r = request(`${base}/state`, { headers: { host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    r.on("error", reject);
    r.end();
  });
  assert.equal(rebindStatus, 403);

  // CSRF shape: a no-preflight "simple request" POST (text/plain body).
  const csrf = await fetch(`${base}/state`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ url: "https://x/", patch: { status: "viewed" } }),
  });
  assert.equal(csrf.status, 415);

  // Legit same-origin JSON still works.
  const ok = await fetch(`${base}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://x/", patch: { status: "viewed" } }),
  });
  assert.equal(ok.status, 200);
});

test("oversize POST body is dropped without hanging the request", async (t) => {
  const { base } = await startStateServer(t);

  // >1MB body → server destroys the connection; the client sees an error
  // instead of an eternally pending request (the old behavior).
  await assert.rejects(
    fetch(`${base}/state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"url":"https://x/","patch":{"note":"${"x".repeat(1_100_000)}"}}`,
    })
  );
});

test("rejects non-http(s) urls and oversized notes", async (t) => {
  const { base } = await startStateServer(t);
  const post = (body) => fetch(`${base}/state`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }).then((r) => r.status);

  assert.equal(await post({ url: "javascript:alert(1)", patch: { status: "viewed" } }), 400);
  assert.equal(await post({ url: "__proto__", patch: { status: "viewed" } }), 400);
  assert.equal(await post({ url: "https://x/", patch: { note: "n".repeat(10_001) } }), 400);
  assert.equal(await post({ url: "https://x/", patch: { note: "n".repeat(10_000) } }), 200);
});

test("multi-byte body split across two chunks mid-character round-trips intact", async (t) => {
  const { port, base } = await startStateServer(t);

  const note = "Київ — QA 🚀";
  const body = Buffer.from(JSON.stringify({ url: "https://x/", patch: { note } }));
  // Cut inside the multi-byte "К" (2 bytes) so per-chunk decoding would mangle it.
  const cut = body.indexOf(Buffer.from("К")) + 1;
  const { request } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path: "/state", method: "POST", headers: { "content-type": "application/json" } },
      (res) => { res.resume(); resolve(res.statusCode); });
    r.on("error", reject);
    r.write(body.subarray(0, cut));
    setTimeout(() => r.end(body.subarray(cut)), 20);
  });
  assert.equal(status, 200);
  const state = await fetch(`${base}/state`).then((r) => r.json());
  assert.equal(state["https://x/"].note, note);
});

test("corrupt state file → GET /state 500, file left byte-identical", async (t) => {
  const statePath = join(tmpDir(t), "job-state.json");
  const corrupt = '{"https://x/": {"status": "viewed" ';
  writeFileSync(statePath, corrupt);
  const { base } = await startStateServer(t, { statePath });

  assert.equal((await fetch(`${base}/state`)).status, 500);
  // A POST must not turn the failed read into a truncating write.
  const post = await fetch(`${base}/state`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://y/", patch: { status: "viewed" } }),
  });
  assert.equal(post.status, 500);
  assert.equal(readFileSync(statePath, "utf8"), corrupt);
});

test("unwritable state path → POST 500, server still alive", async (t) => {
  const dir = tmpDir(t);
  writeFileSync(join(dir, "notadir"), "");
  const { base } = await startStateServer(t, { statePath: join(dir, "notadir", "job-state.json") }); // ENOTDIR on write

  const post = await fetch(`${base}/state`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ _meta: { lastVisit: "t" } }),
  });
  assert.equal(post.status, 500);
  assert.equal((await fetch(`${base}/health`).then((r) => r.json())).ok, true);
});

test("POST /state accepts an upper-case scheme like the dashboard's safeUrl does", async (t) => {
  const { base } = await startStateServer(t);
  const res = await fetch(`${base}/state`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "HTTPS://djinni.co/jobs/1", patch: { status: "viewed" } }) });
  assert.equal(res.status, 200);
});

test("POST /state rejects an unparseable _meta.lastVisit with 400 on a healthy store", async (t) => {
  const { base } = await startStateServer(t);
  const bad = await fetch(`${base}/state`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ _meta: { lastVisit: "t" } }),
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(await fetch(`${base}/state`).then((r) => r.json()), { _meta: {} }); // nothing written
});

test("GET / with no generated dashboard → 404 with a hint, not a crash", async (t) => {
  const { base } = await startStateServer(t, { indexPath: join(tmpDir(t), "missing.html") });
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /node dashboard\.mjs/);
});

test("GET / forbids framing (the page auto-POSTs lastVisit; a framing site would clear every NEW ribbon)", async (t) => {
  const { base } = await startStateServer(t);
  const res = await fetch(`${base}/`);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
});

test("GET / refuses a navigation started by another site (popup clearing NEW ribbons)", async (t) => {
  const { port } = await startStateServer(t);
  const cross = await fetch(`http://127.0.0.1:${port}/`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(cross.status, 403);
  const own = await fetch(`http://127.0.0.1:${port}/`, { headers: { "sec-fetch-site": "none" } });
  assert.equal(own.status, 200);
  // Another 127.0.0.1 port is same-SITE (the port does not count): refused too.
  assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { "sec-fetch-site": "same-site" } })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { "sec-fetch-site": "same-origin" } })).status, 200, "a reload");
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, "no header: not a browser navigation");
});

// POST /apply sends a real application (lib/apply.mjs): only the dashboard's
// own page may ask for one.
const applyPost = (base, { site = "same-origin", type = "application/json", host, body = { url: "https://djinni.co/jobs/1-x/", message: "Hi" } } = {}) =>
  fetch(`${base}/apply`, {
    method: "POST",
    headers: { ...(type ? { "content-type": type } : {}), ...(site ? { "sec-fetch-site": site } : {}), ...(host ? { host } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("POST /apply hands a same-origin JSON request to the applier and returns its answer", async (t) => {
  const calls = [];
  const { base } = await startStateServer(t, { apply: async (body) => { calls.push(body); return { status: 200, body: { outcome: "applied", state: { _meta: {} } } }; } });
  const r = await applyPost(base);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { outcome: "applied", state: { _meta: {} } });
  assert.deepEqual(calls, [{ url: "https://djinni.co/jobs/1-x/", message: "Hi" }]);
});

test("POST /apply passes the applier's refusal through", async (t) => {
  const { base } = await startStateServer(t, { apply: async () => ({ status: 400, body: { error: "the letter is empty" } }) });
  const r = await applyPost(base);
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: "the letter is empty" });
});

test("POST /apply refuses anything but the dashboard's own page, and never calls the applier", async (t) => {
  const calls = [];
  const { base } = await startStateServer(t, { apply: async (b) => { calls.push(b); return { status: 200, body: {} }; } });
  for (const site of [null, "none", "same-site", "cross-site"]) {
    assert.equal((await applyPost(base, { site })).status, 403, `sec-fetch-site: ${site}`);
  }
  assert.equal((await applyPost(base, { type: "text/plain" })).status, 415);
  assert.equal((await applyPost(base, { type: null })).status, 415);
  assert.equal((await applyPost(base, { body: "{not json" })).status, 400);
  assert.equal((await applyPost(base, { body: "[1]" })).status, 400);
  assert.equal(calls.length, 0);
});

test("POST /apply: an applier that throws is a 500 and the server keeps answering", async (t) => {
  const { base } = await startStateServer(t, { apply: async () => { throw new Error("state unreadable"); } });
  t.mock.method(console, "error", () => {});
  const r = await applyPost(base);
  assert.equal(r.status, 500);
  assert.equal(typeof (await r.json()).error, "string");
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("POST /apply is not served without an applier", async (t) => {
  const { base } = await startStateServer(t);
  assert.equal((await applyPost(base)).status, 404);
});

test("POST /state refuses a stage stamp in the future and leaves the store alone", async (t) => {
  const { base } = await startStateServer(t);
  const U = "https://example.com/jobs/77/";
  const post = (patch) => fetch(`${base}/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: U, patch }) });
  assert.equal((await post({ status: "applied" })).status, 200);
  assert.equal((await post({ stamps: { repliedAt: "2999-01-01T00:00:00.000Z" } })).status, 400);
  const ok = await post({ stamps: { repliedAt: "2026-12-20T00:00:00.000Z" } });
  assert.equal(ok.status, 200);
  const state = await fetch(`${base}/state`).then((r) => r.json());
  assert.equal(state[U].repliedAt, "2026-12-20T00:00:00.000Z");
  assert.equal(state[U].status, "applied");
});
