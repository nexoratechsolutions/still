/// <reference types="@cloudflare/workers-types" />
/**
 * Durable-effects variant base (see effects.ts): StillActorBase plus the
 * DurableFx journal. Bindings variants (do.ts full, do-bindings.ts) extend
 * this so lite/ai bundles exclude effects.ts entirely (static split —
 * measured −4,219B upload where fx is dead; dynamic import was worse).
 * Consumer dedupe (seen-window) lives in the base for every variant.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { DurableFx } from "./effects.js";
import { StillActorBase } from "./do-base.js";

export class StillActorFx extends StillActorBase {
  // Phase 4 E3: v2 packed fxSeen encoding lives here (fx variant only),
  // maintained incrementally — O(1) string append/evict per add vs
  // re-encoding the window. Loads dual-read legacy v1 {ids:[...]} and
  // rewrite as v2 on next add; dead groups compact at load. Same blob
  // key + same flush ⇒ seen-mark atomicity unchanged. NOTE: lite/ai
  // builds read only v1 (base default) — switching a live DO from a
  // bindings build to a lite build would lose the dedupe window
  // (at-least-once fallback); variant switches on existing storage
  // are not a supported deployment pattern.
  private fxSeenCacheV2: Set<string> | null = null;
  private fxSeenEnc: { g: string[]; e: string; counts: number[]; idx: Map<string, number> } | null = null;

  private fxParseSfx1(id: string): { group: string; seq: number } | null {
    if (!id.startsWith("sfx1.")) return null;
    const dot = id.lastIndexOf(".");
    if (dot <= 5) return null;
    const tail = id.slice(dot + 1);
    if (!/^\d+$/.test(tail)) return null;
    const seq = Number(tail);
    return String(seq) === tail ? { group: id.slice(5, dot), seq } : null;
  }

  private fxTokenFor(id: string, enc: { g: string[]; counts: number[]; idx: Map<string, number> }): string {
    const parsed = this.fxParseSfx1(id);
    if (!parsed) return `~${encodeURIComponent(id)}`;
    let gi = enc.idx.get(parsed.group);
    if (gi === undefined) {
      gi = enc.g.length;
      enc.idx.set(parsed.group, gi);
      enc.g.push(parsed.group);
      enc.counts.push(0);
    }
    enc.counts[gi]++;
    return `${gi}.${parsed.seq}`;
  }

  protected override fxSeenSet(): Set<string> {
    if (!this.fxSeenCacheV2) {
      const raw = this.blobStore.get("meta:fxSeen") as
        | { ids?: string[]; v?: number; g?: string[]; e?: string }
        | undefined;
      const set = new Set<string>();
      let enc: { g: string[]; e: string; counts: number[]; idx: Map<string, number> } = {
        g: [], e: "", counts: [], idx: new Map(),
      };
      if (raw?.v === 2 && Array.isArray(raw.g) && typeof raw.e === "string" && raw.e !== "") {
        const tokens = raw.e.split(",");
        const counts = raw.g.map(() => 0);
        for (const token of tokens) {
          if (!token.startsWith("~")) {
            const gi = Number(token.slice(0, token.indexOf(".")));
            if (Number.isInteger(gi) && counts[gi] !== undefined) counts[gi]++;
          }
        }
        const remap = new Map<number, number>();
        const g: string[] = [];
        const newCounts: number[] = [];
        let anyDead = false;
        for (let gi = 0; gi < raw.g.length; gi++) {
          if (counts[gi] > 0) {
            remap.set(gi, g.length);
            g.push(raw.g[gi]);
            newCounts.push(counts[gi]);
          } else anyDead = true;
        }
        const outTokens: string[] = [];
        for (const token of tokens) {
          if (token.startsWith("~")) {
            try {
              const decoded = decodeURIComponent(token.slice(1));
              outTokens.push(token);
              set.add(decoded);
            } catch {
              // Malformed percent-escape in a foreign id token: skip and compact.
              anyDead = true;
            }
            continue;
          }
          const dot = token.indexOf(".");
          const ng = remap.get(Number(token.slice(0, dot)));
          if (ng === undefined) continue;
          const seqStr = token.slice(dot + 1);
          outTokens.push(`${ng}.${seqStr}`);
          set.add(`sfx1.${g[ng]}.${seqStr}`);
        }
        enc = { g, e: anyDead ? outTokens.join(",") : raw.e, counts: newCounts, idx: new Map(g.map((name, i) => [name, i])) };
      } else if (Array.isArray(raw?.ids)) {
        const tokens: string[] = [];
        for (const id of raw.ids) {
          if (typeof id !== "string") continue;
          set.add(id);
          tokens.push(this.fxTokenFor(id, enc));
        }
        enc.e = tokens.join(",");
      }
      this.fxSeenCacheV2 = set;
      this.fxSeenEnc = enc;
    }
    return this.fxSeenCacheV2;
  }

  protected override fxSeenHas(fx: string): boolean {
    return this.fxSeenSet().has(fx);
  }

  protected override fxSeenAdd(fx: string): void {
    const set = this.fxSeenSet();
    const enc = this.fxSeenEnc!;
    if (!set.has(fx)) {
      set.add(fx);
      const token = this.fxTokenFor(fx, enc);
      enc.e = enc.e === "" ? token : `${enc.e},${token}`;
      while (set.size > 1024) {
        set.delete(set.values().next().value as string);
        const comma = enc.e.indexOf(",");
        const dropped = comma === -1 ? enc.e : enc.e.slice(0, comma);
        enc.e = comma === -1 ? "" : enc.e.slice(comma + 1);
        if (!dropped.startsWith("~")) {
          const gi = Number(dropped.slice(0, dropped.indexOf(".")));
          if (enc.counts[gi] !== undefined) enc.counts[gi]--;
        }
      }
    }
    // Shared with the buffered blob value by design: BlobKvStore
    // serializes at flush (same event); later adds re-set the key.
    this.blobStore.set("meta:fxSeen", { v: 2, g: enc.g, e: enc.e });
  }
  // Lazily created: createDurableFx() below is invoked from the base
  // constructor (before subclass field initializers run), so the ALS
  // must not be a plain field initializer read during construction.
  private alsInstance: AsyncLocalStorage<{ workKey?: string }> | null = null;

  private als(): AsyncLocalStorage<{ workKey?: string }> {
    return (this.alsInstance ??= new AsyncLocalStorage<{ workKey?: string }>());
  }

  protected override fxRun<T>(store: { workKey?: string }, fn: () => T): T {
    return this.als().run(store, fn);
  }

  protected override fxWorkKey(): string | undefined {
    return this.als().getStore()?.workKey;
  }
  protected override createDurableFx(): DurableFx | null {
    return new DurableFx({
      store: this.blobStore,
      actor: this.engine.config.name,
      instance: this.fxInstanceName(),
      transport: {
        send: async (queue, body) => {
          const b = (this.env as Record<string, unknown>)[queue] as { send?: (b: unknown) => Promise<void> } | undefined;
          if (!b || typeof b.send !== "function") throw new Error(`queue binding '${queue}' is not configured`);
          await b.send(body);
        },
        sendBatch: async (queue, bodies) => {
          const b = (this.env as Record<string, unknown>)[queue] as { sendBatch?: (b: unknown[]) => Promise<unknown> } | undefined;
          if (!b || typeof b.sendBatch !== "function") throw new Error(`queue binding '${queue}' is not configured`);
          await b.sendBatch(bodies.map((body) => ({ body })));
        },
      },
      onRows: (n) => this.engine.chargeWrites(n),
      workKey: () => this.fxWorkKey(),
    });
  }
}
