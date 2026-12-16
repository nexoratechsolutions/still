/**
 * Platform-agnostic AI fallback for invoice parsing.
 *
 * The deterministic parser (`parseDueText` in parseDue.ts) handles the common
 * shapes for free. When it finds nothing, `aiParseDue` pays a neuron estimate
 * (charged BEFORE the model call, so a budget rejection never calls the
 * model), prompts the model for a strict JSON reply, robustly extracts and
 * validates that reply, and caches successful parses so identical texts
 * (e.g. email redeliveries) never spend twice.
 *
 * Cost note: neurons are spent up front. If the model reply is unparseable
 * (or `runModel` itself throws), the spend is NOT refunded — we return {}
 * for unparseable replies and only cache results that carry an amount
 * and/or a due date.
 */

import { parseDueText } from "./parseDue.js";

export interface AiParseDeps {
  /** Raw LLM text response for the prompt. */
  runModel: (prompt: string) => Promise<string>;
  /** Charge neurons against the budget. May throw when the budget is exceeded. */
  spendNeurons: (n: number) => void;
  /** Optional custom estimate. Default: {@link estimateNeuronsDefault}. */
  estimateNeurons?: (text: string) => number;
  getCached: (key: string) => { amount?: number; dueMs?: number } | undefined;
  putCached: (key: string, v: { amount?: number; dueMs?: number }) => void;
}

/**
 * Default neuron estimate for one AI parse, calibrated to
 * @cf/meta/llama-3.1-8b-instruct-fp8-fast pricing (4,119 neurons / 1M input
 * tokens, 34,868 / 1M output tokens — see docs/RESEARCH-2.md §4; the plain
 * llama-3.1-8b-instruct was deprecated 2026-05-30):
 *   estInTokens  = ceil(text.length / 4 + 80)  // ~4 chars/token + prompt overhead
 *   estOutTokens = 30                          // {"amount":…,"due":"YYYY-MM-DD"}
 *   neurons = ceil(estIn*4119/1e6 + estOut*34868/1e6)
 * Worked example (600 in / 30 out): ~3.5 neurons.
 * Monotonically non-decreasing in text length.
 */
export function estimateNeuronsDefault(text: string): number {
  const estInTokens = Math.ceil(text.length / 4 + 80);
  const estOutTokens = 30;
  return Math.max(1, Math.ceil((estInTokens * 4119 + estOutTokens * 34868) / 1_000_000));
}

/** FNV-1a (32-bit), base36 — same scheme as the engine's payload hash, so cache keys line up with `aicache:` entries. */
function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

function parseAmountValue(v: unknown): number | undefined {
  if (typeof v === "number") {
    return Number.isFinite(v) && v > 0 ? v : undefined;
  }
  if (typeof v === "string") {
    const cleaned = v
      .trim()
      .replace(/,/g, "")
      .replace(/^(?:[$£€]|USD|EUR|GBP)\s*/i, "");
    const n = Number(cleaned);
    if (Number.isFinite(n) && n > 0) return n;
    // e.g. "42.50 USD" — let the deterministic parser have a go.
    const fb = parseDueText(v).amount;
    return fb !== undefined && Number.isFinite(fb) && fb > 0 ? fb : undefined;
  }
  return undefined;
}

function parseDueValue(v: unknown): number | undefined {
  if (typeof v === "number") {
    // Epoch-ms shape (a `dueMs` field rather than a `due` date string).
    return Number.isFinite(v) && v > 0 ? v : undefined;
  }
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return undefined;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const ms = Date.UTC(year, month - 1, day);
    const dt = new Date(ms);
    // Reject rollovers like 2026-13-45 or 2026-02-30 instead of Date.UTC's silent wrap.
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
      return undefined;
    }
    return ms;
  }
  const fb = parseDueText(s).dueMs;
  return fb !== undefined && Number.isFinite(fb) ? fb : undefined;
}

/** Index of the `}` matching the `{` at `start`, string-aware; -1 if unbalanced. */
function findMatchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const attempts = [raw, raw.replace(/,\s*([}\]])/g, "$1")]; // second pass: forgive trailing commas
  for (const candidate of attempts) {
    try {
      const v: unknown = JSON.parse(candidate);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        return v as Record<string, unknown>;
      }
    } catch {
      // try the next candidate / next `{` start
    }
  }
  return undefined;
}

/**
 * Find the first balanced `{...}` substring (skipping code fences and prose,
 * and stray braces in prose) that parses as a JSON object.
 */
function extractJsonObject(text: string): { raw: string; value: Record<string, unknown> } | undefined {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = findMatchingBrace(text, start);
    if (end === -1) continue;
    const raw = text.slice(start, end + 1);
    const value = tryParseJsonObject(raw);
    if (value) return { raw, value };
  }
  return undefined;
}

function validatedFallback(parsed: { amount?: number; dueMs?: number }): { amount?: number; dueMs?: number } {
  const out: { amount?: number; dueMs?: number } = {};
  if (parsed.amount !== undefined && Number.isFinite(parsed.amount) && parsed.amount > 0) {
    out.amount = parsed.amount;
  }
  if (parsed.dueMs !== undefined && Number.isFinite(parsed.dueMs)) {
    out.dueMs = parsed.dueMs;
  }
  return out;
}

function parseModelResponse(response: string): { amount?: number; dueMs?: number } {
  const extracted = extractJsonObject(response);
  if (!extracted) {
    // No JSON object at all: the deterministic parser is the fallback (prose replies like "Total $99.99 due 2026-03-04").
    return validatedFallback(parseDueText(response));
  }
  const obj = extracted.value;
  const out: { amount?: number; dueMs?: number } = {};

  const amountKeys = ["amount", "total"] as const;
  const hasAmount = amountKeys.some((k) => obj[k] !== undefined && obj[k] !== null);
  const amountRaw = obj.amount ?? obj.total;
  const amount = parseAmountValue(amountRaw);
  if (amount !== undefined) out.amount = amount;
  else if (!hasAmount) {
    // Field absent from the JSON (present-but-invalid is NOT refilled: parseDueText would lose a sign, e.g. -10 -> 10).
    const fb = parseDueText(extracted.raw).amount;
    if (fb !== undefined && Number.isFinite(fb) && fb > 0) out.amount = fb;
  }

  const dueKeys = ["due", "dueMs", "dueDate", "date"] as const;
  const hasDue = dueKeys.some((k) => obj[k] !== undefined && obj[k] !== null);
  const dueRaw = obj.due ?? obj.dueMs ?? obj.dueDate ?? obj.date;
  const dueMs = parseDueValue(dueRaw);
  if (dueMs !== undefined) out.dueMs = dueMs;
  else if (!hasDue) {
    const fb = parseDueText(extracted.raw).dueMs;
    if (fb !== undefined && Number.isFinite(fb)) out.dueMs = fb;
  }

  return out;
}

/**
 * Parse an amount and/or due date from `text` via the model, with caching
 * and up-front neuron charging per the contract in the file header.
 * Returns {} when the model reply carries nothing valid (neurons already spent).
 */
export async function aiParseDue(
  text: string,
  deps: AiParseDeps,
): Promise<{ amount?: number; dueMs?: number }> {
  const key = `aicache:${hashText(text)}`;

  const cached = deps.getCached(key);
  if (cached != null) {
    const out: { amount?: number; dueMs?: number } = {};
    if (cached.amount !== undefined) out.amount = cached.amount;
    if (cached.dueMs !== undefined) out.dueMs = cached.dueMs;
    return out;
  }

  // Charge BEFORE calling the model; a throw here propagates and the model is never called.
  const estimate = deps.estimateNeurons ? deps.estimateNeurons(text) : estimateNeuronsDefault(text);
  deps.spendNeurons(estimate);

  const prompt = [
    "Extract the amount and due date from the invoice text below.",
    'Reply with ONLY JSON in exactly this shape: {"amount":number,"due":"YYYY-MM-DD"}',
    "Omit a field (or set it to null) if it is not present. Do not add any other text, markdown, or code fences.",
    "--- BEGIN INVOICE TEXT ---",
    text,
    "--- END INVOICE TEXT ---",
  ].join("\n");

  // If runModel throws, the spend above is not refunded and the error propagates.
  const response = await deps.runModel(prompt);
  const result = parseModelResponse(response);

  // Only successful parses are cached; an unparseable reply returns {} and may be retried (at a fresh cost) later.
  if (result.amount !== undefined || result.dueMs !== undefined) {
    deps.putCached(key, { ...result });
  }
  return result;
}

export interface AiFallbackDeps {
  /** Call the model with a prompt, return raw text. */
  runModel: (prompt: string) => Promise<string>;
  spendNeurons: (n: number) => void;
  getCached: (key: string) => { amount?: number; dueMs?: number } | undefined;
  putCached: (key: string, v: { amount?: number; dueMs?: number }) => void;
  estimateNeurons?: (text: string) => number;
}

/**
 * Adapter-side fallback: if the deterministic parser finds nothing, pay
 * neurons (hard-gated by the caller's spendNeurons) and return a synthetic
 * deterministic payload ("Total <amount> due <YYYY-MM-DD>") for the engine
 * to apply through the normal proof logic. Returns the original text when
 * the deterministic parser already succeeded or the model found nothing.
 */
export async function aiFallbackPayload(text: string, deps: AiFallbackDeps): Promise<string> {
  const det = parseDueText(text);
  if (det.amount !== undefined || det.dueMs !== undefined) return text;
  const parsed = await aiParseDue(text, deps);
  const parts: string[] = [];
  if (parsed.amount !== undefined) parts.push(`Total ${parsed.amount}`);
  if (parsed.dueMs !== undefined) parts.push(`due ${new Date(parsed.dueMs).toISOString().slice(0, 10)}`);
  return parts.length ? parts.join(" ") : text;
}
