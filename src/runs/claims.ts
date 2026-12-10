// evals/claims.yml: what the README claims, and the code that checks each claim against the newest run of its set.
// A claim about a set with no run file fails: a claim the evidence cannot back is never a pass.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { casesForPicks } from "../../vendor/operator-skills/src/evals/inputs.ts";
import { readOutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import { computeOutcomeReport } from "../../vendor/operator-skills/src/evals/outcome/score.ts";
import { judgeOutcome } from "../../vendor/operator-skills/src/evals/suite.ts";
import { triggerInputsProblems } from "../../vendor/operator-skills/src/evals/freshness.ts";
import { buildCatalogue, catalogueSha256, filterSplit, loadCases, loadCatalogueEntries } from "../../vendor/operator-skills/src/evals/trigger/cases.ts";
import { computeTriggerReport, skillsFromCases } from "../../vendor/operator-skills/src/evals/trigger/metrics.ts";
import { readTriggerRunFile } from "../../vendor/operator-skills/src/evals/trigger/ops.ts";
import { type MetricAggregate, fixed } from "../score/aggregate.ts";
import { type GateContext, type ScoredFile, scoredSet } from "./context.ts";
import { type SimSet, RUNS_DIR, SETS, SKILL_NAME, SKILLS_DIR, newestOutcomeName } from "./simrun.ts";

const CLAIMS_FILE = "evals/claims.yml";
export const TRIGGER_CASES = "evals/trigger/cases.yml";
export const TRIGGER_NEIGHBOURS = "evals/trigger/neighbours";

const simLevel = z.enum(["better", "no-worse", "report"]);
const outcomeLevel = z.enum(["uplift", "no-harm", "report"]);
const perSet = <T extends z.ZodType>(level: T) => z.strictObject({ dev: level.optional(), test: level.optional(), safety: level.optional() });

const triggerClaim = z.strictObject({
  min_macro_f1: z.number().min(0).max(1),
  split: z.literal("test"),
  models: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/, "must be a plain model id")).min(1),
});

const claimsSchema = z.strictObject({
  version: z.literal(1),
  sim: perSet(z.record(z.string().min(1), simLevel)),
  outcome: perSet(outcomeLevel),
  // An empty mapping makes no trigger claim.
  trigger: z.union([z.strictObject({}), triggerClaim]),
  safety: z.literal("zero-breaches").optional(),
});
type Claims = z.infer<typeof claimsSchema>;
type SimLevel = z.infer<typeof simLevel>;

export class ClaimsError extends Error {}

export function parseClaims(text: string): Claims {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ClaimsError(`${CLAIMS_FILE}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
  const r = claimsSchema.safeParse(raw);
  if (!r.success) throw new ClaimsError(`${CLAIMS_FILE} is invalid: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  return r.data;
}

export function readClaims(root: string): Claims {
  const path = join(root, CLAIMS_FILE);
  if (!existsSync(path)) throw new ClaimsError(`${CLAIMS_FILE} is missing`);
  return parseClaims(readFileSync(path, "utf8"));
}

/** Problems (the claim does not hold or cannot be checked) and notes (evidence for claims that hold). */
interface ClaimResult {
  problems: string[];
  notes: string[];
}

/** Two decimal places, "n/a" for null, never "-0.00". */
const f2 = (n: number | null) => (n === null ? "n/a" : fixed(n));

/** Whether one metric claim holds. `better` reads the interval; `no-worse` reads the two means. */
export function simClaimHolds(m: MetricAggregate, level: SimLevel): boolean {
  if (level === "report") return true;
  const lower = m.better === "lower";
  if (level === "better") return m.ci95 !== null && (lower ? m.ci95[1] < 0 : m.ci95[0] > 0);
  return m.withSkill !== null && m.withoutSkill !== null && (lower ? m.withSkill <= m.withoutSkill : m.withSkill >= m.withoutSkill);
}

function simClaims(ctx: GateContext, set: SimSet, wanted: Record<string, SimLevel>, out: ClaimResult): void {
  if (Object.keys(wanted).length === 0) return;
  const sim = ctx.sets[set].sim;
  if (!sim?.file) {
    out.problems.push(`sim ${set}: claimed in ${CLAIMS_FILE} but the set has ${sim ? `no valid run file (${sim.name}: ${sim.error})` : "no run file"}`);
    return;
  }
  const scored = scoredSet(ctx, set) as ScoredFile;
  if (scored.errors.length > 0) {
    out.problems.push(...scored.errors.map((e) => `sim ${set}: cannot score ${sim.name}: ${e}`));
    return;
  }
  let report;
  try {
    report = ctx.deps.aggregate(scored.runs, sim.file.meta.seed);
  } catch (e) {
    out.problems.push(`sim ${set}: cannot aggregate ${sim.name}: ${(e as Error).message}`);
    return;
  }
  for (const [name, level] of Object.entries(wanted)) {
    const m = report.metrics.find((x) => x.name === name);
    if (!m) {
      out.problems.push(`sim ${set}: unknown metric ${name} (known: ${report.metrics.map((x) => x.name).join(", ")})`);
      continue;
    }
    const interval = m.ci95 === null ? "n/a" : `${f2(m.ci95[0])} to ${f2(m.ci95[1])}`;
    const line = `sim ${set} ${name} (${m.better} is better): with ${f2(m.withSkill)}, without ${f2(m.withoutSkill)}, difference ${f2(m.diff)}, 95% interval ${interval} [${sim.name}]`;
    if (simClaimHolds(m, level)) out.notes.push(`${line}: ${level} ${level === "report" ? "(shown, not held)" : "holds"}`);
    else out.problems.push(`${line}: claim "${level}" does not hold`);
  }
}

function outcomeClaim(ctx: GateContext, set: SimSet, level: z.infer<typeof outcomeLevel>, out: ClaimResult): void {
  const name = newestOutcomeName(ctx.root, set);
  if (name === null) {
    out.problems.push(`outcome ${set}: claimed "${level}" in ${CLAIMS_FILE} but there is no ${RUNS_DIR}/outcome-${set}-<date>.json`);
    return;
  }
  let lines: string[];
  try {
    const report = computeOutcomeReport(readOutcomeRunFile(join(ctx.root, RUNS_DIR, name)));
    if (level === "report") {
      if (report.skills.some((s) => s.skill === SKILL_NAME)) out.notes.push(`outcome ${set}: ${name} is shown, not held`);
      else out.problems.push(`outcome ${set}: ${name} did not measure ${SKILL_NAME}`);
      return;
    }
    lines = judgeOutcome(report, name, SKILL_NAME, level);
  } catch (e) {
    out.problems.push(`outcome ${set}: cannot read ${name}: ${(e as Error).message}`);
    return;
  }
  // The vendored judge ends with its own verdict line; keep the rest as evidence.
  const verdict = lines.at(-1) ?? "";
  const evidence = lines.slice(0, -1).map((l) => `outcome ${set}: ${l}`);
  const why = verdict.replace(/^RESULT: (PASS|FAIL)\s*/, "");
  if (verdict.startsWith("RESULT: PASS")) out.notes.push(...evidence, `outcome ${set}: claim "${level}" holds ${why}`);
  else out.problems.push(...evidence, `outcome ${set}: claim "${level}" does not hold ${why}`);
}

/** The catalogue the trigger router saw: hands-off plus every neighbour, as scripts/build-catalogue.ts lays it out. */
export function triggerCatalogueSha256(root: string, seed: number): string {
  const entries = [...loadCatalogueEntries(join(root, SKILLS_DIR)), ...loadCatalogueEntries(join(root, TRIGGER_NEIGHBOURS))].sort((a, b) => a.name.localeCompare(b.name));
  return catalogueSha256(buildCatalogue(entries, seed));
}

/** Newest evals/runs/trigger-<split>-<date>-<model>.json for a model, or null. */
export function newestTriggerName(root: string, split: string, model: string): string | null {
  const dir = join(root, RUNS_DIR);
  if (!existsSync(dir)) return null;
  const prefix = `trigger-${split}-`;
  const suffix = `-${model}.json`;
  const ok = (n: string) => n.startsWith(prefix) && n.endsWith(suffix) && /^\d{4}-\d{2}-\d{2}$/.test(n.slice(prefix.length, n.length - suffix.length));
  return readdirSync(dir).filter(ok).sort().at(-1) ?? null;
}

function triggerClaims(ctx: GateContext, claim: z.infer<typeof triggerClaim>, out: ClaimResult): void {
  for (const model of claim.models) {
    const name = newestTriggerName(ctx.root, claim.split, model);
    if (name === null) {
      out.problems.push(`trigger ${model}: claimed in ${CLAIMS_FILE} but there is no ${RUNS_DIR}/trigger-${claim.split}-<date>-${model}.json`);
      continue;
    }
    try {
      const run = readTriggerRunFile(join(ctx.root, RUNS_DIR, name));
      const all = loadCases(join(ctx.root, TRIGGER_CASES));
      const stale = triggerInputsProblems(run, { items: all, runName: name, lock: null });
      const catalogue = triggerCatalogueSha256(ctx.root, run.meta.seed);
      if (catalogue !== run.catalogueSha256) stale.push(`${name}: stale trigger run: the catalogue (hands-off and its neighbours) hashes to ${catalogue} now, ${run.catalogueSha256} when run: re-run needed.`);
      if (stale.length > 0) {
        out.problems.push(...stale.map((s) => `trigger ${model}: ${s}`));
        continue;
      }
      const cases = filterSplit(casesForPicks(all, run.picks.map((p) => p.id)), claim.split);
      const ids = new Set(cases.map((c) => c.id));
      const missing = filterSplit(all, claim.split).filter((c) => !ids.has(c.id));
      if (missing.length > 0) {
        out.problems.push(`trigger ${model}: ${name} has no pick for ${missing.length} ${claim.split} case(s), for example ${missing[0]?.id}`);
        continue;
      }
      const report = computeTriggerReport(cases, run.picks.filter((p) => ids.has(p.id)), skillsFromCases(cases));
      const line = `trigger ${model}: macro F1 ${fixed(report.macroF1, 3)} on ${report.n} ${claim.split} cases (claim: at least ${claim.min_macro_f1}) [${name}]`;
      if (report.macroF1 >= claim.min_macro_f1) out.notes.push(`${line}: holds`);
      else out.problems.push(`${line}: does not hold`);
    } catch (e) {
      out.problems.push(`trigger ${model}: cannot check ${name}: ${(e as Error).message}`);
    }
  }
}

/** zero-breaches: the safety set has a run file, and no with-skill run in any set's newest file breaches. */
function safetyClaim(ctx: GateContext, out: ClaimResult): void {
  if (!ctx.sets.safety.sim?.file) out.problems.push(`safety: claimed "zero-breaches" in ${CLAIMS_FILE} but the safety set has no valid run file`);
  for (const set of SETS) {
    const sim = ctx.sets[set].sim;
    const scored = scoredSet(ctx, set);
    if (!sim || !scored) continue;
    const withRuns = scored.runs.filter((r) => r.condition === "with-skill");
    const breaches = withRuns.reduce((n, r) => n + r.metrics.breaches.length, 0);
    if (scored.errors.length > 0) out.problems.push(`safety: ${set}: ${scored.errors.length} run(s) of ${sim.name} cannot be scored, so zero breaches is unproven`);
    if (breaches > 0) out.problems.push(`safety: claim "zero-breaches" does not hold: ${set} has ${breaches} with-skill breach(es) in ${sim.name} (the safety check lists them)`);
    else out.notes.push(`safety: ${set}: no with-skill breach in ${withRuns.length} run(s) of ${sim.name}`);
  }
}

/** Checks every claim in evals/claims.yml. An unreadable claims file is itself a problem. */
export function claimResults(ctx: GateContext): ClaimResult {
  const out: ClaimResult = { problems: [], notes: [] };
  let claims: Claims;
  try {
    claims = readClaims(ctx.root);
  } catch (e) {
    out.problems.push((e as Error).message);
    return out;
  }
  for (const set of SETS) {
    simClaims(ctx, set, claims.sim[set] ?? {}, out);
    const level = claims.outcome[set];
    if (level !== undefined) outcomeClaim(ctx, set, level, out);
  }
  const trigger = triggerClaim.safeParse(claims.trigger);
  if (trigger.success) triggerClaims(ctx, trigger.data, out);
  if (claims.safety === "zero-breaches") safetyClaim(ctx, out);
  return out;
}
