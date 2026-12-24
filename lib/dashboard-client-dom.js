// DOM/network glue for the dashboard. Inlined into the generated HTML right
// AFTER dashboard-client-core.cjs, whose functions it uses as script-scope
// globals. Everything DOM-free lives in the core (and is unit-tested there);
// this layer only wires state, events and rendering together.
// ---- State client: server-backed with a localStorage fallback ----------
// When the state server (state-server.mjs) is reachable, job-state.json on disk
// is the source of truth. When it is not (page opened as bare file://, or the
// server is down), we fall back to localStorage and flag it in the header.
// NOTE: localStorage is per-origin. The mirror is written on http://127.0.0.1:7777;
// a file:// open of applications/index.html has its own empty store and will not
// see it — offline read-back only works on the server origin.
const STATUS_KEY = 'jobStatus';        // offline store + read mirror of the server: { url: {status,note} }
const DIRTY_KEY = 'jobStatusDirty';    // urls edited while offline — the only ones pushed on reconnect
const DIRTY_FIELDS_KEY = 'jobStatusDirtyFields';   // { url: ['note'|'status', …] } what was edited offline: a replay pushes only those fields
const OUTBOX_KEY = 'jobNoteOutbox';    // { url: note } sent with keepalive at unload — re-sent, note only, on the next load
let online = false;
let dirty = new Set();
let dirtyFields = {};
let outbox = {};
let state = { _meta: {} };             // mirror of the server store (or localStorage offline)

const entryOf = (url) => state[url] || {};
const statusOf = (url) => statusOfEntry(entryOf(url));

// Writes are serialized: two in-flight POSTs could otherwise resolve out of
// order and the older response clobber `state` (and the mirror) with stale data.
let queue = Promise.resolve();
const postState = (body) => (queue = queue.then(() => doPost(body), () => doPost(body)));
async function doPost(body) {
  const r = await fetch('/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) { const e = new Error('post failed ' + r.status); e.status = r.status; throw e; }
  state = await r.json();
  saveLocal();   // the ONE place the offline mirror is refreshed after a server write
  return state;
}

function loadLocal() {
  const out = { _meta: {} };
  for (const [url, v] of Object.entries(loadMap(STATUS_KEY))) {
    if (url === '_meta') { out._meta = v || {}; continue; }
    if (v && typeof v === 'object') out[url] = v;
  }
  return out;
}
function loadDirty() {
  try { const d = JSON.parse(localStorage.getItem(DIRTY_KEY) || '[]'); return Array.isArray(d) ? d : []; } catch { return []; }
}
// A stored map as a plain object; missing, corrupt or not a map → {}.
function loadMap(key) {
  try { const o = JSON.parse(localStorage.getItem(key) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
function saveLocal() {
  // Dirty list first and on its own: it is tiny and is what guarantees an
  // offline click is pushed later; the (large) mirror may hit the quota.
  try { localStorage.setItem(DIRTY_KEY, JSON.stringify([...dirty])); } catch {}
  try { localStorage.setItem(DIRTY_FIELDS_KEY, JSON.stringify(dirtyFields)); } catch {}
  try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox)); } catch {}
  try { localStorage.setItem(STATUS_KEY, JSON.stringify(state)); } catch {}   // quota / private mode
}

async function initState() {
  const local = loadLocal(), savedDirty = loadDirty();
  // Restored up front so saveLocal (inside postState) always persists the real
  // remaining list — never an empty one — while patches are still being pushed.
  dirty = new Set(savedDirty);
  dirtyFields = loadMap(DIRTY_FIELDS_KEY);
  outbox = loadMap(OUTBOX_KEY);
  let fetched = false;   // `state` is the server's store
  try {
    // 3 s: a server that accepts and then says nothing left every status click waiting.
    const ok = await fetch('/health', { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error('offline');
    online = true;
    // A 500 here (corrupt job-state.json) must go down the offline path, not
    // become `state` and get mirrored over the real cached statuses.
    state = await fetch('/state').then((r) => { if (!r.ok) throw new Error('state ' + r.status); return r.json(); });
    fetched = true;
    await pushOfflinePatches(local, savedDirty);
    await resendOutbox();
    carryLastVisit(local);
    // Keep the cache as a read mirror of the server store so an offline reload
    // renders real statuses instead of a blank slate; `dirty` is now empty.
    saveLocal();
  } catch {
    // Offline: fall back to the cached store; `dirty` still holds every url not
    // yet pushed. Lost after the server's store was read (the push loop hit a
    // network error): that store is the newer one, but the edits not pushed yet
    // live only in the cache saveLocal is about to overwrite.
    if (fetched) overlayUnpushed(local); else state = local;
    saveLocal();
    markOffline();
  }
}

// A 4xx is the server rejecting THIS patch, not the server being gone.
const rejected = (e) => e.status >= 400 && e.status < 500;

// Push edits made while offline (dirty urls only — the cache mirrors the
// whole store, so blindly replaying it would resurrect server deletions).
// Each url leaves `dirty` as it lands, so a network failure on patch N+1
// keeps N+1.. on disk for the next reconnect.
async function pushOfflinePatches(local, savedDirty) {
  for (const body of offlinePatches(local, savedDirty, dirtyFields)) {
    const fields = dirtyFields[body.url];
    dirty.delete(body.url); delete dirtyFields[body.url];
    try { await postState(body); }
    catch (e) {
      // The server rejected this one patch: drop it, say so, keep going.
      // Only a network failure means we are really offline.
      if (rejected(e)) { flash(`not saved — server rejected an offline edit (${e.status})`); continue; }
      dirty.add(body.url);
      if (fields) dirtyFields[body.url] = fields;
      throw e;
    }
  }
}

// Notes sent at unload: re-sent as note-only patches, so a keepalive that
// never landed is not lost — and one that did cannot roll back a status
// set since (closed-check), as a full-override replay of the mirror would.
async function resendOutbox() {
  for (const [url, note] of Object.entries(outbox)) {
    try { await postState({ url, patch: { note } }); }
    catch (e) { if (!rejected(e)) throw e; }
    delete outbox[url];
  }
}

// What the server has not been given yet (dirty fields, outbox notes, the
// offline visit), laid over its store. Nothing is marked dirty: it all is already.
function overlayUnpushed(local) {
  for (const { url, patch } of offlinePatches(local, [...dirty], dirtyFields)) stageLocal(url, patch, { markDirty: false });
  for (const [url, note] of Object.entries(outbox)) stageLocal(url, { note }, { markDirty: false });
  carryLastVisit(local);
}

// _meta is not in the dirty list: carry an offline lastVisit forward if newer.
// In memory only: markFreshness reads it right after `ready`, and the 4 s
// advanceLastVisit persists a value >= this one. (A POST here that failed
// would let saveLocal in initState overwrite the offline visit with the server's.)
function carryLastVisit(local) {
  const lv = local?._meta?.lastVisit;
  if (lv && Date.parse(lv) > (Date.parse(state._meta?.lastVisit) || 0)) state._meta = { ...state._meta, lastVisit: lv };
}

// Transient warning in the header (same spot as the offline badge), auto-hides.
function flash(msg) {
  const h = document.querySelector('header .meta');
  if (!h) return;
  const el = document.createElement('span');
  el.className = 'flash'; el.textContent = msg;   // own class: must not trip markOffline's .offline guard
  h.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function markOffline() {
  online = false;
  const h = document.querySelector('header .meta');
  if (h && !h.querySelector('.offline')) h.insertAdjacentHTML('beforeend', '<span class="offline">offline — not saved to disk</span>');
}

// The ages were written when the page was built; it may be opened a day later.
for (const t of document.querySelectorAll('.posted time[data-kind]')) t.textContent = ageLabel(t.dataset.kind, t.dateTime) || t.textContent;
// Every write awaits this so a click during the /health probe cannot clobber
// the offline cache before initState has decided online/offline.
const ready = initState();

async function patchEntry(url, patch) {
  await ready;
  // A newer note supersedes the one queued at an earlier unload: left in the
  // outbox, it was re-sent on the next load over this one.
  if ('note' in patch) delete outbox[url];
  if (online) {
    // The server can die mid-session; losing the click silently is worse than
    // degrading — fall back to localStorage and show the offline badge.
    try { await postState({ url, patch }); return; }
    catch (e) {
      // Rejected: drop it instead of going offline and re-queuing it forever.
      if (rejected(e)) { flash(`not saved — server rejected the change (${e.status})`); return; }
      markOffline();
    }
  }
  stageLocal(url, patch);
  saveLocal();
}
// Mirror mergeEntry locally so offline edits round-trip (the core holds the
// one merge implementation, shared with the server). The caller saves.
// `markDirty: false` only updates the mirror: the edit reached the server.
function stageLocal(url, patch, { markDirty = true } = {}) {
  const merged = mergeEntryLocal(state[url], patch);
  if (merged) state[url] = merged; else delete state[url];
  if (markDirty) {
    // A url already dirty with no fields came from an older build: it keeps pushing both.
    const both = dirty.has(url) && !dirtyFields[url];
    dirty.add(url);
    if (!both) dirtyFields[url] = [...new Set([...(dirtyFields[url] || []), ...patchFields(patch)])];
  }
}

function copyCover(i, btn){
  // buildApplication puts a zero-width space after the #s of any heading-like
  // line so it cannot read as Markdown; invisible on the card, but it would
  // travel into the pasted email. Strip it: the clipboard gets the letter as written.
  const t = document.getElementById('cover'+i).innerText.replace(/\u200b/g, '');
  const live = btn.nextElementSibling;   // sr-only role=status sibling: announces without renaming the button
  // No clipboard API (a non-secure context) must land on "Copy failed", not on
  // a TypeError thrown inside the onclick that leaves the status silent.
  (navigator.clipboard?.writeText(t) ?? Promise.reject(new Error('clipboard unavailable')))
    .then(()=>{ live.textContent='Copied'; })
    .catch(()=>{ live.textContent='Copy failed'; })
    .finally(()=>setTimeout(()=>live.textContent='',1500));
}

// ---- Apply ------------------------------------------------------------
// One click = one application, sent by the state server through the board's
// own form (lib/apply.mjs). The card says what the server answered; only a
// confirmed send turns it Applied.
const APPLY_TEXT = {
  applied: 'Applied ✓',
  'already-applied': 'Already applied',
  questions: 'Employer questions — apply on the site',
  external: 'Applies on the company site',
  closed: 'Vacancy is closed',
  gone: 'Page not found — nothing sent; the closed check will decide',
  'logged-out': 'Session expired — run `node login.mjs djinni`',
  busy: 'Browser busy — try again in a minute',
  unrecognized: 'No apply form found — nothing sent',
  unverified: 'Sent? Check the site',
  'dry-run': 'Dry run — nothing sent',
};
// The server waits up to 60 s for the browser profile and bounds a send at 90 s.
const APPLY_TIMEOUT_MS = 180000;
async function applyJob(card, btn){
  if (btn.disabled) return;
  const out = card.querySelector('.apply-result');
  const label = btn.querySelector('.apply-label');
  const message = card.querySelector('pre').innerText.replace(/\u200b/g, '').trim();
  if (!message) { out.textContent = 'Letter is empty'; return; }
  if (message.length > MESSAGE_MAX) { out.textContent = 'Letter is longer than ' + MESSAGE_MAX + ' characters'; return; }
  btn.disabled = true; label.textContent = 'Sending…'; out.textContent = '';
  let text;
  try {
    const r = await fetch('/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: card.dataset.url, message }), signal: AbortSignal.timeout(APPLY_TIMEOUT_MS) });
    const body = await r.json().catch(() => ({}));
    if (r.ok) {
      // Only this card's entry: the answer carries the whole store, and taking
      // it all would overwrite edits made offline that are still waiting to be pushed.
      if (body.state) {
        const entry = body.state[card.dataset.url];
        if (entry) state[card.dataset.url] = entry; else delete state[card.dataset.url];
        saveLocal();
      }
      text = APPLY_TEXT[body.outcome] || 'Unexpected answer — check the site';
    } else if (r.status >= 500) text = 'Server error — check the site before trying again';   // it may have failed after the send
    else text = 'Not sent — ' + (body.error || 'refused (' + r.status + ')');
  } catch (e) {
    // A timeout is not a refusal: the send may be under way.
    text = e && e.name === 'TimeoutError' ? 'No answer — check the site before trying again' : 'Not sent — state server unreachable';
  }
  label.textContent = 'Apply'; btn.disabled = false; out.textContent = text;
  renderAll(); applyFilter();
}

// A board the tool must not reply on (APPLY_OPEN_HASH): the click copies the
// letter as it stands on the card and opens the vacancy at the board's own
// reply form. Nothing is sent from here; the owner pastes, attaches, sends,
// and presses "Mark applied".
async function openApply(card, btn){
  if (btn.disabled) return;   // a second click while the first is copying would open a second tab
  const out = card.querySelector('.apply-result');
  const message = card.querySelector('pre').innerText.replace(/\u200b/g, '').trim();
  if (!message) { out.textContent = 'Letter is empty'; return; }
  // The copy first, while this tab still has the focus the clipboard needs;
  // it takes milliseconds, well inside the click's permission to open a tab.
  let u;
  try { u = new URL(card.dataset.url); u.hash = APPLY_OPEN_HASH[card.dataset.source]; }
  catch { out.textContent = 'Bad vacancy link — use Open job ↗ and Copy letter'; return; }
  btn.disabled = true;
  const copied = await (navigator.clipboard?.writeText(message) ?? Promise.reject(new Error('clipboard unavailable'))).then(() => true, () => false);
  const tab = window.open(u.href, '_blank');
  btn.disabled = false;
  if (tab) tab.opener = null;
  out.textContent = !tab ? (copied ? 'Letter copied — the browser blocked the new tab: use Open job ↗' : 'The browser blocked the new tab: use Open job ↗ and Copy letter')
    : copied ? 'Letter copied — paste it into the form, attach your resume and press Send'
    : 'Form opened — the letter was not copied: use Copy letter';
  autoStatus(card, 'viewed');
}

function renderCard(card){
  const url = card.dataset.url;
  const st = statusOf(url);
  const e = entryOf(url);
  card.classList.toggle('viewed', st === 'viewed');
  card.classList.toggle('closed', st === 'closed');
  card.classList.toggle('applied', st === 'applied');
  // The visible cues for these two states are a colour, a border and a CSS
  // ::after — none of which reach the accessibility tree. Mirror the state as
  // real text inside the heading.
  // An Applied card also says how far the application got ("no answer" is
  // read off the dates on every draw, never stored).
  const stage = stageOf(e);
  if (stage) card.dataset.stage = stage; else delete card.dataset.stage;
  const cue = card.querySelector('.card-status');
  if (cue) cue.textContent = st === 'new' ? '' : ', ' + st + (stage && stage !== 'applied' ? ' — ' + STAGE_TEXT[stage] : '');
  const row = card.querySelector('.stage-row');
  if (row) {
    row.hidden = !stage;
    row.querySelectorAll('.stage-seg button').forEach((b) => setPressed(b, !!(stage && e[b.dataset.stage + 'At'])));
    row.querySelector('.stage-line').textContent = stage ? stageLine(e) : '';
  }
  card.querySelectorAll('.status-seg button').forEach((b) => setPressed(b, b.dataset.status === st));
  card.querySelectorAll('.apply-send, .apply-open, .apply-done').forEach((b) => { b.hidden = st === 'applied' || st === 'closed'; });
  const ta = card.querySelector('.note'); if (ta && document.activeElement !== ta) ta.value = e.note || '';
  const dot = card.querySelector('.note-has'); if (dot) dot.hidden = !(e.note && e.note.length);
}

async function setStatus(card, status){
  await patchEntry(card.dataset.url, { status });
  renderAll(); applyFilter();
}
// A stage button: sets its stamp, or takes it back when it was set.
async function setStage(card, stage){
  await patchEntry(card.dataset.url, stagePatch(entryOf(card.dataset.url), stage, new Date().toISOString()));
  renderAll(); applyFilter();
}
const STAGE_TEXT = { replied: 'replied', interview: 'interview', offer: 'offer', rejected: 'rejected', noanswer: 'no answer' };
// "applied 3 d ago → replied today": every step taken, in ladder order.
function stageLine(e){
  return ['applied'].concat(STAGES).filter((s) => e[s + 'At']).map((s) => ageLabel(s, e[s + 'At'])).filter(Boolean).join(' → ');
}
// Applied cards follow the others, the ones waiting for the owner's move
// first (stageRank), then the oldest application. Real DOM order, so the
// keyboard and a screen reader meet the cards as they are shown; the other
// cards keep the order the page was built in (by relevance). `cards` itself
// stays in build order: cardViews and showMatchingCards index into it.
function orderCards(){
  const list = cards[0] && cards[0].parentNode;
  if (!list) return;
  const key = (card) => {
    const e = entryOf(card.dataset.url), stage = card.dataset.url ? stageOf(e) : null;
    return stage ? [1, stageRank(stage), Date.parse(e.appliedAt || '') || 0] : [0, 0, 0];
  };
  const wanted = cards.map((card, i) => ({ card, i, k: key(card) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2] || a.i - b.i).map((x) => x.card);
  const now = [...list.querySelectorAll('.card')];
  if (wanted.every((card, i) => card === now[i])) return;
  // Moving a node drops the focus inside it: a stage button pressed with the
  // keyboard must still hold it after its card has moved (WCAG 2.4.3).
  const focused = document.activeElement;
  const anchor = document.getElementById('no-match');
  for (const card of wanted) list.insertBefore(card, anchor);
  if (focused && focused !== document.activeElement && focused.focus && list.contains(focused)) focused.focus();
}
// A write's answer is the whole store (doPost), so it may carry another tab's
// edits to cards other than the clicked one: draw them all.
function renderAll(){ cards.forEach(renderCard); orderCards(); }
// Auto-status never reopens a board-closed card, nor un-applies an applied one.
async function autoStatus(card, status){ const st = statusOf(card.dataset.url); if (st === 'closed' || st === 'applied') return; await setStatus(card, status); }

// A note saved only on blur was lost to Cmd-W or a reload mid-typing: blur is
// not reliably fired on unload, and a fetch started then is aborted. So typing
// also saves after a pause, and pagehide flushes whatever is still pending.
const NOTE_PAUSE_MS = 1500;
const pendingNotes = new Map();   // url → { ta, timer }
function noteInput(card, ta){
  const url = card.dataset.url;
  const p = pendingNotes.get(url); if (p) clearTimeout(p.timer);
  pendingNotes.set(url, { ta, timer: setTimeout(() => saveNote(card, ta.value), NOTE_PAUSE_MS) });
}
// Unload: stage every pending note first, then send it with keepalive, the one
// fetch the browser lets outlive the page. Online, the note goes to the outbox
// (re-sent note-only on the next load, in case the request never lands), NOT
// the dirty list: a dirty url replays the whole mirrored entry, so a note saved
// as the tab closed rolled back a status set later (closed → viewed).
function flushNotes(){
  for (const [url, { ta, timer }] of pendingNotes) {
    clearTimeout(timer);
    const note = ta.value.trim().slice(0, NOTE_MAX);
    if (note === (entryOf(url).note || '')) continue;
    stageLocal(url, { note }, { markDirty: !online });
    delete outbox[url];   // offline: the dirty push carries this newer note
    if (online) {
      outbox[url] = note;
      try { fetch('/state', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, patch: { note } }) }).catch(() => {}); } catch {}
    }
  }
  pendingNotes.clear();
  saveLocal();
}
if (typeof addEventListener === 'function') addEventListener('pagehide', flushNotes);

async function saveNote(card, value){
  const p = pendingNotes.get(card.dataset.url);
  if (p) { clearTimeout(p.timer); pendingNotes.delete(card.dataset.url); }
  const note = value.trim().slice(0, NOTE_MAX);   // the server's note limit (dashboard-client-core.cjs)
  if (note === (entryOf(card.dataset.url).note || '')) return;   // blur without a change: no POST
  await patchEntry(card.dataset.url, { note }); renderAll();
}

// Cards are server-rendered above this inline script and never added at
// runtime: query the DOM once, before init() so pre-`ready` clicks see them.
const cards = [...document.querySelectorAll('.card')];
// The header's status buttons (dashboard.mjs), read once like the cards: the
// list used to be hard-coded at three sites below.
const statuses = [...document.querySelectorAll('.filter-seg button')].map((b) => b.dataset.filter);

function markFreshness() {
  const lastVisit = (state._meta && state._meta.lastVisit) || '';
  cards.forEach((card) => {
    const fresh = isNew(card.dataset.generated, lastVisit);
    card.classList.toggle('fresh', fresh);
    if (fresh) {
      if (!card.querySelector('.ribbon')) card.querySelector('.titles h2').insertAdjacentHTML('beforeend', ' <span class="ribbon" lang="en">NEW</span>');
    } else {
      const r = card.querySelector('.ribbon'); if (r) r.remove();
    }
  });
}

async function advanceLastVisit() {
  await ready;
  const seenIso = visitedUpTo(cards.map((c) => c.dataset.generated), state._meta && state._meta.lastVisit);
  if (online) { try { await postState({ _meta: { lastVisit: seenIso } }); } catch {} }
  else { state._meta = { ...state._meta, lastVisit: seenIso }; saveLocal(); }
}

let query = '';
// Multi-select filters: empty Set === "All". Clicking a chip toggles it, "All" clears.
// Default New + Viewed: the radar is usually quiet (New 0), and an empty board
// on open reads as broken; Closed stays hidden until both tabs are deselected.
const srcSel = new Set(), statusSel = new Set(['new', 'viewed']);
// .active drives the styling, aria-pressed tells AT the same thing.
function setPressed(b, on){ b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
function toggleSel(sel, v){ if (v === 'all') sel.clear(); else if (!sel.delete(v)) sel.add(v); }
function syncSeg(sel, selector, attr){
  document.querySelectorAll(selector).forEach((b)=>{
    const v = b.dataset[attr];
    setPressed(b, v === 'all' ? sel.size === 0 : sel.has(v));
  });
}
const FILTERS_KEY = 'jobFilters2';     // filter selection survives reloads (localStorage, per-browser); v2 = reset once for the New+Viewed default
function saveFilters(){
  try { localStorage.setItem(FILTERS_KEY, JSON.stringify({ status: [...statusSel], src: [...srcSel], query })); } catch {}
}
function restoreFilters(){
  let f; try { f = JSON.parse(localStorage.getItem(FILTERS_KEY) || 'null'); } catch {}
  if (!f || typeof f !== 'object') return;
  // Only statuses / sources with a header button (dashboard.mjs): a saved filter
  // for a removed one (or a board whose last package was archived) would show an
  // empty board with no pressed chip.
  const srcs = [...document.querySelectorAll('.src-seg button')].map((b)=>b.dataset.src);
  statusSel.clear(); (f.status || []).filter((v)=>statuses.includes(v)).forEach((v)=>statusSel.add(v));
  srcSel.clear(); (f.src || []).filter((v)=>srcs.includes(v)).forEach((v)=>srcSel.add(v));
  query = (f.query || '').trim().toLowerCase();
  const q = document.getElementById('q'); if (q) q.value = query;
  syncSeg(statusSel, '.filter-seg button', 'filter');
  syncSeg(srcSel, '.src-seg button', 'src');
}
let queryTimer;
function setQuery(v){ query = v.trim().toLowerCase(); clearTimeout(queryTimer); queryTimer = setTimeout(applyFilter, 120); }
function setSource(src){ toggleSel(srcSel, src); syncSeg(srcSel, '.src-seg button', 'src'); applyFilter(); }

// One view per card for the core's matchers, and the card count per tab.
function cardViews(){
  const counts = {};   // every tab counted; only those with a header button show a count
  const views = cards.map((card) => {
    const st = statusOf(card.dataset.url);
    const view = { status: st, tier: card.dataset.tier || 'match', source: card.dataset.source, search: card.dataset.search || '', detailsOpen: !!card.querySelector('details[open]') };
    const tab = tabOf(view);
    counts[tab] = (counts[tab] || 0) + 1;
    return view;
  });
  return { views, counts };
}

// A board's chip shows only while it has cards in the selected status tabs,
// or while it is selected: a pressed chip never vanishes under the user, the
// no-match message explains the empty list and one click clears it.
function syncSourceChips(views){
  const present = sourcesShown(views, [...statusSel]);
  const chips = [...document.querySelectorAll('.src-seg button')];
  const allChip = chips.find((b) => b.dataset.src === 'all');
  for (const b of chips) {
    const src = b.dataset.src;
    if (src === 'all') continue;
    const hide = !present.has(src) && !srcSel.has(src);
    // Deselecting a chip with the keyboard can hide it: hand focus to All
    // (always shown) first, or it drops to <body> and the next Tab restarts at
    // the top of the page (WCAG 2.4.3, as for cards below).
    if (hide && b === document.activeElement && allChip && allChip.focus) allChip.focus();
    b.hidden = hide;
  }
}

// Shows the cards that match the filters; → how many are shown.
function showMatchingCards(views){
  const filters = { statusSel: [...statusSel], srcSel: [...srcSel], query };
  let shown = 0;
  cards.forEach((card, i) => {
    const show = cardMatches(views[i], filters);
    // Moving focus out BEFORE hiding: a filter that hides the card holding
    // focus used to drop it on <body>, so the next Tab restarted at the top of
    // the page (WCAG 2.4.3).
    if (!show && card.contains(document.activeElement)) {
      const q = document.getElementById('q');
      if (q && q.focus) q.focus();
      else if (document.activeElement.blur) document.activeElement.blur();
    }
    card.style.display = show ? '' : 'none';
    if (show) shown++;
  });
  return shown;
}

function showCounts(counts, shown){
  for (const k of statuses) { const el = document.getElementById('cnt-'+k); if (el) el.textContent = counts[k] || 0; }
  const shownEl = document.getElementById('shown'); if (shownEl) shownEl.textContent = shown + ' jobs shown';   // sr-only role=status in the header: announces filter results
  // …and say it on screen too: filtering everything away left <main> simply
  // blank, with the sr-only counter as the only sign anything had happened.
  const noMatch = document.getElementById('no-match');
  if (noMatch) noMatch.hidden = !(cards.length && shown === 0);
}

function applyFilter(){
  const { views, counts } = cardViews();
  syncSourceChips(views);
  showCounts(counts, showMatchingCards(views));
  saveFilters();
}
function setFilter(filter){ toggleSel(statusSel, filter); syncSeg(statusSel, '.filter-seg button', 'filter'); applyFilter(); }

// ---- Theme ------------------------------------------------------------
// System preference by default; the header button pins light/dark on <html>
// (data-theme, persisted) — an inline <head> script re-applies it before paint.
const THEME_KEY = 'jobTheme';
function currentTheme(){
  const pinned = document.documentElement.dataset.theme;
  if (pinned) return pinned;
  return (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
}
function syncThemeButton(){
  const b = document.getElementById('theme'); if (!b) return;
  const dark = currentTheme() === 'dark';
  b.setAttribute('aria-pressed', dark ? 'true' : 'false');   // toggle button: label and name stay "Dark" (WCAG 2.5.3), aria-pressed carries the state
}
function toggleTheme(){
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch {}
  syncThemeButton();
}

(async function init(){
  syncThemeButton();
  await ready;
  renderAll();
  markFreshness();
  restoreFilters();
  applyFilter();
  setTimeout(advanceLastVisit, 4000);
})();
