/**
 * Zero-dependency bindings helper for Still actor hooks.
 *
 * Cloudflare Workers exposes platform bindings (KV, R2, D1, Queues,
 * Analytics Engine, AI, service bindings, and the Cache API) on the worker
 * `env` object / `globalThis`. Those shapes come from
 * `@cloudflare/workers-types`, but this module deliberately depends only on
 * the narrow structural interfaces below — no imports at all — so it can be
 * used (and tested in plain Node) anywhere those bindings are provided.
 *
 * Every accessor resolves its binding eagerly via {@link StillBindings.required},
 * so a misconfigured worker fails fast with a clear error instead of
 * failing later inside a hook. The returned wrappers are plain objects with
 * small, predictable shapes: KV values look up by key, R2 is text/bytes,
 * D1 is query-shaped, and so on.
 */

export interface KvBinding {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts?: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[] }>;
}

export interface R2ObjectLike {
  text(): Promise<string>;
}

export interface R2Binding {
  put(key: string, value: string | Uint8Array | ArrayBuffer): Promise<unknown>;
  get(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
}

export interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  all(): Promise<{ results: unknown[] }>;
  first(): Promise<unknown>;
  run(): Promise<unknown>;
}

export interface D1Binding {
  prepare(sql: string): D1Prepared;
}

export interface QueueSendRequest<T = unknown> {
  body: T;
  contentType?: string;
  delaySeconds?: number;
}

export interface QueueBinding<T = unknown> {
  send(message: T): Promise<void>;
  sendBatch(messages: Iterable<QueueSendRequest<T>>): Promise<unknown>;
}

export interface AnalyticsBinding {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

export interface VectorizeVector {
  id: string;
  values: number[];
  metadata?: Record<string, unknown>;
}

export interface VectorizeMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
  values?: number[];
}

export interface VectorizeBinding {
  upsert(vectors: VectorizeVector[]): Promise<unknown>;
  query(
    vector: number[],
    options?: {
      topK?: number;
      namespace?: string;
      filter?: Record<string, unknown>;
      returnMetadata?: "all" | "indexed" | "none";
      returnValues?: boolean;
    },
  ): Promise<{ matches: VectorizeMatch[] }>;
  getByIds(ids: string[]): Promise<unknown[]>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

export interface HyperdriveBinding {
  connectionString?: string;
}

export interface WorkflowInstanceLike {
  id: string;
  status(): Promise<unknown>;
  terminate(): Promise<void>;
  restart(): Promise<void>;
  sendEvent?(event: { type: string; payload?: unknown }): Promise<void>;
}

export interface WorkflowBindingLike {
  create(opts: { id?: string; params?: unknown }): Promise<{ id: string }>;
  createBatch(opts: { id?: string; params?: unknown }[]): Promise<{ id: string }[]>;
  get(id: string): Promise<WorkflowInstanceLike>;
}

/** Minimal structural view of a Cache API cache. */
interface CacheLike {
  match(request: Request): Promise<{ text(): Promise<string> } | null | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** Minimal structural view of `globalThis.caches`. */
interface CacheStorageLike {
  default: CacheLike;
}

function defaultCache(): CacheLike {
  const cache = (globalThis as unknown as { caches?: CacheStorageLike }).caches?.default;
  if (!cache) {
    throw new Error("Cache API is not available: globalThis.caches.default is unavailable");
  }
  return cache;
}

/** Optional durable-effects wiring for queue sends (see effects.ts). */
export interface BindingsFxDeps {
  fx: import("./effects.js").DurableFx;
}

export class StillBindings {
  constructor(
    private readonly env: Record<string, unknown>,
    private readonly fxDeps?: BindingsFxDeps,
  ) {}

  /** Return the named binding, or throw if it is not configured in `env`. */
  required<T = unknown>(name: string): T {
    const value = this.env[name];
    if (value === undefined || value === null) {
      throw new Error(`binding '${name}' is not configured`);
    }
    return value as T;
  }

  kv(name: string): {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix?: string, limit?: number): Promise<string[]>;
  } {
    const binding = this.required<KvBinding>(name);
    return {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        const value = await binding.get(key);
        // Workers KV reports a miss as `null`; this wrapper reports it as
        // `undefined` so callers can distinguish "absent" from stored values.
        return (value === null || value === undefined ? undefined : value) as T | undefined;
      },
      async put(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
        if (ttlSeconds !== undefined) {
          await binding.put(key, value, { expirationTtl: ttlSeconds });
        } else {
          await binding.put(key, value);
        }
      },
      async delete(key: string): Promise<void> {
        await binding.delete(key);
      },
      async list(prefix?: string, limit?: number): Promise<string[]> {
        const opts: { prefix?: string; limit?: number } = {};
        if (prefix !== undefined) opts.prefix = prefix;
        if (limit !== undefined) opts.limit = limit;
        const result = await binding.list(opts);
        return result.keys.map((k) => k.name);
      },
    };
  }

  r2(name: string): {
    putText(key: string, text: string): Promise<void>;
    getText(key: string): Promise<string | null>;
    putBytes(key: string, bytes: Uint8Array): Promise<void>;
    delete(key: string): Promise<void>;
  } {
    const binding = this.required<R2Binding>(name);
    return {
      async putText(key: string, text: string): Promise<void> {
        await binding.put(key, text);
      },
      async getText(key: string): Promise<string | null> {
        const object = await binding.get(key);
        if (object === null || object === undefined) return null;
        return object.text();
      },
      async putBytes(key: string, bytes: Uint8Array): Promise<void> {
        await binding.put(key, bytes);
      },
      async delete(key: string): Promise<void> {
        await binding.delete(key);
      },
    };
  }

  d1(name: string): {
    all<T = unknown>(sql: string, ...binds: unknown[]): Promise<T[]>;
    first<T = unknown>(sql: string, ...binds: unknown[]): Promise<T | null>;
    run(sql: string, ...binds: unknown[]): Promise<unknown>;
  } {
    const binding = this.required<D1Binding>(name);
    const prepare = (sql: string, ...binds: unknown[]): D1Prepared =>
      binding.prepare(sql).bind(...binds);
    return {
      async all<T = unknown>(sql: string, ...binds: unknown[]): Promise<T[]> {
        const result = await prepare(sql, ...binds).all();
        return result.results as T[];
      },
      async first<T = unknown>(sql: string, ...binds: unknown[]): Promise<T | null> {
        const result = await prepare(sql, ...binds).first();
        return (result ?? null) as T | null;
      },
      async run(sql: string, ...binds: unknown[]): Promise<unknown> {
        return prepare(sql, ...binds).run();
      },
    };
  }

  queue<T = unknown>(name: string): {
    send(message: T, opts?: { key?: string }): Promise<void>;
    sendBatch(messages: T[], opts?: { keys?: (string | undefined)[] }): Promise<void>;
  } {
    const binding = this.required<QueueBinding<T>>(name);
    const fx = this.fxDeps?.fx;
    if (fx) {
      // Durable path: intent journaled before send, stable fx embedded,
      // pending intents replayed by the adapter after crashes. Consumers
      // (Still actors) dedupe by fx — effectively-once handler processing
      // within the seen-window for keyed/auto-keyed sends.
      return {
        async send(message: T, opts?: { key?: string }): Promise<void> {
          await fx.send(name, message, opts);
        },
        async sendBatch(messages: T[], opts?: { keys?: (string | undefined)[] }): Promise<void> {
          await fx.sendBatch(name, [...messages], opts);
        },
      };
    }
    return {
      async send(message: T): Promise<void> {
        await binding.send(message);
      },
      async sendBatch(messages: T[]): Promise<void> {
        // Platform expects MessageSendRequest wrappers ({body}), not raw values.
        const wrapped: QueueSendRequest<T>[] = messages.map((m) =>
          m && typeof m === "object" && "body" in (m as Record<string, unknown>) ? (m as unknown as QueueSendRequest<T>) : { body: m },
        );
        await binding.sendBatch(wrapped);
      },
    };
  }

  analytics(name: string): {
    record(blob: string, double?: number, index?: string): void;
  } {
    const binding = this.required<AnalyticsBinding>(name);
    return {
      record(blob: string, double?: number, index?: string): void {
        const point: { indexes?: string[]; blobs?: string[]; doubles?: number[] } = {
          blobs: [blob],
        };
        if (double !== undefined) point.doubles = [double];
        if (index !== undefined) point.indexes = [index];
        binding.writeDataPoint(point);
      },
    };
  }

  vectorize(name: string): {
    upsert(vectors: VectorizeVector[]): Promise<unknown>;
    query(
      vector: number[],
      opts?: { topK?: number; filter?: Record<string, unknown>; returnMetadataAll?: boolean; namespace?: string; returnValues?: boolean },
    ): Promise<VectorizeMatch[]>;
    getByIds(ids: string[]): Promise<unknown[]>;
    deleteByIds(ids: string[]): Promise<unknown>;
  } {
    const binding = this.required<VectorizeBinding>(name);
    return {
      async upsert(vectors: VectorizeVector[]): Promise<unknown> {
        // Platform accepts at most 1000 vectors per upsert call: chunk it.
        let last: unknown;
        for (let i = 0; i < vectors.length; i += 1000) {
          last = await binding.upsert(vectors.slice(i, i + 1000));
        }
        return last;
      },
      async query(
        vector: number[],
        opts?: { topK?: number; filter?: Record<string, unknown>; returnMetadataAll?: boolean; namespace?: string; returnValues?: boolean },
      ): Promise<VectorizeMatch[]> {
        // Platform default topK is 5; full-metadata retrieval caps at 50.
        const rawTopK = opts?.topK;
        let topK =
          typeof rawTopK === "number" && Number.isFinite(rawTopK) ? Math.max(1, Math.floor(rawTopK)) : 5;
        if (opts?.returnMetadataAll) topK = Math.min(topK, 50);
        const result = await binding.query(vector, {
          topK,
          ...(opts?.filter !== undefined ? { filter: opts.filter } : {}),
          ...(opts?.namespace !== undefined ? { namespace: opts.namespace } : {}),
          ...(opts?.returnValues !== undefined ? { returnValues: opts.returnValues } : {}),
          ...(opts?.returnMetadataAll ? { returnMetadata: "all" as const } : {}),
        });
        return result.matches;
      },
      async getByIds(ids: string[]): Promise<unknown[]> {
        return binding.getByIds(ids);
      },
      async deleteByIds(ids: string[]): Promise<unknown> {
        return binding.deleteByIds(ids);
      },
    };
  }

  /** Hyperdrive: the binding carries a ready-to-use connection string. */
  hyperdrive(name: string): { connectionString: string } {
    const binding = this.required<HyperdriveBinding>(name);
    if (typeof binding.connectionString !== "string" || !binding.connectionString) {
      throw new Error(`hyperdrive binding '${name}' has no connectionString`);
    }
    return { connectionString: binding.connectionString };
  }

  workflow(name: string): {
    create(params?: unknown, id?: string): Promise<{ id: string }>;
    createBatch(items: { params?: unknown; id?: string }[]): Promise<{ id: string }[]>;
    get(id: string): Promise<{
      id: string;
      status(): Promise<unknown>;
      terminate(): Promise<void>;
      restart(): Promise<void>;
      sendEvent(type: string, payload?: unknown): Promise<void>;
    }>;
  } {
    const binding = this.required<WorkflowBindingLike>(name);
    return {
      async create(params?: unknown, id?: string): Promise<{ id: string }> {
        return binding.create(id !== undefined ? { id, params } : { params });
      },
      async createBatch(items: { params?: unknown; id?: string }[]): Promise<{ id: string }[]> {
        return binding.createBatch(items);
      },
      async get(id: string) {
        const inst = await binding.get(id);
        return {
          id: inst.id,
          status: () => inst.status(),
          terminate: () => inst.terminate(),
          restart: () => inst.restart(),
          sendEvent: async (type: string, payload?: unknown) => {
            if (typeof inst.sendEvent !== "function") throw new Error(`workflow instance '${id}' does not support sendEvent`);
            await inst.sendEvent({ type, payload });
          },
        };
      },
    };
  }

  /**
   * Read a secret from the environment (set via `wrangler secret put`,
   * never committed to wrangler.jsonc). Throws when missing/empty/non-string.
   */
  secret(name: string): string {
    const value = this.env[name];
    if (typeof value !== "string" || !value) {
      throw new Error(`secret '${name}' is not configured (set it with: wrangler secret put ${name})`);
    }
    return value;
  }

  /** The Workers AI binding (`env.AI`), unmodified. */
  ai(): unknown {
    return this.required("AI");
  }

  /** Pass through any other binding (e.g. a service binding) unchanged. */
  service<T = unknown>(name: string): T {
    return this.required<T>(name);
  }

  /**
   * Look `key` up in the default Cache API cache.
   * Returns the cached body as text, or `null` on a miss.
   * Throws a clear error when the Cache API is unavailable.
   */
  private cacheRequest(key: string): Request {
    // Cache API requires fully-qualified http(s) URLs; anything else
    // (bare keys, "probe:cache" opaque-scheme strings) gets a namespace.
    try {
      const u = new URL(key);
      if (u.protocol === "http:" || u.protocol === "https:") return new Request(key);
    } catch {
      /* fall through to namespaced key */
    }
    return new Request(`https://still.cache/${encodeURIComponent(key)}`);
  }

  async cacheMatch(key: string): Promise<string | null> {
    const response = await defaultCache().match(this.cacheRequest(key));
    if (response === null || response === undefined) return null;
    return response.text();
  }

  /**
   * Store `body` under `key` in the default Cache API cache.
   * Throws a clear error when the Cache API is unavailable.
   */
  async cachePut(key: string, body: string, contentType = "text/plain"): Promise<void> {
    // Explicit cacheability: a bare Response can be treated as
    // max-age=0 (immediately stale) by Cache API implementations.
    await defaultCache().put(
      this.cacheRequest(key),
      new Response(body, { headers: { "content-type": contentType, "cache-control": "public, max-age=3600" } }),
    );
  }
}
