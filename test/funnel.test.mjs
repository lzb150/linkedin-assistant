// The application funnel's server-side pure functions (lib/funnel.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { repliedEdits } from "../lib/funnel.mjs";

const now = "2026-12-23T09:00:00.000Z";

test("repliedEdits: only applied entries whose thread is unread and not yet replied", () => {
  const map = {
    _meta: {},
    a: { status: "applied", thread: "1" },
    b: { status: "applied", thread: "2", repliedAt: "2026-12-20T00:00:00.000Z" },     // already known: the stamp never moves
    c: { status: "applied", thread: "3", rejectedAt: "2026-12-19T00:00:00.000Z" },    // a reply after a refusal still counts
    d: { status: "viewed", thread: "4" },
    e: { status: "applied" },
  };
  assert.deepEqual(repliedEdits(map, ["1", "2", "3", "4", "9"], now), [
    { url: "a", patch: { stamps: { repliedAt: now } } },
    { url: "c", patch: { stamps: { repliedAt: now } } },
  ]);
  assert.deepEqual(repliedEdits(map, [], now), []);
  assert.deepEqual(repliedEdits({ _meta: { thread: "1", status: "applied" } }, ["1"], now), []);
});
