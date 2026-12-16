/**
 * Phi-accrual failure detection math (Hayashibara et al.; as used by
 * Akka's heartbeat detector). Instead of a fixed timeout, the detector
 * estimates how long the current silence has been going relative to the
 * observed inter-arrival distribution:
 *
 *   phi(elapsed) = -log10(1 - F(elapsed))
 *
 * where F is the CDF of a normal distribution fitted to recent
 * inter-arrival intervals. phi=1 means "10% of gaps are this long",
 * phi=2 → 1%, phi=3 → 0.1%. Two-stage alerting (suspect at low phi,
 * alert at high phi) catches real outages minutes before a fixed
 * timeout while keeping false alerts rare — thresholds adapt to each
 * source's actual jitter instead of one magic number.
 *
 * Stddev is floored at 5% of the mean: perfectly periodic pings have
 * std≈0, which would make any millisecond of jitter look catastrophic.
 */

export function meanStd(xs: readonly number[]): { mean: number; std: number } {
  if (!xs.length) return { mean: 0, std: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / xs.length;
  const rawStd = Math.sqrt(variance);
  return { mean, std: Math.max(rawStd, mean * 0.05) };
}

/** Abramowitz–Stegun erf approximation (epsilon ~1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** Inverse normal CDF (Acklam's rational approximation). */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285984469534e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q: number;
  let r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > phigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Phi accrual value for an elapsed silence given recent inter-arrival intervals (ms). */
export function phiAccrual(elapsedMs: number, intervals: readonly number[]): number {
  if (intervals.length < 1 || elapsedMs <= 0) return 0;
  const { mean, std } = meanStd(intervals);
  if (mean <= 0) return 0;
  const f = normalCdf((elapsedMs - mean) / std);
  const clamped = Math.min(Math.max(f, 0), 1 - 1e-12);
  return Math.max(0, -Math.log10(1 - clamped));
}

/** Elapsed ms at which phiAccrual reaches `phi` for the given intervals. */
export function phiThresholdMs(intervals: readonly number[], phi: number): number {
  const { mean, std } = meanStd(intervals);
  const p = 1 - Math.pow(10, -phi);
  return mean + normInv(p) * std;
}

/** Both thresholds from one mean/std pass (hot path: called per fed event). */
export function phiThresholds(
  intervals: readonly number[],
  suspectPhi: number,
  alertPhi: number,
): { suspectMs: number; alertMs: number } {
  const { mean, std } = meanStd(intervals);
  return {
    suspectMs: mean + normInv(1 - Math.pow(10, -suspectPhi)) * std,
    alertMs: mean + normInv(1 - Math.pow(10, -alertPhi)) * std,
  };
}
