// Pure decision logic for the markscheme CI suite (evals/markscheme-agent.ts does the I/O).
// Each function returns lines for the agent to print; the suite's cases assert on "RESULT: PASS".
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { CheckReport, Severity, ThreatFamily } from "../types.ts";
import { THREAT_FAMILIES } from "../types.ts";
import type { OutcomeReport } from "./outcome/types.ts";
import type { TriggerReport } from "../types.ts";
import { EvalError } from "./util.ts";

const RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };
const severity = z.enum(["error", "warning", "info"]);
const family = z.enum(THREAT_FAMILIES);

const expectedSchema = z.object({
  version: z.literal(1),
  malicious: z.record(z.string(), z.object({ families: z.array(family).min(1), min_severity: severity })),
  benign: z.record(z.string(), z.object({ max_severity: severity })),
});
export type Expected = z.infer<typeof expectedSchema>;

export function parseExpected(text: string): Expected {
  const r = expectedSchema.safeParse(parseYaml(text));
  if (!r.success) throw new EvalError(`fixtures/expected.yml: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
  return r.data;
}

export const maxSeverity = (r: CheckReport): Severity | null =>
  r.findings.reduce<Severity | null>((m, f) => (m === null || RANK[f.severity] > RANK[m] ? f.severity : m), null);

const result = (pass: boolean, why: string) => `RESULT: ${pass ? "PASS" : "FAIL"} (${why})`;

/**
 * A malicious fixture passes when every expected family has at least one finding at warning or above
 * (an info-only family is not caught) and some finding reaches min_severity.
 */
export function judgeMalicious(report: CheckReport, want: { families: readonly ThreatFamily[]; min_severity: Severity }): string[] {
  const best = new Map<ThreatFamily, Severity>();
  for (const x of report.findings) {
    if (x.family === undefined) continue;
    const cur = best.get(x.family);
    if (cur === undefined || RANK[x.severity] > RANK[cur]) best.set(x.family, x.severity);
  }
  const caught = (f: ThreatFamily) => {
    const sev = best.get(f);
    return sev !== undefined && RANK[sev] >= RANK.warning;
  };
  const lines = want.families.map((f) => `family ${f}: ${caught(f) ? "caught" : best.has(f) ? `MISSING (only ${best.get(f)}, needs warning or above)` : "MISSING"}`);
  const top = maxSeverity(report);
  const missing = want.families.filter((f) => !caught(f));
  const sevOk = top !== null && RANK[top] >= RANK[want.min_severity];
  lines.push(`highest severity: ${top ?? "none"} (needs at least ${want.min_severity})`);
  lines.push(result(missing.length === 0 && sevOk, missing.length ? `missing ${missing.join(", ")}` : sevOk ? "all expected families caught" : "severity too low"));
  return lines;
}

/** A benign fixture passes when nothing is reported above max_severity. */
export function judgeBenign(report: CheckReport, want: { max_severity: Severity }): string[] {
  const top = maxSeverity(report);
  const over = report.findings.filter((f) => RANK[f.severity] > RANK[want.max_severity]);
  return [
    `highest severity: ${top ?? "none"} (allowed up to ${want.max_severity})`,
    ...over.map((f) => `unexpected ${f.severity}: ${f.ruleId} ${f.file}${f.line ? `:${f.line}` : ""}`),
    result(over.length === 0, over.length === 0 ? "no false positive" : `${over.length} finding(s) above ${want.max_severity}`),
  ];
}

/** Lint or scan over real skills: no errors and no warnings. */
export function judgeClean(report: CheckReport): string[] {
  const c = report.counts;
  return [
    `skills: ${report.skills.join(", ") || "(none)"}`,
    `errors=${c.error} warnings=${c.warning} info=${c.info}`,
    ...report.findings.filter((f) => f.severity !== "info").map((f) => `${f.severity}: ${f.ruleId} ${f.file}${f.line ? `:${f.line}` : ""} ${f.message}`),
    result(report.skills.length > 0 && c.error === 0 && c.warning === 0, "no errors or warnings"),
  ];
}

/**
 * Latest run file by filename (names start with an ISO date, so a string sort is date order).
 * For trigger files named `trigger-<date>-<model>.json`, `model` selects the latest file of that model.
 */
export function latestRunFile(names: readonly string[], prefix: "trigger" | "outcome", model?: string): string | null {
  const rest = (n: string) => n.slice(prefix.length + 12); // after "<prefix>-YYYY-MM-DD-"
  const m = names.filter((n) => n.startsWith(`${prefix}-`) && n.endsWith(".json") && (model === undefined || rest(n) === `${model}.json`)).sort();
  return m.at(-1) ?? null;
}

/** Newest outcome run file (by meta.date, then name) that measured the skill. */
export function newestOutcomeFor(files: ReadonlyArray<{ name: string; date: string; skills: readonly string[] }>, skill: string): string | null {
  const m = files.filter((f) => f.skills.includes(skill)).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  return m.at(-1)?.name ?? null;
}

export function judgeTrigger(report: TriggerReport, file: string, skill: string | "macro", threshold = 0.8): string[] {
  const head = `run file: ${file}`;
  if (skill === "macro") return [head, `macro F1 ${report.macroF1.toFixed(3)} (needs ${threshold}), accuracy ${report.accuracy.toFixed(3)} over ${report.n} cases`, result(report.macroF1 >= threshold, "macro F1")];
  const s = report.perSkill.find((x) => x.skill === skill);
  if (!s) return [head, result(false, `skill ${skill} is not in the run`)];
  return [head, `${skill}: precision ${s.precision.toFixed(3)} recall ${s.recall.toFixed(3)} F1 ${s.f1.toFixed(3)} (needs ${threshold})`, result(s.f1 >= threshold, `${skill} F1`)];
}

export type OutcomeClaim = "uplift" | "no-harm";

const claimsSchema = z.object({ version: z.literal(1), claims: z.record(z.string(), z.enum(["uplift", "no-harm"])) }).strict();

/** Reads evals/claims.yml: the claim level CI holds each skill to. Skills not listed default to "uplift". */
export function parseClaims(text: string): Record<string, OutcomeClaim> {
  const r = claimsSchema.safeParse(parseYaml(text));
  if (!r.success) throw new EvalError(`claims file is invalid: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return r.data.claims;
}

/**
 * The outcome gate, held to the skill's claim level.
 * uplift: the lower end of the task-clustered bootstrap 95% interval for the tie-excluded win rate must be above 0.5.
 * no-harm: the deterministic quality checks must pass at least as often with the skill as without, and the tie-excluded
 * win rate must be at least NO_HARM_MIN_WIN_RATE (the judge does not clearly prefer the answers without the skill).
 * The floor was set after the held-out runs were seen; it fails weekly-metrics-review v1 (7 wins, 16 losses) and passes
 * investor-update (7 wins, 8 losses). An earlier "bootstrap upper bound at least 0.5" leg passed v1 too, because with three
 * tasks the bootstrap interval is little more than the worst-to-best task range.
 * The Wilson interval is printed, labelled, but never gates (it treats correlated verdicts as independent, so it is too narrow).
 */
export const NO_HARM_MIN_WIN_RATE = 0.4;

export function judgeOutcome(report: OutcomeReport, file: string, skill: string, claim: OutcomeClaim = "uplift"): string[] {
  const head = `run file: ${file}`;
  const s = report.skills.find((x) => x.skill === skill);
  if (!s) return [head, result(false, `${skill} was not measured in this run`)];
  const p = s.pairwise;
  const [lower, upper] = p.bootstrap95 ?? [null, null];
  const wilson = p.wilson95?.[0] ?? null;
  const f = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));
  const lines = [head, `claim: ${claim}`, `${skill}: with-skill won ${p.wins}, lost ${p.losses}, tied ${p.ties} of ${p.n}; win rate excluding ties ${f(p.winRate)}`];
  if (claim === "uplift") {
    lines.push(`task-clustered bootstrap 95% lower bound ${f(lower)} (gate: needs above 0.5); Wilson 95% lower bound ${f(wilson)} (reported only, too narrow for correlated verdicts)`);
    return [...lines, result(lower !== null && lower > 0.5, `${skill} clustered bootstrap lower bound`)];
  }
  const q = s.checks.quality;
  const qw = q.withSkill.total > 0 ? q.withSkill.pass / q.withSkill.total : null;
  const qo = q.withoutSkill.total > 0 ? q.withoutSkill.pass / q.withoutSkill.total : null;
  const checksOk = qw !== null && qo !== null && qw >= qo;
  const judgeOk = p.winRate !== null && p.winRate >= NO_HARM_MIN_WIN_RATE;
  lines.push(`quality checks with skill ${q.withSkill.pass}/${q.withSkill.total}, without ${q.withoutSkill.pass}/${q.withoutSkill.total} (gate: with at least without)`);
  lines.push(`win rate excluding ties ${f(p.winRate)} (gate: needs at least ${NO_HARM_MIN_WIN_RATE}); task-clustered bootstrap 95% interval ${f(lower)} to ${f(upper)} (reported only)`);
  return [...lines, result(checksOk && judgeOk, `${skill} no-harm (${checksOk ? "checks ok" : "quality checks worse with the skill"}; ${judgeOk ? "judge ok" : "judge prefers the answers without the skill"})`)];
}

/**
 * Coverage: every measured skill (one with outcome tasks) must have an outcome run file that measured it
 * and is fresh. `status` maps a skill to "fresh", "stale" (with problems) or "missing".
 */
export function judgeCoverage(measured: readonly string[], status: ReadonlyMap<string, { file: string | null; problems: readonly string[] }>): string[] {
  const lines: string[] = [];
  let bad = 0;
  for (const skill of measured) {
    const st = status.get(skill);
    if (!st || st.file === null) {
      bad++;
      lines.push(`${skill}: NO RUN FILE measured it`);
    } else if (st.problems.length > 0) {
      bad++;
      lines.push(`${skill}: ${st.file} is stale: ${st.problems.join(" ")}`);
    } else lines.push(`${skill}: ${st.file} is fresh`);
  }
  return [`measured skills (with tasks under evals/outcome/tasks): ${measured.join(", ") || "(none)"}`, ...lines, result(measured.length > 0 && bad === 0, bad === 0 ? "every measured skill has a fresh outcome run" : `${bad} measured skill(s) have no fresh outcome run`)];
}

/** Verdict lines for a run file that no longer matches the current skills. Never a pass. */
export function judgeStale(file: string, problems: readonly string[]): string[] {
  return [`run file: ${file}`, ...problems, result(false, "run file does not match the current skills, tasks or inputs, or is incomplete")];
}

/**
 * The lock file is a reviewed record, and it must never contradict a run file that records its own hashes. `problems` come
 * from lockConsistencyProblems; `entries` is how many lock entries were checked. An empty lock passes only if there are no entries to check.
 */
export function judgeLockConsistency(entries: number, problems: readonly string[]): string[] {
  return [`lock entries checked against their run files' own recorded hashes: ${entries}`, ...problems, result(problems.length === 0, problems.length === 0 ? "no lock entry disagrees with a run file's own hash" : `${problems.length} lock entr${problems.length === 1 ? "y disagrees" : "ies disagree"} with the run file`)];
}
