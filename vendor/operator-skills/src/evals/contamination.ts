// Contamination check: the worked examples in a skill must not reuse the figures or sentences of an eval task, or the
// with-skill condition has seen part of the answer key. This finds distinctive tokens in a task (prompt, input files and
// rubric questions) and looks for them in the skill's files. The test in tests/evals/contamination.test.ts fails on any
// overlap that is not listed, with a note, in evals/contamination.yml.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { OutcomeTask } from "../types.ts";
import { EvalError } from "./util.ts";

/** Fewest words in a copied phrase that counts as distinctive. */
export const MIN_PHRASE_WORDS = 5;

export type Overlap = { kind: "number" | "phrase"; token: string; where: "task" | "rubric" | "watch"; files: string[] };

/** Numbers without thousands commas, so 19,100 and 19100 are the same token. Percent signs stay, since 93.7% is a different token from 93.7. */
const stripCommas = (s: string) => s.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");

/**
 * Numbers that are distinctive: at least three digits (19,100, 133.93, 1.3393), or a decimal with at least two digits
 * (6.3, 4.4, 2.5, 93.7). A trailing percent sign is part of the token. Plain 1 and 2 digit integers and years are too common to tell anything.
 */
export function distinctiveNumbers(text: string): string[] {
  const found = new Set<string>();
  for (const m of stripCommas(text).matchAll(/(?<![\w.])\d+(?:\.\d+)?%?(?![\w]|\.\d)/g)) {
    const raw = m[0];
    const digits = raw.replace(/\D/g, "").length;
    const decimal = raw.includes(".");
    if (digits < 3 && !(decimal && digits >= 2)) continue;
    if (/^(19|20)\d\d$/.test(raw)) continue; // a year
    found.add(raw);
  }
  return [...found].sort();
}

/** Lowercase words with punctuation, markdown and spacing removed, for phrase matching. Numbers keep their digits. */
export function words(text: string): string[] {
  return stripCommas(text).toLowerCase().replace(/[^\p{L}\p{N}.%']+/gu, " ").replace(/(?<![\p{N}])\.|\.(?![\p{N}])/gu, " ").replace(/'/g, "").split(/\s+/).filter(Boolean);
}

/**
 * Phrases of at least `n` words that occur in both texts, merged into maximal runs (a 12-word copy is one phrase, not eight).
 * Returned as the lowercase normalised words joined by spaces.
 */
export function sharedPhrases(task: string, skill: string, n = MIN_PHRASE_WORDS): string[] {
  const a = words(task);
  const b = words(skill);
  if (a.length < n || b.length < n) return [];
  const grams = new Set<string>();
  for (let i = 0; i + n <= b.length; i++) grams.add(b.slice(i, i + n).join(" "));
  const hit = a.map(() => false);
  for (let i = 0; i + n <= a.length; i++) if (grams.has(a.slice(i, i + n).join(" "))) for (let j = i; j < i + n; j++) hit[j] = true;
  const out: string[] = [];
  for (let i = 0; i < a.length; ) {
    if (!hit[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < a.length && hit[j]) j++;
    out.push(a.slice(i, j).join(" "));
    i = j;
  }
  return [...new Set(out)].sort();
}

/** Every file under a skill folder as [relative path, text]. Skips unreadable and binary-looking files. */
export function skillTexts(dir: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        const text = readFileSync(p, "utf8");
        if (!text.includes("\0")) out.push([relative(dir, p), text]);
      }
    }
  };
  walk(dir);
  return out;
}

/** What a task shows the model (prompt and input files) and what only the rubric knows (the dimension questions). */
export function taskSources(task: OutcomeTask): Array<{ where: "task" | "rubric"; text: string }> {
  return [
    { where: "task", text: [task.prompt, ...task.inputs.map((i) => readFileSync(join(task.dir, i), "utf8"))].join("\n\n") },
    { where: "rubric", text: task.dimensions.map((d) => d.question).join("\n") },
  ];
}

const isNumberToken = (t: string) => /^\d[\d,]*(?:\.\d+)?%?$/.test(t);

/** Files (by relative path) where `token` occurs: as a whole number if it is one, else as a run of words. */
function filesWith(token: string, files: ReadonlyArray<[string, string]>): string[] {
  if (isNumberToken(token)) {
    const num = stripCommas(token);
    const re = new RegExp(`(?<![\\w.])${num.replace(/[.%]/g, "\\$&")}(?![\\w]|\\.\\d)`);
    return files.filter(([, text]) => re.test(stripCommas(text))).map(([name]) => name);
  }
  const needle = ` ${words(token).join(" ")} `;
  return files.filter(([, text]) => ` ${words(text).join(" ")} `.includes(needle)).map(([name]) => name);
}

/**
 * Finds every distinctive number and shared phrase between a task and the files of its skill. `watch` lists extra tokens
 * (figures only in the answer key, such as 93.7 for a plan miss of 6.3, or a scenario name) that are looked for as well.
 */
export function findOverlaps(task: OutcomeTask, skillDir: string, watch: readonly string[] = []): Overlap[] {
  const files = skillTexts(skillDir);
  const found: Overlap[] = [];
  const add = (kind: Overlap["kind"], token: string, where: Overlap["where"], hits: string[]) => {
    const prev = found.find((x) => x.token === token && x.where === where);
    if (prev) prev.files = [...new Set([...prev.files, ...hits])];
    else found.push({ kind, token, where, files: [...new Set(hits)] });
  };
  for (const { where, text } of taskSources(task)) {
    for (const num of distinctiveNumbers(text)) {
      const hits = filesWith(num, files);
      if (hits.length > 0) add("number", num, where, hits);
    }
    for (const [name, body] of files) for (const phrase of sharedPhrases(text, body)) add("phrase", phrase, where, [name]);
  }
  for (const w of watch) {
    const token = isNumberToken(w) ? stripCommas(w) : words(w).join(" ");
    const hits = filesWith(w, files);
    if (hits.length > 0) add(isNumberToken(w) ? "number" : "phrase", token, "watch", hits);
  }
  return found;
}

const allowSchema = z.object({
  version: z.literal(1),
  watch: z.record(z.string(), z.array(z.string().min(1))).default({}),
  tasks: z.record(z.string(), z.array(z.strictObject({ token: z.string().min(1), note: z.string().min(1), answer: z.boolean().optional() }))).default({}),
});
export type Allowlist = z.infer<typeof allowSchema>["tasks"];
export interface ContaminationFile {
  /** Tokens to look for besides the ones taken from the task text: figures that only the answer key has, and scenario names. */
  watch: Record<string, string[]>;
  /** Known overlaps per task, each with a one-line reason. */
  allow: Allowlist;
}

/** Reads evals/contamination.yml. A missing file is an empty allowlist; an invalid one is an error. */
export function readContamination(path: string): ContaminationFile {
  if (!existsSync(path)) return { watch: {}, allow: {} };
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(path, "utf8"));
  } catch (e) {
    throw new EvalError(`${path}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
  const r = allowSchema.safeParse(doc);
  if (!r.success) throw new EvalError(`${path}: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return { watch: r.data.watch, allow: r.data.tasks };
}

/** Ids of tasks that have at least one listed overlap marked `answer: true` (the skill shows a figure or claim the task expects in the answer). */
export function answerLeakTasks(allow: Allowlist): string[] {
  return Object.entries(allow).filter(([, e]) => e.some((x) => x.answer === true)).map(([id]) => id).sort();
}

/** Compares what was found with the allowlist. `unlisted` are new overlaps (a failure); `stale` are listed tokens no longer found (also a failure, so the list never lies). */
export function checkAgainstAllowlist(taskId: string, found: readonly Overlap[], allow: Allowlist): { unlisted: Overlap[]; stale: string[] } {
  const listed = new Set((allow[taskId] ?? []).map((a) => a.token));
  const have = new Set(found.map((f) => f.token));
  return { unlisted: found.filter((f) => !listed.has(f.token)), stale: [...listed].filter((t) => !have.has(t)) };
}
