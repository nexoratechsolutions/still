import assert from "node:assert/strict";
import { test } from "node:test";

import { AreaTracker, areaStatus, type AreaMember } from "../src/runtime/area.js";

const m = (id: string, lastSeenMs: number): AreaMember => ({ id, lastSeenMs });

// ---------- areaStatus: pure snapshot evaluation ----------

test("areaStatus: empty members never breach and have no deadline", () => {
  for (const quorum of [1, 3]) {
    assert.deepEqual(areaStatus([], 10_000, 1_000, quorum), {
      silentIds: [],
      isAreaOutage: false,
      nextDeadlineMs: null,
    });
  }
});

test("areaStatus: quorum breach when enough members are silent", () => {
  // now=10000, timeout=1000: a (2000ms idle) and b (1500ms) silent, c (500ms) alive.
  const members = [m("a", 8_000), m("b", 8_500), m("c", 9_500)];
  const s = areaStatus(members, 10_000, 1_000, 2);
  assert.deepEqual(s.silentIds, ["a", "b"]);
  assert.equal(s.isAreaOutage, true);
  // Deadline comes from the sole alive member: 9500 + 1000.
  assert.equal(s.nextDeadlineMs, 10_500);
  // Pure: input snapshot untouched.
  assert.deepEqual(members, [m("a", 8_000), m("b", 8_500), m("c", 9_500)]);
});

test("areaStatus: partial silence below quorum does not breach", () => {
  const members = [m("a", 8_000), m("b", 8_500), m("c", 9_500)];
  const s = areaStatus(members, 10_000, 1_000, 3);
  assert.deepEqual(s.silentIds, ["a", "b"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, 10_500);

  // Exactly one silent of three, quorum 2: still no breach.
  const one = areaStatus([m("a", 8_000), m("b", 9_500), m("c", 9_800)], 10_000, 1_000, 2);
  assert.deepEqual(one.silentIds, ["a"]);
  assert.equal(one.isAreaOutage, false);
  assert.equal(one.nextDeadlineMs, 10_500);
});

test("areaStatus: nextDeadlineMs is the min deadline over non-silent members only", () => {
  // s is long silent (its 1000 deadline is in the past and must be ignored);
  // alive deadlines: y=10600, x=10300, z=10100 -> min is z's, not the first alive member's.
  const s = areaStatus(
    [m("y", 9_600), m("s", 0), m("x", 9_300), m("z", 9_100)],
    10_000,
    1_000,
    2,
  );
  assert.deepEqual(s.silentIds, ["s"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, 10_100);
});

test("areaStatus: silence boundary is inclusive (idle == timeout is silent)", () => {
  // a idle exactly 1000ms -> silent; b idle 999ms -> alive, deadline 9001+1000.
  const s = areaStatus([m("a", 9_000), m("b", 9_001)], 10_000, 1_000, 2);
  assert.deepEqual(s.silentIds, ["a"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, 10_001);
});

test("areaStatus: quorum 1 reduces to 'any member silent', all-silent deadline is null", () => {
  const alive = areaStatus([m("a", 9_500)], 10_000, 1_000, 1);
  assert.deepEqual(alive.silentIds, []);
  assert.equal(alive.isAreaOutage, false);
  assert.equal(alive.nextDeadlineMs, 10_500);

  const silent = areaStatus([m("a", 9_000)], 10_000, 1_000, 1);
  assert.deepEqual(silent.silentIds, ["a"]);
  assert.equal(silent.isAreaOutage, true);
  assert.equal(silent.nextDeadlineMs, null);

  // Every member silent -> outage with no upcoming deadline to wait for.
  const all = areaStatus([m("a", 0), m("b", 1_000)], 10_000, 1_000, 2);
  assert.deepEqual(all.silentIds, ["a", "b"]);
  assert.equal(all.isAreaOutage, true);
  assert.equal(all.nextDeadlineMs, null);
});

test("areaStatus: quorum greater than member count never breaches", () => {
  // Both members silent, but quorum 3 > 2 members: no outage, ever.
  const s = areaStatus([m("a", 0), m("b", 0)], 10_000, 1_000, 3);
  assert.deepEqual(s.silentIds, ["a", "b"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, null);

  // Same guard with an alive member present.
  const t = areaStatus([m("a", 0), m("b", 9_999)], 10_000, 1_000, 3);
  assert.deepEqual(t.silentIds, ["a"]);
  assert.equal(t.isAreaOutage, false);
  assert.equal(t.nextDeadlineMs, 10_999);
});

// ---------- AreaTracker ----------

test("tracker: empty tracker reports no members, no outage, no deadline", () => {
  const tracker = new AreaTracker({ timeoutMs: 1_000, quorum: 1, now: () => 10_000 });
  assert.equal(tracker.memberCount(), 0);
  assert.deepEqual(tracker.status(), { silentIds: [], isAreaOutage: false, nextDeadlineMs: null });
  assert.equal(tracker.pruneIdle(1_000), 0);
});

test("tracker: ping updates last-seen, duplicate pings do not add members", () => {
  let now = 10_000;
  const tracker = new AreaTracker({ timeoutMs: 1_000, quorum: 2, now: () => now });

  tracker.ping("a");
  tracker.ping("b");
  assert.equal(tracker.memberCount(), 2);
  assert.deepEqual(tracker.status(), { silentIds: [], isAreaOutage: false, nextDeadlineMs: 11_000 });

  // Only a pings at 11500: b goes silent (1500ms idle), quorum 2 not yet breached.
  now = 11_500;
  tracker.ping("a");
  assert.equal(tracker.memberCount(), 2, "duplicate ping must not add a member");
  let s = tracker.status();
  assert.deepEqual(s.silentIds, ["b"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, 12_500);

  // At 13000 both are silent (a: 1500ms, b: 3000ms) -> area outage, no deadline.
  now = 13_000;
  s = tracker.status();
  assert.deepEqual(s.silentIds, ["a", "b"]);
  assert.equal(s.isAreaOutage, true);
  assert.equal(s.nextDeadlineMs, null);

  // b pings again: back under quorum, deadline from b's fresh ping.
  tracker.ping("b");
  assert.equal(tracker.memberCount(), 2);
  s = tracker.status();
  assert.deepEqual(s.silentIds, ["a"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, 14_000);
});

test("tracker: quorum greater than tracked members never breaches", () => {
  let now = 10_000;
  const tracker = new AreaTracker({ timeoutMs: 1_000, quorum: 3, now: () => now });
  tracker.ping("a");
  tracker.ping("b");
  now = 100_000; // both members long silent
  const s = tracker.status();
  assert.deepEqual(s.silentIds, ["a", "b"]);
  assert.equal(s.isAreaOutage, false);
  assert.equal(s.nextDeadlineMs, null);
});

test("tracker: pruneIdle removes members idle longer than maxAge and returns the count", () => {
  let now = 5_000;
  const tracker = new AreaTracker({ timeoutMs: 1_000, quorum: 1, now: () => now });
  tracker.ping("old"); // last seen 5000
  now = 9_000;
  tracker.ping("edge"); // last seen 9000
  now = 9_500;
  tracker.ping("fresh"); // last seen 9500

  // At 10000 with maxAge 1000: old idle 5000 > 1000 -> pruned;
  // edge idle exactly 1000 -> kept (strictly-greater rule); fresh idle 500 -> kept.
  now = 10_000;
  assert.equal(tracker.pruneIdle(1_000), 1);
  assert.equal(tracker.memberCount(), 2);
  // Pruned member no longer appears; edge is silent at exactly the timeout.
  assert.deepEqual(tracker.status().silentIds, ["edge"]);

  // 1ms later edge crosses the retention boundary and is pruned too.
  now = 10_001;
  assert.equal(tracker.pruneIdle(1_000), 1);
  assert.equal(tracker.memberCount(), 1);
  assert.deepEqual(tracker.status().silentIds, []);

  // Nothing left to prune.
  assert.equal(tracker.pruneIdle(1_000), 0);
  assert.equal(tracker.memberCount(), 1);
});
