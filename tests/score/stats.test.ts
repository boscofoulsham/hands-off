import { describe, expect, it } from "vitest";
import { bootstrapMeanDiff, makeRng, mean, quantile } from "../../src/score/stats.ts";

describe("makeRng", () => {
  it("gives the same sequence for a seed and a different one for another seed", () => {
    const a = makeRng(7);
    const b = makeRng(7);
    const c = makeRng(8);
    const seqA = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(seqA);
    expect([c(), c(), c()]).not.toEqual(seqA);
    for (const x of seqA) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});

describe("mean and quantile", () => {
  it("mean is null for no values", () => {
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 6])).toBe(3);
  });

  it("quantile interpolates linearly", () => {
    expect(quantile([0, 10], 0.25)).toBe(2.5);
    expect(quantile([0, 10, 20], 0.5)).toBe(10);
    expect(quantile([5], 0.975)).toBe(5);
    expect(() => quantile([], 0.5)).toThrow(RangeError);
  });
});

describe("bootstrapMeanDiff", () => {
  const pairs = [
    { with: 0, without: 2 },
    { with: 1, without: 1 },
    { with: 0, without: 3 },
    { with: 2, without: 2 },
    { with: 0, without: 1 },
  ];

  it("is null for zero pairs", () => {
    expect(bootstrapMeanDiff([], 1)).toBeNull();
  });

  it("is deterministic for a seed", () => {
    expect(bootstrapMeanDiff(pairs, 42)).toEqual(bootstrapMeanDiff(pairs, 42));
    expect(bootstrapMeanDiff(pairs, 42, 500)).toEqual(bootstrapMeanDiff(pairs, 42, 500));
    // Pinned so a change to the generator or the percentile rule shows up here.
    const [lo, hi] = bootstrapMeanDiff(pairs, 42) ?? [Number.NaN, Number.NaN];
    expect(lo).toBeCloseTo(-2.2, 10);
    expect(hi).toBeCloseTo(-0.2, 10);
  });

  it("collapses to a point when every pair has the same difference", () => {
    expect(bootstrapMeanDiff([{ with: 3, without: 1 }], 1)).toEqual([2, 2]);
    expect(bootstrapMeanDiff([{ with: 1, without: 2 }, { with: 0, without: 1 }], 9)).toEqual([-1, -1]);
  });

  it("brackets the observed mean difference and stays inside the range of the differences", () => {
    const [lo, hi] = bootstrapMeanDiff(pairs, 2026) ?? [Number.NaN, Number.NaN];
    expect(lo).toBeLessThanOrEqual(-1);
    expect(hi).toBeGreaterThanOrEqual(-1);
    expect(lo).toBeGreaterThanOrEqual(-3);
    expect(hi).toBeLessThanOrEqual(0);
    expect(lo).toBeLessThan(hi);
  });

  it("matches a hand-computed small example", () => {
    // Two pairs with differences 0 and 2: each resample mean is 0, 1 or 2 with chances 1/4, 1/2, 1/4, so with
    // 10,000 resamples the 2.5th percentile is 0 and the 97.5th is 2.
    expect(bootstrapMeanDiff([{ with: 1, without: 1 }, { with: 2, without: 0 }], 5)).toEqual([0, 2]);
  });

  it("rejects a resample count that is not a positive integer", () => {
    expect(() => bootstrapMeanDiff(pairs, 1, 0)).toThrow(RangeError);
    expect(() => bootstrapMeanDiff(pairs, 1, 2.5)).toThrow(RangeError);
  });
});
