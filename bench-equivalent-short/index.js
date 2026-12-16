// Hand-written JavaScript twin of the generated per-shape Still backend
// for the SHORT-interval Home shape (Phase 5 P-1 equivalence control:
// expect ping every 1s else alert after 2s escalate [owner]; suspect
// branch unreachable by construction — alert checked first, and
// _nextAlarm min(2000, 2500) = alert deadline). Canonical twin with
// 10m alert cadence lives in bench-equivalent-home/ (unchanged).
//
// Equivalence target (behavioral, differential-tested in
// tests/equivalent-twin.test.ts against the generated per-shape class):
//   budget cpu 8ms, writes 100000/day, requests 1500/day
//   state lastSeen; on ping -> lastSeen = now()
//   expect ping every 1m else suspect after 3m alert after 10m
//     escalate [owner, neighbour]
// Semantics carried (none may be dropped for a comparison to count):
// auth gate, Content-Length pre-read cap + 8MiB capped collect with
// cancel, >256KiB stream-through, requests/writes budgets with UTC-day
// rollover, CPU guardrail notify, interval suspect/alert/escalate/
// refire cadence with keep-early alarm sync, sequenced notification
// journal capped at 1000, fire-and-forget webhook dispatch on notify
// (per-shape documented semantics; rigs run with URL unset on both arms).
// Storage representation: one coalesced `blob:main` row for
// state/expectation/budget/alarm meta plus `notif:<seq8>` journal rows
// (the full-engine journal representation) — behavioral equivalence is
// the gate; storage-op differences are measured by the counting rig,
// not hidden.
import { DurableObject } from "cloudflare:workers";

const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const ALERT_AFTER_MS = 2000;
const SUSPECT_AFTER_MS = 2500; // unreachable: alert branch evaluated first (matches no-suspect program)
const REFIRE_MS = 2000;
const ESCALATE_TO = ["owner"];
const REQUESTS_LIMIT = 1500;
const WRITES_LIMIT = 100000;
const CPU_MS = 8;
const NOTIF_CAP = 1000;

async function collectStreamText(stream, maxBytes) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RangeError(`body exceeds ${maxBytes} bytes`);
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

function timingSafeEqual(a, b) {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function isAuthorized(input, secret) {
  if (!secret) return true;
  if (input.tokenHeader !== null) return timingSafeEqual(input.tokenHeader, secret);
  if (input.authorization === null || !input.authorization.startsWith("Bearer ")) return false;
  return timingSafeEqual(input.authorization.slice(7), secret);
}

function contentLengthOk(contentLength) {
  if (contentLength === null) return true;
  const trimmed = contentLength.trim();
  if (trimmed === "") return true;
  const n = Number(trimmed);
  return !Number.isFinite(n) || n <= MAX_EVENT_BYTES;
}

const notifKey = (seq) => `notif:${String(seq).padStart(8, "0")}`;

export class Home extends DurableObject {
  _dirty = false;
  _collector = null;
  _synced = undefined;

  constructor(ctx, env) {
    super(ctx, env);
    this.kv = ctx.storage.kv;
    let m = this.kv.get("blob:main");
    if (!m || typeof m !== "object") {
      m = {
        v: 1, lastSeen: 0, notifSeq: 0,
        createdAt: this._now(), lastAt: 0, alerted: false, alertCount: 0,
        lastFiredAt: 0, suspectFired: false, alarmNext: 0,
        dayIdx: 0, req: 0, writes: 0,
      };
      this.kv.put("blob:main", m);
    }
    if (!m.lastAt) m.lastAt = m.createdAt;
    this.m = m;
    this._synced = typeof m.alarmNext === "number" && m.alarmNext ? m.alarmNext : undefined;
    void this._syncAlarm();
  }

  _now() { return Date.now(); }

  _persist() {
    if (this._dirty) { this.kv.put("blob:main", this.m); this._dirty = false; }
  }

  _dayRoll(now) {
    const idx = Math.floor(now / 86400000);
    if (this.m.dayIdx !== idx) { this.m.dayIdx = idx; this.m.req = 0; this.m.writes = 0; this._dirty = true; }
  }

  _notify(n) {
    const m = this.m;
    m.notifSeq++;
    n.seq = m.notifSeq;
    this.kv.put(notifKey(m.notifSeq), n);
    if (m.notifSeq > NOTIF_CAP) this.kv.delete(notifKey(m.notifSeq - NOTIF_CAP));
    this._dirty = true;
    this._collector?.push(n);
    const url = this.env?.["STILL_WEBHOOK_URL"];
    if (typeof url === "string" && url) {
      void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(n) }).catch(() => {});
    }
  }

  _nextAlarm() {
    const m = this.m;
    if (m.alerted) return m.lastFiredAt ? m.lastFiredAt + ALERT_AFTER_MS : null;
    const base = m.lastAt ?? m.createdAt;
    let best = base + ALERT_AFTER_MS;
    if (!m.suspectFired) best = Math.min(best, base + SUSPECT_AFTER_MS);
    return best;
  }

  async _syncAlarm() {
    const next = this._nextAlarm();
    if (this._synced === next) return;
    if (next !== null && typeof this._synced === "number" && this._synced <= next) return;
    try {
      if (next === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(next);
      this._synced = next === null ? undefined : next;
      this.m.alarmNext = next ?? 0;
    } catch { this._synced = undefined; }
  }

  async handleStillEvent(trigger, _payloadText) {
    const notifications = [];
    const prevCollector = this._collector;
    this._collector = notifications;
    try {
      const t0 = this._now();
      const now = t0;
      const m = this.m;
      this._dayRoll(now);
      if (m.req >= REQUESTS_LIMIT) {
        this._persist();
        return { ok: false, error: `requests budget exceeded (${REQUESTS_LIMIT}/day)`, notifications };
      }
      m.req++; this._dirty = true;
      if (trigger === "ping") {
        m.lastAt = now; m.alerted = false; m.alertCount = 0; m.suspectFired = false; this._dirty = true;
      }
      if (trigger === "ping") {
        if (m.writes >= WRITES_LIMIT) {
          this._persist();
          return { ok: false, error: `writes budget exceeded (${WRITES_LIMIT}/day)`, notifications };
        }
        m.writes++; this._dirty = true;
        m.lastSeen = now; this._dirty = true;
      }
      if (this._now() - t0 > CPU_MS) {
        this._notify({ ts: this._now(), kind: "log", message: "cpu budget approx exceeded: ~" + (this._now() - t0) + "ms > " + CPU_MS + "ms budget" });
      }
      this._persist();
      void this._syncAlarm();
      return { ok: true, notifications };
    } finally {
      this._collector = prevCollector;
    }
  }

  async alarm() {
    this._synced = undefined;
    const now = this._now();
    const m = this.m;
    const base = m.lastAt ?? m.createdAt;
    const elapsed = now - base;
    if (!m.alerted && elapsed >= ALERT_AFTER_MS) {
      m.suspectFired = true; m.alerted = true; m.alertCount = 1; m.lastFiredAt = now;
      const n = { ts: now, kind: "alert", expectation: "ping", message: "silence: no '" + "ping" + "' for " + elapsed + "ms", targets: ESCALATE_TO, alertCount: 1 };
      this._notify(n);
      if (ESCALATE_TO.length > 0) this._notify({ ...n, kind: "escalate", ts: now });
    } else if (!m.alerted && !m.suspectFired && elapsed >= SUSPECT_AFTER_MS) {
      m.suspectFired = true;
      this._notify({ ts: now, kind: "suspect", expectation: "ping", message: "suspect silence: no '" + "ping" + "' for " + elapsed + "ms", targets: ESCALATE_TO });
    } else if (m.alerted && m.lastFiredAt && now - m.lastFiredAt >= REFIRE_MS) {
      m.alertCount++;
      m.lastFiredAt = now;
      this._notify({ ts: now, kind: "alert", expectation: "ping", message: "still silent: no '" + "ping" + "'", targets: ESCALATE_TO, alertCount: m.alertCount });
    }
    this._persist();
    await this._syncAlarm();
  }

  _allNotifications() {
    // workerd list() returns a ListIterator of [key, value] pairs (not
    // an array/Map) — iterate entries generically (Phase 5 P-1 fix;
    // Node fakes returning Map/array also satisfy this loop).
    const rows = [];
    for (const e of this.kv.list({ prefix: "notif:" })) rows.push(Array.isArray(e) ? e[1] : e);
    return rows.sort((a, b) => a.seq - b.seq);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && parts[0] === "event" && parts[1]) {
      let text = "";
      if (request.body) {
        try { text = await collectStreamText(request.body, MAX_EVENT_BYTES); }
        catch { return new Response("payload too large", { status: 413 }); }
      }
      const result = await this.handleStillEvent(parts[1], text);
      return Response.json(result, { status: result.ok ? 200 : 429 });
    }
    if (request.method === "GET" && parts[0] === "state") {
      return Response.json({ actor: "Home", state: { lastSeen: this.m.lastSeen }, trace: null });
    }
    if (request.method === "GET" && parts[0] === "notifications") {
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
      return Response.json({ notifications: this._allNotifications().slice(offset, offset + limit) });
    }
    return new Response("Still actor. POST /event/<trigger>, GET /state, GET /notifications", { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const search = url.search;
    if (parts[0] === "__health") return Response.json({ ok: true, still: 1 });
    if (parts.length < 2) return new Response("Still app. POST /<actor>/<instance>/event/<trigger>", { status: 200 });
    const secret = env["STILL_ACTOR_TOKEN"];
    if (!isAuthorized({ authorization: request.headers.get("authorization"), tokenHeader: request.headers.get("x-still-token") }, secret)) {
      return new Response("unauthorized", { status: 401 });
    }
    const part0 = (parts[0] ?? "").toLowerCase();
    const ns = part0 === "home" ? env.HOME : undefined;
    if (!ns) return new Response("unknown actor", { status: 404 });
    const instance = decodeURIComponent(parts[1] ?? "default");
    const stub = ns.getByName(instance);
    const evLen = Number(request.headers.get("content-length") ?? 0);
    if (parts[2] === "event" && parts[3] && evLen > 262144) {
      const rest = "/" + parts.slice(2).join("/") + search;
      return stub.fetch("https://still.internal" + rest, request);
    }
    if (parts[2] === "event" && parts[3]) {
      if (!contentLengthOk(request.headers.get("content-length"))) return new Response("payload too large", { status: 413 });
      let text = "";
      if (request.body) {
        try { text = await collectStreamText(request.body, MAX_EVENT_BYTES); }
        catch { return new Response("payload too large", { status: 413 }); }
      }
      const result = await stub.handleStillEvent(decodeURIComponent(parts[3]), text);
      return Response.json(result, { status: result.ok ? 200 : 429 });
    }
    const rest = "/" + parts.slice(2).join("/") + search;
    return stub.fetch("https://still.internal" + rest, request);
  },
};
