// The stale-number gate: a committed run file only counts while the skills it measured are unchanged.
// Each function returns problems (empty means fresh). An unknown hash is a problem, never a pass.
import type { OutcomeTask, TriggerCase } from "../types.ts";
import { type LockFile, casesForPicks, casesSha256, taskBodySha256, taskSha256 } from "./inputs.ts";
import { skillsByName } from "./outcome/ops.ts";
import { runCheck } from "./outcome/tasks.ts";
import type { OutcomeRunFile } from "./outcome/types.ts";
import { buildCatalogue, catalogueSha256, loadCatalogueEntries } from "./trigger/cases.ts";
import type { TriggerRunRecord } from "./trigger/ops.ts";
import { skillFolderSha256 } from "./skillhash.ts";

const short = (h: string) => h.slice(0, 12);

/** Compares the run file's catalogue hash with one rebuilt from the current skill names and descriptions (same seed). */
export function triggerFreshness(run: TriggerRunRecord, skillsDir: string, inputs: InputsContext<TriggerCase>): string[] {
  const problems: string[] = [];
  const current = catalogueSha256(buildCatalogue(loadCatalogueEntries(skillsDir), run.meta.seed));
  if (current !== run.catalogueSha256) problems.push(`stale trigger run: its catalogue sha256 is ${short(run.catalogueSha256)} but the current skill descriptions in ${skillsDir} give ${short(current)}. The numbers describe other descriptions: re-run needed.`);
  return [...problems, ...triggerInputsProblems(run, inputs)];
}

/** What the inputs check needs: the current items, the run file's name and the lock file (null if there is none). */
export interface InputsContext<T> {
  items: readonly T[];
  runName: string;
  lock: LockFile | null;
}

/**
 * The cases the run was scored on must be the current cases. The run file's own casesSha256 wins; a file without
 * one (committed before it was recorded) is checked against its lock entry; with neither it is unverified, never a pass.
 */
export function triggerInputsProblems(run: TriggerRunRecord, inputs: InputsContext<TriggerCase>): string[] {
  const covered = casesForPicks(inputs.items, run.picks.map((p) => p.id));
  const now = casesSha256(covered);
  const own = run.casesSha256;
  const recorded = own ?? inputs.lock?.files[inputs.runName]?.casesSha256;
  if (recorded === undefined) return [`${inputs.runName}: trigger inputs unverified: the run file records no casesSha256 and the lock file has no entry for it. Re-run, or run "skillcheck evals lock" if the current cases are the ones it was made with.`];
  if (recorded === now) return [];
  return [`stale trigger run: the cases (id, expected, split, prompt) were ${short(recorded)} when scored (${own ? "recorded in the run file" : "from the lock file"}) and are ${short(now)} now. The numbers describe other cases: re-run needed.`];
}

/**
 * Each measured task's task.yml and input files must be what the run was made with (the run file's own taskSha256,
 * else the lock entry). A task with neither is unverified. And the run must cover every current task of each skill
 * it measured: a task added since, or one dropped from the run file, makes the numbers describe a subset.
 */
export function outcomeInputsProblems(file: OutcomeRunFile, inputs: InputsContext<OutcomeTask>): string[] {
  const problems: string[] = [];
  const inRun = new Set(file.tasks.map((t) => t.id));
  for (const skill of [...new Set(file.tasks.map((t) => t.skill))].sort()) {
    for (const task of inputs.items.filter((x) => x.skill === skill && !inRun.has(x.id))) {
      problems.push(`${task.id}: stale outcome run: this ${skill} task is under the tasks folder but not in the run file, so the numbers describe a subset of the tasks: re-run needed.`);
    }
  }
  problems.push(...outcomeCompletenessProblems(file, inputs.items));
  for (const t of file.tasks) {
    const task = inputs.items.find((x) => x.id === t.id);
    const own = file.taskSha256?.[t.id];
    const recorded = own ?? inputs.lock?.files[inputs.runName]?.taskSha256?.[t.id];
    const recordedBody = file.taskBodySha256?.[t.id] ?? inputs.lock?.files[inputs.runName]?.taskBodySha256?.[t.id];
    if (!task) problems.push(`${t.id}: task no longer exists under the tasks folder: re-run needed.`);
    else if (recorded === undefined) problems.push(`${t.id}: outcome inputs unverified: the run file records no taskSha256 and the lock file has no entry for it. Re-run, or run "skillcheck evals lock" if the current task is the one it was made with.`);
    else {
      const now = taskSha256(task);
      const nowBody = taskBodySha256(task);
      const where = own ? "recorded in the run file" : "from the lock file";
      if (recordedBody !== undefined && nowBody !== recordedBody) problems.push(`${t.id}: stale outcome run: the task body (task.yml without its checks, and the input files) was ${short(recordedBody)} when measured and is ${short(nowBody)} now. The prompt, rubric or inputs changed: re-run needed ("outcome recheck" refuses this).`);
      else if (now !== recorded) {
        const checksOnly = recordedBody !== undefined;
        problems.push(`${t.id}: stale outcome run: task.yml and inputs sha256 was ${short(recorded)} when measured (${where}), is ${short(now)} now${checksOnly ? ": only the checks changed, so \"outcome recheck\" can re-score the stored outputs without a model call" : ": re-run, or \"outcome recheck\" for a checks-only change"}.`);
      }
    }
  }
  return problems;
}

/**
 * Every task the run file lists must have exactly its full set of results, measured against the current task.yml (never
 * the run file's own record of it): the run file's dimension list must equal the current one, and for each of meta.runs
 * runs there must be one blinding key, one output per condition, one result per current check (indexes 0..n-1) per
 * condition, and exactly one verdict per current dimension. Rows for unlisted tasks or runs outside 1..meta.runs fail
 * too. A run file with results deleted, duplicated or added would otherwise be scored on whatever is left.
 */
export function outcomeCompletenessProblems(file: OutcomeRunFile, tasks: readonly OutcomeTask[]): string[] {
  const problems: string[] = [];
  const runs = file.meta.runs;
  const listed = new Set(file.tasks.map((t) => t.id));
  const at = <T extends { taskId: string; run: number }>(xs: readonly T[], id: string, run: number): T[] => xs.filter((x) => x.taskId === id && x.run === run);
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  const counts = new Map<string, number>();
  for (const t of file.tasks) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
  for (const [id, n] of counts) if (n > 1) problems.push(`${id}: incomplete outcome run: the task is listed ${n} times in the run file: re-run needed.`);
  for (const t of file.tasks) {
    const current = tasks.find((x) => x.id === t.id);
    if (current && current.skill !== t.skill) problems.push(`${t.id}: incomplete outcome run: the run file files it under ${t.skill} but task.yml belongs to ${current.skill}: re-run needed.`);
    const dims = current ? current.dimensions.map((d) => d.id) : t.dimensions;
    if (current && !same(t.dimensions, dims)) problems.push(`${t.id}: incomplete outcome run: the run file lists dimensions [${t.dimensions.join(", ")}] but task.yml has [${dims.join(", ")}]: re-run needed.`);
    for (let run = 1; run <= runs; run++) {
      const missing: string[] = [];
      if (at(file.key, t.id, run).length !== 1) missing.push("exactly one blinding key");
      for (const c of ["with-skill", "without-skill"] as const) {
        if (at(file.outputs, t.id, run).filter((o) => o.condition === c).length !== 1) missing.push(`exactly one ${c} output`);
        if (current) {
          const idx = at(file.checks, t.id, run).filter((x) => x.condition === c).map((x) => x.index);
          if (!same(idx.map(String), current.checks.map((_, i) => String(i)))) missing.push(`one ${c} result for each of the ${current.checks.length} checks`);
        }
      }
      const verdicts = at(file.verdicts, t.id, run).map((v) => v.dimension);
      if (!same(verdicts, dims)) missing.push(`exactly one verdict for each dimension (has [${verdicts.join(", ")}])`);
      if (missing.length > 0) problems.push(`${t.id}: incomplete outcome run: run ${run} needs ${missing.join("; ")}: re-run needed.`);
      // The deterministic checks are recomputed from the stored output, never taken from the stored pass flag.
      if (current) {
        for (const r of at(file.checks, t.id, run)) {
          const check = current.checks[r.index];
          const out = at(file.outputs, t.id, run).find((o) => o.condition === r.condition);
          if (check && out && runCheck(check, out.text) !== r.pass) problems.push(`${t.id}: tampered outcome run: run ${run} ${r.condition} check ${r.index} is stored as ${r.pass ? "passed" : "failed"} but recomputes as ${r.pass ? "failed" : "passed"}: run "outcome recheck" or re-run.`);
        }
      }
    }
    // A run copied under another run number: the same output text twice for one task and condition.
    for (const c of ["with-skill", "without-skill"] as const) {
      const texts = file.outputs.filter((o) => o.taskId === t.id && o.condition === c).map((o) => o.text.trim());
      if (new Set(texts).size !== texts.length) problems.push(`${t.id}: suspect outcome run: two ${c} runs have identical output text, so one looks copied: re-run needed.`);
    }
  }
  for (const k of ["key", "outputs", "verdicts", "checks"] as const) {
    const stray = (file[k] as ReadonlyArray<{ taskId: string; run: number }>).filter((x) => !listed.has(x.taskId) || !Number.isInteger(x.run) || x.run < 1 || x.run > runs);
    if (stray.length > 0) problems.push(`incomplete outcome run: ${stray.length} ${k} row(s) belong to no listed task or to a run outside 1..${runs}: re-run needed.`);
  }
  return problems;
}

/** Compares each measured skill's recorded folder hash with the current folder. A missing hash fails. */
export function outcomeFreshness(file: OutcomeRunFile, skillsDir: string, inputs: InputsContext<OutcomeTask>): string[] {
  const measured = [...new Set(file.tasks.map((t) => t.skill))].sort();
  const current = skillsByName(skillsDir);
  const problems: string[] = [];
  for (const name of measured) {
    const recorded = file.skillSha256?.[name];
    const skill = current.get(name);
    if (recorded === undefined) problems.push(`${name}: the run file records no skill sha256 (it predates this check), so it cannot be tied to the current skill: re-run needed.`);
    else if (!skill) problems.push(`${name}: not found under ${skillsDir}: re-run needed.`);
    else {
      const now = skillFolderSha256(skill.dir);
      if (now !== recorded) problems.push(`${name}: stale outcome run: skill folder sha256 was ${short(recorded)} when measured, is ${short(now)} now: re-run needed.`);
    }
  }
  return [...problems, ...outcomeInputsProblems(file, inputs)];
}
