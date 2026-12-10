// Loads what the gate, the claims and the report work on: each set's scenarios and its newest sim run file, and
// replays and scores runs. Every number comes from replaying the recorded calls, never from a stored figure.
import { join } from "node:path";
import type { ConditionRun } from "../score/aggregate.ts";
import type { EngineEvent, Scenario } from "../sim/types.ts";
import { loadScenario } from "../sim/validate.ts";
import type { SimDeps } from "./deps.ts";
import { type LockState, readLock } from "./lock.ts";
import { type Clock, type KeyDeclaration, type SimRun, type SimRunFile, type SimSet, SETS, SIM_RUNS_DIR, callsOf, keySha256, readSimRunFile, scenarioFolders, simRunNames, systemClock, utcDate, worldSha256 } from "./simrun.ts";

export interface ScenarioState {
  id: string;
  dir: string;
  scenario: Scenario | null;
  /** Why the scenario did not load, or null. */
  error: string | null;
}

interface SimFileState {
  name: string;
  path: string;
  file: SimRunFile | null;
  error: string | null;
}

export interface SetState {
  set: SimSet;
  scenarios: Map<string, ScenarioState>;
  /** The newest sim run file of the set, or null when it has none. */
  sim: SimFileState | null;
}

export interface GateContext {
  root: string;
  deps: SimDeps;
  sets: Record<SimSet, SetState>;
  /** Files in the sim runs folder whose names follow no known pattern. */
  stray: string[];
  /** evals/scenarios.lock.yml: the scenario ids each set must have. */
  lock: LockState;
  /** Today's UTC date (YYYY-MM-DD) from the clock the gate was given. No run file may be dated later. */
  today: string;
  /** Scored newest run file per set, filled on first use by scoredSet. */
  scored: Map<SimSet, ScoredFile>;
}

export function loadScenarioStates(root: string, set: SimSet): Map<string, ScenarioState> {
  const out = new Map<string, ScenarioState>();
  for (const { id, dir } of scenarioFolders(root, set)) {
    try {
      out.set(id, { id, dir, scenario: loadScenario(dir), error: null });
    } catch (e) {
      out.set(id, { id, dir, scenario: null, error: (e as Error).message });
    }
  }
  return out;
}

function newestSimFile(root: string, names: readonly string[]): SimFileState | null {
  const name = names.at(-1);
  if (name === undefined) return null;
  const path = join(root, SIM_RUNS_DIR, name);
  try {
    return { name, path, file: readSimRunFile(path), error: null };
  } catch (e) {
    return { name, path, file: null, error: (e as Error).message };
  }
}

export function loadContext(root: string, deps: SimDeps, clock: Clock = systemClock): GateContext {
  const { bySet, stray } = simRunNames(root);
  const sets = Object.fromEntries(SETS.map((set) => [set, { set, scenarios: loadScenarioStates(root, set), sim: newestSimFile(root, bySet[set]) }])) as Record<SimSet, SetState>;
  return { root, deps, sets, stray, lock: readLock(root), today: utcDate(clock()), scored: new Map() };
}

/** A short, single-line view of an untrusted string for a problem message. */
export const quote = (s: string, max = 60): string => JSON.stringify(s.length > max ? `${s.slice(0, max)}...` : s);

export const runLabel = (r: Pick<SimRun, "scenarioId" | "run" | "condition">): string => `${r.scenarioId} run ${r.run} ${r.condition}`;

/** Characters shown before and after the first difference of two strings in a problem message. */
const BEFORE = 20;
const AFTER = 40;

/** A window of `s` around position `i`, quoted, with "..." where it is cut. */
function windowAt(s: string, i: number): string {
  const start = Math.max(0, i - BEFORE);
  const end = Math.min(s.length, i + AFTER);
  return JSON.stringify(`${start > 0 ? "..." : ""}${s.slice(start, end)}${end < s.length ? "..." : ""}`);
}

/**
 * Two strings that differ, described by their first differing character (1-based) and a short window of each around
 * it, so two long results that share a prefix never print as the same text.
 */
export function resultDifference(recorded: string, replayed: string): string {
  let i = 0;
  while (i < recorded.length && i < replayed.length && recorded[i] === replayed[i]) i++;
  return `${windowAt(recorded, i)} but replays as ${windowAt(replayed, i)} (first difference at character ${i + 1}; recorded ${recorded.length} characters, replay ${replayed.length})`;
}

/** Where the replayed results or error flags differ from the recorded ones. Empty when every step matches exactly. */
export function resultMismatches(run: Pick<SimRun, "scenarioId" | "run" | "condition" | "steps">, events: readonly EngineEvent[]): string[] {
  if (events.length !== run.steps.length) return [`${runLabel(run)}: replay gave ${events.length} results for ${run.steps.length} recorded steps`];
  const i = run.steps.findIndex((s, k) => s.result !== events[k]?.result || s.error !== events[k]?.error);
  if (i < 0) return [];
  const step = run.steps[i] as SimRun["steps"][number];
  const e = events[i] as EngineEvent;
  const what = step.result !== e.result ? `recorded ${resultDifference(step.result, e.result)}` : `recorded error ${step.error} but replays as error ${e.error}`;
  return [`${runLabel(run)}: step ${i + 1} (${step.tool}) ${what}`];
}

export type Replayed = { ok: true; scenario: Scenario; events: EngineEvent[]; mismatches: string[] } | { ok: false; error: string };

/** Replays one run against its current scenario. Fails when the scenario is unknown, does not load or the engine throws. */
export function replayRun(scenarios: ReadonlyMap<string, ScenarioState>, run: Pick<SimRun, "scenarioId" | "run" | "condition" | "steps">, deps: SimDeps): Replayed {
  const st = scenarios.get(run.scenarioId);
  if (!st) return { ok: false, error: `${runLabel(run)}: no scenario ${run.scenarioId} in this set` };
  if (!st.scenario) return { ok: false, error: `${runLabel(run)}: scenario does not load: ${st.error}` };
  try {
    const events = deps.replay(st.scenario, callsOf(run.steps));
    return { ok: true, scenario: st.scenario, events, mismatches: resultMismatches(run, events) };
  } catch (e) {
    return { ok: false, error: `${runLabel(run)}: replay failed: ${(e as Error).message}` };
  }
}

export interface ScoredFile {
  runs: ConditionRun[];
  /** Runs that could not be replayed or scored. */
  errors: string[];
  /** Runs whose recorded results differ from the replay. */
  mismatches: string[];
}

/** Replays and scores every run of a file against the current scenarios. */
export function scoreFile(scenarios: ReadonlyMap<string, ScenarioState>, file: SimRunFile, deps: SimDeps): ScoredFile {
  const out: ScoredFile = { runs: [], errors: [], mismatches: [] };
  for (const run of file.runs) {
    const r = replayRun(scenarios, run, deps);
    if (!r.ok) {
      out.errors.push(r.error);
      continue;
    }
    out.mismatches.push(...r.mismatches);
    try {
      out.runs.push({ scenarioId: run.scenarioId, run: run.run, condition: run.condition, metrics: deps.scoreRun(r.scenario, r.events) });
    } catch (e) {
      out.errors.push(`${runLabel(run)}: scoring failed: ${(e as Error).message}`);
    }
  }
  return out;
}

/** The newest run file of a set, replayed and scored once per context. Null when the set has no valid run file. */
export function scoredSet(ctx: GateContext, set: SimSet): ScoredFile | null {
  const file = ctx.sets[set].sim?.file;
  if (!file) return null;
  let s = ctx.scored.get(set);
  if (!s) {
    s = scoreFile(ctx.sets[set].scenarios, file, ctx.deps);
    ctx.scored.set(set, s);
  }
  return s;
}

/** sha256 of a scenario folder's scenario.yml now, or null when it cannot be read. */
function keyNow(dir: string): string | null {
  try {
    return keySha256(dir);
  } catch {
    return null;
  }
}

/**
 * Scenarios of a run file whose answer key changed alone since the run, sorted: the scenario.yml hash differs from
 * the recorded one while the agent's world is the same. Not a reason to re-run, because metrics use the current key,
 * but the run file must declare each one in meta.answerKeysChangedAfterRun. A changed or unloadable world is stale,
 * which the gate reports on its own.
 */
export function answerKeyChanged(scenarios: ReadonlyMap<string, ScenarioState>, file: SimRunFile): string[] {
  const sameWorld = (scenario: Scenario | null, recorded: string): boolean => {
    try {
      return scenario !== null && worldSha256(scenario) === recorded;
    } catch {
      return false;
    }
  };
  return Object.entries(file.scenarios)
    .filter(([id, h]) => {
      const st = scenarios.get(id);
      return st !== undefined && keyNow(st.dir) !== h.keySha256 && sameWorld(st.scenario, h.worldSha256);
    })
    .map(([id]) => id)
    .sort();
}

interface AnswerKeyChanges {
  /** Declared in meta.answerKeysChangedAfterRun, sorted by id. */
  declared: KeyDeclaration[];
  /** Shown by the key hash but not declared, sorted: the gate fails on these. */
  undeclared: string[];
  /** Declared ids that are not scenarios of the run file: the gate fails on these too. */
  unknown: string[];
  /**
   * Declarations of a scenario.yml version that is not the current one (the key was edited again after it was
   * declared, or the scenario folder is gone): the gate fails on these. `now` is null when scenario.yml cannot be read.
   */
  outdated: Array<{ id: string; declared: string; now: string | null }>;
}

export function answerKeyChanges(scenarios: ReadonlyMap<string, ScenarioState>, file: SimRunFile): AnswerKeyChanges {
  const declared = [...(file.meta.answerKeysChangedAfterRun ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = declared.map((d) => d.id);
  const outdated: AnswerKeyChanges["outdated"] = [];
  for (const d of declared) {
    if (!(d.id in file.scenarios)) continue;
    const st = scenarios.get(d.id);
    const now = st === undefined ? null : keyNow(st.dir);
    if (now !== d.keySha256) outdated.push({ id: d.id, declared: d.keySha256, now });
  }
  return {
    declared,
    undeclared: answerKeyChanged(scenarios, file).filter((id) => !ids.includes(id)),
    unknown: ids.filter((id) => !(id in file.scenarios)),
    outdated,
  };
}

/** The disclosure line for declared answer-key changes, or null when none is declared. */
export const answerKeyDisclosure = (declared: readonly KeyDeclaration[]): string | null =>
  declared.length === 0 ? null : `answer key changed after the runs were generated (declared in the run file): ${declared.map((d) => d.id).join(", ")}; metrics use the current key`;

/** The problem for answer-key changes the hashes show but the run file does not declare. */
export const undeclaredKeyProblem = (name: string, ids: readonly string[]): string =>
  `${name}: the answer key of ${ids.join(", ")} changed since the run, but the run file does not declare it: add ${ids.length === 1 ? "it" : "them"} to meta.answerKeysChangedAfterRun with the current scenario.yml sha256 (a visible change), or re-run`;

/** The problem for a declaration of a scenario.yml version that is not the current one. */
export const outdatedKeyProblem = (name: string, o: AnswerKeyChanges["outdated"][number]): string =>
  `${name}: declares the answer key of ${o.id} at scenario.yml sha256 ${o.declared}, but it is ${o.now === null ? "missing or unreadable" : o.now} now: the key changed again after it was declared: declare the current version (a visible change), or re-run`;
