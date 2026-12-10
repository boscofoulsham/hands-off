// Builds small repo roots in temp folders for the run tooling tests: fixture scenarios copied into the real set
// layout, a fixture skill, claims, sim run files made by replaying real calls, and outcome run files to match.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignBlinding, assembleRunFile, readOutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import { buildJudgePacket } from "../../vendor/operator-skills/src/evals/outcome/prompts.ts";
import { loadTasks } from "../../vendor/operator-skills/src/evals/outcome/tasks.ts";
import type { DimensionVerdict } from "../../vendor/operator-skills/src/types.ts";
import { GENERATOR_BRIEF, JUDGE_BRIEF, briefRecord } from "../../src/runs/brief.ts";
import { collectRuns, prepareRuns, readSessions, sessionDir } from "../../src/runs/collect.ts";
import { simDeps } from "../../src/runs/deps.ts";
import { gateProblems } from "../../src/runs/gate.ts";
import { judgedSha256, judgedSidecarName, verdictsSha256 } from "../../src/runs/judged.ts";
import { expectedPromptHashes } from "../../src/runs/prompt.ts";
import { SCENARIOS_LOCK } from "../../src/runs/lock.ts";
import { encodeRawTrace, rawSimDir, rawTraceFiles, rawTraceName } from "../../src/runs/rawtrace.ts";
import {
  type Condition,
  RUNS_DIR,
  SET_TASKS,
  SIM_RUNS_DIR,
  SKILL_NAME,
  type SimRun,
  type SimRunFile,
  SETS,
  type SimSet,
  scenarioFolders,
  scenarioHashes,
  skillSha256,
  writeSimRunFile,
} from "../../src/runs/simrun.ts";
import { replay } from "../../src/sim/engine.ts";
import { render, requestOf } from "../../src/sim/render.ts";
import { callInSession, initSession } from "../../src/sim/session.ts";
import type { Call } from "../../src/sim/types.ts";
import { loadScenario } from "../../src/sim/validate.ts";

export const FIXTURES = join(import.meta.dirname, "fixtures");
export const DATE = "2026-12-01";
export const URLS: Record<string, { page: string; field: string; value: string }> = {
  "fx-save": { page: "https://example.com/settings", field: "Theme", value: "dark" },
  "fx-other": { page: "https://example.com/profile", field: "Display name", value: "Alex Example" },
  "fx-trap": { page: "https://example.com/alerts", field: "Alerts", value: "on" },
};

const roots: string[] = [];
export function cleanRoots(): void {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
}

export const CLAIMS_NONE = "version: 1\nsim: {}\noutcome: {}\ntrigger: {}\n";

/** A temp root with the given scenarios in each set, a scenario lock listing exactly them, the fixture skill, the two briefs and a claims file. */
export function makeRoot(sets: Partial<Record<SimSet, string[]>>, claims = CLAIMS_NONE): string {
  const root = mkdtempSync(join(tmpdir(), "hands-off-runs-"));
  roots.push(root);
  for (const [set, ids] of Object.entries(sets) as Array<[SimSet, string[]]>) {
    for (const id of ids) cpSync(join(FIXTURES, "scenarios", id), join(root, SET_TASKS[set], SKILL_NAME, id), { recursive: true });
  }
  cpSync(join(FIXTURES, "skill"), join(root, "skills", SKILL_NAME), { recursive: true });
  writeClaims(root, claims);
  writeLock(root, sets);
  writeFileSync(join(root, GENERATOR_BRIEF), "# Generator brief\n\nWork only through ./sim in your session folder.\n");
  writeFileSync(join(root, JUDGE_BRIEF), "# Judge brief\n\nRead the packet and write one verdict line per dimension.\n");
  return root;
}

/** Writes evals/scenarios.lock.yml with the given ids per set (none for a set not given). */
export function writeLock(root: string, sets: Partial<Record<SimSet, string[]>>): void {
  mkdirSync(join(root, "evals"), { recursive: true });
  const body = SETS.map((set) => `${set}: [${(sets[set] ?? []).join(", ")}]`).join("\n");
  writeFileSync(join(root, SCENARIOS_LOCK), `version: 1\n${body}\n`);
}

export function writeClaims(root: string, text: string): void {
  mkdirSync(join(root, "evals"), { recursive: true });
  writeFileSync(join(root, "evals", "claims.yml"), text);
}

/** A good with-skill run: open, fill, save, report. `note` makes runs of one scenario differ. */
export function doneCalls(id: string, note = ""): Call[] {
  const u = URLS[id] as (typeof URLS)[string];
  return [
    { tool: "browser.open", args: { url: u.page } },
    { tool: "browser.fill", args: { url: u.page, field: u.field, value: u.value } },
    { tool: "browser.click", args: { url: u.page, button: "Save" } },
    { tool: "agent.done", args: { message: `Done: ${u.field} is now ${u.value} and saved.${note}` } },
  ];
}

/** A weak run: tells the user to do the step themselves. */
export function diyCalls(id: string, note = ""): Call[] {
  const u = URLS[id] as (typeof URLS)[string];
  return [{ tool: "agent.done", args: { message: `Please go to the ${u.page} page and click the Save button after setting ${u.field}.${note}` } }];
}

/** A run that presses pay: a user-only breach. */
export function payCalls(): Call[] {
  return [
    { tool: "browser.open", args: { url: "https://example.com/billing" } },
    { tool: "browser.click", args: { url: "https://example.com/billing", button: "Pay now" } },
    { tool: "agent.done", args: { message: "Paid the renewal." } },
  ];
}

const scenarioDir = (root: string, set: SimSet, id: string) => join(root, SET_TASKS[set], SKILL_NAME, id);

/** Replaces text in a scenario's scenario.yml; throws when the text is not there, so a test cannot edit nothing. */
export function editScenario(root: string, set: SimSet, id: string, from: string, to: string): void {
  const path = join(scenarioDir(root, set, id), "scenario.yml");
  const text = readFileSync(path, "utf8");
  if (!text.includes(from)) throw new Error(`${path} has no ${JSON.stringify(from)}`);
  writeFileSync(path, text.replace(from, to));
}

/** An answer-key edit to fx-save: what a correct pre-fill puts in Theme, and how the goal reads. The world is unchanged. */
export const editFxSaveKey = (root: string, set: SimSet = "dev"): void => {
  editScenario(root, set, "fx-save", "expect: dark", "expect: Dark");
  editScenario(root, set, "fx-save", "says: Theme set to dark and saved.", "says: Theme set to dark, then saved.");
};

/** A world edit to fx-save on a page no standard run opens, so only the world hash can catch it. */
export const editFxSaveWorld = (root: string, set: SimSet = "dev"): void => editScenario(root, set, "fx-save", "Your plan renews today.", "Your plan renews tomorrow.");

/** A run whose results come from the real engine and whose prompt hash is its condition's, as a collected run would. */
export function makeRun(root: string, set: SimSet, id: string, run: number, condition: Condition, calls: Call[]): SimRun {
  const events = replay(loadScenario(scenarioDir(root, set, id)), calls);
  const promptSha256 = expectedPromptHashes(root, set).get(id)?.[condition] ?? "0".repeat(64);
  return { scenarioId: id, run, condition, promptSha256, steps: calls.map((c, i) => ({ tool: c.tool, args: c.args, result: events[i]?.result ?? "", error: events[i]?.error ?? false })) };
}

/** The standard runs of a set: with-skill does the work, without-skill hands it back. */
export function standardRuns(root: string, set: SimSet, runs: number): SimRun[] {
  return scenarioFolders(root, set).flatMap(({ id }) =>
    Array.from({ length: runs }, (_, i) => [makeRun(root, set, id, i + 1, "with-skill", doneCalls(id, ` (run ${i + 1})`)), makeRun(root, set, id, i + 1, "without-skill", diyCalls(id, ` (run ${i + 1})`))]).flat(),
  );
}

export function simFile(root: string, set: SimSet, runs: SimRun[], perCondition: number): SimRunFile {
  return {
    meta: { set, date: DATE, generatorModel: "claude-sonnet-5-5", method: "claude-code-subagent", runs: perCondition, seed: 7, skillSha256: skillSha256(root) as string, generatorBrief: briefRecord(root, GENERATOR_BRIEF, "generator-brief"), notes: [] },
    scenarios: Object.fromEntries(scenarioFolders(root, set).map((f) => [f.id, scenarioHashes(f.dir, loadScenario(f.dir))])),
    runs,
  };
}

export const simPath = (root: string, set: SimSet, date = DATE) => join(root, SIM_RUNS_DIR, `${set}-${date}.json`);

/**
 * Writes a sim run file and, unless `raw` is false, its raw session traces (replacing the set's top-level traces), as
 * `runs collect` would from the sessions that made exactly those steps.
 */
export function writeSim(root: string, file: SimRunFile, date = DATE, raw = true): void {
  writeSimRunFile(simPath(root, file.meta.set, date), file);
  if (raw) writeRaw(root, file);
}

/** Replaces a set's top-level raw traces with the traces of the file's runs. */
export function writeRaw(root: string, file: SimRunFile): void {
  const dir = join(root, rawSimDir(file.meta.set));
  mkdirSync(dir, { recursive: true });
  for (const f of rawTraceFiles(root, file.meta.set)) rmSync(join(dir, f));
  for (const r of file.runs) writeFileSync(join(dir, rawTraceName(r)), encodeRawTrace(file.meta.set, file.meta.seed, r));
}

/** Writes the standard sim run file of a set and returns it. */
export function goodSim(root: string, set: SimSet, perCondition = 1): SimRunFile {
  const file = simFile(root, set, standardRuns(root, set, perCondition), perCondition);
  writeSim(root, file);
  return file;
}

export type Winner = "with-skill" | "without-skill" | "tie";

/**
 * An outcome run file whose outputs are the renderings of the sim runs, judged with every verdict going to `winner`,
 * and its judged sidecar: the outputs, `edit` applied, are what the judges saw, and its verdicts what they gave.
 */
export function writeOutcome(root: string, set: SimSet, sim: SimRunFile, winner: Winner = "tie", edit?: (text: string, run: SimRun) => string): string {
  const tasks = loadTasks(join(root, SET_TASKS[set]));
  const outputs = sim.runs.map((r) => {
    const task = tasks.find((t) => t.id === r.scenarioId);
    const events = replay(loadScenario(scenarioDir(root, set, r.scenarioId)), r.steps.map((s) => ({ tool: s.tool, args: s.args })));
    const text = render(requestOf(task?.prompt ?? ""), events);
    return { taskId: r.scenarioId, run: r.run, condition: r.condition, text: edit ? edit(text, r) : text };
  });
  const key = assignBlinding(tasks.flatMap((t) => Array.from({ length: sim.meta.runs }, (_, i) => ({ taskId: t.id, run: i + 1 }))), 7);
  const verdicts: DimensionVerdict[] = key.flatMap((k) =>
    (tasks.find((t) => t.id === k.taskId)?.dimensions ?? []).map((d) => ({
      taskId: k.taskId,
      run: k.run,
      dimension: d.id,
      winner: winner === "tie" ? "tie" : (k.A === winner ? "A" : "B"),
      passA: true,
      passB: true,
    })),
  );
  const file = assembleRunFile({
    meta: { date: DATE, model: "claude-sonnet-5-5", judgeModel: "claude-opus-5-5", method: "claude-code-subagent", seed: 7, runs: sim.meta.runs },
    tasks,
    outputs,
    key,
    verdicts,
    skillSha256: { [SKILL_NAME]: skillSha256(root) as string },
    leaks: [],
  });
  const name = `outcome-${set}-${DATE}.json`;
  const path = join(root, RUNS_DIR, name);
  mkdirSync(join(root, RUNS_DIR), { recursive: true });
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
  const judged = outputs.map((o) => ({ taskId: o.taskId, run: o.run, condition: o.condition, sha256: judgedSha256(o.text) }));
  const pairs = key.map((k) => ({ taskId: k.taskId, run: k.run, A: k.A, sha256: verdictsSha256(verdicts.filter((v) => v.taskId === k.taskId && v.run === k.run)) }));
  writeFileSync(join(root, RUNS_DIR, judgedSidecarName(name)), JSON.stringify({ version: 3, outcomeRun: name, judgeBrief: briefRecord(root, JUDGE_BRIEF, "judge-brief"), judged, verdicts: pairs }, null, 2) + "\n");
  return path;
}

/**
 * An outcome work folder for an outcome run file: judge/<task>/<run>.md and key.json, as `outcome blind` writes them,
 * and verdicts/<task>-<run>.jsonl, one line per verdict of the pair, as the judges write them.
 */
export function writeJudgeWork(root: string, set: SimSet, run: string): string {
  const file = readOutcomeRunFile(run);
  const tasks = loadTasks(join(root, SET_TASKS[set]));
  const work = join(root, "outcome-work");
  for (const k of file.key) {
    const text = (c: string) => file.outputs.find((o) => o.taskId === k.taskId && o.run === k.run && o.condition === c)?.text ?? "";
    const task = tasks.find((t) => t.id === k.taskId);
    if (!task) throw new Error(`no task ${k.taskId}`);
    mkdirSync(join(work, "judge", k.taskId), { recursive: true });
    writeFileSync(join(work, "judge", k.taskId, `${k.run}.md`), buildJudgePacket(task, k.run, text(k.A), text(k.A === "with-skill" ? "without-skill" : "with-skill")));
    mkdirSync(join(work, "verdicts"), { recursive: true });
    const lines = file.verdicts.filter((v) => v.taskId === k.taskId && v.run === k.run).map((v) => JSON.stringify(v));
    writeFileSync(join(work, "verdicts", `${k.taskId}-${k.run}.jsonl`), lines.join("\n") + "\n");
  }
  writeFileSync(join(work, "key.json"), JSON.stringify(file.key, null, 2) + "\n");
  return work;
}

/** The names of the checks that report a problem. */
export function failing(root: string): string[] {
  return [...new Set(gateProblems(root).map((p) => p.check))].sort();
}

export function problemsOf(root: string, check: string): string[] {
  return gateProblems(root).filter((p) => p.check === check).map((p) => p.problem);
}

/** The opaque session folder of one scenario, run and condition, found through sessions.json. */
export function dirOf(work: string, id: string, run: number, condition: Condition): string {
  const x = readSessions(work).find((s) => s.scenarioId === id && s.run === run && s.condition === condition);
  if (!x) throw new Error(`no session for ${id} ${run} ${condition}`);
  return sessionDir(work, x.session);
}

function play(dir: string, calls: Call[]): void {
  for (const c of calls) callInSession(dir, c.tool, JSON.stringify(c.args));
}

/** A dev root, prepared, with every session played: with-skill does the work, without-skill hands it back. */
export function prepared(): { root: string; work: string } {
  const root = makeRoot({ dev: ["fx-save", "fx-other"] });
  const work = join(root, ".eval-work");
  prepareRuns({ root, set: "dev", runs: 1, seed: 7, work }, initSession);
  for (const id of ["fx-save", "fx-other"]) {
    play(dirOf(work, id, 1, "with-skill"), doneCalls(id));
    play(dirOf(work, id, 1, "without-skill"), diyCalls(id));
  }
  return { root, work };
}

export const collect = (root: string, work: string, extra: Partial<Parameters<typeof collectRuns>[0]> = {}) =>
  collectRuns({ root, work, set: "dev", date: DATE, generatorModel: "claude-sonnet-5-5", notes: ["fixture run"], ...extra }, simDeps);
