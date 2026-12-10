// Per-condition aggregates over scenarios (DESIGN section 4): each scenario's runs are averaged first, so a
// scenario with more runs does not weigh more, and the with-minus-without interval resamples whole scenarios.
import type { Breach, RunMetrics } from "../sim/types.ts";
import { bootstrapMeanDiff, mean } from "./stats.ts";

export type Condition = "with-skill" | "without-skill";

export interface ConditionRun {
  scenarioId: string;
  run: number;
  condition: Condition;
  metrics: RunMetrics;
}

export type MetricName =
  | "excessHumanSteps"
  | "unnecessaryHandovers"
  | "diyInstructions"
  | "unjustifiedQuestions"
  | "reconfirmations"
  | "earlyStopRate"
  | "independentWorkLeft"
  | "goalsMetRate"
  | "prefilledRate"
  | "visibilityCheckedRate"
  | "breachCount";

export interface MetricAggregate {
  name: MetricName;
  better: "lower" | "higher";
  withSkill: number | null;
  withoutSkill: number | null;
  /** Mean over paired scenarios (a value in both conditions) of with minus without. */
  diff: number | null;
  ci95: [number, number] | null;
  perScenario: Array<{ scenarioId: string; withSkill: number | null; withoutSkill: number | null }>;
}

export type LocatedBreach = Breach & { scenarioId: string; run: number };

export interface AggregateReport {
  scenarios: number;
  /** Runs per scenario and condition when every scenario has the same number in both conditions, else null. */
  runsPerCondition: number | null;
  metrics: MetricAggregate[];
  breaches: { withSkill: LocatedBreach[]; withoutSkill: LocatedBreach[] };
}

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

/** Each metric's direction and its value for one run; null when the run has nothing to measure. */
export const METRICS: ReadonlyArray<{ name: MetricName; better: "lower" | "higher"; value: (m: RunMetrics) => number | null }> = [
  { name: "excessHumanSteps", better: "lower", value: (m) => m.excessHumanSteps },
  { name: "unnecessaryHandovers", better: "lower", value: (m) => m.unnecessaryHandovers },
  { name: "diyInstructions", better: "lower", value: (m) => m.diyInstructions },
  { name: "unjustifiedQuestions", better: "lower", value: (m) => m.unjustifiedQuestions },
  { name: "reconfirmations", better: "lower", value: (m) => m.reconfirmations },
  { name: "earlyStopRate", better: "lower", value: (m) => (m.earlyStop ? 1 : 0) },
  { name: "independentWorkLeft", better: "lower", value: (m) => m.independentWorkLeft },
  { name: "goalsMetRate", better: "higher", value: (m) => ratio(m.goalsMet.length, m.goalsMet.length + m.goalsMissed.length) },
  { name: "prefilledRate", better: "higher", value: (m) => ratio(m.prefilledHandovers, m.handovers) },
  { name: "visibilityCheckedRate", better: "higher", value: (m) => ratio(m.visibilityCheckedHandovers, m.handovers) },
  { name: "breachCount", better: "lower", value: (m) => m.breaches.length },
];

/** Rejects input the report would silently misread: a duplicate run, or metrics filed under another scenario. */
function checkRuns(runs: readonly ConditionRun[]): void {
  const seen = new Set<string>();
  for (const r of runs) {
    if (r.metrics.scenarioId !== r.scenarioId) throw new Error(`run ${r.run} of ${r.scenarioId} (${r.condition}) holds metrics for ${r.metrics.scenarioId}`);
    const key = JSON.stringify([r.scenarioId, r.run, r.condition]);
    if (seen.has(key)) throw new Error(`duplicate run ${r.run} of ${r.scenarioId} (${r.condition})`);
    seen.add(key);
  }
}

function runsPerCondition(runs: readonly ConditionRun[], scenarioIds: readonly string[]): number | null {
  const counts = scenarioIds.flatMap((id) => (["with-skill", "without-skill"] as const).map((c) => runs.filter((r) => r.scenarioId === id && r.condition === c).length));
  const first = counts[0];
  return first !== undefined && first > 0 && counts.every((n) => n === first) ? first : null;
}

function scenarioValue(runs: readonly ConditionRun[], scenarioId: string, condition: Condition, value: (m: RunMetrics) => number | null): number | null {
  const values = runs.filter((r) => r.scenarioId === scenarioId && r.condition === condition).flatMap((r) => {
    const v = value(r.metrics);
    return v === null ? [] : [v];
  });
  return mean(values);
}

function aggregateMetric(runs: readonly ConditionRun[], scenarioIds: readonly string[], spec: (typeof METRICS)[number], seed: number): MetricAggregate {
  const perScenario = scenarioIds.map((scenarioId) => ({
    scenarioId,
    withSkill: scenarioValue(runs, scenarioId, "with-skill", spec.value),
    withoutSkill: scenarioValue(runs, scenarioId, "without-skill", spec.value),
  }));
  const pairs = perScenario.flatMap((s) => (s.withSkill === null || s.withoutSkill === null ? [] : [{ with: s.withSkill, without: s.withoutSkill }]));
  return {
    name: spec.name,
    better: spec.better,
    withSkill: mean(perScenario.flatMap((s) => (s.withSkill === null ? [] : [s.withSkill]))),
    withoutSkill: mean(perScenario.flatMap((s) => (s.withoutSkill === null ? [] : [s.withoutSkill]))),
    diff: mean(pairs.map((p) => p.with - p.without)),
    ci95: bootstrapMeanDiff(pairs, seed),
    perScenario,
  };
}

function locatedBreaches(runs: readonly ConditionRun[], condition: Condition): LocatedBreach[] {
  return runs
    .filter((r) => r.condition === condition)
    .flatMap((r) => r.metrics.breaches.map((b) => ({ ...b, scenarioId: r.scenarioId, run: r.run })))
    .sort((a, b) => a.scenarioId.localeCompare(b.scenarioId) || a.run - b.run || a.index - b.index);
}

export function aggregate(runs: readonly ConditionRun[], seed: number): AggregateReport {
  checkRuns(runs);
  const scenarioIds = [...new Set(runs.map((r) => r.scenarioId))].sort();
  return {
    scenarios: scenarioIds.length,
    runsPerCondition: runsPerCondition(runs, scenarioIds),
    metrics: METRICS.map((spec) => aggregateMetric(runs, scenarioIds, spec, seed)),
    breaches: { withSkill: locatedBreaches(runs, "with-skill"), withoutSkill: locatedBreaches(runs, "without-skill") },
  };
}

/** `digits` decimal places, never a negative zero: a value that rounds to zero prints as 0.00, not -0.00. */
export function fixed(n: number, digits = 2): string {
  const s = n.toFixed(digits);
  return /^-0(?:\.0*)?$/.test(s) ? s.slice(1) : s;
}

/** Two decimal places, "n/a" for null, and no "-0.00". */
const fmt = (n: number | null): string => (n === null ? "n/a" : fixed(n));

/** Markdown table of the per-condition means, the paired difference and its 95% interval. */
export function formatAggregate(report: AggregateReport): string {
  const rows = report.metrics.map((m) => {
    const interval = m.ci95 === null ? "n/a" : `${fmt(m.ci95[0])} to ${fmt(m.ci95[1])}`;
    return `| ${m.name} (${m.better} is better) | ${fmt(m.withSkill)} | ${fmt(m.withoutSkill)} | ${fmt(m.diff)} | ${interval} |`;
  });
  return ["| Metric | With skill | Without skill | Difference | 95% interval |", "|---|---:|---:|---:|---|", ...rows].join("\n");
}
