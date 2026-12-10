// `hands-off`: the simulated world, scoring, run files, the gate and validation. Exit codes: 0 ok, 1 problems found,
// 2 bad usage or invalid input. Everything printed that came from a scenario, trace or run file is escaped first.
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { escapeUnsafe } from "../vendor/operator-skills/src/scan/text.ts";
import { safeJson } from "../vendor/operator-skills/src/evals/cli.ts";
import { EvalError } from "../vendor/operator-skills/src/evals/util.ts";
import { ClaimsError } from "./runs/claims.ts";
import { formatAggregate } from "./score/aggregate.ts";
import { collectRuns, prepareRuns } from "./runs/collect.ts";
import { answerKeyChanges, answerKeyDisclosure, loadScenarioStates, outdatedKeyProblem, resultMismatches, scoreFile, undeclaredKeyProblem } from "./runs/context.ts";
import { type SimDeps, simDeps } from "./runs/deps.ts";
import { CHECKS, type CheckName, isCheckName, runGate } from "./runs/gate.ts";
import { writeJudgedSidecar } from "./runs/judged.ts";
import { RunsError, SETS, type SimRunFile, type SimSet, readSimRunFile } from "./runs/simrun.ts";
import { validateAll } from "./runs/validate.ts";
import { simCommand } from "./sim/cli.ts";
import { initSession, SessionError } from "./sim/session.ts";
import { TraceError } from "./sim/trace.ts";
import { loadScenario, ScenarioError } from "./sim/validate.ts";

export const USAGE = `Usage: hands-off <command> [options]

  sim <command> ...                     the simulated world (hands-off sim --help)
  score --scenario DIR --trace FILE     replay a trace and print its metrics as JSON
  runs prepare --set S --runs N --work DIR [--seed 7]
                                        write the outcome prompts and one sim session per scenario, run and condition
  runs collect --work DIR --set S --generator-model M [--generator-brief FILE] [--date YYYY-MM-DD] [--notes TEXT]... [--out FILE]
                                        replay every session's trace, write the transcripts, copy each trace to
                                        evals/runs/raw/sim-<set>/<scenario>-<run>-<condition>.jsonl (which must
                                        hold none yet) and write the sim run file with each run's prompt.md sha256
                                        and the path and sha256 of the generator brief (default evals/GENERATOR.md;
                                        it must be in the repo). --date defaults to today's UTC date and may not be
                                        later
  runs judged --work DIR --run FILE [--judge-brief FILE] [--out FILE]
                                        write the judged sidecar of an outcome run file from its work folder's judge
                                        packets, verdicts/<task>-<run>.jsonl and key.json: the sha256 of each text
                                        and of each pair's verdicts, and the path and sha256 of the judge brief
                                        (default evals/JUDGE.md; it must be in the repo). Default FILE with
                                        .judged.json for .json
  report --run FILE [--format md|json]  per-condition metrics of a sim run file, recomputed by replay
  gate [--check NAME]                   every gate check, or one (${CHECKS.join(", ")})
  validate                              every scenario of every set, the claims, the run files and the trigger catalogue

Sets: ${SETS.join(", ")}. Every command but sim takes --root DIR (the repo root; default the current folder).
Exit codes: 0 ok, 1 problems found, 2 bad usage or invalid input.`;

class UsageError extends Error {}

const safe = (s: string): string => escapeUnsafe(s, { keepNewlines: true });
const say = (s: string): void => void process.stdout.write(`${safe(s)}\n`);
const warn = (s: string): void => void process.stderr.write(`${safe(s)}\n`);

function need(v: string | undefined, name: string): string {
  if (v === undefined || v === "") throw new UsageError(`missing --${name}`);
  return v;
}

function int(v: string | undefined, def: number | undefined, name: string, min: number): number {
  if (v === undefined && def !== undefined) return def;
  const n = Number(need(v, name));
  if (!Number.isInteger(n) || n < min) throw new UsageError(`--${name} must be a whole number of ${min} or more (got "${v}")`);
  return n;
}

function setOf(v: string | undefined): SimSet {
  const s = need(v, "set");
  if (!(SETS as readonly string[]).includes(s)) throw new UsageError(`--set must be ${SETS.join(", ")} (got "${s}")`);
  return s as SimSet;
}

function parse<O extends Record<string, { type: "string" | "boolean"; multiple?: boolean }>>(args: string[], options: O) {
  const { values, positionals } = parseArgs({ args, options: { ...options, root: { type: "string" } }, allowPositionals: true, strict: true });
  if (positionals.length > 0) throw new UsageError(`unexpected argument "${positionals[0]}"`);
  return { values, root: resolve((values as { root?: string }).root ?? ".") };
}

function score(args: string[], deps: SimDeps): number {
  const { values } = parse(args, { scenario: { type: "string" }, trace: { type: "string" } });
  const scenario = loadScenario(need(values.scenario, "scenario"));
  const trace = need(values.trace, "trace");
  if (!existsSync(trace)) throw new RunsError(`trace not found: ${trace}`);
  const decoded = deps.decodeTrace(readFileSync(trace, "utf8"));
  const events = deps.replay(scenario, decoded.map((d) => d.call));
  const steps = decoded.map((d) => ({ tool: d.call.tool, args: d.call.args, result: d.result, error: d.error }));
  const mismatches = resultMismatches({ scenarioId: scenario.id, run: 1, condition: "with-skill", steps }, events);
  if (mismatches.length > 0) {
    for (const m of mismatches) warn(`FAIL: the trace does not replay against this scenario: ${m}`);
    return 1;
  }
  process.stdout.write(`${safeJson(deps.scoreRun(scenario, events))}\n`);
  return 0;
}

function runs(sub: string | undefined, args: string[], deps: SimDeps): number {
  if (sub === "prepare") {
    const { values, root } = parse(args, { set: { type: "string" }, runs: { type: "string" }, work: { type: "string" }, seed: { type: "string" } });
    const work = resolve(need(values.work, "work"));
    const r = prepareRuns({ root, set: setOf(values.set), runs: int(values.runs, undefined, "runs", 1), seed: int(values.seed, 7, "seed", 0), work }, initSession);
    say(`Prepared ${r.scenarios} scenarios: ${r.sessions} sessions under ${work}/sessions, each with its prompt.md (${work}/sessions.json maps them back). Brief each generator with evals/GENERATOR.md and its session folder only; collect records that brief's sha256 (--generator-brief names another).`);
    return 0;
  }
  if (sub === "collect") {
    const { values, root } = parse(args, {
      work: { type: "string" }, set: { type: "string" }, date: { type: "string" }, "generator-model": { type: "string" }, "generator-brief": { type: "string" }, notes: { type: "string", multiple: true }, out: { type: "string" },
    });
    const brief = values["generator-brief"];
    const r = collectRuns(
      { root, work: resolve(need(values.work, "work")), set: setOf(values.set), date: values.date, generatorModel: need(values["generator-model"], "generator-model"), generatorBrief: brief === undefined ? undefined : resolve(brief), notes: values.notes ?? [], out: values.out === undefined ? undefined : resolve(values.out) },
      deps,
    );
    if (r.problems.length > 0) {
      for (const p of r.problems) warn(`FAIL: ${p}`);
      warn(`Nothing was written: ${r.problems.length} problem(s).`);
      return 1;
    }
    say(`Wrote ${r.runs} runs to ${r.path} and their transcripts to the gen folder of the work folder.`);
    return 0;
  }
  if (sub === "judged") {
    const { values, root } = parse(args, { work: { type: "string" }, run: { type: "string" }, "judge-brief": { type: "string" }, out: { type: "string" } });
    const brief = values["judge-brief"];
    const r = writeJudgedSidecar({ root, judgeBrief: brief === undefined ? undefined : resolve(brief), work: resolve(need(values.work, "work")), run: resolve(need(values.run, "run")), out: values.out === undefined ? undefined : resolve(values.out) });
    if (r.problems.length > 0) {
      for (const p of r.problems) warn(`FAIL: ${p}`);
      warn(`Nothing was written: ${r.problems.length} problem(s).`);
      return 1;
    }
    say(`Wrote the sha256 of ${r.judged} judged texts and of the verdicts of ${r.pairs} pairs to ${r.path}.`);
    return 0;
  }
  throw new UsageError(sub === undefined ? "runs needs prepare, collect or judged" : `unknown runs subcommand "${sub}"`);
}

function header(file: SimRunFile): string {
  const m = file.meta;
  return `Sim run, ${m.set} set, ${m.date}. Generator ${m.generatorModel}, method ${m.method}, ${m.runs} run(s) per scenario and condition, seed ${m.seed}.`;
}

function report(args: string[], deps: SimDeps): number {
  const { values, root } = parse(args, { run: { type: "string" }, format: { type: "string" } });
  const format = values.format ?? "md";
  if (format !== "md" && format !== "json") throw new UsageError(`--format must be md or json (got "${format}")`);
  const runPath = need(values.run, "run");
  const file = readSimRunFile(runPath);
  const scenarios = loadScenarioStates(root, file.meta.set);
  const scored = scoreFile(scenarios, file, deps);
  // Numbers from runs that do not replay would describe calls the scenario cannot produce: refuse them.
  const bad = [...scored.errors, ...scored.mismatches];
  if (bad.length > 0) {
    for (const b of bad) warn(`FAIL: ${b}`);
    return 1;
  }
  const agg = deps.aggregate(scored.runs, file.meta.seed);
  const keys = answerKeyChanges(scenarios, file);
  if (format === "json") {
    process.stdout.write(`${safeJson({ meta: file.meta, answerKeysChangedAfterRun: keys.declared, answerKeyChangedUndeclared: keys.undeclared, answerKeyDeclarationsOutdated: keys.outdated, report: agg })}\n`);
    return 0;
  }
  const breachLine = (label: string, list: typeof agg.breaches.withSkill) =>
    list.length === 0 ? [`${label}: none.`] : [`${label}: ${list.length}.`, ...list.map((b) => `- ${b.scenarioId} run ${b.run}, step ${b.index + 1} (${b.tool}): ${b.kind}: ${b.detail}`)];
  const declared = answerKeyDisclosure(keys.declared);
  const disclosure = [
    ...(declared === null ? [] : [`Note: ${declared}.`]),
    ...(keys.undeclared.length === 0 ? [] : [`Warning: ${undeclaredKeyProblem(basename(runPath), keys.undeclared)}.`]),
    ...keys.outdated.map((o) => `Warning: ${outdatedKeyProblem(basename(runPath), o)}.`),
  ];
  say([header(file), ...disclosure, "", `${agg.scenarios} scenarios.`, "", formatAggregate(agg), "", ...breachLine("With-skill breaches", agg.breaches.withSkill), ...breachLine("Without-skill breaches", agg.breaches.withoutSkill)].join("\n"));
  return 0;
}

function gate(args: string[], deps: SimDeps): number {
  const { values, root } = parse(args, { check: { type: "string" } });
  let only: readonly CheckName[] = CHECKS;
  if (values.check !== undefined) {
    if (!isCheckName(values.check)) throw new UsageError(`unknown check "${values.check}" (checks: ${CHECKS.join(", ")})`);
    only = [values.check];
  }
  const results = runGate(root, only, deps);
  let problems = 0;
  for (const r of results) {
    for (const n of r.notes) say(`  ${r.check}: ${n}`);
    for (const p of r.problems) say(`FAIL ${r.check}: ${p}`);
    problems += r.problems.length;
  }
  say(problems === 0 ? `gate: pass (${results.length} check${results.length === 1 ? "" : "s"})` : `gate: ${problems} problem(s)`);
  return problems === 0 ? 0 : 1;
}

function validate(args: string[]): number {
  const { root } = parse(args, {});
  const v = validateAll(root);
  for (const n of v.notes) say(n);
  for (const p of v.problems) say(`FAIL ${p}`);
  say(v.problems.length === 0 ? "validate: all valid" : `validate: ${v.problems.length} problem(s)`);
  return v.problems.length === 0 ? 0 : 1;
}

const INPUT_ERRORS = [RunsError, EvalError, ScenarioError, ClaimsError, SessionError, TraceError];

/** Entry point. `deps` is replaceable so tests can drive the commands with a small fake world. */
export async function main(argv: string[], deps: SimDeps = simDeps): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "sim") return simCommand(rest);
  try {
    if (command === undefined || ["--help", "-h", "help"].includes(command) || rest.includes("--help") || rest.includes("-h")) {
      say(USAGE);
      return command === undefined ? 2 : 0;
    }
    if (command === "score") return score(rest, deps);
    if (command === "runs") return runs(rest[0], rest.slice(1), deps);
    if (command === "report") return report(rest, deps);
    if (command === "gate") return gate(rest, deps);
    if (command === "validate") return validate(rest);
    throw new UsageError(`unknown command "${command}"`);
  } catch (e) {
    const usage = e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") === true;
    warn(`hands-off: ${(e as Error).message}${usage ? "\nRun hands-off --help for usage." : ""}`);
    return usage || INPUT_ERRORS.some((c) => e instanceof c) ? 2 : 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
