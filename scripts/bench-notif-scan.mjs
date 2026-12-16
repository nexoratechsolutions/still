// Measures journal rows scanned per webhook-replay check, old vs new.
// Old: listNotifications(1000, 0) then filter seq > cursor (every event).
// New: skip when latestSeq <= cursor (steady state, 0 scans); otherwise
// notificationsAfter(cursor) scans from the cursor key via startAfter.
// Primary metric = rows RETURNED by store.list (what DO storage transfers
// and bills CPU for); wall time on MemoryStore is secondary (its Map scan
// is O(all keys) regardless, unlike platform storage with startAfter).
import { Engine, MemoryStore } from "../dist/src/runtime/engine.js";
import { parse } from "../dist/src/parser.js";
import { toActorConfig } from "../dist/src/compiler.js";

const src = `actor A { state n: Number = 0; on ping -> state.n = 1; }`;
const cfg = toActorConfig(parse(src).actors[0]);

class CountingStore extends MemoryStore {
  scanned = 0;
  list(prefix, opts) {
    const out = super.list(prefix, opts);
    if (prefix === "notif:") this.scanned += out.length;
    return out;
  }
}

const store = new CountingStore();
for (let seq = 1; seq <= 1000; seq++) {
  store.set(`notif:${String(seq).padStart(8, "0")}`, { seq, ts: 0, kind: "alert", message: "x" });
}
store.set("meta:notifSeq", 1000);
const engine = new Engine(cfg, store, { now: () => 0 });

function timeit(label, fn) {
  store.scanned = 0;
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  console.log(`${label}: rowsScanned=${store.scanned} result=${r} ${ms.toFixed(3)}ms`);
  return store.scanned;
}

const CURSOR = 1000; // fully caught up
const oldScanned = timeit("old listNotifications(1000,0) @cursor=1000", () => engine.listNotifications(1000, 0).filter((n) => n.seq > CURSOR).length);
const skip = engine.latestNotificationSeq() <= CURSOR;
console.log(`new steady-state skip check: latestSeq=${engine.latestNotificationSeq()} <= cursor=${CURSOR} -> ${skip ? "SKIP (0 rows scanned)" : "scan"}`);
const firstScanned = timeit("new notificationsAfter(1000) @cursor=1000 (first per wake)", () => engine.notificationsAfter(CURSOR, 1000).length);
const pendingScanned = timeit("new notificationsAfter(990) (10 pending)", () => engine.notificationsAfter(990, 1000).length);
console.log(JSON.stringify({ journal: 1000, cursorCaughtUp: CURSOR, oldRowsPerEvent: oldScanned, newFirstScanRows: firstScanned, newPending10Rows: pendingScanned, newSteadyStateRows: 0 }));
