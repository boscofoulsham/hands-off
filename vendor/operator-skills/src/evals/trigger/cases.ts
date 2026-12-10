// Loading and validating trigger cases (evals/trigger/cases.yml) and the skill catalogue.
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { loadSkills } from "../../skill/parse.ts";
import type { TriggerCase } from "../../types.ts";
import { EvalError, seededShuffle, sha256 } from "../util.ts";

export type Split = "all" | "dev" | "test";

const caseSchema = z.object({
  id: z.string().min(1),
  for: z.string().min(1),
  kind: z.enum(["positive", "negative"]),
  split: z.enum(["dev", "test"]),
  prompt: z.string().min(1),
  expected: z.string().min(1).nullable(),
  note: z.string().optional(),
});
const fileSchema = z.object({ version: z.literal(1), cases: z.array(caseSchema).min(1) });

export function parseSplit(v: string | undefined): Split {
  if (v === undefined) return "all";
  if (v === "all" || v === "dev" || v === "test") return v;
  throw new EvalError(`--split must be all, dev or test (got "${v}")`);
}

/** Parses cases YAML text. Rejects duplicate ids, and cases whose expected skill is not in `knownSkills` when given. */
export function parseCases(text: string, source: string, knownSkills?: readonly string[]): TriggerCase[] {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new EvalError(`${source}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
  const r = fileSchema.safeParse(doc);
  if (!r.success) throw new EvalError(`${source}: ${r.error.issues.slice(0, 5).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const seen = new Set<string>();
  for (const c of r.data.cases) {
    if (seen.has(c.id)) throw new EvalError(`${source}: duplicate case id "${c.id}"`);
    seen.add(c.id);
    if (knownSkills) {
      if (c.expected !== null && !knownSkills.includes(c.expected)) throw new EvalError(`${source}: case ${c.id} expects unknown skill "${c.expected}"`);
    }
  }
  return r.data.cases.map((c) => ({ ...c, expected: c.expected }));
}

export function loadCases(path: string, knownSkills?: readonly string[]): TriggerCase[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new EvalError(`cannot read cases file ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  return parseCases(text, path, knownSkills);
}

export function filterSplit(cases: readonly TriggerCase[], split: Split): TriggerCase[] {
  return split === "all" ? [...cases] : cases.filter((c) => c.split === split);
}

export interface CatalogueEntry {
  name: string;
  description: string;
}

/** Reads each skill's name and description exactly as a router would see them. Sorted by name. */
export function loadCatalogueEntries(skillsRoot: string): CatalogueEntry[] {
  const skills = loadSkills(skillsRoot);
  if (skills.length === 0) throw new EvalError(`no skills found under ${skillsRoot}`);
  const out: CatalogueEntry[] = skills.map((s) => {
    const name = typeof s.frontmatter?.name === "string" ? s.frontmatter.name : s.folderName;
    if (s.frontmatter === null) throw new EvalError(`skill ${name}: cannot read frontmatter (${s.parseErrors.join("; ") || "unknown problem"})`);
    const description = s.frontmatter?.description;
    if (typeof description !== "string" || description.trim() === "") throw new EvalError(`skill ${name} has no description in its frontmatter`);
    return { name, description: description.replace(/\s+/g, " ").trim() };
  });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The catalogue text a router sees: name and description per skill, order shuffled by seed. */
export function buildCatalogue(entries: readonly CatalogueEntry[], seed: number): string {
  const shuffled = seededShuffle(entries, seed);
  return `# Available skills\n\n${shuffled.map((e) => `## ${e.name}\n${e.description}`).join("\n\n")}\n`;
}

export const ROUTER_INSTRUCTIONS =
  "Here are the available skills. For each user message, answer with the single skill that should be used, or none. Pick a skill only if the user is asking for the task it performs.";

export const ANSWER_FORMAT_BATCH = `Answer format: one JSON object per line, one line per message, no other text.\n{"id": "<message id>", "pick": "<skill name>"}  or  {"id": "<message id>", "pick": null}`;

export const ANSWER_FORMAT_SINGLE = `Reply with only a JSON object: {"skill": "<skill name>"} or {"skill": null}. No other text.`;

export function catalogueSha256(catalogue: string): string {
  return sha256(catalogue);
}
