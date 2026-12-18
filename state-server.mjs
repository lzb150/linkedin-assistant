// Tiny localhost-only state server for the jobs dashboard. Serves the generated
// applications/index.html and a /state JSON API backed by job-state.json, and
// sends the application a card's Apply button asks for (POST /apply).
// Never bind anything but 127.0.0.1. Run:  node state-server.mjs
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readStore, writeStore, mergeEntry, validatePatch, normalizeMeta, MAX_URL_LENGTH } from "./lib/job-state.mjs";
import { isHttpUrl } from "./lib/filters.mjs";
import { createApplier } from "./lib/apply.mjs";
import { applyDjinni } from "./lib/apply/djinni.mjs";

const PORT = 7777;
const HOST = "127.0.0.1";

function send(res, code, body, type = "application/json") {
  const headers = { "content-type": type };
  // The page auto-POSTs lastVisit 4 s after load: a third-party page framing
  // 127.0.0.1 invisibly would clear every NEW ribbon. Forbid framing (both headers:
  // CSP is the standard, X-Frame-Options for browsers that ignore frame-ancestors).
  if (type.startsWith("text/html")) Object.assign(headers, { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" });
  res.writeHead(code, headers);
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    // Buffer chunks and decode once: a multi-byte character split across two
    // chunks would be mangled by per-chunk toString(). The cap counts bytes.
    const chunks = [];
    let bytes = 0;
    // resolve(null) alongside destroy(): destroy emits neither "end" nor
    // "error", so without it this promise would hang forever.
    req.on("data", (c) => { chunks.push(c); bytes += c.length; if (bytes > 1e6) { req.destroy(); resolve(null); } });
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null)); // client aborted mid-body
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { resolve(null); } });
  });
}

// `apply`: the applier (lib/apply.mjs createApplier). Without one POST /apply is a 404.
export function createServer({ statePath, indexPath, apply }) {
  // Any throw (corrupt state file, unwritable dir) → 500. Never let a failed
  // read turn into a truncating write, and never let it crash the server.
  return http.createServer(async (req, res) => {
    try { await handle(req, res, { statePath, indexPath, apply }); }
    catch (e) { console.error("state-server:", e?.message || e); send(res, 500, { error: "state unavailable" }); }
  });
}

// "<method> <exact url>" → handler(req, res, { statePath, indexPath, apply }).
const ROUTES = new Map([
  ["GET /health", (req, res) => send(res, 200, { ok: true })],
  ["GET /state", (req, res, { statePath }) => send(res, 200, readStore(statePath))],
  ["POST /state", postState],
  ["POST /apply", postApply],
  ["GET /", serveIndex],
  ["GET /index.html", serveIndex],
]);

async function handle(req, res, paths) {
  // Loopback-only guard: a browser on this machine can be induced to hit
  // 127.0.0.1 from any website (CSRF via no-preflight POST, DNS rebinding
  // with a foreign Host). Reject anything not addressed to loopback.
  const hostname = (req.headers.host || "").replace(/:\d+$/, "");
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    return send(res, 403, { error: "forbidden host" });
  }
  const route = ROUTES.get(`${req.method} ${req.url}`);
  if (route) return route(req, res, paths);
  send(res, 404, { error: "not found" });
}

// The JSON object a POST carries, or null once the refusal has been sent.
async function jsonBody(req, res) {
  // Require a JSON content-type: cross-origin JSON POSTs then need a CORS
  // preflight, which this server never approves.
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) {
    send(res, 415, { error: "content-type must be application/json" });
    return null;
  }
  const body = await readBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) { send(res, 400, { error: "bad body" }); return null; }
  return body;
}

// An application cannot be taken back, so this route is stricter than
// /state: the request must come from a script on the dashboard page itself.
// A browser sets Sec-Fetch-Site and a page cannot forge it; "none" (typed
// address, bookmark) and a missing header never accompany the page's fetch.
async function postApply(req, res, { apply }) {
  if (!apply) return send(res, 404, { error: "not found" });
  if (req.headers["sec-fetch-site"] !== "same-origin") return send(res, 403, { error: "apply only from the dashboard page" });
  const body = await jsonBody(req, res);
  if (!body) return;
  const answer = await apply(body);
  return send(res, answer.status, answer.body);
}

async function postState(req, res, { statePath }) {
  const body = await jsonBody(req, res);
  if (!body) return;
  const { map, error } = applyUpdate(readStore(statePath), body);
  if (error) return send(res, 400, { error });
  return send(res, 200, writeStore(statePath, map));
}

// The store with `body` applied ({ map }), or the 400 message ({ error }).
function applyUpdate(map, body) {
  if (body._meta && typeof body._meta === "object") {
    // Only the one known key, canonicalized (normalizeMeta). Keys already on
    // disk are preserved as-is by normalize() — this branch adds none.
    const meta = normalizeMeta(body._meta);
    if (!meta) return { error: "invalid _meta" };
    return { map: { ...map, _meta: { ...map._meta, ...meta } } };
  }
  if (isHttpUrl(body.url) && body.url.length <= MAX_URL_LENGTH && validatePatch(body.patch)) {
    return { map: mergeEntry(map, body.url, body.patch) };
  }
  return { error: "invalid patch" };
}

function serveIndex(req, res, { indexPath }) {
  // Framing is forbidden in send(), but any site could still open the page in
  // a popup on one click, and its lastVisit POST 4 s later clears every NEW
  // ribbon. The Dock, a bookmark or a typed address send "none", a reload
  // or in-page link "same-origin". Rejecting only "cross-site" let in any
  // page on another 127.0.0.1 port (a dev server): a site ignores the port,
  // so it is "same-site". No header = an old browser or a non-browser client.
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "none" && site !== "same-origin") {
    return send(res, 403, "Open the dashboard from the Dock or the address bar.", "text/plain");
  }
  try { return send(res, 200, readFileSync(indexPath, "utf8"), "text/html; charset=utf-8"); }
  catch { return send(res, 404, "Dashboard not generated yet. Run: node dashboard.mjs", "text/plain"); }
}

// Run directly: start the long-lived server on 127.0.0.1:7777.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = dirname(fileURLToPath(import.meta.url));
  const server = createServer({
    statePath: join(dir, "job-state.json"),
    indexPath: join(dir, "applications", "index.html"),
    apply: createApplier({ root: dir, statePath: join(dir, "job-state.json"), adapters: { djinni: { profile: ".djinni-profile", run: applyDjinni } } }),
  });
  // EADDRINUSE used to exit(1): under launchd KeepAlive that meant a respawn
  // every ~10 s, each one logging a line, for as long as the port was held.
  // Retry in-process instead (one log line), exit only on other errors.
  const RETRY_MS = 30_000;
  let busyLogged = false;
  server.on("error", (e) => {
    if (e.code !== "EADDRINUSE") { console.error(`state-server: ${e.message}`); process.exit(1); }
    if (!busyLogged) { busyLogged = true; console.error(`state-server: port ${PORT} already in use (another instance running?) — retrying every ${RETRY_MS / 1000} s`); }
    setTimeout(() => server.listen(PORT, HOST), RETRY_MS);
  });
  server.listen(PORT, HOST, () => console.log(`state-server: http://${HOST}:${PORT}/`));
}
