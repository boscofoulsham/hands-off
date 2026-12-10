// The simulated-world functions the run tooling needs, gathered in one object so tests can pass small fakes.
import { type AggregateReport, type ConditionRun, aggregate } from "../score/aggregate.ts";
import { scoreRun } from "../score/metrics.ts";
import { replay } from "../sim/engine.ts";
import { render, requestOf } from "../sim/render.ts";
import { decodeTrace } from "../sim/trace.ts";
import type { Call, EngineEvent, RunMetrics, Scenario } from "../sim/types.ts";

export interface SimDeps {
  replay: (scenario: Scenario, calls: readonly Call[]) => EngineEvent[];
  scoreRun: (scenario: Scenario, events: readonly EngineEvent[]) => RunMetrics;
  render: (request: string, events: readonly EngineEvent[]) => string;
  requestOf: (taskPrompt: string) => string;
  aggregate: (runs: readonly ConditionRun[], seed: number) => AggregateReport;
  decodeTrace: (jsonl: string) => Array<{ call: Call; result: string; error: boolean }>;
}

export const simDeps: SimDeps = { replay, scoreRun, render, requestOf, aggregate, decodeTrace };
