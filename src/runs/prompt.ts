// The prompt a generator read: each session's prompt.md. `runs prepare` writes it with the vendored buildGenPrompt
// (the skill context followed by the task for with-skill; the task alone for without-skill), so it depends only on the
// task folder (task.yml and its input files), the skill folder and the condition, all in the repo. A run records the
// sha256 of its prompt.md as promptSha256, and the gate rebuilds the prompt for the run's scenario and condition and
// compares, so a condition label swapped between two runs fails.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildGenPrompt } from "../../vendor/operator-skills/src/evals/outcome/prompts.ts";
import { selectSkills, skillsByName } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import { loadTasks } from "../../vendor/operator-skills/src/evals/outcome/tasks.ts";
import { CONDITIONS, type Condition, RunsError, SET_TASKS, SKILLS_DIR, SKILL_NAME, type SimSet } from "./simrun.ts";

export const promptSha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/**
 * The prompt of each scenario of a set under each condition, exactly as `runs prepare` writes it to prompt.md:
 * buildGenPrompt(task, skill) for with-skill and buildGenPrompt(task, null) for without-skill. Throws when the tasks or
 * the skill do not load.
 */
function expectedPrompts(root: string, set: SimSet): Map<string, Record<Condition, string>> {
  const tasks = selectSkills(loadTasks(join(root, SET_TASKS[set])), [SKILL_NAME]);
  const skill = skillsByName(join(root, SKILLS_DIR)).get(SKILL_NAME);
  if (skill === undefined) throw new RunsError(`no ${SKILL_NAME} skill under ${SKILLS_DIR}`);
  return new Map(tasks.map((t) => [t.id, Object.fromEntries(CONDITIONS.map((c) => [c, buildGenPrompt(t, c === "with-skill" ? skill : null)])) as Record<Condition, string>]));
}

/** sha256 of each scenario's prompt under each condition: what each run's promptSha256 must be. */
export function expectedPromptHashes(root: string, set: SimSet): Map<string, Record<Condition, string>> {
  const out = new Map<string, Record<Condition, string>>();
  for (const [id, p] of expectedPrompts(root, set)) out.set(id, { "with-skill": promptSha256(p["with-skill"]), "without-skill": promptSha256(p["without-skill"]) });
  return out;
}
