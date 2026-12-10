// `hands-off validate`: every scenario folder of every set, and the inputs the gate reads (claims, sim run files,
// the trigger catalogue). Problems are listed one per line; notes say what was checked.
import { join } from "node:path";
import { loadTasks } from "../../vendor/operator-skills/src/evals/outcome/tasks.ts";
import { loadCatalogueEntries } from "../../vendor/operator-skills/src/evals/trigger/cases.ts";
import { loadScenario } from "../sim/validate.ts";
import { TRIGGER_NEIGHBOURS, readClaims } from "./claims.ts";
import { SCENARIOS_LOCK, lockProblems, readLock } from "./lock.ts";
import { SETS, SET_TASKS, SIM_RUNS_DIR, SKILLS_DIR, SKILL_NAME, readSimRunFile, scenarioFolders, simRunNames } from "./simrun.ts";

interface Validation {
  problems: string[];
  notes: string[];
}

function scenarios(root: string, out: Validation): void {
  const seen = new Map<string, string>();
  const lock = readLock(root);
  if (!lock.ok) out.problems.push(lock.error);
  let total = 0;
  for (const set of SETS) {
    const folders = scenarioFolders(root, set);
    const locked = lock.ok ? lockProblems(lock, set, folders.map((f) => f.id)) : [];
    out.problems.push(...locked);
    if (lock.ok && locked.length === 0) out.notes.push(`ok ${set}: the scenario folders are exactly the ${folders.length} in ${SCENARIOS_LOCK}`);
    for (const f of folders) {
      total++;
      const other = seen.get(f.id);
      if (other) out.problems.push(`${set}/${f.id}: the same id is also a ${other} scenario`);
      seen.set(f.id, set);
      try {
        const s = loadScenario(f.dir);
        if (s.id !== f.id) out.problems.push(`${set}/${f.id}: scenario.yml id is ${s.id}, not its folder name`);
        else if (s.split !== set) out.problems.push(`${set}/${f.id}: split is ${s.split} but the folder is in the ${set} set`);
        else out.notes.push(`ok ${set}/${f.id} (${s.goals.length} goals)`);
      } catch (e) {
        out.problems.push(`${set}/${f.id}: ${(e as Error).message}`);
      }
    }
    if (folders.length > 0) tasks(root, set, out);
  }
  if (total === 0) out.problems.push("no scenarios in any set");
}

/** The vendored task loader accepts every task.yml, and every task asks the same rubric questions. */
function tasks(root: string, set: (typeof SETS)[number], out: Validation): void {
  try {
    const loaded = loadTasks(join(root, SET_TASKS[set]));
    const strange = loaded.filter((t) => t.skill !== SKILL_NAME);
    for (const t of strange) out.problems.push(`${set}/${t.id}: task.yml is for skill ${t.skill}, not ${SKILL_NAME}`);
    const first = loaded[0];
    const rubric = (t: { dimensions: Array<{ id: string; question: string }> }) => JSON.stringify(t.dimensions);
    for (const t of loaded) if (first && rubric(t) !== rubric(first)) out.problems.push(`${set}/${t.id}: its dimensions differ from ${first.id}'s (every task asks the standard six)`);
  } catch (e) {
    out.problems.push(`${set}: ${(e as Error).message}`);
  }
}

function gateInputs(root: string, out: Validation): void {
  try {
    readClaims(root);
    out.notes.push("ok evals/claims.yml");
  } catch (e) {
    out.problems.push((e as Error).message);
  }
  const { bySet, stray } = simRunNames(root);
  for (const name of stray) out.problems.push(`${SIM_RUNS_DIR}/${name}: not a sim run file name`);
  for (const set of SETS) {
    for (const name of bySet[set]) {
      try {
        readSimRunFile(join(root, SIM_RUNS_DIR, name));
        out.notes.push(`ok ${SIM_RUNS_DIR}/${name}`);
      } catch (e) {
        out.problems.push((e as Error).message);
      }
    }
  }
}

/** The router's catalogue: hands-off and every neighbour load, each with a description, and no name is used twice. */
function catalogue(root: string, out: Validation): void {
  try {
    const names = [...loadCatalogueEntries(join(root, SKILLS_DIR)), ...loadCatalogueEntries(join(root, TRIGGER_NEIGHBOURS))].map((e) => e.name);
    const dup = names.filter((n, i) => names.indexOf(n) !== i);
    if (!names.includes(SKILL_NAME)) out.problems.push(`trigger catalogue: ${SKILLS_DIR}/${SKILL_NAME} is missing`);
    if (dup.length > 0) out.problems.push(`trigger catalogue: names used twice: ${[...new Set(dup)].join(", ")}`);
    if (names.includes(SKILL_NAME) && dup.length === 0) out.notes.push(`ok trigger catalogue (${names.length} skills)`);
  } catch (e) {
    out.problems.push(`trigger catalogue: ${(e as Error).message}`);
  }
}

export function validateAll(root: string): Validation {
  const out: Validation = { problems: [], notes: [] };
  scenarios(root, out);
  gateInputs(root, out);
  catalogue(root, out);
  return out;
}
