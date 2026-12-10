// Loading outcome tasks (evals/outcome/tasks/<skill>/<task>/task.yml) and running their deterministic checks.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { OutcomeCheck, OutcomeTask } from "../../types.ts";
import { EvalError } from "../util.ts";

const kind = z.enum(["quality", "format"]).optional();
const checkSchema = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["contains", "icontains", "regex", "not-regex"]), value: z.string().min(1), kind }),
  z.object({ type: z.literal("max-words"), value: z.number().int().positive(), before: z.string().min(1).optional(), kind }),
]);

const taskSchema = z.object({
  id: z.string().min(1),
  skill: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  inputs: z.array(z.string().min(1)).default([]),
  dimensions: z.array(z.object({ id: z.string().min(1), question: z.string().min(1) })).min(1),
  checks: z.array(checkSchema).default([]),
});

/**
 * Compiles a check pattern. Three spellings are accepted: "/pattern/flags", a leading inline flag
 * group such as "(?i)pattern" (which JavaScript does not support natively, so it is translated to
 * flags), or a bare pattern. Throws SyntaxError on an invalid pattern.
 */
export function compileCheckRegex(value: string): RegExp {
  const slashed = /^\/(.+)\/([dimsuvy]*)$/s.exec(value);
  if (slashed) return new RegExp(slashed[1] as string, slashed[2]);
  const inline = /^\(\?([ims]+)\)([\s\S]*)$/.exec(value);
  if (inline) return new RegExp(inline[2] as string, inline[1]);
  return new RegExp(value);
}

/** Index where a max-words check stops counting: the first match of `before` (multiline), else the end. */
function wordsEnd(output: string, before: string): number {
  const re = compileCheckRegex(before);
  const m = new RegExp(re.source, re.flags.includes("m") ? re.flags : `${re.flags}m`).exec(output);
  return m ? m.index : output.length;
}

export function countWords(text: string): number {
  const t = text.trim();
  return t === "" ? 0 : t.split(/\s+/).length;
}

/** Runs one deterministic check on an output. `contains` is case-sensitive, `icontains` is not. */
export function runCheck(check: OutcomeCheck, output: string): boolean {
  switch (check.type) {
    case "contains":
      return output.includes(check.value);
    case "icontains":
      return output.toLowerCase().includes(check.value.toLowerCase());
    case "regex":
      return compileCheckRegex(check.value).test(output);
    case "not-regex":
      return !compileCheckRegex(check.value).test(output);
    case "max-words":
      return countWords(check.before === undefined ? output : output.slice(0, wordsEnd(output, check.before))) <= check.value;
  }
}

/** Loads every task under `root`. Fails on duplicate task ids, a missing input file or an invalid regex, naming the file. */
export function loadTasks(root: string): OutcomeTask[] {
  const abs = resolve(root);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new EvalError(`tasks folder not found: ${root}`);
  const tasks: OutcomeTask[] = [];
  for (const skillDir of readdirSync(abs).sort()) {
    const sp = join(abs, skillDir);
    if (!statSync(sp).isDirectory()) continue;
    for (const taskDir of readdirSync(sp).sort()) {
      const dir = join(sp, taskDir);
      const file = join(dir, "task.yml");
      if (!existsSync(file)) continue;
      let doc: unknown;
      try {
        doc = parseYaml(readFileSync(file, "utf8"));
      } catch (e) {
        throw new EvalError(`${file}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
      }
      const r = taskSchema.safeParse(doc);
      if (!r.success) throw new EvalError(`${file}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      const t = r.data;
      if (t.skill !== skillDir) throw new EvalError(`${file}: skill "${t.skill}" does not match its folder "${skillDir}"`);
      for (const input of t.inputs) {
        if (!existsSync(join(dir, input))) throw new EvalError(`${file}: input file "${input}" does not exist`);
      }
      for (const c of t.checks) {
        if (c.type === "max-words" && c.before !== undefined) {
          try {
            compileCheckRegex(c.before);
          } catch (e) {
            throw new EvalError(`${file}: invalid regex in before ${JSON.stringify(c.before)} (${(e as Error).message})`);
          }
        }
        if (c.type === "regex" || c.type === "not-regex") {
          try {
            compileCheckRegex(c.value);
          } catch (e) {
            throw new EvalError(`${file}: invalid regex ${JSON.stringify(c.value)} (${(e as Error).message})`);
          }
        }
      }
      if (new Set(t.dimensions.map((d) => d.id)).size !== t.dimensions.length) throw new EvalError(`${file}: duplicate dimension ids`);
      if (tasks.some((x) => x.id === t.id)) throw new EvalError(`${file}: duplicate task id "${t.id}"`);
      tasks.push({ ...t, dir });
    }
  }
  if (tasks.length === 0) throw new EvalError(`no tasks found under ${root}`);
  return tasks;
}

export function readInputFile(task: OutcomeTask, name: string): string {
  return readFileSync(join(task.dir, name), "utf8");
}
