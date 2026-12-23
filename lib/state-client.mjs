// job-state.json for the scheduled scripts (closed-check, djinni-check): the
// state server's copy while it is up, else the file.
import { readStore, readStoreOrExit, writeStore, mergeEntry, STATE_SERVER_URL } from "./job-state.mjs";
import { discardBody } from "./sources/html.mjs";

// The dashboard edits job-state.json through the state server (POST /state:
// one read-modify-write per request, serialised on its event loop), and the
// scripts used to write the file beside it — a click landing in the
// microseconds between a script's read and its write was lost. So while the
// server answers GET /health, every edit goes through it, one POST each with
// the payload a dashboard click sends, and the file is never written from the
// script. A server that is down (launchd restarting it) takes the direct path,
// as before; one that goes away mid-run flips to it with a line in the log.
//   read(reason)      → the store as it is NOW. An unreadable file ends the
//                       process with `reason` (exitOnCorrupt), or throws.
//   save(map, edits)  → a batch of edits — [{ url, patch }], each the payload a
//                       dashboard click sends — into the store: one POST each
//                       through the server, or merged into the fresh `map` and
//                       written once.
export async function createStateClient({ statePath, serverUrl = STATE_SERVER_URL, log, exitOnCorrupt = true }) {
  let viaServer = await (async () => {
    try {
      const res = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(1000) });
      await discardBody(res);
      return res.status === 200;
    } catch { return false; }
  })();
  async function serverRead() {
    const res = await fetch(`${serverUrl}/state`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) { await discardBody(res); throw new Error(`GET /state ${res.status}`); }
    return res.json();
  }
  async function serverPatch(url, patch) {
    const res = await fetch(`${serverUrl}/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, patch }), signal: AbortSignal.timeout(5000) });
    await discardBody(res);
    if (!res.ok) throw Object.assign(new Error(`POST /state ${res.status}`), { status: res.status });
  }
  const direct = (e) => { viaServer = false; log(`  · state server went away (${e.message}) — writing job-state.json directly`); };

  async function read(reason) {
    if (viaServer) { try { return await serverRead(); } catch (e) { direct(e); } }
    return exitOnCorrupt ? readStoreOrExit(statePath, reason) : readStore(statePath);
  }
  async function save(map, edits) {
    if (!edits.length) return;
    if (viaServer) { try { return await saveViaServer(edits); } catch (e) { direct(e); } }
    for (const { url, patch } of edits) map = mergeEntry(map, url, patch);
    writeStore(statePath, map);
  }
  // One POST per edit. A 4xx is the server refusing THAT edit (a legacy key that
  // is no http url), not the server being gone: it is skipped and counted. Read
  // as an outage, it flipped the run to writing the file directly, over whatever
  // the server had saved meanwhile. Anything else throws, for the direct path.
  async function saveViaServer(edits) {
    let rejected = 0;
    for (const { url, patch } of edits) {
      try { await serverPatch(url, patch); }
      catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; rejected++; }
    }
    if (rejected) log(`  · state server rejected ${rejected} edit(s) — left as they are`);
  }
  return { read, save };
}
