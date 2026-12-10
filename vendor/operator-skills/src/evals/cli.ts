// `skillcheck evals ...`: trigger and outcome evals. Exit codes: 0 ok (or skipped, which is never a pass),
// 1 a threshold was not met, 2 bad usage or invalid input.
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { escapeUnsafe } from "../scan/text.ts";
import { SKIPPED_MESSAGE, apiKeyFromEnv, createAnthropicClient } from "./anthropic.ts";
import { outcomeFreshness, triggerFreshness } from "./freshness.ts";
import { LOCK_NAME, type LockFile, casesForPicks, describeEntryChange, casesSha256, mergeLock, readLock, taskBodyHashes, taskHashes, writeLock } from "./inputs.ts";
import { leakLine } from "./outcome/leaks.ts";
import { blindPackets, prepareOutcome, readOutcomeManifest, readOutcomeRunFile, readOutputs, runOutcomeApi, scoreOutcome, selectSkills, skillsByName, writeBlind } from "./outcome/ops.ts";
import { computeOutcomeReport, formatOutcomeReport, restrictToSkills, restrictToTasks, runAllChecks } from "./outcome/score.ts";
import { loadTasks } from "./outcome/tasks.ts";
import type { OutcomeTask } from "../types.ts";
import { buildCatalogue, catalogueSha256, filterSplit, loadCases, loadCatalogueEntries, parseSplit } from "./trigger/cases.ts";
import { belowMinF1, computeTriggerReport, formatTriggerReport, skillsFromCases } from "./trigger/metrics.ts";
import { buildRunFile, prepareTrigger, readManifest, readTriggerRunFile, runTriggerApi, validatePicks, writeJson } from "./trigger/ops.ts";
import { EvalError } from "./util.ts";

const USAGE = `Usage: skillcheck evals <trigger|outcome> <subcommand> [options]

trigger prepare --skills DIR --cases FILE --out DIR [--seed 7] [--batch 20] [--split all|dev|test]
trigger run     --skills DIR --cases FILE --model ID --out FILE [--concurrency 4] [--max-calls 400] [--split S] [--seed 7]
trigger score   --skills DIR --cases FILE --picks FILE --model ID --method NAME --out FILE [--seed 7] [--work DIR] [--notes TEXT] [--split S]
trigger report  --run FILE --cases FILE [--format md|json] [--min-f1 0.8] [--split S] [--skills DIR] [--lock FILE]

outcome prepare --tasks DIR --skills DIR --out DIR [--runs 3] [--seed 7] [--skill NAME]...
outcome recheck --run FILE [--tasks DIR]            re-run deterministic checks on stored outputs (no model calls); refuses unless only the checks changed
outcome blind   --work DIR [--tasks DIR] [--seed 7]
outcome run     --tasks DIR --skills DIR --model ID --judge-model ID --out FILE [--runs 3] [--seed 7] [--concurrency 4] [--max-calls 400] [--skill NAME]...
outcome score   --work DIR --verdicts FILE --gen-model ID --judge-model ID --method NAME --out FILE [--tasks DIR] [--notes TEXT]
outcome report  --run FILE [--format md|json] [--skills DIR] [--tasks DIR] [--lock FILE] [--skill NAME]... [--only-task ID]... [--exclude-task ID]...

lock [--runs-dir evals/runs] [--cases evals/trigger/cases.yml] [--tasks evals/outcome/tasks] [--out evals/runs/inputs.lock.json] [--force]
                records the current cases and task hashes for run files that do not record their own. Append-only: it refuses to
                change or drop an existing entry unless --force, which prints every added, changed and removed entry

With --skills DIR, report exits 1 if the run file no longer matches the current skills, cases or tasks (missing hashes count as a mismatch).
The cases or tasks are checked against the run file's own recorded hash, or for older files against evals/runs/inputs.lock.json (next to the run file, or --lock).
API mode needs ANTHROPIC_API_KEY. Without it, run commands print "${SKIPPED_MESSAGE}" and exit 0. Skipped is not a pass.`;

const today = () => new Date().toISOString().slice(0, 10);

function intOpt(v: string | undefined, def: number, name: string, min = 0): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new EvalError(`--${name} must be a whole number of ${min} or more (got "${v}")`);
  return n;
}

function need(v: string | undefined, name: string): string {
  if (v === undefined || v === "") throw new EvalError(`missing --${name}`);
  return v;
}

function format(v: string | undefined): "md" | "json" {
  if (v === undefined || v === "md" || v === "json") return v ?? "md";
  throw new EvalError(`--format must be md or json (got "${v}")`);
}

const OPTS = {
  skills: { type: "string" }, cases: { type: "string" }, out: { type: "string" }, seed: { type: "string" }, batch: { type: "string" },
  split: { type: "string" }, model: { type: "string" }, concurrency: { type: "string" }, picks: { type: "string" }, method: { type: "string" },
  notes: { type: "string" }, run: { type: "string" }, format: { type: "string" }, "min-f1": { type: "string" }, work: { type: "string" },
  tasks: { type: "string" }, runs: { type: "string" }, verdicts: { type: "string" }, "gen-model": { type: "string" }, "judge-model": { type: "string" },
  date: { type: "string" }, lock: { type: "string" }, "runs-dir": { type: "string" }, skill: { type: "string", multiple: true }, "only-task": { type: "string", multiple: true }, "exclude-task": { type: "string", multiple: true }, force: { type: "boolean" }, "max-calls": { type: "string" }, help: { type: "boolean", short: "h" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTS; allowPositionals: true }>>["values"];

// Reports print strings that came from run files (model outputs, rationales, ids, leak lists), so every
// string written to the terminal is escaped first: ESC and other C0/C1 controls, bidi and zero-width characters.
const safe = (s: string): string => escapeUnsafe(s, { keepNewlines: true });

/** True for characters that could change what a terminal shows: controls, soft hyphen, invisible, bidi and line-separator characters, surrogates. */
function unsafeUnit(c: number): boolean {
  return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0xad || c === 0x34f || c === 0x61c || c === 0x115f || c === 0x1160 || c === 0x17b4 || c === 0x17b5 ||
    (c >= 0x180b && c <= 0x180f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2060 && c <= 0x206f) || c === 0x3164 ||
    (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff || c === 0xffa0 || (c >= 0xfff0 && c <= 0xfffb) || (c >= 0xd800 && c <= 0xdfff);
}

/** JSON text with every unsafe character written as a \uXXXX escape, which stays valid JSON. Newlines between tokens are kept. */
export function safeJson(value: unknown): string {
  let out = "";
  for (const ch of JSON.stringify(value, null, 2)) {
    const units = Array.from({ length: ch.length }, (_, i) => ch.charCodeAt(i));
    out += ch === "\n" || !units.some(unsafeUnit) ? ch : units.map((u) => `\\u${u.toString(16).padStart(4, "0")}`).join("");
  }
  return out;
}

function say(s: string): void {
  const t = safe(s);
  process.stdout.write(t.endsWith("\n") ? t : `${t}\n`);
}

function warn(s: string): void {
  process.stderr.write(`${safe(s)}\n`);
}

async function trigger(sub: string, v: Values): Promise<number> {
  const seed = intOpt(v.seed, 7, "seed");
  const split = parseSplit(v.split);
  if (sub === "report") {
    const run = readTriggerRunFile(need(v.run, "run"));
    const cases = filterSplit(loadCases(need(v.cases, "cases")), split);
    const skills = skillsFromCases(cases);
    // A run covers every case; --split reports on the subset, so keep only that subset's picks.
    const ids = new Set(cases.map((c) => c.id));
    const picks = split === "all" ? run.picks : run.picks.filter((p) => ids.has(p.id));
    const report = computeTriggerReport(cases, validatePicks(picks.map((p) => JSON.stringify(p)).join("\n"), "run file", cases, skills, run.meta.seed), skills);
    if (format(v.format) === "json") process.stdout.write(`${safeJson(report)}\n`);
    else say(`Trigger eval (${run.meta.date}, ${run.meta.model}, ${run.meta.method}, seed ${run.meta.seed})\n\n${formatTriggerReport(report)}`);
    let code = 0;
    if (v.skills !== undefined) {
      const stale = triggerFreshness(run, v.skills, { items: loadCases(need(v.cases, "cases")), runName: basename(v.run as string), lock: readLock(v.lock ?? join(dirname(v.run as string), LOCK_NAME)) });
      for (const m of stale) warn(`FAIL: ${m}`);
      if (stale.length > 0) code = 1;
    }
    if (v["min-f1"] !== undefined) {
      const min = Number(v["min-f1"]);
      if (!Number.isFinite(min) || min < 0 || min > 1) throw new EvalError("--min-f1 must be a number between 0 and 1");
      const bad = belowMinF1(report, min);
      if (bad.length > 0) {
        warn(`FAIL: F1 below ${min} for ${bad.map((b) => `${b.skill} (${b.f1.toFixed(3)})`).join(", ")}`);
        code = 1;
      }
    }
    return code;
  }
  const skillsDir = need(v.skills, "skills");
  const entries = loadCatalogueEntries(skillsDir);
  const names = entries.map((e) => e.name);
  const cases = filterSplit(loadCases(need(v.cases, "cases"), names), split);
  if (cases.length === 0) throw new EvalError(`no cases in split "${split}"`);
  if (sub === "prepare") {
    const out = need(v.out, "out");
    const m = prepareTrigger({ entries, cases, outDir: out, seed, batchSize: intOpt(v.batch, 20, "batch", 1) });
    say(`Wrote ${cases.length} cases in ${m.batches.length} batch(es) to ${out}. Catalogue sha256 ${m.catalogueSha256}.`);
    return 0;
  }
  const notes = [v.notes, split === "all" ? undefined : `split=${split}`].filter(Boolean).join("; ");
  const meta = (model: string, method: string) => ({ date: v.date ?? today(), model, method, seed, ...(notes ? { notes } : {}) });
  if (sub === "run") {
    const key = apiKeyFromEnv();
    if (!key) {
      say(SKIPPED_MESSAGE);
      return 0;
    }
    const model = need(v.model, "model");
    const out = need(v.out, "out");
    const client = createAnthropicClient({ apiKey: key, maxCalls: intOpt(v["max-calls"], 400, "max-calls", 1) });
    const { picks, catalogueSha256 } = await runTriggerApi({ client, model, entries, cases, seed, concurrency: intOpt(v.concurrency, 4, "concurrency", 1) });
    const usage = client.usage();
    const file = { meta: { ...meta(model, "anthropic-api"), usage }, catalogueSha256, casesSha256: casesSha256(cases), picks };
    writeJson(out, file);
    say(`Usage: ${usage.calls} calls, ${usage.inputTokens} input tokens, ${usage.outputTokens} output tokens.`);
    const report = computeTriggerReport(cases, picks, names);
    say(`Wrote ${out}\n\n${formatTriggerReport(report)}`);
    return 0;
  }
  if (sub === "score") {
    const picksPath = need(v.picks, "picks");
    const picks = validatePicks(readFileSync(picksPath, "utf8"), picksPath, cases, names, seed);
    const current = catalogueSha256(buildCatalogue(entries, seed));
    const seen = v.work ? readManifest(v.work).catalogueSha256 : current;
    const { run, warnings } = buildRunFile({ meta: meta(need(v.model, "model"), need(v.method, "method")), seenSha256: seen, currentSha256: current, picks, casesSha256: casesSha256(cases) });
    for (const w of warnings) warn(`${w}`);
    writeJson(need(v.out, "out"), run);
    say(`Wrote ${v.out}\n\n${formatTriggerReport(computeTriggerReport(cases, picks, names))}`);
    return 0;
  }
  throw new EvalError(`unknown trigger subcommand "${sub}"`);
}

async function outcome(sub: string, v: Values): Promise<number> {
  const seed = intOpt(v.seed, 7, "seed");
  if (sub === "recheck") {
    // Re-run the deterministic checks on the outputs stored in a run file, against the current task.yml
    // checks. No model is called: outputs and verdicts are unchanged, only the check results are replaced.
    const path = need(v.run, "run");
    const file = readOutcomeRunFile(path);
    const ids = new Set(file.tasks.map((t) => t.id));
    const tasks = loadTasks(v.tasks ?? "evals/outcome/tasks").filter((t) => ids.has(t.id));
    const missing = [...ids].filter((id) => !tasks.some((t) => t.id === id));
    if (missing.length > 0) throw new EvalError(`tasks no longer exist: ${missing.join(", ")}`);
    const note = `checks recomputed ${v.date ?? today()} from stored outputs against the current task.yml checks`;
    const lockPath = v.lock ?? join(dirname(path), LOCK_NAME);
    const lock = readLock(lockPath);
    // Recheck may only re-score. Anything but the checks that differs from what the run was made with (prompt, rubric
    // question, input file) means the stored outputs and verdicts answer a different task: refuse, and require a re-run.
    const bodyHashes = taskBodyHashes(tasks);
    const refusals: string[] = [];
    for (const t of file.tasks) {
      const task = tasks.find((x) => x.id === t.id) as OutcomeTask;
      const recorded = file.taskBodySha256?.[t.id] ?? lock?.files[basename(path)]?.taskBodySha256?.[t.id];
      if (recorded === undefined) refusals.push(`${t.id}: cannot prove that only the checks changed: neither the run file nor the lock file records a taskBodySha256 for it`);
      else if (recorded !== bodyHashes[t.id]) refusals.push(`${t.id}: the task body (task.yml without its checks, or an input file) differs from what the run was made with (${recorded.slice(0, 12)} then, ${(bodyHashes[t.id] as string).slice(0, 12)} now)`);
      const dims = task.dimensions.map((d) => d.id);
      if (JSON.stringify(dims) !== JSON.stringify(t.dimensions)) refusals.push(`${t.id}: the rubric dimensions in the run file (${t.dimensions.join(", ")}) differ from task.yml (${dims.join(", ")})`);
    }
    if (refusals.length > 0) {
      warn(`FAIL: refusing to recheck ${path}: more than the checks changed, so the stored outputs and verdicts no longer describe these tasks. Re-run the eval instead.\n${refusals.map((r) => `  - ${r}`).join("\n")}`);
      return 1;
    }
    // Only the checks differ: the recorded hashes move with them, in the file and in the lock.
    const hashes = taskHashes(tasks);
    const updated = { ...file, checks: runAllChecks(tasks, file.outputs), taskSha256: hashes, taskBodySha256: bodyHashes, meta: { ...file.meta, notes: file.meta.notes ? (file.meta.notes.endsWith(note) ? file.meta.notes : `${file.meta.notes}; ${note}`) : note } };
    writeJson(path, updated);
    if (lock?.files[basename(path)]) {
      lock.files[basename(path)] = { ...lock.files[basename(path)], taskSha256: hashes };
      writeLock(lockPath, lock);
    }
    say(`Rechecked ${updated.checks.length} check results in ${path}. Outputs and verdicts are unchanged.`);
    return 0;
  }
  if (sub === "report") {
    const whole = readOutcomeRunFile(need(v.run, "run"));
    if (v.skill && v.skill.length > 0 && !v.skill.every((n) => whole.tasks.some((t) => t.skill === n))) throw new EvalError(`--skill ${v.skill.join(", ")}: not measured in this run file`);
    const bySkill = v.skill && v.skill.length > 0 ? restrictToSkills(whole, v.skill) : whole;
    const file = restrictToTasks(bySkill, { only: v["only-task"], exclude: v["exclude-task"] });
    const report = computeOutcomeReport(file);
    const filtered = file.tasks.length !== bySkill.tasks.length;
    if (format(v.format) === "json") process.stdout.write(`${safeJson(report)}\n`);
    else {
      say(formatOutcomeReport(report, file.meta));
      if (filtered) say(`Task filter: ${[v["only-task"]?.length ? `only ${v["only-task"].join(", ")}` : "", v["exclude-task"]?.length ? `excluding ${v["exclude-task"].join(", ")}` : ""].filter(Boolean).join("; ")}. This is a subset of the run file, for reading only.`);
    }
    if (v.skills === undefined) return 0;
    // Freshness is always judged on the whole selection of skills, never on a task subset: a filter cannot hide a stale task.
    const stale = outcomeFreshness(bySkill, v.skills, { items: loadTasks(v.tasks ?? "evals/outcome/tasks"), runName: basename(v.run as string), lock: readLock(v.lock ?? join(dirname(v.run as string), LOCK_NAME)) });
    for (const m of stale) warn(`FAIL: ${m}`);
    return stale.length > 0 ? 1 : 0;
  }
  const tasks = selectSkills(loadTasks(v.tasks ?? "evals/outcome/tasks"), v.skill);
  const runs = intOpt(v.runs, 3, "runs", 1);
  const notes = v.notes;
  const metaBase = (model: string, judgeModel: string, method: string) => ({ date: v.date ?? today(), model, method, seed, judgeModel, ...(notes ? { notes } : {}) });
  if (sub === "prepare") {
    const out = need(v.out, "out");
    mkdirSync(out, { recursive: true });
    const m = prepareOutcome({ tasks, skills: skillsByName(need(v.skills, "skills")), runs, seed, outDir: out });
    say(`Wrote prompts for ${m.tasks.length} tasks x ${m.runs} runs x 2 conditions to ${join(out, "gen")}.`);
    return 0;
  }
  if (sub === "blind") {
    const work = need(v.work, "work");
    const manifest = readOutcomeManifest(work);
    const r = blindPackets(tasks, readOutputs(work, manifest), manifest, seed);
    writeBlind(work, r);
    for (const w of r.warnings) warn(`WARNING: ${w}`);
    say(`Wrote ${r.packets.length} judge packets to ${join(work, "judge")} and the key to ${join(work, "key.json")}. Do not show the key to the judge.`);
    return 0;
  }
  if (sub === "score") {
    const verdictsPath = need(v.verdicts, "verdicts");
    const file = scoreOutcome({
      work: need(v.work, "work"),
      tasks,
      verdictsText: readFileSync(verdictsPath, "utf8"),
      verdictsLabel: verdictsPath,
      meta: metaBase(need(v["gen-model"], "gen-model"), need(v["judge-model"], "judge-model"), need(v.method, "method")),
    });
    writeJson(need(v.out, "out"), file);
    for (const l of file.leaks ?? []) warn(`WARNING: output ${leakLine(l)} (may reveal the condition to the judge)`);
    say(`Wrote ${v.out}\n\n${formatOutcomeReport(computeOutcomeReport(file), file.meta)}`);
    return 0;
  }
  if (sub === "run") {
    const key = apiKeyFromEnv();
    if (!key) {
      say(SKIPPED_MESSAGE);
      return 0;
    }
    const model = need(v.model, "model");
    const judgeModel = need(v["judge-model"], "judge-model");
    const meta = metaBase(model, judgeModel, "anthropic-api");
    const file = await runOutcomeApi({
      client: createAnthropicClient({ apiKey: key, maxCalls: intOpt(v["max-calls"], 400, "max-calls", 1) }), genModel: model, judgeModel, tasks, skills: skillsByName(need(v.skills, "skills")),
      runs, seed, concurrency: intOpt(v.concurrency, 4, "concurrency", 1), meta,
    });
    mkdirSync(dirname(need(v.out, "out")), { recursive: true });
    writeJson(v.out as string, file);
    for (const l of file.leaks ?? []) warn(`WARNING: output ${leakLine(l)} (may reveal the condition to the judge)`);
    if (file.meta.usage) say(`Usage: ${file.meta.usage.calls} calls, ${file.meta.usage.inputTokens} input tokens, ${file.meta.usage.outputTokens} output tokens.`);
    say(`Wrote ${v.out}\n\n${formatOutcomeReport(computeOutcomeReport(file), file.meta)}`);
    return 0;
  }
  throw new EvalError(`unknown outcome subcommand "${sub}"`);
}

/**
 * Reads every top-level run file in the runs folder and records the current inputs for those that do not record their own.
 * The lock is an append-only, reviewed record: an existing entry is not changed or dropped without --force, and with
 * --force every added, changed and removed entry is printed.
 */
function lockCommand(v: Values): number {
  const runsDir = v["runs-dir"] ?? "evals/runs";
  const out = v.out ?? join(runsDir, LOCK_NAME);
  const cases = loadCases(v.cases ?? "evals/trigger/cases.yml");
  const tasks = loadTasks(v.tasks ?? "evals/outcome/tasks");
  const files: LockFile["files"] = {};
  for (const name of readdirSync(runsDir).sort()) {
    const path = join(runsDir, name);
    if (name.startsWith("trigger-") && name.endsWith(".json")) {
      const run = readTriggerRunFile(path);
      if (run.casesSha256 === undefined) files[name] = { casesSha256: casesSha256(casesForPicks(cases, run.picks.map((p) => p.id))) };
    } else if (name.startsWith("outcome-") && name.endsWith(".json")) {
      const file = readOutcomeRunFile(path);
      const missing = file.tasks.filter((t) => !tasks.some((x) => x.id === t.id)).map((t) => t.id);
      if (missing.length > 0) throw new EvalError(`${name}: tasks no longer exist: ${missing.join(", ")}`);
      const ids = new Set(file.tasks.map((t) => t.id));
      const missingOwn = file.taskSha256 === undefined || file.tasks.some((t) => file.taskSha256?.[t.id] === undefined);
      if (missingOwn) {
        const subset = tasks.filter((t) => ids.has(t.id));
        files[name] = { taskSha256: taskHashes(subset), taskBodySha256: taskBodyHashes(subset) };
      }
    }
  }
  const existing = readLock(out)?.files ?? {};
  const force = v.force === true;
  const { merged, changes, refused } = mergeLock(existing, files, force);
  if (refused.length > 0) {
    warn(`FAIL: refusing to change ${out}:\n${refused.map((r) => `  - ${r}`).join("\n")}`);
    return 1;
  }
  writeLock(out, { version: 1, files: merged });
  const lines = [...changes.added, ...changes.changed, ...changes.removed].sort().flatMap((n) => {
    const kind = changes.added.includes(n) ? "added" : changes.removed.includes(n) ? "removed" : "changed";
    return [`  ${kind} ${n}`, ...describeEntryChange(existing[n], files[n]).map((l) => `    ${l}`)];
  });
  say(`Wrote ${out}: ${Object.keys(merged).length} entr${Object.keys(merged).length === 1 ? "y" : "ies"}, ${changes.added.length} added, ${changes.changed.length} changed, ${changes.removed.length} removed.${lines.length > 0 ? `\n${lines.join("\n")}` : ""}\nThe lock is a reviewed record: review this diff before committing it.`);
  return 0;
}

/** Entry point for `skillcheck evals`. `argv` is everything after `evals`. Returns the exit code. */
export async function evalsCommand(argv: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTS, allowPositionals: true });
    const [group, sub] = positionals;
    if (group === "lock" && !values.help) {
      if (sub !== undefined) throw new EvalError(`unexpected argument "${sub}"`);
      return lockCommand(values);
    }
    if (values.help || !group || !sub) {
      say(USAGE);
      return values.help ? 0 : 2;
    }
    if (positionals.length > 2) throw new EvalError(`unexpected argument "${positionals[2]}"`);
    if (group === "trigger") return await trigger(sub, values);
    if (group === "outcome") return await outcome(sub, values);
    throw new EvalError(`unknown eval type "${group}" (expected trigger or outcome)`);
  } catch (e) {
    if (e instanceof EvalError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      warn(`error: ${(e as Error).message}`);
      return 2;
    }
    warn(`error: ${(e as Error).message}`);
    return 1;
  }
}
