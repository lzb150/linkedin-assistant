// Pure per-thread decisions for check.mjs (the inbox scanner has no browserless
// test path, so the logic that decides what a thread IS lives here).
import { createHash } from "node:crypto";

// The /thread/<id> segment of a LinkedIn url, or undefined.
export const threadIdIn = (url) => String(url || "").match(/thread\/([^/?#]+)/)?.[1];

// Stable id from the thread url — the /thread/<id> segment only (query/hash
// must not leak into the seen key). URL-less fallback hashes name + the OLDEST
// bubble (not the first of the last-12 window, which shifts as replies arrive).
export function threadIdFrom(url, name, oldest) {
  return threadIdIn(url) ?? `name:${createHash("sha1").update(`${name}\n${oldest}`).digest("hex").slice(0, 12)}`;
}

// seen.json key for the thread's current state: thread id + a hash of `state`
// (see threadState). A bare thread id buried every later reply in an
// already-drafted thread as "already processed" (2026-09-25: a recruiter's
// follow-up in a thread drafted on 09-16 got no draft and no banner). Legacy
// bare-id entries stop matching, so such a thread is processed once more when
// next unread (SCAN_ALL still honours them, see check.mjs).
export function messageKey(threadId, state) {
  return `${threadId}#${createHash("sha1").update(String(state || "")).digest("hex").slice(0, 12)}`;
}

// What identifies "the newest message they sent" in an opened thread.
// `items` = the thread's message list items in order, { incoming, text }.
//   state   — incoming count + newest incoming text, for messageKey. Only
//             THEIR messages count: the newest item is often your own reply,
//             which under SCAN_ALL re-drafted every answered thread. The count
//             makes an image-only follow-up (empty text) a new state too.
//   snippet — newest non-empty incoming text, for the banner and the draft.
// No incoming item at all (selector drift) falls back to every item, so the
// key still moves with the thread instead of freezing on the thread id.
const theirs = (items) => {
  const incoming = items.filter((i) => i.incoming);
  return incoming.length ? incoming : items;
};
export function threadState(items) {
  const pool = theirs(items);
  return {
    state: `${pool.length}\n${pool.at(-1)?.text ?? ""}`,
    snippet: pool.findLast((i) => i.text)?.text ?? "",
  };
}

// The text the scorer, the job filter and the draft's quote see: THEIR last
// 12 messages. Your own replies used to be in it — "attached my resume, rate
// $40/h, Playwright/TypeScript" scored a recruiter's "thanks, I will get back
// to you" as a relevant job message and drafted a reply to it. No incoming
// item at all (selector drift) falls back to every item, like threadState.
export function threadText(items) {
  const pool = theirs(items);
  return pool.slice(-12).map((i) => i.text).filter(Boolean).join("\n");
}

// Did the click land on THIS card's thread? The card's own href (`wantId`) is
// the ground truth; without one (cards carry no link since ~2026-09-15), a url
// change counts — and an unchanged url only when the card was already the
// active one (`wasActive`). "Card 0 may keep its url" used to count too: a
// click that did nothing then read whatever thread was open (a lower one
// LinkedIn auto-opened, or none at all) under card 0's name. An auto-opened
// thread whose card is not marked active is scanned on its own instead
// (unreadVerdict's scanOpenFirst).
export function threadOpened({ wantId, url, before, wasActive = false }) {
  return wantId ? url.includes(wantId) : (url !== before || wasActive);
}

// What to do with an opened thread. `markSeen` = suppress it for the seen TTL.
//   already  — processed on an earlier run (re-stamp so the TTL is "last seen")
//   retry    — extraction failed OR no message bubbles at all: an opened thread
//              always has one, so zero is selector drift, not content. Leave it
//              unseen so the next run retries instead of burying it for 90 days.
//   not-job  — bubbles exist but the text is not a job message
//   process  — score it and maybe draft a reply
export function threadOutcome({ bubbleCount, text, extractFailed, alreadySeen, isJob }) {
  if (alreadySeen) return { action: "already", markSeen: true };
  if (extractFailed || bubbleCount === 0) return { action: "retry", markSeen: false };
  if (!text || !isJob) return { action: "not-job", markSeen: true };
  return { action: "process", markSeen: false };
}

// What the unread list has settled into. Runs INSIDE the page (Playwright
// serializes it: no reference to anything in this module; `document` and
// `location` are the page's, injectable for the unit test). `S` = check.mjs's
// SEL table, plus `ignoreThread` for the follow-up wait once the url flipped.
//   thread — LinkedIn auto-opened a thread (the url); the list may still be rendering
//   cards  — at least one conversation card
//   empty  — the empty state: LinkedIn's English "No unread messages" text, or,
//            in any UI language, a rendered list container with no row (<li>)
//            at all but some text in it, held unchanged for EMPTY_HOLD_MS with
//            no loader in it. The English text used to be the only signal, so
//            under any other UI language every 0-unread run sat out both waits
//            and then read as selector drift. A drifted card class still
//            renders rows, so it does not pass as empty; a blank or skeleton
//            container (no text yet) keeps waiting; and so does a loading or
//            error placeholder ("Loading", "Something went wrong"), which is
//            text with no row too — read as empty, it skipped the unread scan
//            and still stamped the heartbeat. The hold is kept on the list
//            element itself: the predicate is re-run per poll and has no state.
//   null   — nothing yet
export function listSettled(S, { document: doc = document, location: loc = location, now = Date.now() } = {}) {
  const EMPTY_HOLD_MS = 2000;
  if (!S.ignoreThread && loc.pathname.includes("/messaging/thread/")) return "thread";
  if (doc.querySelector(S.conversationCard)) return "cards";
  const lists = [...doc.querySelectorAll(S.conversationList)];
  if (lists.some((e) => e.innerText.includes(S.emptyUnread))) return "empty";
  const text = lists.map((e) => e.innerText.trim()).join("\n");
  if (!text || lists.some((e) => e.querySelector("li, [aria-busy='true'], [role='progressbar'], [role='alert']"))) return null;
  const host = lists[0];
  if (host.unreadEmptyText !== text) { host.unreadEmptyText = text; host.unreadEmptySince = now; }
  return now - host.unreadEmptySince >= EMPTY_HOLD_MS ? "empty" : null;
}

// How to read the unread list once it has settled. `cards` = listed cards (on
// ?filter=unread every one is unread); `autoOpened` = LinkedIn opened the first
// thread on load (url is a thread); `openListed` = that thread's id is still
// among the cards — when it is not, the filtered list has already dropped it as
// read, so it counts as one more and an empty list is then not drift.
//   unreadCount   — drives the Dock badge
//   counted       — the inbox was really counted; only then may the badge be written
//   drift         — a rendered list with no cards, no empty-state text and no open
//                   thread: the card selector has probably drifted
//   scanOpenFirst — scan the already-open thread before the cards (it is unlisted,
//                   and opening it marked it read: this run is the last chance)
// SCAN_ALL walks the unfiltered list and leaves the badge alone.
// `openListed` has no default on purpose: the one caller always computes it,
// and a default of true would quietly report openDropped as false for any
// future caller that forgot it — the opposite of the safe answer.
export function unreadVerdict({ cards, autoOpened, openListed, emptyState, listFound, scanAll }) {
  if (scanAll) return { unreadCount: 0, counted: false, drift: false, scanOpenFirst: false };
  const openDropped = autoOpened && !openListed;
  return {
    unreadCount: cards + (openDropped ? 1 : 0),
    ...listReading({ cards, autoOpened, emptyState, listFound }),
    scanOpenFirst: openDropped,
  };
}

// { counted, drift } for a found list: counted when it shows cards, the empty
// state or an auto-opened thread; drift when it shows none of the three.
function listReading({ cards, autoOpened, emptyState, listFound }) {
  return {
    counted: listFound && (cards > 0 || emptyState || autoOpened),
    drift: listFound && cards === 0 && !emptyState && !autoOpened,
  };
}
