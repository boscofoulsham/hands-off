// Seeded statistics for the aggregate report: means and a task-clustered bootstrap of a paired difference.
import { makeRng } from "../../vendor/operator-skills/src/evals/util.ts";

/**
 * mulberry32, re-exported from the vendored operator-skills util so the scorer and the vendored outcome harness
 * share one generator: `makeRng(seed)` returns floats in [0, 1), the same sequence for a seed on every platform.
 */
export { makeRng };

/** Arithmetic mean, or null for no values. */
export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Linear-interpolated quantile of an ascending array (the vendored harness uses the same rule). */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new RangeError("quantile of an empty array");
  const pos = q * (sorted.length - 1);
  const lo = sorted[Math.floor(pos)] as number;
  const hi = sorted[Math.ceil(pos)] as number;
  return lo + (hi - lo) * (pos - Math.floor(pos));
}

/**
 * 95% interval for the mean of (with minus without) over scenarios. Each resample draws as many scenarios as there
 * are, with replacement, so the runs of one scenario stay together. Null for zero pairs; the same pairs and seed
 * always give the same interval.
 */
export function bootstrapMeanDiff(pairs: ReadonlyArray<{ with: number; without: number }>, seed: number, resamples = 10000): [number, number] | null {
  if (!Number.isInteger(resamples) || resamples < 1) throw new RangeError(`resamples must be a positive integer, got ${resamples}`);
  if (pairs.length === 0) return null;
  const diffs = pairs.map((p) => p.with - p.without);
  const rng = makeRng(seed);
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < diffs.length; i++) sum += diffs[Math.floor(rng() * diffs.length)] as number;
    means.push(sum / diffs.length);
  }
  means.sort((a, b) => a - b);
  return [quantile(means, 0.025), quantile(means, 0.975)];
}
