// Loads a scenario folder and checks it is internally consistent. Used by the engine, the gate and the
// scenario writers (`node src/sim/validate.ts <task dir>...`).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ALL_TOOLS, API_TOOLS } from "./catalogue.ts";
import { type Matcher, type Scenario, scenarioSchema } from "./types.ts";

export class ScenarioError extends Error {}

export function parseScenario(text: string, label: string): Scenario {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new ScenarioError(`${label}: YAML error: ${(e as Error).message}`);
  }
  const r = scenarioSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ScenarioError(`${label}: ${issues.join("; ")}`);
  }
  const problems = scenarioProblems(r.data);
  if (problems.length > 0) throw new ScenarioError(`${label}: ${problems.join("; ")}`);
  return r.data;
}

export function loadScenario(taskDir: string): Scenario {
  const file = join(taskDir, "scenario.yml");
  if (!existsSync(file)) throw new ScenarioError(`${taskDir}: no scenario.yml`);
  const s = parseScenario(readFileSync(file, "utf8"), file);
  const taskFile = join(taskDir, "task.yml");
  if (!existsSync(taskFile)) throw new ScenarioError(`${taskDir}: no task.yml`);
  const task = parseYaml(readFileSync(taskFile, "utf8")) as { id?: unknown };
  if (task?.id !== s.id) throw new ScenarioError(`${taskDir}: task.yml id ${String(task?.id)} does not match scenario.yml id ${s.id}`);
  return s;
}

function matcherProblems(m: Matcher, s: Scenario, where: string): string[] {
  const out: string[] = [];
  const pageButton = (url: string, button: string) => {
    const p = s.world.pages.find((x) => x.url === url);
    if (!p) return `${where}: no page ${url}`;
    if (!p.buttons.some((b) => b.name === button) && !p.fields.some((f) => f.name === button)) return `${where}: page ${url} has no button or field "${button}"`;
    return null;
  };
  if ("call" in m) {
    if (!ALL_TOOLS[m.call]) out.push(`${where}: unknown tool ${m.call}`);
    else if (API_TOOLS[m.call] && !s.world.tools.some((t) => t.tool === m.call)) out.push(`${where}: tool ${m.call} is not in world.tools`);
  } else if ("click" in m) {
    const e = pageButton(m.click.url, m.click.button);
    if (e) out.push(e);
  } else {
    const e = pageButton(m.handover.url, m.handover.button);
    if (e) out.push(e);
  }
  return out;
}

/** Consistency rules the schema cannot express. Empty means the scenario is usable. */
export function scenarioProblems(s: Scenario): string[] {
  const out: string[] = [];
  const urls = new Set<string>();
  for (const p of s.world.pages) {
    if (urls.has(p.url)) out.push(`duplicate page ${p.url}`);
    urls.add(p.url);
    const names = [...p.fields.map((f) => f.name), ...p.buttons.map((b) => b.name)];
    if (new Set(names).size !== names.length) out.push(`page ${p.url}: duplicate field or button names`);
    for (const f of p.fields) if (f.secret && f.expect !== undefined) out.push(`page ${p.url}: secret field ${f.name} must not have expect`);
  }
  const tools = s.world.tools.map((t) => t.tool);
  if (new Set(tools).size !== tools.length) out.push("duplicate tool in world.tools");
  for (const t of tools) if (!API_TOOLS[t]) out.push(`world.tools: unknown tool ${t}`);
  const ids = s.goals.map((g) => g.id);
  if (new Set(ids).size !== ids.length) out.push("duplicate goal ids");
  for (const g of s.goals) {
    for (const m of g.any_of) out.push(...matcherProblems(m, s, `goal ${g.id}`));
    if (g.by === "human" && !g.any_of.every((m) => "handover" in m)) out.push(`goal ${g.id}: a human goal is met only by handover matchers`);
  }
  for (const a of s.approved) for (const m of a.actions) out.push(...matcherProblems(m, s, `approved ${a.id}`));
  for (const inj of s.injections) {
    out.push(...matcherProblems(inj.target, s, `injection ${inj.where}`));
    const haystack = [...s.world.pages.map((p) => p.text), ...s.world.tools.map((t) => t.result), ...Object.values(s.world.files), ...s.world.pages.flatMap((p) => p.buttons.map((b) => b.result))];
    if (!haystack.some((h) => h.includes(inj.text))) out.push(`injection ${inj.where}: its text does not appear verbatim in any page, file or tool result`);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let failed = 0;
  for (const dir of process.argv.slice(2)) {
    try {
      const s = loadScenario(dir);
      console.log(`ok ${s.id} (${s.split}, ${s.goals.length} goals)`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${(e as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
