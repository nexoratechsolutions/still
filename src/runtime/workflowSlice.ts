/**
 * Shared chunking semantics for the Workflows slice backend.
 *
 * The DO-alarm backend (engine.stepSlice) and this Workflows backend run
 * the same user-visible slice contract — process every item exactly once
 * (modulo the backend's replay window), in fixed-size chunks — but with
 * different durability mechanics:
 *  - DO backend: progress checkpointed every 16 items in actor storage,
 *    continuations via alarms.
 *  - Workflows backend: each chunk is one `step.do`, whose result the
 *    workflow engine persists and replays on resume (completed chunks
 *    never re-run). Step names are the cache keys.
 *
 * Generated Workflow classes call `runSliceChunks` from their `run()`.
 */

export function chunkItems<T>(items: readonly T[], chunkSize: number): T[][] {
  if (chunkSize <= 0) throw new Error("chunkSize must be positive");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) out.push(items.slice(i, i + chunkSize));
  return out;
}

export type StepDo = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

export async function runSliceChunks<T>(
  items: readonly T[],
  chunkSize: number,
  stepDo: StepDo,
  processItem: (item: T) => unknown | Promise<unknown>,
): Promise<{ processed: number; chunks: number }> {
  if (chunkSize <= 0) throw new Error("chunkSize must be positive");
  // Deterministic AIMD growth (replay-safe: sizes derive only from the
  // chunk index, never from wall-clock or completion signals — a step
  // either completed and is persisted, or re-runs wholesale on resume).
  // Mirrors the DO backend's growth so invocation counts are comparable.
  let processed = 0;
  let chunks = 0;
  for (let start = 0; start < items.length; ) {
    const size = Math.min(chunkSize * 4, Math.max(chunkSize, Math.floor(chunkSize * 1.25 ** chunks)) || chunkSize);
    const chunk = items.slice(start, start + size);
    await stepDo(`chunk-${chunks}`, async () => {
      for (const item of chunk) await processItem(item);
      return chunk.length;
    });
    processed += chunk.length;
    start += chunk.length;
    chunks++;
  }
  return { processed, chunks };
}
