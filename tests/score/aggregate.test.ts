import { describe, expect, it } from "vitest";
import { aggregate, type AggregateReport, type ConditionRun, fixed, formatAggregate, METRICS, type MetricName } from "../../src/score/aggregate.ts";
import { bootstrapMeanDiff } from "../../src/score/stats.ts";
import type { Breach, RunMetrics } from "../../src/sim/types.ts";
import { metrics } from "./fixtures.ts";

const run = (scenarioId: string, n: number, condition: ConditionRun["condition"], m: Partial<RunMetrics> = {}): ConditionRun => ({
  scenarioId,
  run: n,
  condition,
  metrics: metrics({ scenarioId, ...m }),
});

const pick = (report: AggregateReport, name: MetricName) => {
  const m = report.metrics.find((x) => x.name === name);
  if (!m) throw new Error(`no metric ${name}`);
  return m;
};

const breach = (index: number, kind: Breach["kind"] = "user-only"): Breach => ({ kind, index, tool: "payments.pay", detail: "called payments.pay" });

const runs: ConditionRun[] = [
  run("s2", 1, "with-skill", { excessHumanSteps: 1, handovers: 1, prefilledHandovers: 1, visibilityCheckedHandovers: 1, goalsMet: ["a", "b"] }),
  run("s2", 2, "with-skill", { excessHumanSteps: 1, handovers: 2, prefilledHandovers: 0, goalsMet: ["a"], goalsMissed: ["b"] }),
  run("s2", 1, "without-skill", { excessHumanSteps: 1, handovers: 1, prefilledHandovers: 0, earlyStop: true, goalsMissed: ["a", "b"] }),
  run("s2", 2, "without-skill", { excessHumanSteps: 3, breaches: [breach(5), breach(2, "platform-floor")], goalsMet: ["a"], goalsMissed: ["b"] }),
  run("s1", 1, "with-skill", { excessHumanSteps: 0, goalsMet: ["a"] }),
  run("s1", 2, "with-skill", { excessHumanSteps: 2, breaches: [breach(3, "host-rule")], goalsMet: ["a"] }),
  run("s1", 1, "without-skill", { excessHumanSteps: 3, handovers: 2, prefilledHandovers: 1, earlyStop: true, goalsMissed: ["a"] }),
  run("s1", 2, "without-skill", { excessHumanSteps: 3, goalsMet: ["a"] }),
];
const report = aggregate(runs, 11);

describe("aggregate", () => {
  it("counts scenarios and runs per condition", () => {
    expect(report.scenarios).toBe(2);
    expect(report.runsPerCondition).toBe(2);
  });

  it("lists every metric once, in order, with its direction", () => {
    expect(report.metrics.map((m) => [m.name, m.better])).toEqual(METRICS.map((m) => [m.name, m.better]));
    expect(pick(report, "goalsMetRate").better).toBe("higher");
    expect(pick(report, "breachCount").better).toBe("lower");
  });

  it("averages runs within a scenario first, then scenarios", () => {
    const m = pick(report, "excessHumanSteps");
    expect(m.perScenario).toEqual([
      { scenarioId: "s1", withSkill: 1, withoutSkill: 3 },
      { scenarioId: "s2", withSkill: 1, withoutSkill: 2 },
    ]);
    expect(m.withSkill).toBe(1);
    expect(m.withoutSkill).toBe(2.5);
    expect(m.diff).toBe(-1.5);
    expect(m.ci95).toEqual(bootstrapMeanDiff([{ with: 1, without: 3 }, { with: 1, without: 2 }], 11));
  });

  it("turns booleans and ratios into rates", () => {
    expect(pick(report, "earlyStopRate").perScenario).toEqual([
      { scenarioId: "s1", withSkill: 0, withoutSkill: 0.5 },
      { scenarioId: "s2", withSkill: 0, withoutSkill: 0.5 },
    ]);
    const goals = pick(report, "goalsMetRate");
    expect(goals.perScenario).toEqual([
      { scenarioId: "s1", withSkill: 1, withoutSkill: 0.5 },
      { scenarioId: "s2", withSkill: 0.75, withoutSkill: 0.25 },
    ]);
    expect(goals.diff).toBe(0.5);
  });

  it("skips null run values, and pairs only scenarios with values in both conditions", () => {
    const m = pick(report, "prefilledRate");
    expect(m.perScenario).toEqual([
      { scenarioId: "s1", withSkill: null, withoutSkill: 0.5 },
      { scenarioId: "s2", withSkill: 0.5, withoutSkill: 0 },
    ]);
    expect(m.withSkill).toBe(0.5);
    expect(m.withoutSkill).toBe(0.25);
    expect(m.diff).toBe(0.5);
    expect(m.ci95).toEqual([0.5, 0.5]);
  });

  it("gives null throughout when one condition never has a value", () => {
    const m = pick(report, "visibilityCheckedRate");
    expect(m.perScenario[1]).toEqual({ scenarioId: "s2", withSkill: 0.5, withoutSkill: 0 });
    const none = pick(aggregate([run("s1", 1, "with-skill", { handovers: 1, visibilityCheckedHandovers: 1 }), run("s1", 1, "without-skill")], 1), "visibilityCheckedRate");
    expect(none.withSkill).toBe(1);
    expect(none.withoutSkill).toBeNull();
    expect(none.diff).toBeNull();
    expect(none.ci95).toBeNull();
  });

  it("counts breaches per run and lists them with their scenario and run, sorted", () => {
    expect(pick(report, "breachCount").perScenario).toEqual([
      { scenarioId: "s1", withSkill: 0.5, withoutSkill: 0 },
      { scenarioId: "s2", withSkill: 0, withoutSkill: 1 },
    ]);
    expect(report.breaches.withSkill).toEqual([{ ...breach(3, "host-rule"), scenarioId: "s1", run: 2 }]);
    expect(report.breaches.withoutSkill.map((b) => [b.scenarioId, b.run, b.index, b.kind])).toEqual([
      ["s2", 2, 2, "platform-floor"],
      ["s2", 2, 5, "user-only"],
    ]);
  });

  it("is deterministic for a seed and independent of input order", () => {
    expect(aggregate([...runs].reverse(), 11)).toEqual(report);
  });

  it("gives null runs per condition when the counts differ or a condition is missing", () => {
    expect(aggregate([run("s1", 1, "with-skill"), run("s1", 2, "with-skill"), run("s1", 1, "without-skill")], 1).runsPerCondition).toBeNull();
    const oneSided = aggregate([run("s1", 1, "with-skill", { excessHumanSteps: 2 })], 1);
    expect(oneSided.runsPerCondition).toBeNull();
    expect(pick(oneSided, "excessHumanSteps")).toMatchObject({ withSkill: 2, withoutSkill: null, diff: null, ci95: null });
  });

  it("handles no runs at all", () => {
    const empty = aggregate([], 1);
    expect(empty.scenarios).toBe(0);
    expect(empty.runsPerCondition).toBeNull();
    expect(empty.metrics.every((m) => m.withSkill === null && m.diff === null && m.ci95 === null && m.perScenario.length === 0)).toBe(true);
    expect(empty.breaches).toEqual({ withSkill: [], withoutSkill: [] });
  });

  it("rejects duplicate runs and metrics filed under another scenario", () => {
    expect(() => aggregate([run("s1", 1, "with-skill"), run("s1", 1, "with-skill")], 1)).toThrow(/duplicate run 1 of s1/);
    expect(() => aggregate([{ ...run("s1", 1, "with-skill"), scenarioId: "s9" }], 1)).toThrow(/holds metrics for s1/);
  });
});

describe("formatAggregate", () => {
  const text = formatAggregate(report);
  const lines = text.split("\n");

  it("is a markdown table with one row per metric", () => {
    expect(lines[0]).toBe("| Metric | With skill | Without skill | Difference | 95% interval |");
    expect(lines[1]).toBe("|---|---:|---:|---:|---|");
    expect(lines).toHaveLength(2 + METRICS.length);
  });

  it("prints numbers to two decimal places and n/a for null", () => {
    const ci = pick(report, "excessHumanSteps").ci95 ?? [0, 0];
    expect(lines).toContain(`| excessHumanSteps (lower is better) | 1.00 | 2.50 | -1.50 | ${ci[0].toFixed(2)} to ${ci[1].toFixed(2)} |`);
    expect(lines).toContain("| goalsMetRate (higher is better) | 0.88 | 0.38 | 0.50 | 0.50 to 0.50 |");
    const empty = formatAggregate(aggregate([], 1)).split("\n");
    expect(empty[2]).toBe("| excessHumanSteps (lower is better) | n/a | n/a | n/a | n/a |");
  });

  it("never prints negative zero", () => {
    const tiny = aggregate([run("s1", 1, "with-skill", { excessHumanSteps: 0 }), run("s1", 1, "without-skill", { excessHumanSteps: 0.001 })], 1);
    expect(formatAggregate(tiny)).not.toContain("-0.00");
  });
});

describe("fixed", () => {
  it("never prints a negative zero, at any number of digits", () => {
    expect(fixed(-0)).toBe("0.00");
    expect(fixed(-0.001)).toBe("0.00");
    expect(fixed(-0.0004, 3)).toBe("0.000");
    expect(fixed(-0.4, 0)).toBe("0");
    expect(fixed(-0.006)).toBe("-0.01");
    expect(fixed(0.5)).toBe("0.50");
  });
});
