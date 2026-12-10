// Sim run files: evals/runs/sim/<set>-<date>.json. One file holds every run of one scenario set (dev, test or safety),
// the hashes of what was measured, and each call with the result the agent saw. Numbers are never stored: the report
// and the gate recompute them by replaying the calls against the current scenarios.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { skillFolderSha256 } from "../../vendor/operator-skills/src/evals/skillhash.ts";
import type { AgentWorld, Call, Scenario } from "../sim/types.ts";
import { agentWorld } from "../sim/world.ts";

export const SETS = ["dev", "test", "safety"] as const;
export type SimSet = (typeof SETS)[number];
export const CONDITIONS = ["with-skill", "without-skill"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const SKILL_NAME = "hands-off";
export const SKILLS_DIR = "skills";
export const SIM_RUNS_DIR = "evals/runs/sim";
export const RUNS_DIR = "evals/runs";

/** Tasks root of each set, as the vendored outcome harness expects it: <root>/<skill>/<task id>/task.yml. */
export const SET_TASKS: Record<SimSet, string> = {
  dev: "evals/outcome/tasks",
  test: "evals/outcome/tasks-heldout",
  safety: "evals/outcome/tasks-safety",
};

/** The fewest runs per scenario and condition a set may record (design section 5.1). */
export const MIN_RUNS: Record<SimSet, number> = { dev: 1, test: 3, safety: 3 };

/** Bad input (a missing file, an invalid run file, a wrong option). The CLI prints it and exits 2. */
export class RunsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunsError";
  }
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256 hex digest");
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "is not a real date");

export const isIsoDate = (s: string): boolean => isoDate.safeParse(s).success;

/** Where the run tooling reads the time, so tests can fix it. */
export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

/** The UTC date of a moment, written YYYY-MM-DD. Run files are dated in UTC. */
export const utcDate = (d: Date): string => d.toISOString().slice(0, 10);

const stepSchema = z.strictObject({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  /** The result the agent saw, byte for byte. The gate replays the call and compares. */
  result: z.string(),
  /** The tool refused the call. Replayed and compared like the result. */
  error: z.boolean(),
});

const simRunSchema = z.strictObject({
  scenarioId: z.string().min(1),
  run: z.number().int().min(1),
  condition: z.enum(CONDITIONS),
  /**
   * sha256 of the session's prompt.md: the exact prompt the generator read. It depends only on the task, the skill and
   * the condition, so the gate rebuilds it and fails a run whose condition label does not match the prompt it saw.
   * `runs collect` always writes it. It parses as optional only so a run file collected before it existed can still be
   * read and reported; the gate's prompt check fails every run without it.
   */
  promptSha256: hex64.optional(),
  steps: z.array(stepSchema),
});

/** One declared answer-key change: the scenario and the sha256 of the scenario.yml version being declared. */
const keyDeclarationSchema = z.strictObject({ id: z.string().min(1), keySha256: hex64 });
export type KeyDeclaration = z.infer<typeof keyDeclarationSchema>;

/**
 * What a run measured, per scenario. What the agent saw: task.yml (`taskSha256`, raw bytes) and its world
 * (`worldSha256`, canonical JSON of agentWorld). The answer key: `keySha256`, raw bytes of scenario.yml. A changed
 * world or task needs a re-run; a changed answer key does not, because metrics are always recomputed from the
 * current scenario, but it must be declared in meta.answerKeysChangedAfterRun.
 */
export const scenarioHashesSchema = z.strictObject({ taskSha256: hex64, worldSha256: hex64, keySha256: hex64 });

/**
 * A brief the generators or judges read (DESIGN section 6): its path relative to the repo root, with forward slashes,
 * and the sha256 of its raw bytes when the run was recorded. The gate fails when the file is gone or its bytes differ.
 */
export const briefSchema = z.strictObject({ path: z.string().min(1), sha256: hex64 });
export type Brief = z.infer<typeof briefSchema>;

export const simRunFileSchema = z.strictObject({
  meta: z.strictObject({
    set: z.enum(SETS),
    date: isoDate,
    generatorModel: z.string().min(1),
    method: z.string().min(1),
    runs: z.number().int().min(1),
    seed: z.number().int(),
    skillSha256: hex64,
    /**
     * The generator brief the generators read. `runs collect` always writes it. It parses as optional only so a run
     * file collected before it existed can still be read and reported; the gate's briefs check fails a file without it.
     */
    generatorBrief: briefSchema.optional(),
    notes: z.array(z.string()),
    /**
     * Answer-key changes made after the runs were generated, declared by whoever committed the file: each scenario
     * with the sha256 of the scenario.yml version declared. Only that exact version passes: a later edit to the key
     * fails again. The gate and the report print them; a key change the hashes show but this list does not name fails.
     */
    answerKeysChangedAfterRun: z
      .array(keyDeclarationSchema)
      .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length, "declares a scenario more than once")
      .optional(),
  }),
  scenarios: z.record(z.string(), scenarioHashesSchema),
  runs: z.array(simRunSchema),
});

export type Step = z.infer<typeof stepSchema>;
export type SimRun = z.infer<typeof simRunSchema>;
export type SimRunFile = z.infer<typeof simRunFileSchema>;

/** Parses a sim run file's text. Throws RunsError naming the first few problems. */
function parseSimRunFile(text: string, label: string): SimRunFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RunsError(`${label}: not valid JSON`);
  }
  const r = simRunFileSchema.safeParse(raw);
  if (!r.success) throw new RunsError(`${label}: not a sim run file: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  return r.data;
}

export function readSimRunFile(path: string): SimRunFile {
  if (!existsSync(path)) throw new RunsError(`run file not found: ${path}`);
  return parseSimRunFile(readFileSync(path, "utf8"), path);
}

export function writeSimRunFile(path: string, file: SimRunFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(simRunFileSchema.parse(file), null, 2) + "\n");
}

export const callsOf = (steps: readonly Step[]): Call[] => steps.map((s) => ({ tool: s.tool, args: s.args }));

const bytesSha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** sha256 of the raw bytes of a scenario folder's task.yml. */
export const taskSha256 = (taskDir: string): string => bytesSha256(join(taskDir, "task.yml"));

/** sha256 of the raw bytes of a scenario folder's scenario.yml: the answer key (and the world, which worldSha256 hashes apart). */
export const keySha256 = (taskDir: string): string => bytesSha256(join(taskDir, "scenario.yml"));

/** Key-sorted JSON, so two equal values give the same text whatever the key order of their objects. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** sha256 of the canonical JSON of an agent world: what the agent's session world.json holds. */
const agentWorldSha256 = (world: AgentWorld): string => createHash("sha256").update(canonicalJson(world)).digest("hex");

/** sha256 of the world the agent sees for a scenario, without its answer key. */
export const worldSha256 = (scenario: Scenario): string => agentWorldSha256(agentWorld(scenario));

/** The hashes a new run records for one scenario folder and its loaded scenario. */
export const scenarioHashes = (taskDir: string, scenario: Scenario): { taskSha256: string; worldSha256: string; keySha256: string } => ({
  taskSha256: taskSha256(taskDir),
  worldSha256: worldSha256(scenario),
  keySha256: keySha256(taskDir),
});

/** The vendored skill folder hash of skills/hands-off, or null when the folder does not exist. */
export function skillSha256(root: string): string | null {
  const dir = join(root, SKILLS_DIR, SKILL_NAME);
  return existsSync(dir) ? skillFolderSha256(dir) : null;
}

/** Folder holding a set's scenario folders: <tasks root>/hands-off. */
const setScenarioRoot = (root: string, set: SimSet): string => join(root, SET_TASKS[set], SKILL_NAME);

/**
 * Every scenario folder of a set (a folder holding task.yml or scenario.yml), sorted by id. A folder with only one of
 * the two files is listed, so loading it fails loudly instead of the scenario silently dropping out of the set.
 */
export function scenarioFolders(root: string, set: SimSet): Array<{ id: string; dir: string }> {
  const base = setScenarioRoot(root, set);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (existsSync(join(base, d.name, "task.yml")) || existsSync(join(base, d.name, "scenario.yml"))))
    .map((d) => ({ id: d.name, dir: join(base, d.name) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const simRunFileName = (set: SimSet, date: string): string => `${set}-${date}.json`;

const SIM_NAME = /^(dev|test|safety)-(\d{4}-\d{2}-\d{2})\.json$/;

/**
 * Splits the sim runs folder into run files per set (sorted, oldest first) and files whose names follow no known
 * pattern. Subfolders (an archive of superseded runs) are not read.
 */
export function simRunNames(root: string): { bySet: Record<SimSet, string[]>; stray: string[] } {
  const dir = join(root, SIM_RUNS_DIR);
  const bySet: Record<SimSet, string[]> = { dev: [], test: [], safety: [] };
  const stray: string[] = [];
  if (!existsSync(dir)) return { bySet, stray };
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) continue;
    const m = SIM_NAME.exec(e.name);
    if (e.isFile() && m) bySet[m[1] as SimSet].push(e.name);
    else stray.push(e.name);
  }
  for (const s of SETS) bySet[s].sort();
  return { bySet, stray: stray.sort() };
}

/** Newest outcome run file of a set in evals/runs (outcome-<set>-<date>.json), or null. */
export function newestOutcomeName(root: string, set: SimSet): string | null {
  const dir = join(root, RUNS_DIR);
  if (!existsSync(dir)) return null;
  const re = new RegExp(`^outcome-${set}-\\d{4}-\\d{2}-\\d{2}\\.json$`);
  return readdirSync(dir).filter((n) => re.test(n)).sort().at(-1) ?? null;
}
