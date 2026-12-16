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

/** Extract an amount and/or a due date from free text (email/receipt). Pure + deterministic, lazy short-circuit. */
export function parseDueText(rawText: string): { amount?: number; dueMs?: number } {
  const out: { amount?: number; dueMs?: number } = {};
  const text = rawText.length > 20_000 ? rawText.slice(0, 20_000) : rawText;
  const amountMatch =
    text.match(/(?:[$£€]\s*|USD\s*|EUR\s*|GBP\s*)(\d[\d,]*(?:\.\d{2})?)/i) ??
    text.match(/(?:amount|total|due|sum|balance)[^\d]{0,24}(\d[\d,]*(?:\.\d{2})?)/i);
  if (amountMatch) {
    const v = Number(amountMatch[1].replace(/,/g, ""));
    if (Number.isFinite(v)) out.amount = v;
  }
  const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    out.dueMs = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return out;
  }
  const slash = text.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
  if (slash) {
    out.dueMs = Date.UTC(Number(slash[3]), Number(slash[2]) - 1, Number(slash[1]));
    return out;
  }
  const dayMonth = text.match(new RegExp(`\\b(\\d{1,2})\\s+${MONTH_RE}\\s+(\\d{4})\\b`, "i"));
  if (dayMonth) {
    out.dueMs = Date.UTC(Number(dayMonth[3]), MONTHS[dayMonth[2].toLowerCase()], Number(dayMonth[1]));
    return out;
  }
  const monthDay = text.match(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "i"));
  if (monthDay) {
    out.dueMs = Date.UTC(Number(monthDay[3]), MONTHS[monthDay[1].toLowerCase()], Number(monthDay[2]));
  }
  return out;
}
