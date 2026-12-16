// Hand-written TypeScript/JavaScript equivalent of examples/fleet-watchdog.still:
// per-instance Sensor DOs, push-maintained aggregate (manual seq journal),
// durable queue sends (manual intent journal + consumer seen-set).
// Written as a competent TS dev would: explicit storage keys, RPCs, replay
// scans. This is the honest baseline — same semantics, all wiring by hand.

import { DurableObject } from "cloudflare:workers";

export class Aggregator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
  }
  async applyDelta(memberId, seq, value) {
    const key = `member:${memberId}`;
    const cur = await this.ctx.storage.get(key);
    if (cur && seq <= cur.seq) return { ok: true, applied: false };
    await this.ctx.storage.put(key, { seq, value });
    return { ok: true, applied: true };
  }
  async getAggregate() {
    const entries = await this.ctx.storage.list({ prefix: "member:" });
    let sum = 0;
    let count = 0;
    let max = null;
    let min = null;
    const watermarks = {};
    for (const [k, v] of entries) {
      watermarks[k.slice(7)] = v.seq;
      sum += v.value;
      count++;
      max = max === null ? v.value : Math.max(max, v.value);
      min = min === null ? v.value : Math.min(min, v.value);
    }
    return { sum, count, mean: count ? sum / count : null, max, min, watermarks };
  }
  async fetch() {
    return Response.json(await this.getAggregate());
  }
}

export class Sensor extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.inst = ctx.id.name ?? "default";
  }
  async pushAgg(value) {
    const seq = ((await this.ctx.storage.get("aggseq")) ?? 0) + 1;
    await this.ctx.storage.put("aggseq", seq);
    await this.ctx.storage.put("aggpending", { seq, value });
    await this.tryPushAgg();
  }
  async tryPushAgg() {
    const p = await this.ctx.storage.get("aggpending");
    if (!p) return;
    try {
      await this.env.AGGREGATOR.getByName("default").applyDelta(this.inst, p.seq, p.value);
      await this.ctx.storage.delete("aggpending");
    } catch (e) {
      console.error("pushAgg failed (retained for replay):", e);
    }
  }
  async replayFx() {
    const intents = await this.ctx.storage.list({ prefix: "fxintent:" });
    for (const [k, intent] of intents) {
      if (await this.ctx.storage.get(`fxdone:${intent.key}`)) {
        await this.ctx.storage.delete(k);
        continue;
      }
      await this.env.ALERTS.send({ ...intent.body, __stillFx: intent.fx });
      await this.ctx.storage.put(`fxdone:${intent.key}`, intent.fx);
      await this.ctx.storage.delete(k);
    }
  }
  async enqueueAlert(job) {
    const key = `alert:${job}`;
    if (await this.ctx.storage.get(`fxdone:${key}`)) return;
    const existing = await this.ctx.storage.list({ prefix: "fxintent:" });
    for (const [, intent] of existing) {
      if (intent.key === key) {
        await this.env.ALERTS.send({ ...intent.body, __stillFx: intent.fx });
        await this.ctx.storage.put(`fxdone:${key}`, intent.fx);
        await this.ctx.storage.delete(`fxintent:${intent.fx}`);
        return;
      }
    }
    const seq = ((await this.ctx.storage.get("fxseq")) ?? 0) + 1;
    await this.ctx.storage.put("fxseq", seq);
    const fx = `tsfx.${this.inst}.${seq}`;
    const body = { instance: "alerter", job };
    await this.ctx.storage.put(`fxintent:${fx}`, { fx, key, body });
    await this.env.ALERTS.send({ ...body, __stillFx: fx });
    await this.ctx.storage.put(`fxdone:${key}`, fx);
    await this.ctx.storage.delete(`fxintent:${fx}`);
  }
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split("/").filter(Boolean)[1];
    await this.replayFx();
    await this.tryPushAgg();
    let temp = (await this.ctx.storage.get("tempC")) ?? 200;
    if ((await this.ctx.storage.get("aggseq")) === undefined) {
      await this.pushAgg(temp); // first-wake registration
    }
    if (action === "reading") {
      temp += 1;
      await this.ctx.storage.put("tempC", temp);
      await this.pushAgg(temp);
    } else if (action === "ping") {
      await this.ctx.storage.put("lastSeen", Date.now());
      const job = (await request.text()) || "x";
      await this.enqueueAlert(job);
    }
    return Response.json({ ok: true, tempC: temp });
  }
}

export class Alerter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
  }
  async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/state")) {
      return Response.json({ alerts: (await this.ctx.storage.get("alerts")) ?? 0 });
    }
    const fx = request.headers.get("x-still-fx") ?? undefined;
    const seen = (await this.ctx.storage.get("seen")) ?? [];
    if (fx && seen.includes(fx)) return Response.json({ ok: true, deduped: true });
    const alerts = ((await this.ctx.storage.get("alerts")) ?? 0) + 1;
    await this.ctx.storage.put("alerts", alerts);
    if (fx) {
      seen.push(fx);
      while (seen.length > 1024) seen.shift();
      await this.ctx.storage.put("seen", seen);
    }
    return Response.json({ ok: true, alerts });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "aggregate") {
      return env.AGGREGATOR.getByName("default").fetch("https://agg.internal/state");
    }
    if (parts[0] === "sensor" && parts[2] === "event") {
      const stub = env.SENSOR.getByName(decodeURIComponent(parts[1]));
      return stub.fetch("https://sensor.internal/event/" + parts[3], request);
    }
    if (parts[0] === "alerter" && parts[2] === "state") {
      const stub = env.ALERTER.getByName(decodeURIComponent(parts[1]));
      return stub.fetch("https://alerter.internal/state", request);
    }
    if (parts[0] === "alerter" && parts[2] === "event") {
      const stub = env.ALERTER.getByName(decodeURIComponent(parts[1]));
      return stub.fetch("https://alerter.internal/event", request);
    }
    return new Response("still fleet ts", { status: 404 });
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const body = message.body ?? {};
      const fx = body.__stillFx;
      const { __stillFx, ...clean } = body;
      const inst = typeof clean.instance === "string" ? clean.instance : "default";
      const stub = env.ALERTER.getByName(inst);
      const res = await stub.fetch("https://alerter.internal/event", {
        method: "POST",
        headers: fx ? { "x-still-fx": fx } : {},
        body: JSON.stringify(clean),
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) message.ack();
      else message.retry();
    }
  },
};
