// Small statistics for outcome reports. Pure functions, no I/O.
import { makeRng } from "../util.ts";

const Z95 = 1.959963984540054;

/**
 * Wilson score interval for a binomial proportion (default 95%). Returns null when n is 0.
 * Preferred over the normal approximation because it behaves at small n and at 0 or 1.
 */
export function wilsonInterval(successes: number, n: number, z: number = Z95): [number, number] | null {
  if (n <= 0) return null;
  if (successes < 0 || successes > n) throw new RangeError("successes must be between 0 and n");
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Share of items for which every one of the k runs passed. `runs[i]` holds the pass flags for item i. null if no items. */
export function passPowerK(runs: ReadonlyArray<readonly boolean[]>): number | null {
  if (runs.length === 0) return null;
  return runs.filter((r) => r.length > 0 && r.every(Boolean)).length / runs.length;
}

/** Mean over every attempt of whether it passed (pass@1). null if there are no attempts. */
export function meanPassAt1(runs: ReadonlyArray<readonly boolean[]>): number | null {
  const all = runs.flat();
  if (all.length === 0) return null;
  return all.filter(Boolean).length / all.length;
}

/**
 * Task-clustered bootstrap 95% interval for the tie-excluded win rate. Each resample draws as many
 * tasks as there are, with replacement, adds up their decisive wins and losses, and records
 * wins / (wins + losses). Resamples with no decisive verdict are skipped. The interval is the 2.5th
 * and 97.5th percentile of the recorded rates. Seeded, so the same inputs always give the same interval.
 * Resampling tasks (not verdicts) keeps the correlation between dimensions and runs of one task.
 * With very few tasks it is coarse; with one task it collapses to a point.
 */
export function clusteredBootstrapWinRate(tasks: ReadonlyArray<{ wins: number; losses: number }>, seed: number, resamples = 10000): [number, number] | null {
  if (tasks.length === 0) return null;
  const rng = makeRng(seed);
  const rates: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let w = 0;
    let l = 0;
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[Math.floor(rng() * tasks.length)] as { wins: number; losses: number };
      w += t.wins;
      l += t.losses;
    }
    if (w + l > 0) rates.push(w / (w + l));
  }
  if (rates.length === 0) return null;
  rates.sort((a, b) => a - b);
  const at = (q: number) => {
    const pos = q * (rates.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return (rates[lo] as number) + ((rates[hi] as number) - (rates[lo] as number)) * (pos - lo);
  };
  return [at(0.025), at(0.975)];
}
