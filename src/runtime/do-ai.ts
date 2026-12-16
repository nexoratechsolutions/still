/// <reference types="@cloudflare/workers-types" />
/** Still adapter variant: AI parse-due fallback only (no bindings module). */

import { aiFallbackPayload } from "./ai.js";
import { StillActorBase } from "./do-base.js";

export { AreaWatch, AggregateWatch } from "./do-base.js";

export class StillActor extends StillActorBase {
  private parseDueTriggers: Set<string> | null = null;

  private hasParseDue(trigger: string): boolean {
    if (!this.parseDueTriggers) {
      this.parseDueTriggers = new Set();
      for (const h of this.engine.config.handlers) {
        if (h.actions.some((a) => a.type === "parseDue")) this.parseDueTriggers.add(h.trigger);
      }
    }
    return this.parseDueTriggers.has(trigger);
  }

  protected override aiParsePossible(): boolean {
    const env = this.env as Record<string, unknown>;
    const ai = env["AI"] as { run?: (model: string, input: unknown) => Promise<unknown> } | undefined;
    if (!ai || typeof ai.run !== "function") return false;
    if (!this.parseDueTriggers) {
      this.parseDueTriggers = new Set();
      for (const h of this.engine.config.handlers) {
        if (h.actions.some((a) => a.type === "parseDue")) this.parseDueTriggers.add(h.trigger);
      }
    }
    return this.parseDueTriggers.size > 0;
  }

  protected override maybeAiParse(trigger: string, payloadText: string): string | Promise<string> {
    const env = this.env as Record<string, unknown>;
    const ai = env["AI"] as { run?: (model: string, input: unknown) => Promise<unknown> } | undefined;
    if (!ai || typeof ai.run !== "function") return payloadText;
    if (!this.hasParseDue(trigger)) return payloadText;
    const model =
      typeof env["STILL_AI_MODEL"] === "string" ? (env["STILL_AI_MODEL"] as string) : "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
    const runAi = ai.run;
    return aiFallbackPayload(payloadText, {
      runModel: async (prompt) => {
        const res = (await runAi(model, { messages: [{ role: "user", content: prompt }] })) as { response?: unknown };
        return typeof res?.response === "string" ? res.response : JSON.stringify(res ?? {});
      },
      spendNeurons: (n) => this.engine.spendNeurons(n),
      getCached: (k) => this.ctx.storage.kv.get(k) as { amount?: number; dueMs?: number } | undefined,
      putCached: (k, v) => {
        this.ctx.storage.kv.put(k, v);
      },
    });
  }
}
