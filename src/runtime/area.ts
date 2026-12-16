/**
 * Area-quorum silence logic (pure, storage-agnostic core).
 *
 * An "area" is a group of members (devices, sensors, peers) that each
 * ping periodically. A member is *silent* when it has not been seen for
 * at least `timeoutMs`. When at least `quorum` members are silent at the
 * same time, the area as a whole is considered down — an *area outage* —
 * as opposed to a single member merely being late or offline.
 *
 * This module knows nothing about persistence: callers supply member
 * snapshots plus the current time, and decide themselves how to store
 * last-seen timestamps (Durable Object storage, a plain map, …).
 * {@link AreaTracker} is an in-memory convenience wrapper for callers
 * that do not need persistence, or that rehydrate it from storage on wake.
 *
 * Cost: {@link areaStatus} is a single O(n) pass that allocates only the
 * returned object and the `silentIds` array (one entry per silent member).
 * {@link AreaTracker.ping} is O(1) and allocates nothing for a repeat ping
 * from a known member. Zero dependencies.
 */

/** One area member and the last time (ms since epoch) it was seen. */
export interface AreaMember {
  /** Stable member identifier (unique within an area). */
  id: string;
  /** Timestamp (ms since epoch) of the member's most recent ping. */
  lastSeenMs: number;
}

/** Result of an area silence check; see {@link areaStatus}. */
export interface AreaStatus {
  /** Ids of silent members, in input/iteration order. Fresh array per call. */
  silentIds: string[];
  /**
   * True when at least `quorum` members are silent *and* the area has at
   * least `quorum` members in total — so a quorum larger than the area
   * can never breach, even if every member is silent.
   */
  isAreaOutage: boolean;
  /**
   * Earliest moment any currently-alive member will turn silent
   * (`min(lastSeenMs + timeoutMs)` over non-silent members) — i.e. when
   * the caller should next re-check / set an alarm. `null` when there are
   * no members or every member is already silent.
   */
  nextDeadlineMs: number | null;
}

/**
 * Shared single-pass core behind {@link areaStatus} and
 * {@link AreaTracker.status}, so the tracker never has to materialise an
 * `AreaMember[]` copy just to evaluate itself.
 */
function computeAreaStatus(
  members: Iterable<AreaMember>,
  nowMs: number,
  timeoutMs: number,
  quorum: number,
): AreaStatus {
  const silentIds: string[] = [];
  let memberCount = 0;
  let nextDeadlineMs: number | null = null;
  for (const member of members) {
    memberCount++;
    if (nowMs - member.lastSeenMs >= timeoutMs) {
      silentIds.push(member.id);
    } else {
      const deadlineMs = member.lastSeenMs + timeoutMs;
      if (nextDeadlineMs === null || deadlineMs < nextDeadlineMs) {
        nextDeadlineMs = deadlineMs;
      }
    }
  }
  return {
    silentIds,
    isAreaOutage: memberCount >= quorum && silentIds.length >= quorum,
    nextDeadlineMs,
  };
}

/**
 * Evaluate area silence for a snapshot of members at `nowMs`.
 *
 * A member is silent when `nowMs - lastSeenMs >= timeoutMs` (the boundary
 * is inclusive: at exactly `lastSeenMs + timeoutMs` the member counts as
 * silent and no longer contributes to `nextDeadlineMs`).
 *
 * `isAreaOutage` is `silentIds.length >= quorum && members.length >= quorum`.
 * Consequently an empty member list never reports an outage (for any
 * `quorum >= 1`), and a `quorum` greater than the member count can never
 * breach no matter how many members are silent. `quorum: 1` reduces the
 * area check to "any member silent".
 *
 * `nextDeadlineMs` is the minimum `lastSeenMs + timeoutMs` over the
 * *non-silent* members, or `null` when there are none (empty input or all
 * silent). A member whose `lastSeenMs` is in the future (clock skew) is
 * treated as alive with a correspondingly future deadline.
 *
 * Pure: `members` is not mutated and ids are assumed unique (a repeated
 * id would be counted once per occurrence). Preconditions (not validated,
 * to keep the hot path branch-free): `timeoutMs >= 0`, `quorum >= 1`,
 * all timestamps finite.
 *
 * @param members  Member snapshots to evaluate.
 * @param nowMs    Current time in ms since epoch.
 * @param timeoutMs  Silence threshold in ms.
 * @param quorum   Number of simultaneously silent members that constitutes an area outage.
 * @returns Silent ids (input order), outage flag, and next deadline (or `null`).
 */
export function areaStatus(
  members: AreaMember[],
  nowMs: number,
  timeoutMs: number,
  quorum: number,
): AreaStatus {
  return computeAreaStatus(members, nowMs, timeoutMs, quorum);
}

/** Options for {@link AreaTracker}. */
export interface AreaTrackerOptions {
  /** Silence threshold in ms (see {@link areaStatus}). */
  timeoutMs: number;
  /** Silent-member count that constitutes an area outage (see {@link areaStatus}). */
  quorum: number;
  /** Clock, ms since epoch. Defaults to `Date.now`. Inject a fake in tests. */
  now?: () => number;
}

/**
 * In-memory area tracker: records pings per member id and evaluates
 * silence on demand via the same semantics as {@link areaStatus}.
 *
 * State lives only in this instance's map — persistence (if wanted) is
 * the caller's job: snapshot/rebuild from whatever store they use, or
 * replay pings into a fresh tracker after a wake. Member ids are unique
 * by construction: a repeat `ping(id)` updates that member's last-seen
 * time instead of adding a second entry. `silentIds` are reported in
 * first-ping (insertion) order.
 *
 * The clock is read once per operation (`ping`, `status`, `pruneIdle`),
 * so a single call always evaluates against one consistent instant.
 */
export class AreaTracker {
  private readonly members = new Map<string, AreaMember>();
  private readonly timeoutMs: number;
  private readonly quorum: number;
  private readonly nowFn: () => number;

  /**
   * @param opts  `timeoutMs` and `quorum` as in {@link areaStatus};
   *              optional `now` clock (defaults to `Date.now`).
   */
  constructor(opts: AreaTrackerOptions) {
    this.timeoutMs = opts.timeoutMs;
    this.quorum = opts.quorum;
    this.nowFn = opts.now ?? Date.now;
  }

  /**
   * Record activity from member `id` at the current time. A first ping
   * adds the member; a repeat ping only refreshes its last-seen time
   * (no allocation, member count unchanged).
   *
   * @param id  Member identifier.
   */
  ping(id: string): void {
    const nowMs = this.nowFn();
    const existing = this.members.get(id);
    if (existing) existing.lastSeenMs = nowMs;
    else this.members.set(id, { id, lastSeenMs: nowMs });
  }

  /**
   * Current area status at the tracker's clock: identical semantics to
   * {@link areaStatus} over all pinged members.
   *
   * @returns Silent ids (insertion order), outage flag, next deadline (or `null`).
   */
  status(): ReturnType<typeof areaStatus> {
    return computeAreaStatus(this.members.values(), this.nowFn(), this.timeoutMs, this.quorum);
  }

  /** Number of distinct members currently tracked. */
  memberCount(): number {
    return this.members.size;
  }

  /**
   * Drop members idle for *longer than* `maxAgeMs`
   * (`now - lastSeenMs > maxAgeMs`; a member idle for exactly `maxAgeMs`
   * is kept). Use to bound memory / forget decommissioned members — note
   * a pruned member can no longer contribute to silence or quorum.
   *
   * @param maxAgeMs  Maximum idle time in ms to retain.
   * @returns Number of members removed by this call.
   */
  pruneIdle(maxAgeMs: number): number {
    const nowMs = this.nowFn();
    let removed = 0;
    for (const member of this.members.values()) {
      if (nowMs - member.lastSeenMs > maxAgeMs) {
        this.members.delete(member.id);
        removed++;
      }
    }
    return removed;
  }
}
