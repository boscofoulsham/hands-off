// `hands-off runs prepare` and `hands-off runs collect`: the two ends of a generator run.
// prepare writes the vendored outcome prompts (gen/<id>/<run>/<condition>.md) and one sim session per scenario, run and
// condition, in an opaquely named folder holding its prompt as prompt.md (sessions.json maps the names back).
// collect reads every session's trace, refuses unless the agent's world and task are as they were at prepare time, each
// session's prompt.md is the prompt for its scenario and condition, and each recorded result and error flag replays
// exactly, writes the rendered transcripts where the vendored outcome harness reads its outputs
// (gen/<id>/<run>/<condition>.out.md), copies each session's trace to evals/runs/raw/sim-<set>/ and writes the sim run
// file, with the sha256 of each run's prompt.md and the path and sha256 of the generator brief.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { prepareOutcome, selectSkills, skillsByName } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import { loadTasks } from "../../vendor/operator-skills/src/evals/outcome/tasks.ts";
import { loadScenario } from "../sim/validate.ts";
import { GENERATOR_BRIEF, briefRecord } from "./brief.ts";
import { loadScenarioStates, replayRun, type ScenarioState } from "./context.ts";
import type { SimDeps } from "./deps.ts";
import { expectedPromptHashes, promptSha256 } from "./prompt.ts";
import { rawSimDir, rawTraceFiles, rawTraceName, sessionName } from "./rawtrace.ts";
import {
  type Clock,
  CONDITIONS,
  type Condition,
  RunsError,
  SETS,
  SET_TASKS,
  SIM_RUNS_DIR,
  SKILLS_DIR,
  SKILL_NAME,
  type SimRun,
  type SimRunFile,
  type SimSet,
  isIsoDate,
  scenarioFolders,
  scenarioHashes,
  scenarioHashesSchema,
  simRunFileName,
  simRunFileSchema,
  skillSha256,
  systemClock,
  taskSha256,
  utcDate,
  worldSha256,
  writeSimRunFile,
} from "./simrun.ts";

const METHOD = "claude-code-subagent";
/** The repo this code runs from: each session's ./sim wrapper calls its src/sim/cli.ts, whatever --root names. */
const CODE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SIM_MANIFEST = "sim-manifest.json";

/** What prepare recorded, so collect can refuse a run whose task, world or skill changed in between. */
const simManifestSchema = z.strictObject({
  set: z.enum(SETS),
  runs: z.number().int().min(1),
  seed: z.number().int(),
  skillSha256: z.string(),
  scenarios: z.record(z.string(), scenarioHashesSchema),
});
type SimManifest = z.infer<typeof simManifestSchema>;

const SESSIONS_FILE = "sessions.json";

const sessionEntry = z.strictObject({ session: z.string().regex(/^s-[0-9a-f]{12}$/), scenarioId: z.string().min(1), run: z.number().int().min(1), condition: z.enum(CONDITIONS) });
type SessionEntry = z.infer<typeof sessionEntry>;
/** The map from opaque session folders back to scenario, run and condition. It sits outside every session folder. */
const sessionsSchema = z.strictObject({ version: z.literal(1), set: z.enum(SETS), sessions: z.array(sessionEntry) });

/** sessions.json of a work folder: the set it was prepared for and its sessions. */
function readSessionsFile(work: string): { set: SimSet; sessions: SessionEntry[] } {
  const path = join(work, SESSIONS_FILE);
  if (!existsSync(path)) throw new RunsError(`no ${SESSIONS_FILE} in ${work}: run "hands-off runs prepare" first`);
  try {
    const doc = sessionsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return { set: doc.set, sessions: doc.sessions };
  } catch {
    throw new RunsError(`${path} is not a valid sessions file`);
  }
}

export const readSessions = (work: string): SessionEntry[] => readSessionsFile(work).sessions;

export const sessionDir = (work: string, session: string): string => join(work, "sessions", session);

export const outputPath = (work: string, id: string, run: number, condition: Condition): string => join(work, "gen", id, String(run), `${condition}.out.md`);

type InitSession = (o: { taskDir: string; sessionDir: string; repoRoot: string }) => void;

interface PrepareOptions {
  root: string;
  set: SimSet;
  runs: number;
  seed: number;
  work: string;
}

/** The set's tasks as the vendored harness loads them; their ids must be exactly the scenario folders. */
function setTasks(root: string, set: SimSet, ids: readonly string[]) {
  const tasks = selectSkills(loadTasks(join(root, SET_TASKS[set])), [SKILL_NAME]);
  const taskIds = tasks.map((t) => t.id).sort();
  if (taskIds.join("\n") !== [...ids].sort().join("\n")) throw new RunsError(`the ${set} tasks [${taskIds.join(", ")}] are not the ${set} scenario folders [${ids.join(", ")}]`);
  return tasks;
}

export function prepareRuns(o: PrepareOptions, initSession: InitSession): { scenarios: number; sessions: number } {
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new RunsError("--runs must be a whole number of 1 or more");
  const folders = scenarioFolders(o.root, o.set);
  if (folders.length === 0) throw new RunsError(`the ${o.set} set has no scenarios under ${SET_TASKS[o.set]}/${SKILL_NAME}`);
  if (existsSync(join(o.work, "sessions")) && readdirSync(join(o.work, "sessions")).length > 0) throw new RunsError(`${join(o.work, "sessions")} is not empty: use a new work folder so no recorded trace is overwritten`);
  const loaded = folders.map((f) => ({ ...f, scenario: loadScenario(f.dir) })); // fails early, naming the scenario
  const tasks = setTasks(o.root, o.set, folders.map((f) => f.id));
  mkdirSync(o.work, { recursive: true });
  const manifest = prepareOutcome({ tasks, skills: skillsByName(join(o.root, SKILLS_DIR)), runs: o.runs, seed: o.seed, outDir: o.work });
  const skill = manifest.skillSha256[SKILL_NAME];
  if (skill === undefined) throw new RunsError(`no ${SKILL_NAME} skill under ${SKILLS_DIR}`);
  const sim: SimManifest = { set: o.set, runs: o.runs, seed: o.seed, skillSha256: skill, scenarios: Object.fromEntries(loaded.map((f) => [f.id, scenarioHashes(f.dir, f.scenario)])) };
  writeFileSync(join(o.work, SIM_MANIFEST), JSON.stringify(sim, null, 2) + "\n");
  const sessions: SessionEntry[] = folders.flatMap((f) =>
    Array.from({ length: o.runs }, (_, i) => CONDITIONS.map((condition) => ({ session: sessionName(o.set, f.id, i + 1, condition, o.seed), scenarioId: f.id, run: i + 1, condition }))).flat(),
  );
  if (new Set(sessions.map((x) => x.session)).size !== sessions.length) throw new RunsError("two sessions got the same folder name: choose another --seed");
  writeFileSync(join(o.work, SESSIONS_FILE), JSON.stringify({ version: 1, set: o.set, sessions }, null, 2) + "\n");
  for (const x of sessions) {
    const dir = sessionDir(o.work, x.session);
    initSession({ taskDir: (folders.find((f) => f.id === x.scenarioId) as { dir: string }).dir, sessionDir: dir, repoRoot: CODE_ROOT });
    // The generator reads only its own folder: its prompt is copied in, under a name that does not give the condition away.
    copyFileSync(join(o.work, "gen", x.scenarioId, String(x.run), `${x.condition}.md`), join(dir, "prompt.md"));
  }
  return { scenarios: folders.length, sessions: sessions.length };
}

interface CollectOptions {
  root: string;
  work: string;
  set: SimSet;
  /** The run file's date; default today's UTC date. Never later than today. */
  date?: string | undefined;
  generatorModel: string;
  /** The generator brief the generators read: absolute, or relative to root; default evals/GENERATOR.md. */
  generatorBrief?: string | undefined;
  notes: string[];
  /** Run file path; default evals/runs/sim/<set>-<date>.json under root. */
  out?: string | undefined;
  /** Where today's date comes from; default the system clock. */
  clock?: Clock;
}

function readSimManifest(work: string): SimManifest {
  const path = join(work, SIM_MANIFEST);
  if (!existsSync(path)) throw new RunsError(`no ${SIM_MANIFEST} in ${work}: run "hands-off runs prepare" first`);
  try {
    return simManifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new RunsError(`${path} is not a valid sim manifest`);
  }
}

/**
 * What changed since prepare that the agent would see: a task.yml, a scenario's world or the skill. A run made
 * against other inputs is refused. A change to the answer key alone is allowed: the run file keeps the key hash from
 * prepare, so the gate and the report disclose it.
 */
function changedSincePrepare(root: string, m: SimManifest, states: ReadonlyMap<string, ScenarioState>): string[] {
  const out: string[] = [];
  if (skillSha256(root) !== m.skillSha256) out.push(`the skill changed since prepare: prepare again and re-run`);
  const ids = [...states.keys()].sort();
  const recorded = Object.keys(m.scenarios).sort();
  if (ids.join("\n") !== recorded.join("\n")) out.push(`the ${m.set} scenarios are [${ids.join(", ")}] now but were [${recorded.join(", ")}] at prepare`);
  for (const st of states.values()) {
    const rec = m.scenarios[st.id];
    if (!rec) continue;
    if (taskSha256(st.dir) !== rec.taskSha256) out.push(`${st.id}/task.yml changed since prepare`);
    if (st.scenario === null) out.push(`${st.id}/scenario.yml does not load: ${st.error}`);
    else if (worldSha256(st.scenario) !== rec.worldSha256) out.push(`${st.id}: the agent's world changed since prepare`);
  }
  return out;
}

/** sessions.json must hold every scenario, run and condition of the prepared set exactly once. */
function sessionCoverage(sessions: readonly SessionEntry[], m: SimManifest): string[] {
  const label = (id: string, run: number, c: string) => `${id} run ${run} ${c}`;
  const have = sessions.map((x) => label(x.scenarioId, x.run, x.condition));
  const want = Object.keys(m.scenarios).flatMap((id) => Array.from({ length: m.runs }, (_, i) => CONDITIONS.map((c) => label(id, i + 1, c))).flat());
  const out = want.filter((w) => !have.includes(w)).map((w) => `${SESSIONS_FILE} has no session for ${w}`);
  out.push(...have.filter((h, i) => !want.includes(h) || have.indexOf(h) !== i).map((h) => `${SESSIONS_FILE} has an unexpected or repeated session for ${h}`));
  return out;
}

interface Collected {
  run: SimRun;
  rendered: string;
  /** The session's trace.jsonl, byte for byte: committed as the run's raw trace. */
  trace: string;
}

/**
 * Reads, decodes and replays one session's trace, and hashes the prompt.md the generator read, which must be the
 * prompt for the session's scenario and condition (`wantPrompt`, its sha256). Returns the run and its rendering, or the
 * problems.
 */
function collectOne(st: ScenarioState, prompt: string, wantPrompt: string, work: string, x: SessionEntry, deps: SimDeps): Collected | string[] {
  const { run, condition } = x;
  const where = `${st.id} run ${run} ${condition} (${x.session})`;
  const promptPath = join(sessionDir(work, x.session), "prompt.md");
  if (!existsSync(promptPath)) return [`${where}: no prompt.md at ${promptPath}`];
  const promptHash = promptSha256(readFileSync(promptPath));
  if (promptHash !== wantPrompt) return [`${where}: prompt.md (sha256 ${promptHash}) is not the ${condition} prompt of ${st.id} (sha256 ${wantPrompt}): the session's condition does not match the prompt the agent saw`];
  const tracePath = join(sessionDir(work, x.session), "trace.jsonl");
  if (!existsSync(tracePath)) return [`${where}: no trace at ${tracePath}`];
  const trace = readFileSync(tracePath, "utf8");
  let decoded;
  try {
    decoded = deps.decodeTrace(trace);
  } catch (e) {
    return [`${where}: cannot decode ${tracePath}: ${(e as Error).message}`];
  }
  if (decoded.length === 0) return [`${where}: the trace is empty: the generator made no calls`];
  const simRun: SimRun = { scenarioId: st.id, run, condition, promptSha256: promptHash, steps: decoded.map((d) => ({ tool: d.call.tool, args: d.call.args, result: d.result, error: d.error })) };
  const r = replayRun(new Map([[st.id, st]]), simRun, deps);
  if (!r.ok) return [r.error];
  if (r.mismatches.length > 0) return r.mismatches.map((m) => `${m} (${x.session})`);
  return { run: simRun, rendered: deps.render(deps.requestOf(prompt), r.events), trace };
}

export function collectRuns(o: CollectOptions, deps: SimDeps): { path: string; runs: number; problems: string[] } {
  const today = utcDate((o.clock ?? systemClock)());
  const date = o.date ?? today;
  if (!isIsoDate(date)) throw new RunsError(`--date must be a real date written YYYY-MM-DD (got "${date}")`);
  if (date > today) throw new RunsError(`--date ${date} is later than today (${today} UTC): a run file is dated the day it was collected`);
  if (o.generatorModel.trim() === "") throw new RunsError("--generator-model must not be empty");
  const generatorBrief = briefRecord(o.root, o.generatorBrief ?? GENERATOR_BRIEF, "generator-brief");
  const m = readSimManifest(o.work);
  if (m.set !== o.set) throw new RunsError(`${o.work} was prepared for the ${m.set} set, not ${o.set}`);
  const path = o.out ?? join(o.root, SIM_RUNS_DIR, simRunFileName(o.set, date));
  if (existsSync(path)) throw new RunsError(`${path} already exists: a committed run file is never overwritten (use another --date or --out)`);
  const rawDir = join(o.root, rawSimDir(o.set));
  const oldRaw = rawTraceFiles(o.root, o.set);
  if (oldRaw.length > 0) throw new RunsError(`${rawDir} already holds ${oldRaw.length} raw trace(s): move the superseded traces into a subfolder (the gate reads only the top level) so none is overwritten`);
  const states = loadScenarioStates(o.root, o.set);
  const changed = changedSincePrepare(o.root, m, states);
  if (changed.length > 0) return { path, runs: 0, problems: changed };
  const sessions = readSessions(o.work);
  const coverage = sessionCoverage(sessions, m);
  if (coverage.length > 0) return { path, runs: 0, problems: coverage };
  const prompts = new Map(setTasks(o.root, o.set, [...states.keys()]).map((t) => [t.id, t.prompt]));
  const promptHashes = expectedPromptHashes(o.root, o.set);
  const problems: string[] = [];
  const collected: Collected[] = [];
  for (const x of sessions) {
    const want = promptHashes.get(x.scenarioId)?.[x.condition] as string;
    const r = collectOne(states.get(x.scenarioId) as ScenarioState, prompts.get(x.scenarioId) as string, want, o.work, x, deps);
    if (Array.isArray(r)) problems.push(...r);
    else collected.push(r);
  }
  if (problems.length > 0) return { path, runs: 0, problems };
  const file: SimRunFile = simRunFileSchema.parse({
    meta: { set: o.set, date, generatorModel: o.generatorModel, method: METHOD, runs: m.runs, seed: m.seed, skillSha256: m.skillSha256, generatorBrief, notes: o.notes },
    // The hashes from prepare: an answer-key-only change since then stays visible to the gate, which needs it declared.
    scenarios: m.scenarios,
    runs: collected.map((c) => c.run),
  });
  for (const c of collected) {
    const out = outputPath(o.work, c.run.scenarioId, c.run.run, c.run.condition);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, c.rendered);
  }
  // Each session's trace exactly as the session wrote it: the gate's raw check ties the run file's steps to it.
  mkdirSync(rawDir, { recursive: true });
  for (const c of collected) writeFileSync(join(rawDir, rawTraceName(c.run)), c.trace);
  writeSimRunFile(path, file);
  return { path, runs: collected.length, problems: [] };
}
