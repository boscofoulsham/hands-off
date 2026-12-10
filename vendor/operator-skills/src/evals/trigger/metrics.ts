// Deterministic trigger metrics. Everything here is a pure function of the cases and the picks.
//
// For a skill s over all scored cases:
//   tp = expected s and picked s
//   fp = picked s and expected something else (another skill or none)
//   fn = expected s and picked something else (another skill or none)
//   precision = tp / (tp + fp), recall = tp / (tp + fn), F1 = 2PR / (P + R)
// Each ratio is defined as 0 when its denominator is 0 (a skill that was never picked has precision 0;
// a skill that was never expected has recall 0). This is deliberately pessimistic: it never rewards
// a skill for having no evidence. Macro F1 is the unweighted mean of per-skill F1. Accuracy is the
// share of all cases, including expected-none cases, where picked equals expected.
import type { SkillTriggerScore, TriggerCase, TriggerPick, TriggerReport } from "../../types.ts";
import { EvalError, fmt } from "../util.ts";

const NONE = "none";
const key = (v: string | null) => (v === null ? NONE : v);

function ratio(n: number, d: number): number {
  return d === 0 ? 0 : n / d;
}

/**
 * Scores picks against cases. Throws EvalError if a case has no pick, a pick id is not a case,
 * an id appears twice, or a pick names a skill that is not in `skills`.
 */
export function computeTriggerReport(cases: readonly TriggerCase[], picks: readonly TriggerPick[], skills: readonly string[]): TriggerReport {
  const byId = new Map<string, string | null>();
  const problems: string[] = [];
  const caseIds = new Set(cases.map((c) => c.id));
  for (const p of picks) {
    if (!caseIds.has(p.id)) problems.push(`pick for unknown case "${p.id}"`);
    else if (byId.has(p.id)) problems.push(`duplicate pick for case "${p.id}"`);
    else if (p.pick !== null && !skills.includes(p.pick)) problems.push(`case "${p.id}": "${p.pick}" is not a known skill`);
    else byId.set(p.id, p.pick);
  }
  for (const c of cases) if (!byId.has(c.id) && !problems.some((m) => m.includes(`"${c.id}"`))) problems.push(`no pick for case "${c.id}"`);
  if (problems.length > 0) {
    throw new EvalError(`invalid picks:\n${problems.slice(0, 10).map((m) => `  - ${m}`).join("\n")}${problems.length > 10 ? `\n  ...and ${problems.length - 10} more` : ""}`);
  }

  const labels = [...skills, NONE];
  const confusion: Record<string, Record<string, number>> = {};
  for (const e of labels) confusion[e] = Object.fromEntries(labels.map((p) => [p, 0]));
  let correct = 0;
  for (const c of cases) {
    const picked = byId.get(c.id) as string | null;
    const row = confusion[key(c.expected)];
    if (!row) throw new EvalError(`case "${c.id}" expects "${c.expected}", which is not in the skill list`);
    row[key(picked)] = (row[key(picked)] ?? 0) + 1;
    if (picked === c.expected) correct++;
  }

  const perSkill: SkillTriggerScore[] = skills.map((s) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const c of cases) {
      const picked = byId.get(c.id);
      if (c.expected === s && picked === s) tp++;
      else if (picked === s) fp++;
      else if (c.expected === s) fn++;
    }
    const precision = ratio(tp, tp + fp);
    const recall = ratio(tp, tp + fn);
    return { skill: s, tp, fp, fn, precision, recall, f1: ratio(2 * precision * recall, precision + recall) };
  });

  return {
    perSkill,
    confusion,
    accuracy: ratio(correct, cases.length),
    macroF1: ratio(perSkill.reduce((a, s) => a + s.f1, 0), perSkill.length),
    n: cases.length,
  };
}

/** Skills that appear in the cases, either as the case's target or as the expected answer. Sorted. */
export function skillsFromCases(cases: readonly TriggerCase[]): string[] {
  const set = new Set<string>();
  for (const c of cases) {
    set.add(c.for);
    if (c.expected !== null) set.add(c.expected);
  }
  return [...set].sort();
}

export function formatTriggerReport(r: TriggerReport): string {
  const lines: string[] = [];
  lines.push(`| Skill | TP | FP | FN | Precision | Recall | F1 |`, `|---|---|---|---|---|---|---|`);
  for (const s of r.perSkill) lines.push(`| ${s.skill} | ${s.tp} | ${s.fp} | ${s.fn} | ${fmt(s.precision)} | ${fmt(s.recall)} | ${fmt(s.f1)} |`);
  lines.push("", `Macro F1: ${fmt(r.macroF1)}. Accuracy: ${fmt(r.accuracy)} over ${r.n} cases (expected-none cases included).`, "");
  const labels = [...r.perSkill.map((s) => s.skill), NONE];
  lines.push("Confusion matrix (rows: expected, columns: picked):", "");
  lines.push(`| expected \\ picked | ${labels.join(" | ")} |`, `|---|${labels.map(() => "---").join("|")}|`);
  for (const e of labels) lines.push(`| ${e} | ${labels.map((p) => r.confusion[e]?.[p] ?? 0).join(" | ")} |`);
  return lines.join("\n");
}

/** Skills whose F1 is below the threshold. */
export function belowMinF1(r: TriggerReport, minF1: number): SkillTriggerScore[] {
  return r.perSkill.filter((s) => s.f1 < minF1);
}
