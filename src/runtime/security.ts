/**
 * Shared security helpers for Still's HTTP entry points.
 *
 * These are deliberately small and dependency-free so they can run in a
 * Cloudflare Worker: a constant-time-ish secret comparison, the
 * authorization check built on it, and the pre-read Content-Length gate.
 * Bodies themselves are still checked after reading (chunked requests may
 * carry no Content-Length at all).
 */

/** Maximum accepted event/body size: 8 MiB. */
export const MAX_EVENT_BYTES = 8 * 1024 * 1024;

/**
 * Constant-time-ish string equality.
 *
 * Always iterates `max(a.length, b.length)` characters (out-of-range reads
 * count as 0) and folds the length difference into the accumulator, so there
 * is no early return on the first mismatch — equal-length inputs always do
 * the same amount of work regardless of where they differ. (Different
 * lengths necessarily take different amounts of work; the length diff is
 * folded in so e.g. `"a"` vs `"a\0"` still compare unequal.)
 */
export function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

/**
 * Extract the token from an `Authorization: Bearer <token>` header.
 * Returns null when there is no header or it is not a Bearer header
 * (the scheme match is case-sensitive, exactly `"Bearer "`).
 */
export function extractBearerToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  if (!authorization.startsWith("Bearer ")) return null;
  return authorization.slice("Bearer ".length);
}

/**
 * Decide whether a request is authorized against `secret`.
 *
 * - No secret configured (`undefined` or `""`): open dev mode, always true.
 * - Otherwise a dedicated token header, when present (non-null), takes
 *   precedence over the Authorization header.
 * - Otherwise an `Authorization: Bearer <token>` header is compared.
 * - Anything else (or nothing at all) is rejected.
 */
export function isAuthorized(
  input: { authorization: string | null; tokenHeader: string | null },
  secret: string | undefined,
): boolean {
  if (!secret) return true;
  if (input.tokenHeader !== null) {
    return timingSafeEqual(input.tokenHeader, secret);
  }
  const bearerToken = extractBearerToken(input.authorization);
  if (bearerToken !== null) {
    return timingSafeEqual(bearerToken, secret);
  }
  return false;
}

/**
 * Pre-read Content-Length gate.
 *
 * Null or non-numeric values pass (chunked/absent bodies are checked after
 * reading, against {@link MAX_EVENT_BYTES} by the caller); a numeric value
 * strictly greater than `maxBytes` is rejected. Exactly `maxBytes` passes.
 */
export function contentLengthOk(contentLength: string | null, maxBytes = MAX_EVENT_BYTES): boolean {
  if (contentLength === null) return true;
  const trimmed = contentLength.trim();
  if (trimmed === "") return true;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return true;
  return n <= maxBytes;
}
