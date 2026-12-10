// evals/scenarios.lock.yml: the scenario ids of each set. The gate fails when the scenario folders and the lock
// disagree. It does not catch a scenario dropped consistently (folder, lock line and runs together): only the tests
// that count each set's scenarios do.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type SimSet, SETS, SET_TASKS, SKILL_NAME } from "./simrun.ts";

export const SCENARIOS_LOCK = "evals/scenarios.lock.yml";

const ids = z.array(z.string().min(1));
const lockSchema = z.strictObject({ version: z.literal(1), dev: ids, test: ids, safety: ids });
type ScenarioLock = Record<SimSet, string[]>;

export type LockState = { ok: true; lock: ScenarioLock } | { ok: false; error: string };

/** Reads the lock. A missing, unparseable or invalid lock, or an id listed twice, is an error, never an empty set. */
export function readLock(root: string): LockState {
  const path = join(root, SCENARIOS_LOCK);
  if (!existsSync(path)) return { ok: false, error: `${SCENARIOS_LOCK} is missing` };
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (e) {
    return { ok: false, error: `${SCENARIOS_LOCK}: not valid YAML (${(e as Error).message.split("\n")[0]})` };
  }
  const r = lockSchema.safeParse(raw);
  if (!r.success) return { ok: false, error: `${SCENARIOS_LOCK} is invalid: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}` };
  const all = SETS.flatMap((s) => r.data[s]);
  const twice = [...new Set(all.filter((id, i) => all.indexOf(id) !== i))];
  if (twice.length > 0) return { ok: false, error: `${SCENARIOS_LOCK} lists ${twice.join(", ")} more than once` };
  return { ok: true, lock: { dev: r.data.dev, test: r.data.test, safety: r.data.safety } };
}

/** One problem per scenario folder of `set` that the lock does not list, and per locked id with no folder. */
export function lockProblems(lock: { lock: ScenarioLock }, set: SimSet, folders: readonly string[]): string[] {
  const locked = lock.lock[set];
  const where = `${SET_TASKS[set]}/${SKILL_NAME}`;
  return [
    ...locked.filter((id) => !folders.includes(id)).map((id) => `${set}: ${id} is in ${SCENARIOS_LOCK} but has no scenario folder under ${where}: restore it, or remove it from the lock (a visible change)`),
    ...folders.filter((id) => !locked.includes(id)).map((id) => `${set}: the scenario folder ${where}/${id} is not in ${SCENARIOS_LOCK}: add it to the lock (a visible change), or remove the folder`),
  ];
}
