/**
 * Deterministic due-date/amount extraction for parse-due handlers.
 * Lives outside engine.ts so programs without parse-due do not bundle it
 * (injected via EngineOptions.parseDueImpl / generated override).
 */

const MONTHS: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

const MONTH_RE = "(January|February|March|April|May|June|July|August|September|October|November|December)";

/**
 * Apply an extraction to actor state (proof-of-payment semantics verbatim
 * from the former engine.ts applyParsed, Phase 4 E6 extraction).
 * Injected only for programs with parse-due handlers.
 */
export type ParseDueApply = (
  stateNames: Set<string>,
  paidField: string | undefined,
  getField: (name: string) => unknown,
  setField: (name: string, value: unknown) => void,
  parsed: { amount?: number; dueMs?: number },
) => void;

export const applyParsedImpl: ParseDueApply = (stateNames, paidField, getField, setField, parsed) => {
  if (parsed.amount === undefined && parsed.dueMs === undefined) return;
  const has = (name: string) => stateNames.has(name);
  if (paidField && has("amount") && parsed.amount !== undefined) {
    const current = Number(getField("amount") ?? 0);
    if (current !== 0 && parsed.amount === current) {
      setField(paidField, true);
      return;
    }
    if (current === 0) {
      setField("amount", parsed.amount);
      if (parsed.dueMs !== undefined && has("due")) setField("due", parsed.dueMs);
      return;
    }
    return;
  }
  if (parsed.amount !== undefined && has("amount")) setField("amount", parsed.amount);
  if (parsed.dueMs !== undefined && has("due")) setField("due", parsed.dueMs);
};

/** Validate a UTC calendar date and return its epoch ms, or undefined on rollover/out-of-range. */
function validUtc(y: number, m0: number, d: number): number | undefined {
  if (!Number.isInteger(y) || !Number.isInteger(m0) || !Number.isInteger(d)) return undefined;
  if (m0 < 0 || m0 > 11 || d < 1 || d > 31) return undefined;
  const ms = Date.UTC(y, m0, d);
  if (!Number.isFinite(ms)) return undefined;
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m0 || dt.getUTCDate() !== d) return undefined;
  return ms;
}

/** Extract an amount and/or a due date from free text (email/receipt). Pure + deterministic, lazy short-circuit. */
export function parseDueText(rawText: string): { amount?: number; dueMs?: number } {
  const out: { amount?: number; dueMs?: number } = {};
  const raw = typeof rawText === "string" ? rawText : "";
  const text = raw.length > 20_000 ? raw.slice(0, 20_000) : raw;
  const amountMatch =
    text.match(/(?:[$£€]\s*|USD\s*|EUR\s*|GBP\s*)(\d[\d,]*(?:\.\d{2})?)/i) ??
    text.match(/(?:amount|total|due|sum|balance)[^\d]{0,24}(\d[\d,]*(?:\.\d{2})?)/i);
  if (amountMatch) {
    const v = Number(amountMatch[1].replace(/,/g, ""));
    if (Number.isFinite(v)) out.amount = v;
  }
  const isoRe = /(\d{4})-(\d{2})-(\d{2})/g;
  let m: RegExpExecArray | null;
  while ((m = isoRe.exec(text)) !== null) {
    const ms = validUtc(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (ms !== undefined) {
      out.dueMs = ms;
      return out;
    }
  }
  const slashRe = /\b(\d{2})\/(\d{2})\/(\d{4})\b/g;
  while ((m = slashRe.exec(text)) !== null) {
    const ms = validUtc(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    if (ms !== undefined) {
      out.dueMs = ms;
      return out;
    }
  }
  const dayMonthRe = new RegExp(`\\b(\\d{1,2})\\s+${MONTH_RE}\\s+(\\d{4})\\b`, "ig");
  while ((m = dayMonthRe.exec(text)) !== null) {
    const ms = validUtc(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
    if (ms !== undefined) {
      out.dueMs = ms;
      return out;
    }
  }
  const monthDayRe = new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "ig");
  while ((m = monthDayRe.exec(text)) !== null) {
    const ms = validUtc(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
    if (ms !== undefined) {
      out.dueMs = ms;
      return out;
    }
  }
  return out;
}
