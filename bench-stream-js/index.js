// Competent JS baseline for streaming measurement: reads the full request
// body as text (the equivalent of Still's collectStreamText), then does the
// same storage work as bench-default (put + setAlarm).
export class Home {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/event/ping") {
      const text = await request.text();
      const now = Date.now();
      await this.ctx.storage.put("lastSeen", now);
      await this.ctx.storage.put("lastLen", text.length);
      await this.ctx.storage.setAlarm(now + 2000);
      return Response.json({ ok: true, len: text.length });
    }
    if (request.method === "GET" && url.pathname === "/state") {
      return Response.json({ lastSeen: (await this.ctx.storage.get("lastSeen")) ?? 0, lastLen: (await this.ctx.storage.get("lastLen")) ?? 0 });
    }
    return new Response("not found", { status: 404 });
  }
  async alarm() {}
}

export default {
  async fetch(request, env) {
    return env.HOME.getByName("kitchen").fetch("https://default.internal" + new URL(request.url).pathname, request);
  },
};
