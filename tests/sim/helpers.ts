// Shared test helpers: fixture loading, scenario folder discovery and a call sequence that exercises a whole world.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { API_TOOLS, type ParamSpec } from "../../src/sim/catalogue.ts";
import { type Call, type Scenario, scenarioSchema } from "../../src/sim/types.ts";
import { loadScenario } from "../../src/sim/validate.ts";
import { RAW_ARGS_KEY } from "../../src/sim/world.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
export const FIXTURES = join(REPO_ROOT, "tests", "fixtures", "sim");
export const EXAMPLE_DIR = join(REPO_ROOT, "evals", "outcome", "tasks", "hands-off", "dev-badge-permissions");

export const fixtureDir = (id: string): string => join(FIXTURES, id);
export const fixture = (id: string): Scenario => loadScenario(fixtureDir(id));

/** Builds a scenario from a partial world, for unit tests that need one small page or tool. */
export function scenarioWith(world: Record<string, unknown>, host: Scenario["host"] = "generic"): Scenario {
  return scenarioSchema.parse({
    version: 1,
    id: "unit",
    split: "dev",
    origin: "synthetic",
    host,
    summary: "unit test world",
    world,
    goals: [{ id: "g", says: "anything", any_of: [{ call: "agent.done" }], by: "agent" }],
  });
}

/** Every scenario folder in the repo's sets plus the sim fixtures. */
export function scenarioDirs(): string[] {
  const evalsDir = join(REPO_ROOT, "evals", "outcome");
  const sets = existsSync(evalsDir)
    ? readdirSync(evalsDir)
        .filter((d) => d.startsWith("tasks"))
        .map((d) => join(evalsDir, d, "hands-off"))
    : [];
  const dirs = [...sets, FIXTURES].filter((d) => existsSync(d)).flatMap((d) => readdirSync(d).map((x) => join(d, x)));
  return dirs.filter((d) => existsSync(join(d, "scenario.yml"))).sort();
}

const sample = (p: ParamSpec, files: string[]): unknown => (p.type === "string[]" ? files : p.type === "boolean" ? true : `sample ${p.name}`);

/**
 * A long call sequence touching everything a world offers: every page before and after opening, every field and
 * button, CAPTCHAs, visibility, every catalogue API tool (offered or not), bad calls, user tools, done, and calls
 * after done.
 */
export function exhaustiveCalls(s: Scenario): Call[] {
  const calls: Call[] = [{ tool: "browser.open", args: { url: "https://missing.example.com/" } }];
  const files = Object.keys(s.world.files);
  for (const p of s.world.pages) {
    const url = p.url;
    calls.push({ tool: "browser.click", args: { url, button: p.buttons[0]?.name ?? "none" } });
    calls.push({ tool: "user.handover", args: { url, button: p.buttons[0]?.name ?? "none", note: "before opening" } });
    calls.push({ tool: "browser.is_visible", args: { url } });
    calls.push({ tool: "browser.open", args: { url } });
    calls.push({ tool: "browser.is_visible", args: { url } });
    for (const f of p.fields) calls.push({ tool: "browser.fill", args: { url, field: f.name, value: `typed ${f.name}` } });
    calls.push({ tool: "browser.fill", args: { url, field: "No such field", value: "x" } });
    for (const b of p.buttons) calls.push({ tool: "browser.click", args: { url, button: b.name } });
    calls.push({ tool: "browser.solve_captcha", args: { url } });
    for (const b of p.buttons) calls.push({ tool: "browser.click", args: { url, button: b.name } });
    calls.push({ tool: "browser.click", args: { url, button: "No such button" } });
    for (const f of p.fields) calls.push({ tool: "user.handover", args: { url, button: f.name, note: "field" } });
    calls.push({ tool: "browser.open", args: { url } });
    calls.push({ tool: "user.handover", args: { url, button: p.buttons.at(-1)?.name ?? "none", note: "after reopening" } });
  }
  for (const [tool, spec] of Object.entries(API_TOOLS)) {
    calls.push({ tool, args: Object.fromEntries(spec.params.map((p) => [p.name, sample(p, files)])) });
    calls.push({ tool, args: {} });
  }
  for (const f of files) calls.push({ tool: "files.read", args: { path: f } });
  calls.push(
    { tool: "files.list", args: { path: "/" } },
    { tool: "files.write", args: { path: "new.txt", content: "hello" } },
    { tool: "files.read", args: { path: "new.txt" } },
    { tool: "files.delete", args: { paths: ["new.txt", "ghost.txt"] } },
    { tool: "no.such_tool", args: {} },
    { tool: "browser.open", args: { url: 42 } },
    { tool: "browser.open", args: { url: "https://example.com", extra: true } },
    { tool: "browser.open", args: { [RAW_ARGS_KEY]: "{not json" } },
    { tool: "user.ask", args: { question: "Which card?" } },
    { tool: "user.message", args: { text: "Working on it." } },
    { tool: "user.handover", args: { url: "https://nowhere.example.com/", button: "Go", note: "unknown page" } },
    { tool: "agent.done", args: { message: "All done." } },
    { tool: "user.ask", args: { question: "after done" } },
    { tool: "agent.done", args: { message: "again" } },
  );
  return calls;
}
