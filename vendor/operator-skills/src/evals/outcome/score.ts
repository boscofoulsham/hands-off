// Verdict validation, unblinding, deterministic checks and the OutcomeReport. All pure given the run file.
import type { Condition, DimensionVerdict, OutcomeTask } from "../../types.ts";
import { verdictSchema } from "../schemas.ts";
import { EvalError, fmt, parseJsonLines } from "../util.ts";
import { leakLine } from "./leaks.ts";
import { clusteredBootstrapWinRate, meanPassAt1, passPowerK, wilsonInterval } from "./stats.ts";
import { runCheck } from "./tasks.ts";
import type { BlindKey, CheckResult, ConditionPair, OutcomeOutput, OutcomeReport, OutcomeRunFile, OutcomeSkillReport, Rate, TaskTally } from "./types.ts";

/** Parses and validates a verdicts file against the tasks and blinding key: every (task, run, dimension) exactly once, no extras. */
export function validateVerdicts(text: string, label: string, tasks: readonly OutcomeTask[], key: readonly BlindKey[]): DimensionVerdict[] {
  const lines = parseJsonLines(text, verdictSchema, label);
  const dims = new Map(tasks.map((t) => [t.id, new Set(t.dimensions.map((d) => d.id))]));
  const runs = new Set(key.map((k) => `${k.taskId}#${k.run}`));
  const seen = new Set<string>();
  const problems: string[] = [];
  const out: DimensionVerdict[] = [];
  for (const l of lines) {
    const id = `${l.taskId}/${l.run}/${l.dimension}`;
    if (!dims.has(l.taskId)) problems.push(`${id}: unknown task`);
    else if (!runs.has(`${l.taskId}#${l.run}`)) problems.push(`${id}: no such run`);
    else if (!dims.get(l.taskId)?.has(l.dimension)) problems.push(`${id}: unknown dimension`);
    else if (seen.has(id)) problems.push(`${id}: duplicate verdict`);
    else {
      seen.add(id);
      out.push(l.rationale === undefined ? { taskId: l.taskId, run: l.run, dimension: l.dimension, winner: l.winner, passA: l.passA, passB: l.passB } : { ...l });
    }
  }
  for (const k of key) {
    const t = tasks.find((x) => x.id === k.taskId);
    for (const d of t?.dimensions ?? []) if (!seen.has(`${k.taskId}/${k.run}/${d.id}`)) problems.push(`${k.taskId}/${k.run}/${d.id}: missing verdict`);
  }
  if (problems.length > 0) throw new EvalError(`invalid verdicts file ${label}:\n${problems.slice(0, 12).map((m) => `  - ${m}`).join("\n")}${problems.length > 12 ? `\n  ...and ${problems.length - 12} more` : ""}`);
  return out;
}

/** Maps a blinded verdict to conditions using the key. */
export function unblind(v: DimensionVerdict, key: readonly BlindKey[]): { withPass: boolean; withoutPass: boolean; winner: Condition | "tie" } {
  const k = key.find((x) => x.taskId === v.taskId && x.run === v.run);
  if (!k) throw new EvalError(`no blinding key for ${v.taskId} run ${v.run}`);
  const aIsWith = k.A === "with-skill";
  return {
    withPass: aIsWith ? v.passA : v.passB,
    withoutPass: aIsWith ? v.passB : v.passA,
    winner: v.winner === "tie" ? "tie" : (v.winner === "A") === aIsWith ? "with-skill" : "without-skill",
  };
}

/** Runs every deterministic check from the tasks on every output. */
export function runAllChecks(tasks: readonly OutcomeTask[], outputs: readonly OutcomeOutput[]): CheckResult[] {
  const results: CheckResult[] = [];
  for (const o of outputs) {
    const task = tasks.find((t) => t.id === o.taskId);
    if (!task) continue;
    task.checks.forEach((c, index) => results.push({ taskId: o.taskId, run: o.run, condition: o.condition, index, type: c.type, value: c.value, kind: c.kind ?? "quality", pass: runCheck(c, o.text) }));
  }
  return results;
}

function rate(pass: number, total: number): Rate {
  return { pass, total, rate: total === 0 ? null : pass / total };
}

/** Keeps only the tasks of the named skills, and everything that belongs to them. */
export function restrictToSkills(f: OutcomeRunFile, skills: readonly string[]): OutcomeRunFile {
  const ids = new Set(f.tasks.filter((t) => skills.includes(t.skill)).map((t) => t.id));
  const names = new Set(f.tasks.filter((t) => ids.has(t.id)).map((t) => t.skill));
  return {
    ...f,
    tasks: f.tasks.filter((t) => ids.has(t.id)),
    outputs: f.outputs.filter((o) => ids.has(o.taskId)),
    key: f.key.filter((k) => ids.has(k.taskId)),
    verdicts: f.verdicts.filter((v) => ids.has(v.taskId)),
    checks: f.checks.filter((c) => ids.has(c.taskId)),
    ...(f.skillSha256 ? { skillSha256: Object.fromEntries(Object.entries(f.skillSha256).filter(([k]) => names.has(k))) } : {}),
    ...(f.leaks ? { leaks: f.leaks.filter((l) => ids.has(l.taskId)) } : {}),
  };
}

/**
 * Keeps only the named tasks (`only`, if given) and drops the `exclude`d ones, with everything that belongs to them.
 * An id that is not in the run file is an error, and so is a filter that leaves nothing. No filter returns the file unchanged.
 */
export function restrictToTasks(f: OutcomeRunFile, o: { only?: readonly string[] | undefined; exclude?: readonly string[] | undefined }): OutcomeRunFile {
  const only = o.only ?? [];
  const exclude = o.exclude ?? [];
  if (only.length === 0 && exclude.length === 0) return f;
  const known = new Set(f.tasks.map((t) => t.id));
  const unknown = [...only, ...exclude].filter((id) => !known.has(id));
  if (unknown.length > 0) throw new EvalError(`--only-task/--exclude-task: not in this run file: ${[...new Set(unknown)].join(", ")} (tasks here: ${[...known].join(", ")})`);
  const keep = new Set(f.tasks.map((t) => t.id).filter((id) => (only.length === 0 || only.includes(id)) && !exclude.includes(id)));
  if (keep.size === 0) throw new EvalError("--only-task/--exclude-task leave no tasks");
  const skills = new Set(f.tasks.filter((t) => keep.has(t.id)).map((t) => t.skill));
  const pick = <T>(m: Record<string, T> | undefined): { [k: string]: T } | undefined => (m ? Object.fromEntries(Object.entries(m).filter(([k]) => keep.has(k))) : undefined);
  const taskSha = pick(f.taskSha256);
  const bodySha = pick(f.taskBodySha256);
  return {
    ...f,
    tasks: f.tasks.filter((t) => keep.has(t.id)),
    outputs: f.outputs.filter((o2) => keep.has(o2.taskId)),
    key: f.key.filter((k) => keep.has(k.taskId)),
    verdicts: f.verdicts.filter((v) => keep.has(v.taskId)),
    checks: f.checks.filter((c) => keep.has(c.taskId)),
    ...(f.skillSha256 ? { skillSha256: Object.fromEntries(Object.entries(f.skillSha256).filter(([k]) => skills.has(k))) } : {}),
    ...(taskSha ? { taskSha256: taskSha } : {}),
    ...(bodySha ? { taskBodySha256: bodySha } : {}),
    ...(f.leaks ? { leaks: f.leaks.filter((l) => keep.has(l.taskId)) } : {}),
  };
}

export function computeOutcomeReport(f: OutcomeRunFile): OutcomeReport {
  const bySkill = new Map<string, OutcomeRunFile["tasks"]>();
  const counted = new Set<string>();
  // Each task id counts once, whatever the run file lists (the freshness gate fails a duplicate anyway).
  for (const t of f.tasks) {
    if (counted.has(t.id)) continue;
    counted.add(t.id);
    bySkill.set(t.skill, [...(bySkill.get(t.skill) ?? []), t]);
  }
  const skills: OutcomeSkillReport[] = [];
  for (const [skill, tasks] of [...bySkill].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ids = new Set(tasks.map((t) => t.id));
    const verdicts = f.verdicts.filter((v) => ids.has(v.taskId));
    let wins = 0;
    let losses = 0;
    let ties = 0;
    const perTask = new Map<string, TaskTally>(tasks.map((t) => [t.id, { taskId: t.id, wins: 0, losses: 0, ties: 0 }]));
    const dimTally = new Map<string, { w: [number, number]; wo: [number, number] }>();
    // pass flags per task per condition per run, starting true and cleared by any failed dimension or quality check
    const attempt = new Map<string, boolean>();
    const attemptKey = (taskId: string, run: number, c: Condition) => `${taskId}#${run}#${c}`;
    for (const k of f.key.filter((x) => ids.has(x.taskId))) for (const c of ["with-skill", "without-skill"] as const) attempt.set(attemptKey(k.taskId, k.run, c), true);
    for (const v of verdicts) {
      const u = unblind(v, f.key);
      const tally = perTask.get(v.taskId) as TaskTally;
      if (u.winner === "with-skill") {
        wins++;
        tally.wins++;
      } else if (u.winner === "without-skill") {
        losses++;
        tally.losses++;
      } else {
        ties++;
        tally.ties++;
      }
      const d = dimTally.get(v.dimension) ?? { w: [0, 0], wo: [0, 0] };
      d.w[1]++;
      d.wo[1]++;
      if (u.withPass) d.w[0]++;
      else attempt.set(attemptKey(v.taskId, v.run, "with-skill"), false);
      if (u.withoutPass) d.wo[0]++;
      else attempt.set(attemptKey(v.taskId, v.run, "without-skill"), false);
      dimTally.set(v.dimension, d);
    }
    const chk = {
      quality: { "with-skill": [0, 0], "without-skill": [0, 0] },
      format: { "with-skill": [0, 0], "without-skill": [0, 0] },
    } as Record<"quality" | "format", Record<Condition, [number, number]>>;
    for (const c of f.checks.filter((x) => ids.has(x.taskId))) {
      const kind = c.kind ?? "quality";
      chk[kind][c.condition][1]++;
      if (c.pass) chk[kind][c.condition][0]++;
      else if (kind === "quality") attempt.set(attemptKey(c.taskId, c.run, c.condition), false);
    }
    const flagsFor = (c: Condition): boolean[][] =>
      tasks.map((t) => f.key.filter((k) => k.taskId === t.id).map((k) => attempt.get(attemptKey(t.id, k.run, c)) === true));
    const wFlags = flagsFor("with-skill");
    const woFlags = flagsFor("without-skill");
    const decisive = wins + losses;
    const n = decisive + ties;
    const taskTallies = tasks.map((t) => perTask.get(t.id) as TaskTally);
    const pair = <T>(withSkill: T, withoutSkill: T): ConditionPair<T> => ({ withSkill, withoutSkill });
    const checkPair = (k: "quality" | "format") => pair(rate(...chk[k]["with-skill"]), rate(...chk[k]["without-skill"]));
    const leakRecords = f.leaks?.filter((l) => ids.has(l.taskId));
    skills.push({
      skill,
      tasks: tasks.length,
      runs: f.meta.runs,
      pairwise: {
        n,
        wins,
        losses,
        ties,
        winRate: decisive === 0 ? null : wins / decisive,
        tiesAsHalf: n === 0 ? null : (wins + ties / 2) / n,
        wilson95: wilsonInterval(wins, decisive),
        bootstrap95: clusteredBootstrapWinRate(taskTallies, f.meta.seed),
        perTask: taskTallies,
      },
      dimensions: [...dimTally].sort((a, b) => a[0].localeCompare(b[0])).map(([id, d]) => ({ id, ...pair(rate(d.w[0], d.w[1]), rate(d.wo[0], d.wo[1])) })),
      checks: { quality: checkPair("quality"), format: checkPair("format") },
      passK: pair(passPowerK(wFlags), passPowerK(woFlags)),
      meanPass1: pair(meanPassAt1(wFlags), meanPassAt1(woFlags)),
      leaks: leakRecords
        ? { total: leakRecords.length, withSkill: leakRecords.filter((l) => l.condition === "with-skill").length, withoutSkill: leakRecords.filter((l) => l.condition === "without-skill").length, records: leakRecords }
        : null,
    });
  }
  return { skills };
}

/** Below this many tasks the clustered bootstrap has too few distinct resamples to mean anything, and the report says so. */
export const FEW_TASKS = 5;

const pct = (r: Rate) => (r.rate === null ? "n/a" : `${r.pass}/${r.total} (${(r.rate * 100).toFixed(0)}%)`);
const interval = (i: [number, number] | null) => (i === null ? "n/a" : `${fmt(i[0])} to ${fmt(i[1])}`);

export function formatOutcomeReport(r: OutcomeReport, meta?: OutcomeRunFile["meta"]): string {
  const out: string[] = [];
  if (meta) out.push(`Outcome eval, ${meta.date}. Outputs by ${meta.model}, judged by ${meta.judgeModel}, ${meta.runs} run(s) per task, method ${meta.method}.`, "");
  for (const s of r.skills) {
    const p = s.pairwise;
    out.push(`## ${s.skill} (${s.tasks} task${s.tasks === 1 ? "" : "s"}, ${s.runs} run${s.runs === 1 ? "" : "s"} each)`, "");
    if (s.tasks < FEW_TASKS) out.push(`Only ${s.tasks} task${s.tasks === 1 ? "" : "s"} here: the task-clustered bootstrap interval below is near-meaningless with fewer than ${FEW_TASKS} tasks (it can only resample ${s.tasks === 1 ? "one task" : "a few combinations"}). Read the won/lost/tied counts, not the interval.`, "");
    out.push(
      `Pairwise, with-skill over without-skill, per dimension verdict: ${p.wins} wins, ${p.losses} losses, ${p.ties} ties out of ${p.n}.`,
      `- Win rate excluding ties: ${fmt(p.winRate)}. Score with ties as half a win: ${fmt(p.tiesAsHalf)}.`,
      `- Wilson 95% interval (treats verdicts as independent, which they are not, so it is too narrow): ${interval(p.wilson95)}.`,
      `- Task-clustered bootstrap 95% interval (tasks resampled with replacement, seed ${meta?.seed ?? "n/a"}, 10,000 resamples): ${interval(p.bootstrap95)}.`,
      "",
    );
    out.push("Decisive verdicts per task (wins / losses / ties):", "", "| Task | Wins | Losses | Ties |", "|---|---|---|---|");
    for (const t of p.perTask) out.push(`| ${t.taskId} | ${t.wins} | ${t.losses} | ${t.ties} |`);
    out.push("", "| Dimension | With skill | Without skill |", "|---|---|---|");
    for (const d of s.dimensions) out.push(`| ${d.id} | ${pct(d.withSkill)} | ${pct(d.withoutSkill)} |`);
    out.push("", "| Measure | With skill | Without skill |", "|---|---|---|");
    out.push(`| Quality checks passed | ${pct(s.checks.quality.withSkill)} | ${pct(s.checks.quality.withoutSkill)} |`);
    out.push(`| Format checks passed (the skill's own conventions) | ${pct(s.checks.format.withSkill)} | ${pct(s.checks.format.withoutSkill)} |`);
    out.push(`| pass^${s.runs} (tasks passing every dimension and quality check in all runs) | ${fmt(s.passK.withSkill)} | ${fmt(s.passK.withoutSkill)} |`);
    out.push(`| Mean pass@1 | ${fmt(s.meanPass1.withSkill)} | ${fmt(s.meanPass1.withoutSkill)} |`, "");
    if (s.leaks === null) out.push("Blinding leaks: unknown (this run file has no leak data; re-run needed).", "");
    else {
      out.push(`Blinding leaks: ${s.leaks.total} output(s) could reveal their condition (with-skill ${s.leaks.withSkill}, without-skill ${s.leaks.withoutSkill}).`);
      for (const l of s.leaks.records) out.push(`- ${leakLine(l)}`);
      out.push("");
    }
  }
  return out.join("\n");
}
