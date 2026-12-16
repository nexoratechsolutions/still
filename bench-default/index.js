// Competent hand-written JS baseline: same sentinel logic, no framework.
// DO stores lastSeen, sets an alarm 2s out on every ping; alarm() alerts.
export class Home {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/event/ping") {
      const now = Date.now();
      await this.ctx.storage.put("lastSeen", now);
      await this.ctx.storage.setAlarm(now + 2000);
      return Response.json({ ok: true });
    }
    if (request.method === "GET" && url.pathname === "/state") {
      return Response.json({ lastSeen: (await this.ctx.storage.get("lastSeen")) ?? 0 });
    }
    if (request.method === "GET" && url.pathname === "/notifications") {
      return Response.json({ notifications: (await this.ctx.storage.get("notifications")) ?? [] });
    }
    return new Response("not found", { status: 404 });
  }
  async alarm() {
    const last = (await this.ctx.storage.get("lastSeen")) ?? 0;
    const now = Date.now();
    if (now - last >= 2000) {
      const notes = (await this.ctx.storage.get("notifications")) ?? [];
      notes.push({ ts: now, kind: "alert", message: `silence: no 'ping' for ${now - last}ms`, targets: ["owner"] });
      notes.push({ ts: now, kind: "escalate", targets: ["owner"] });
      await this.ctx.storage.put("notifications", notes);
      await this.ctx.storage.setAlarm(now + 2000);
    }
  }
}

export default {
  async fetch(request, env) {
    return env.HOME.getByName("kitchen").fetch("https://default.internal" + new URL(request.url).pathname, request);
  },
};
