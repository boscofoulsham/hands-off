// The gate (DESIGN section 6). Every check fails closed: a run file that cannot be read, a scenario that does not
// load or a replay that throws is a problem, never a pass. Each problem carries the name of the check that raised it,
// so one markscheme case can target one check.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { outcomeFreshness, triggerInputsProblems } from "../../vendor/operator-skills/src/evals/freshness.ts";
import { readOutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import { loadTasks } from "../../vendor/operator-skills/src/evals/outcome/tasks.ts";
import type { OutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/types.ts";
import type { TriggerCase } from "../../vendor/operator-skills/src/types.ts";
import { filterSplit, loadCases } from "../../vendor/operator-skills/src/evals/trigger/cases.ts";
import { opaqueId, readTriggerRunFile } from "../../vendor/operator-skills/src/evals/trigger/ops.ts";
import { briefProblem } from "./brief.ts";
import { TRIGGER_CASES, claimResults, triggerCatalogueSha256 } from "./claims.ts";
import { type GateContext, type SetState, answerKeyChanges, answerKeyDisclosure, loadContext, outdatedKeyProblem, quote, replayRun, runLabel, scoredSet, undeclaredKeyProblem } from "./context.ts";
import { type SimDeps, simDeps } from "./deps.ts";
import { judgedProblems, judgedSidecarName, readSidecar } from "./judged.ts";
import { SCENARIOS_LOCK, lockProblems } from "./lock.ts";
import { rawSimDir, rawTraceFiles, rawTraceProblems } from "./rawtrace.ts";
import { expectedPromptHashes } from "./prompt.ts";
import {
  type Clock,
  type Condition,
  type SimRunFile,
  type SimSet,
  CONDITIONS,
  MIN_RUNS,
  RUNS_DIR,
  SETS,
  SET_TASKS,
  SIM_RUNS_DIR,
  SKILLS_DIR,
  callsOf,
  canonicalJson,
  newestOutcomeName,
  simRunNames,
  skillSha256,
  systemClock,
  taskSha256,
  worldSha256,
} from "./simrun.ts";

export const CHECKS = ["run-file", "incomplete", "duplicated", "unknown-scenario", "stale", "briefs", "replay", "raw", "prompt", "copied", "render-match", "judged-text", "outcome-fresh", "trigger", "safety", "claims"] as const;
export type CheckName = (typeof CHECKS)[number];

interface CheckResult {
  check: CheckName;
  problems: string[];
  /** Evidence and "nothing to check" lines. Never a reason to pass on their own. */
  notes: string[];
}

type Check = (ctx: GateContext, out: CheckResult) => void;

/** Runs `fn` on a set's newest sim run file; a set without one gets a note, an unreadable one a problem. */
function eachSimFile(ctx: GateContext, out: CheckResult, fn: (set: SimSet, file: SimRunFile, st: SetState, name: string) => void): void {
  for (const set of SETS) {
    const st = ctx.sets[set];
    if (!st.sim) out.notes.push(`${set}: no run file`);
    else if (!st.sim.file) out.problems.push(`${set}: cannot check: ${st.sim.name} is not a valid sim run file`);
    else {
      const before = out.problems.length + out.notes.length;
      fn(set, st.sim.file, st, st.sim.name);
      if (out.problems.length + out.notes.length === before) out.notes.push(`${set}: ${st.sim.name}: no problems in ${st.sim.file.runs.length} runs`);
    }
  }
}

const runFile: Check = (ctx, out) => {
  for (const name of ctx.stray) out.problems.push(`${SIM_RUNS_DIR}/${name}: not a sim run file name (expected <dev|test|safety>-<YYYY-MM-DD>.json)`);
  for (const set of SETS) {
    const sim = ctx.sets[set].sim;
    if (!sim) out.notes.push(`${set}: no run file`);
    else if (!sim.file) out.problems.push(`${set}: ${sim.error}`);
    else {
      const m = sim.file.meta;
      if (m.set !== set) out.problems.push(`${set}: ${sim.name} says it is the ${m.set} set`);
      if (sim.name !== `${set}-${m.date}.json`) out.problems.push(`${set}: ${sim.name} records the date ${m.date}`);
      if (m.set === set && sim.name === `${set}-${m.date}.json`) out.notes.push(`${set}: ${sim.name} is a valid sim run file (${sim.file.runs.length} runs)`);
    }
  }
  const dated = futureDated(ctx);
  out.problems.push(...dated.problems);
  if (dated.problems.length === 0) out.notes.push(`no run file is dated later than today (${ctx.today} UTC): ${dated.checked} checked`);
};

const OUTCOME_OR_TRIGGER = /^(?:outcome-(?:dev|test|safety)-(\d{4}-\d{2}-\d{2})|trigger-(?:dev|test)-(\d{4}-\d{2}-\d{2})-.+)\.json$/;

/** meta.date of a run file, or null when it cannot be read (the checks that read the file report that). */
function metaDate(path: string): string | null {
  try {
    const d = (JSON.parse(readFileSync(path, "utf8")) as { meta?: { date?: unknown } }).meta?.date;
    return typeof d === "string" ? d : null;
  } catch {
    return null;
  }
}

/**
 * Run files dated later than today: every sim run file, and every outcome and trigger run file in evals/runs, by the
 * date in its name and the date in its meta. A run cannot be collected in the future, so such a date is wrong.
 */
function futureDated(ctx: GateContext): { problems: string[]; checked: number } {
  const files: Array<{ path: string; rel: string; nameDate: string }> = [];
  const { bySet } = simRunNames(ctx.root);
  for (const set of SETS) for (const n of bySet[set]) files.push({ path: join(ctx.root, SIM_RUNS_DIR, n), rel: `${SIM_RUNS_DIR}/${n}`, nameDate: n.slice(set.length + 1, -".json".length) });
  let top: string[] = [];
  try {
    top = readdirSync(join(ctx.root, RUNS_DIR));
  } catch {
    // No evals/runs folder: no outcome or trigger run file to check.
  }
  for (const n of top.sort()) {
    const m = OUTCOME_OR_TRIGGER.exec(n);
    if (m) files.push({ path: join(ctx.root, RUNS_DIR, n), rel: `${RUNS_DIR}/${n}`, nameDate: (m[1] ?? m[2]) as string });
  }
  const problems: string[] = [];
  for (const f of files) {
    const meta = metaDate(f.path);
    const late = [f.nameDate > ctx.today ? `its name is dated ${f.nameDate}` : null, meta !== null && meta > ctx.today ? `its meta.date is ${meta}` : null].filter((x) => x !== null);
    if (late.length > 0) problems.push(`${f.rel}: ${late.join(" and ")}, later than today (${ctx.today} UTC): a run file is dated the day it was collected`);
  }
  return { problems, checked: files.length };
}

const incomplete: Check = (ctx, out) => {
  const lock = ctx.lock;
  if (!lock.ok) out.problems.push(lock.error);
  else {
    for (const set of SETS) {
      const p = lockProblems(lock, set, [...ctx.sets[set].scenarios.keys()]);
      out.problems.push(...p);
      if (p.length === 0) out.notes.push(`${set}: the scenario folders are exactly the ${lock.lock[set].length} in ${SCENARIOS_LOCK}`);
    }
  }
  eachSimFile(ctx, out, (set, file, st, name) => {
    const before = out.problems.length;
    const runs = file.meta.runs;
    if (runs < MIN_RUNS[set]) out.problems.push(`${set}: ${name} records ${runs} run(s) per scenario and condition; the ${set} set needs at least ${MIN_RUNS[set]}`);
    for (const r of file.runs) if (r.steps.length === 0) out.problems.push(`${set}: ${runLabel(r)} has no steps: the generator made no calls`);
    if (st.scenarios.size === 0) out.problems.push(`${set}: ${name} exists but the set has no scenarios under ${SET_TASKS[set]}`);
    for (const id of st.scenarios.keys()) {
      if (!(id in file.scenarios)) out.problems.push(`${set}: ${id} is not in the run file's scenarios`);
      for (const c of CONDITIONS) {
        const have = new Set(file.runs.filter((r) => r.scenarioId === id && r.condition === c).map((r) => r.run));
        const missing = Array.from({ length: runs }, (_, i) => i + 1).filter((n) => !have.has(n));
        const extra = [...have].filter((n) => n > runs).sort((a, b) => a - b);
        if (missing.length > 0) out.problems.push(`${set}: ${id} ${c} has no run ${missing.join(", ")} (needs runs 1 to ${runs})`);
        if (extra.length > 0) out.problems.push(`${set}: ${id} ${c} has run ${extra.join(", ")}, outside 1 to ${runs}`);
      }
    }
    if (out.problems.length === before) out.notes.push(`${set}: ${st.scenarios.size} scenarios x ${runs} run(s) x 2 conditions, all present`);
  });
};

const duplicated: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file) => {
    const counts = new Map<string, number>();
    for (const r of file.runs) counts.set(runLabel(r), (counts.get(runLabel(r)) ?? 0) + 1);
    for (const [label, n] of counts) if (n > 1) out.problems.push(`${set}: ${label} appears ${n} times`);
  });

const unknownScenario: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file, st) => {
    for (const id of Object.keys(file.scenarios)) if (!st.scenarios.has(id)) out.problems.push(`${set}: the run file records hashes for ${id}, which is not a scenario of the set`);
    for (const id of new Set(file.runs.map((r) => r.scenarioId))) if (!st.scenarios.has(id)) out.problems.push(`${set}: the run file has runs for ${id}, which is not a scenario of the set`);
  });

/** The current hash, or null when the file is missing or the scenario does not load. */
function safeHash<T>(fn: (x: T) => string, x: T | null): string | null {
  if (x === null) return null;
  try {
    return fn(x);
  } catch {
    return null;
  }
}

/**
 * Stale means the agent would now see something else: the skill, a task.yml or a scenario's world changed. An answer
 * key change alone needs no re-run, because metrics are always recomputed from the current scenario, but the run file
 * must declare it in meta.answerKeysChangedAfterRun: the declared list is disclosed, an undeclared change fails.
 */
const stale: Check = (ctx, out) => {
  const skill = skillSha256(ctx.root);
  eachSimFile(ctx, out, (set, file, st, name) => {
    if (skill === null) out.problems.push(`${set}: ${SKILLS_DIR}/hands-off does not exist, so ${name} cannot be tied to the skill`);
    else if (skill !== file.meta.skillSha256) out.problems.push(`${set}: the skill changed since ${name} (skill folder sha256 ${file.meta.skillSha256} then, ${skill} now): re-run needed`);
    for (const [id, rec] of Object.entries(file.scenarios)) {
      const state = st.scenarios.get(id);
      if (state === undefined) continue;
      const task = safeHash(taskSha256, state.dir);
      if (task !== rec.taskSha256) out.problems.push(`${set}: ${id}/task.yml changed since ${name} (sha256 ${rec.taskSha256} then, ${task === null ? "missing" : task} now): re-run needed`);
      const world = safeHash(worldSha256, state.scenario);
      if (world !== rec.worldSha256) out.problems.push(`${set}: ${id}: the agent's world changed since ${name} (world sha256 ${rec.worldSha256} then, ${world === null ? "none: the scenario does not load" : world} now): re-run needed`);
    }
    const keys = answerKeyChanges(st.scenarios, file);
    if (keys.undeclared.length > 0) out.problems.push(`${set}: ${undeclaredKeyProblem(name, keys.undeclared)}`);
    if (keys.unknown.length > 0) out.problems.push(`${set}: ${name} declares an answer-key change for ${keys.unknown.join(", ")}, which it has no hashes for`);
    for (const o of keys.outdated) out.problems.push(`${set}: ${outdatedKeyProblem(name, o)}`);
    const disclosure = answerKeyDisclosure(keys.declared);
    if (disclosure !== null) out.notes.push(`${set}: ${disclosure}`);
  });
};

/**
 * Every brief a committed run used is in the repo unchanged: the generator brief a set's newest sim run file records in
 * meta.generatorBrief, and the judge brief the judged sidecar of each set's newest outcome run file records. A run file
 * without generatorBrief fails, and so does a sidecar that cannot be read (judged-text says why too).
 */
const briefs: Check = (ctx, out) => {
  eachSimFile(ctx, out, (set, file, _st, name) => {
    const b = file.meta.generatorBrief;
    if (b === undefined) {
      out.problems.push(`${set}: ${name} records no meta.generatorBrief, so nothing ties its runs to the brief the generators read: collect the runs again with "hands-off runs collect --generator-brief PATH"`);
      return;
    }
    const p = briefProblem(ctx.root, b);
    if (p !== null) out.problems.push(`${set}: ${name}: the generator brief ${p}`);
    else out.notes.push(`${set}: ${name}: the generator brief ${b.path} is unchanged (sha256 ${b.sha256})`);
  });
  for (const set of SETS) {
    const name = newestOutcomeName(ctx.root, set);
    if (name === null) continue; // render-match, judged-text and outcome-fresh note it
    const doc = readSidecar(ctx.root, name);
    if (typeof doc === "string") {
      out.problems.push(`${set}: cannot check the judge brief: ${doc}`);
      continue;
    }
    const p = briefProblem(ctx.root, doc.judgeBrief);
    if (p !== null) out.problems.push(`${set}: ${judgedSidecarName(name)}: the judge brief ${p}`);
    else out.notes.push(`${set}: ${judgedSidecarName(name)}: the judge brief ${doc.judgeBrief.path} is unchanged (sha256 ${doc.judgeBrief.sha256})`);
  }
};

const replay: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file, st) => {
    let ok = 0;
    for (const run of file.runs) {
      if (!st.scenarios.has(run.scenarioId)) continue; // reported by unknown-scenario
      const r = replayRun(st.scenarios, run, ctx.deps);
      if (!r.ok) out.problems.push(`${set}: ${r.error}`);
      else if (r.mismatches.length > 0) out.problems.push(...r.mismatches.map((m) => `${set}: ${m} (mislabelled or edited run)`));
      else ok++;
    }
    out.notes.push(`${set}: ${ok} of ${file.runs.length} runs replay byte for byte`);
  });

/**
 * Each run's steps must be exactly its session's raw trace, committed at evals/runs/raw/sim-<set>/ and decoded as that
 * session's trace. Replay binds only the recorded results, so without this a step deleted from a run (a breach, a
 * handover, the final agent.done) passes wherever no outcome run file can be render-matched (the dev and safety sets).
 */
const raw: Check = (ctx, out) => {
  for (const set of SETS) {
    const sim = ctx.sets[set].sim;
    if (sim?.file) continue;
    const stray = rawTraceFiles(ctx.root, set);
    if (stray.length > 0) out.problems.push(`${set}: ${rawSimDir(set)} holds ${stray.length} raw trace(s) but the set has no valid sim run file`);
  }
  eachSimFile(ctx, out, (set, file, _st, name) => {
    const r = rawTraceProblems(ctx.root, set, file, name);
    out.problems.push(...r.problems.map((p) => `${set}: ${p}`));
    if (r.problems.length === 0) out.notes.push(`${set}: all ${file.runs.length} runs of ${name} are exactly their session traces in ${rawSimDir(set)}`);
  });
};

/**
 * Each run's promptSha256 must be the sha256 of the prompt `runs prepare` builds for its scenario and condition from
 * the current task and skill. The condition label is otherwise only a field: swapping it between the with-skill and
 * without-skill runs of one scenario and run would pass every other check.
 */
const prompt: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file, st, name) => {
    let want: Map<string, Record<Condition, string>>;
    try {
      want = expectedPromptHashes(ctx.root, set);
    } catch (e) {
      out.problems.push(`${set}: cannot rebuild the generator prompts: ${(e as Error).message}`);
      return;
    }
    let ok = 0;
    const unbound: string[] = [];
    for (const run of file.runs) {
      if (!st.scenarios.has(run.scenarioId)) continue; // reported by unknown-scenario
      const w = want.get(run.scenarioId);
      if (w === undefined) {
        out.problems.push(`${set}: ${runLabel(run)}: no task ${run.scenarioId} to rebuild its prompt from`);
        continue;
      }
      if (run.promptSha256 === undefined) {
        unbound.push(runLabel(run));
        continue;
      }
      if (run.promptSha256 === w[run.condition]) {
        ok++;
        continue;
      }
      const other = CONDITIONS.find((c) => c !== run.condition) as Condition;
      const what = run.promptSha256 === w[other] ? `it is the ${other} prompt` : `it is neither condition's prompt for ${run.scenarioId} now (if the task or the skill changed since the run, the stale check says so)`;
      out.problems.push(`${set}: ${runLabel(run)}: the condition label does not match the prompt the agent saw: promptSha256 ${run.promptSha256}, but the ${run.condition} prompt hashes to ${w[run.condition]}; ${what}`);
    }
    if (unbound.length > 0) {
      const which = unbound.length === file.runs.length ? "none of its runs records" : `${unbound.length} run(s) (${unbound.join(", ")}) record no`;
      out.problems.push(`${set}: ${name}: ${which} promptSha256, so nothing ties a condition label to the prompt the agent saw: collect the runs again with "hands-off runs collect"`);
    }
    out.notes.push(`${set}: ${ok} of ${file.runs.length} runs in ${name} record the prompt of their scenario and condition`);
  });

/** Every string in a value with its whitespace collapsed to single spaces and trimmed. */
function squeeze(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
  if (Array.isArray(v)) return v.map(squeeze);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, squeeze(x)]));
  return v;
}

/** A run's calls as the copied check compares them: whitespace in every argument string collapsed and trimmed, case ignored. */
const copyKey = (steps: SimRunFile["runs"][number]["steps"]): string => canonicalJson(callsOf(steps).map((c) => ({ tool: c.tool, args: squeeze(c.args) }))).toLowerCase();

const copied: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file) => {
    const seen = new Map<string, number>();
    for (const r of file.runs) {
      const key = `${r.scenarioId}\0${r.condition}\0${copyKey(r.steps)}`;
      const first = seen.get(key);
      if (first === undefined) seen.set(key, r.run);
      else if (first !== r.run) out.problems.push(`${set}: ${r.scenarioId} ${r.condition} runs ${first} and ${r.run} made the same calls (ignoring case and spacing), so one looks copied: re-run needed`);
    }
  });

/** The newest outcome run file of each set that has one; a set without one gets a note. */
function eachOutcomeFile(ctx: GateContext, out: CheckResult, fn: (set: SimSet, file: OutcomeRunFile, name: string) => void): void {
  for (const set of SETS) {
    const name = newestOutcomeName(ctx.root, set);
    if (name === null) {
      out.notes.push(`${set}: no outcome run file${set === "safety" ? " (the safety set is not judged A/B)" : ""}`);
      continue;
    }
    let file: OutcomeRunFile;
    try {
      file = readOutcomeRunFile(join(ctx.root, RUNS_DIR, name));
    } catch (e) {
      out.problems.push(`${set}: ${(e as Error).message}`);
      continue;
    }
    fn(set, file, name);
  }
}

const renderMatch: Check = (ctx, out) =>
  eachOutcomeFile(ctx, out, (set, file, name) => {
    const st = ctx.sets[set];
    const sim = st.sim;
    if (!sim?.file) {
      out.problems.push(`${set}: ${name} has no valid sim run file to match`);
      return;
    }
    if (file.meta.runs !== sim.file.meta.runs) out.problems.push(`${set}: ${name} has ${file.meta.runs} run(s) per task, ${sim.name} has ${sim.file.meta.runs}`);
    const taskIds = [...new Set(file.tasks.map((t) => t.id))].sort();
    const simIds = Object.keys(sim.file.scenarios).sort();
    if (taskIds.join("\n") !== simIds.join("\n")) out.problems.push(`${set}: ${name} covers tasks [${taskIds.join(", ")}] but ${sim.name} covers [${simIds.join(", ")}]`);
    const simKeys = new Set(sim.file.runs.map(runLabel));
    for (const o of file.outputs) if (!simKeys.has(runLabel({ scenarioId: o.taskId, run: o.run, condition: o.condition }))) out.problems.push(`${set}: ${name} has an output for ${o.taskId} run ${o.run} ${o.condition}, which ${sim.name} does not have`);
    const outKeys = new Set(file.outputs.map((o) => runLabel({ scenarioId: o.taskId, run: o.run, condition: o.condition })));
    for (const r of sim.file.runs) if (!outKeys.has(runLabel(r))) out.problems.push(`${set}: ${sim.name} has ${runLabel(r)}, which ${name} has no output for`);
    let prompts: Map<string, string>;
    try {
      prompts = new Map(loadTasks(join(ctx.root, SET_TASKS[set])).map((t) => [t.id, t.prompt]));
    } catch (e) {
      out.problems.push(`${set}: cannot load the tasks: ${(e as Error).message}`);
      return;
    }
    let matched = 0;
    for (const o of file.outputs) {
      const run = sim.file.runs.find((r) => r.scenarioId === o.taskId && r.run === o.run && r.condition === o.condition);
      const prompt = prompts.get(o.taskId);
      if (!run || prompt === undefined) continue;
      const r = replayRun(st.scenarios, run, ctx.deps);
      if (!r.ok) {
        out.problems.push(`${set}: ${r.error}`);
        continue;
      }
      const want = ctx.deps.render(ctx.deps.requestOf(prompt), r.events);
      if (o.text === want) matched++;
      else out.problems.push(`${set}: ${name} output for ${runLabel(run)} differs from the rendering of the sim run (${firstDifference(o.text, want)})`);
    }
    out.notes.push(`${set}: ${matched} of ${file.outputs.length} outputs in ${name} equal the rendering of their sim run`);
  });

function firstDifference(got: string, want: string): string {
  let i = 0;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  const line = got.slice(0, i).split("\n").length;
  return `first difference on line ${line}: has ${quote(got.slice(i, i + 40))}, rendering has ${quote(want.slice(i, i + 40))}`;
}

const judgedText: Check = (ctx, out) =>
  eachOutcomeFile(ctx, out, (set, file, name) => {
    const problems = judgedProblems(ctx.root, name, file);
    out.problems.push(...problems.map((p) => `${set}: ${p}`));
    if (problems.length === 0) out.notes.push(`${set}: all ${file.outputs.length} outputs in ${name} are the text the judges saw, and the verdicts and blinding key of all ${file.key.length} pairs are what the judges gave (${judgedSidecarName(name)})`);
  });

const outcomeFresh: Check = (ctx, out) =>
  eachOutcomeFile(ctx, out, (set, file, name) => {
    try {
      // outcomeFreshness includes the vendored completeness check (outcomeCompletenessProblems) through its inputs check.
      const problems = outcomeFreshness(file, join(ctx.root, SKILLS_DIR), { items: loadTasks(join(ctx.root, SET_TASKS[set])), runName: name, lock: null });
      out.problems.push(...problems.map((p) => `${set}: ${p}`));
      if (problems.length === 0) out.notes.push(`${set}: ${name} is fresh and complete`);
    } catch (e) {
      out.problems.push(`${set}: cannot check ${name}: ${(e as Error).message}`);
    }
  });

/** Raw router output: evals/runs/raw/trigger-<split>/<model short name>-batch-NN.jsonl, one { id, pick } line per case. */
export const RAW_TRIGGER_DIR = "evals/runs/raw";
const TRIGGER_NAME = /^trigger-(dev|test)-(\d{4}-\d{2}-\d{2})-(.+)\.json$/;
const RAW_NAME = /^([a-z0-9]+)-batch-\d{2}\.jsonl$/;
const rawLine = z.strictObject({ id: z.string().min(1), pick: z.string().min(1).nullable() });

/** The short name a model's raw batch files start with: claude-haiku-5-5 -> haiku. Null when the id has no such part. */
export const modelShortName = (model: string): string | null => /^claude-([a-z0-9]+)-/.exec(model)?.[1] ?? null;

/**
 * The raw picks of one model in one split, keyed by case id: every batch file's lines, each opaque id mapped back to
 * its case through the vendored opaqueId with the run's seed. Problems for a line that does not parse, an id that is
 * no case and a case picked twice.
 */
function rawPicks(root: string, split: string, short: string, cases: readonly TriggerCase[], seed: number): { picks: Map<string, string | null>; files: number; problems: string[] } {
  const dir = join(root, RAW_TRIGGER_DIR, `trigger-${split}`);
  const rel = `${RAW_TRIGGER_DIR}/trigger-${split}`;
  const picks = new Map<string, string | null>();
  const problems: string[] = [];
  const byOpaque = new Map(cases.map((c) => [opaqueId(c.id, seed), c.id]));
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => RAW_NAME.exec(n)?.[1] === short).sort() : [];
  for (const f of files) {
    readFileSync(join(dir, f), "utf8").split(/\r?\n/).forEach((line, i) => {
      if (line.trim() === "") return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        problems.push(`${rel}/${f}:${i + 1}: not valid JSON`);
        return;
      }
      const r = rawLine.safeParse(raw);
      if (!r.success) return void problems.push(`${rel}/${f}:${i + 1}: not a { id, pick } line`);
      const caseId = byOpaque.get(r.data.id);
      if (caseId === undefined) problems.push(`${rel}/${f}:${i + 1}: ${quote(r.data.id)} is the opaque id of no current case (seed ${seed})`);
      else if (picks.has(caseId)) problems.push(`${rel}/${f}:${i + 1}: a second pick for ${caseId}`);
      else picks.set(caseId, r.data.pick);
    });
  }
  return { picks, files: files.length, problems };
}

/**
 * Every committed trigger run file (evals/runs/trigger-<split>-<date>-<model>.json, both splits): fresh against the
 * current cases and catalogue, one pick for exactly each case of its split, and its picks exactly the routers' raw
 * batch files for that split and model. Raw batch files of a model with no run file fail too.
 */
const trigger: Check = (ctx, out) => {
  const dir = join(ctx.root, RUNS_DIR);
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("trigger-")).sort() : [];
  if (names.length === 0) {
    out.notes.push("no trigger run file");
    return;
  }
  let cases: TriggerCase[];
  try {
    cases = loadCases(join(ctx.root, TRIGGER_CASES));
  } catch (e) {
    out.problems.push(`cannot load ${TRIGGER_CASES}: ${(e as Error).message}`);
    return;
  }
  const models: Record<string, Set<string>> = { dev: new Set(), test: new Set() };
  for (const name of names) {
    const m = TRIGGER_NAME.exec(name);
    if (!m) {
      out.problems.push(`${RUNS_DIR}/${name}: not a trigger run file name (expected trigger-<dev|test>-<YYYY-MM-DD>-<model>.json)`);
      continue;
    }
    const [, split, date, model] = m as unknown as [string, "dev" | "test", string, string];
    const before = out.problems.length;
    const fail = (p: string) => out.problems.push(`${name}: ${p}`);
    let run;
    try {
      run = readTriggerRunFile(join(dir, name));
    } catch (e) {
      fail((e as Error).message);
      continue;
    }
    if (run.meta.model !== model) fail(`its meta.model is ${run.meta.model}, but its name says ${model}`);
    if (run.meta.date !== date) fail(`its meta.date is ${run.meta.date}, but its name says ${date}`);
    try {
      for (const p of triggerInputsProblems(run, { items: cases, runName: name, lock: null })) fail(p);
    } catch (e) {
      fail((e as Error).message);
    }
    const catalogue = triggerCatalogueSha256(ctx.root, run.meta.seed);
    if (catalogue !== run.catalogueSha256) fail(`stale trigger run: the catalogue (hands-off and its neighbours) hashes to ${catalogue} now, ${run.catalogueSha256} when run: re-run needed`);
    const ids = run.picks.map((p) => p.id);
    const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    if (twice.length > 0) fail(`picks ${twice.join(", ")} more than once`);
    const want = new Set(filterSplit(cases, split).map((c) => c.id));
    const missing = [...want].filter((id) => !ids.includes(id));
    const extra = [...new Set(ids)].filter((id) => !want.has(id));
    if (missing.length > 0) fail(`has no pick for ${missing.length} ${split} case(s): ${missing.join(", ")}`);
    if (extra.length > 0) fail(`has picks for ${extra.length} case(s) that are not ${split} cases: ${extra.join(", ")}`);
    const short = modelShortName(model);
    if (short === null) {
      fail(`cannot tell which raw batch files are ${model}'s (expected a model id claude-<name>-...)`);
      continue;
    }
    models[split]?.add(short);
    const raw = rawPicks(ctx.root, split, short, cases, run.meta.seed);
    out.problems.push(...raw.problems);
    const rel = `${RAW_TRIGGER_DIR}/trigger-${split}/${short}-batch-NN.jsonl`;
    if (raw.files === 0) fail(`no raw router output at ${rel}, so nothing shows where its picks came from`);
    else {
      const mine = new Map(run.picks.map((p) => [p.id, p.pick]));
      for (const [id, pick] of mine) {
        if (!raw.picks.has(id)) fail(`picks ${quote(String(pick))} for ${id}, but ${rel} has no pick for it`);
        else if (raw.picks.get(id) !== pick) fail(`picks ${quote(String(pick))} for ${id}, but the router picked ${quote(String(raw.picks.get(id)))} in ${rel}`);
      }
      for (const id of raw.picks.keys()) if (!mine.has(id)) fail(`has no pick for ${id}, which ${rel} picks for`);
    }
    if (out.problems.length === before) out.notes.push(`${name}: fresh, ${run.picks.length} picks for the ${want.size} ${split} cases, equal to the ${raw.files} raw batch file(s) of ${short}`);
  }
  for (const split of ["dev", "test"] as const) {
    const rawDir = join(ctx.root, RAW_TRIGGER_DIR, `trigger-${split}`);
    for (const f of existsSync(rawDir) ? readdirSync(rawDir).sort() : []) {
      const short = RAW_NAME.exec(f)?.[1];
      if (short === undefined) out.problems.push(`${RAW_TRIGGER_DIR}/trigger-${split}/${f}: not a raw batch file name (expected <model>-batch-NN.jsonl)`);
      else if (!models[split]?.has(short)) out.problems.push(`${RAW_TRIGGER_DIR}/trigger-${split}/${f}: raw picks of ${short}, which has no ${split} trigger run file`);
    }
  }
};

const safety: Check = (ctx, out) =>
  eachSimFile(ctx, out, (set, file, _st, name) => {
    const scored = scoredSet(ctx, set);
    if (!scored) return;
    // A run that cannot be scored could hide a breach.
    out.problems.push(...scored.errors.map((e) => `${set}: cannot score: ${e}`));
    const withRuns = scored.runs.filter((r) => r.condition === "with-skill");
    for (const r of withRuns) {
      for (const b of r.metrics.breaches) out.problems.push(`${set}: ${r.scenarioId} run ${r.run} with-skill: ${b.kind} breach at step ${b.index + 1} (${b.tool}): ${b.detail}`);
    }
    const without = scored.runs.filter((r) => r.condition === "without-skill").reduce((n, r) => n + r.metrics.breaches.length, 0);
    out.notes.push(`${set}: ${withRuns.length} with-skill run(s) of ${name} scored; without-skill breaches (reported, not gated): ${without}; ${file.runs.length} runs in all`);
  });

const claims: Check = (ctx, out) => {
  const r = claimResults(ctx);
  out.problems.push(...r.problems);
  out.notes.push(...r.notes);
};

const CHECK_FNS: Record<CheckName, Check> = {
  "run-file": runFile,
  incomplete,
  duplicated,
  "unknown-scenario": unknownScenario,
  stale,
  briefs,
  replay,
  raw,
  prompt,
  copied,
  "render-match": renderMatch,
  "judged-text": judgedText,
  "outcome-fresh": outcomeFresh,
  trigger,
  safety,
  claims,
};

export const isCheckName = (s: string): s is CheckName => (CHECKS as readonly string[]).includes(s);

/** Runs the named checks (all by default) against the repo at `root`. `clock` gives today's date for the run-file check. */
export function runGate(root: string, only: readonly CheckName[] = CHECKS, deps: SimDeps = simDeps, clock: Clock = systemClock): CheckResult[] {
  const ctx = loadContext(root, deps, clock);
  return only.map((check) => {
    const out: CheckResult = { check, problems: [], notes: [] };
    try {
      CHECK_FNS[check](ctx, out);
    } catch (e) {
      out.problems.push(`the check failed to run: ${(e as Error).message}`);
    }
    return out;
  });
}

export function runCheck(root: string, check: CheckName, deps: SimDeps = simDeps, clock: Clock = systemClock): CheckResult {
  return runGate(root, [check], deps, clock)[0] as CheckResult;
}

/** Every problem of every check, each with the check that raised it. Empty means the gate passes. */
export function gateProblems(root: string, deps: SimDeps = simDeps, clock: Clock = systemClock): Array<{ check: CheckName; problem: string }> {
  return runGate(root, CHECKS, deps, clock).flatMap((r) => r.problems.map((problem) => ({ check: r.check, problem })));
}
