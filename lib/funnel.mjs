// The application funnel, server side: pure functions over job-state entries.
// The stage rules themselves (stageOf, the stamps) live in
// dashboard-client-core.cjs, shared with the page.

// Unread Djinni threads → the edits that mark their applications Replied.
// Only an applied entry that carries the thread id (stored when the Apply
// button sent it, lib/apply.mjs) and has no repliedAt yet: the thread stays
// unread across hourly runs, and the stamp must not move with each of them.
// A reply after "Rejected" was pressed is still a reply; the card stays Rejected.
export function repliedEdits(stateMap, unreadIds, nowIso) {
  const unread = new Set(unreadIds);
  const edits = [];
  for (const [url, e] of Object.entries(stateMap || {})) {
    if (url === "_meta" || e?.status !== "applied" || e.repliedAt) continue;
    if (typeof e.thread === "string" && unread.has(e.thread)) edits.push({ url, patch: { stamps: { repliedAt: nowIso } } });
  }
  return edits;
}
