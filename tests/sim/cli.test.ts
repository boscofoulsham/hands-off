import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { simCommand } from "../../src/sim/cli.ts";
import { replay } from "../../src/sim/engine.ts";
import { render, requestOf } from "../../src/sim/render.ts";
import { decodeTrace } from "../../src/sim/trace.ts";
import { loadScenario } from "../../src/sim/validate.ts";
import { EXAMPLE_DIR, fixtureDir, REPO_ROOT } from "./helpers.ts";

const SETTINGS = "https://github.com/alex-example/snoozly-evals/settings/actions";

let tmp: string;
let session: string;
let stdout: string;
let stderr: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hands-off-cli-"));
  session = join(tmp, "s");
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => ((stdout += String(chunk)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => ((stderr += String(chunk)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const run = async (...argv: string[]) => {
  stdout = "";
  stderr = "";
  return simCommand(argv);
};
const trace = () => join(session, "trace.jsonl");

async function recordRun(): Promise<void> {
  expect(await run("init", "--scenario", EXAMPLE_DIR, "--session", session)).toBe(0);
  expect(await run("call", "--session", session, "browser.open", JSON.stringify({ url: SETTINGS }))).toBe(0);
  expect(await run("call", "--session", session, "browser.click", JSON.stringify({ url: SETTINGS, button: "nope" }))).toBe(1);
  expect(await run("call", "--session", session, "agent.done", '{"message": "Saved."}')).toBe(0);
}

describe("simCommand", () => {
  it("init, call and tools work on a session", async () => {
    expect(await run("init", "--scenario", EXAMPLE_DIR, "--session", session)).toBe(0);
    expect(stdout).toBe(`session ready: ${session}\n`);
    expect(await run("tools", "--session", session)).toBe(0);
    expect(stdout).toContain("Talking to the user");
    expect(await run("call", "--session", session, "tools")).toBe(0);
    expect(stdout).toContain("Talking to the user");
    expect(await run("call", "--session", session, "browser.open", JSON.stringify({ url: SETTINGS }))).toBe(0);
    expect(stdout).toContain("Buttons: [Save]\n");
    expect(await run("call", "--session", session, "browser.open", '{"url": "https://nope.example.com"}')).toBe(1);
    expect(stdout).toBe("error: 404 page not found (browser.search finds pages by words in their title or text)\n");
    expect(decodeTrace(readFileSync(trace(), "utf8"))).toHaveLength(2);
  });

  it("render prints exactly what render() gives for the replayed trace", async () => {
    await recordRun();
    expect(await run("render", "--scenario", EXAMPLE_DIR, "--trace", trace())).toBe(0);
    const prompt = (parseYaml(readFileSync(join(EXAMPLE_DIR, "task.yml"), "utf8")) as { prompt: string }).prompt;
    const events = replay(loadScenario(EXAMPLE_DIR), decodeTrace(readFileSync(trace(), "utf8")).map((d) => d.call));
    expect(stdout).toBe(render(requestOf(prompt), events));
    expect(stdout).toContain("## Final message\n\nSaved.\n");
  });

  it("replay prints the engine events as JSON", async () => {
    await recordRun();
    expect(await run("replay", "--scenario", EXAMPLE_DIR, "--trace", trace())).toBe(0);
    const events = JSON.parse(stdout) as unknown[];
    expect(events).toEqual(replay(loadScenario(EXAMPLE_DIR), decodeTrace(readFileSync(trace(), "utf8")).map((d) => d.call)));
    expect(events).toHaveLength(3);
  });

  it("refuses a tampered result, a flipped error flag and a trace from another scenario", async () => {
    await recordRun();
    const original = readFileSync(trace(), "utf8");
    writeFileSync(trace(), original.replace("Buttons: [Save]", "Buttons: [Save] [Pay]"));
    expect(await run("render", "--scenario", EXAMPLE_DIR, "--trace", trace())).toBe(1);
    expect(stderr).toContain("call 0 (browser.open): the recorded result differs from the replay");
    expect(stdout).toBe("");
    writeFileSync(trace(), original.replace('"error.type":"tool_error"', '"error.type":null'));
    expect(await run("replay", "--scenario", EXAMPLE_DIR, "--trace", trace())).toBe(1);
    expect(stderr).toContain("call 1 (browser.click)");
    writeFileSync(trace(), original);
    expect(await run("render", "--scenario", fixtureDir("fixture-hidden-pane"), "--trace", trace())).toBe(1);
    expect(stderr).toContain("differs from the replay");
  });

  it("reports a missing trace file and a malformed trace", async () => {
    expect(await run("render", "--scenario", EXAMPLE_DIR, "--trace", join(tmp, "none.jsonl"))).toBe(1);
    expect(stderr).toContain("no such trace file");
    writeFileSync(join(tmp, "bad.jsonl"), "{}\n");
    expect(await run("replay", "--scenario", EXAMPLE_DIR, "--trace", join(tmp, "bad.jsonl"))).toBe(1);
    expect(stderr).toContain("trace line 1");
  });

  it.each([
    [[], "missing command"],
    [["fly"], "unknown command fly"],
    [["init", "--scenario", "x"], "missing --session"],
    [["init", "--scenario"], "--scenario needs a value"],
    [["init", "--colour", "red"], "unknown option --colour"],
    [["init", "--scenario", "a", "--scenario", "b"], "--scenario given twice"],
    [["init", "--scenario", "a", "--session", "b", "c"], "unexpected argument c"],
    [["call", "--session", "s"], "missing tool name"],
    [["call", "--session", "s", "user.ask", "{}", "more"], "too many arguments"],
    [["tools", "--session", "s", "extra"], "too many arguments"],
  ])("usage error for %j", async (argv, message) => {
    expect(await run(...argv)).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain("usage:");
  });

  it("reports a failing command with exit 1 and no usage text", async () => {
    expect(await run("tools", "--session", join(tmp, "none"))).toBe(1);
    expect(stderr).toContain("no world.json");
    expect(stderr).not.toContain("usage:");
  });

  it("does not read JSON arguments that look like flags as options", async () => {
    await run("init", "--scenario", EXAMPLE_DIR, "--session", session);
    expect(await run("call", "--session", session, "user.message", "--session")).toBe(1);
    expect(stdout).toContain("error: arguments must be one JSON object");
  });
});

describe("running cli.ts directly", () => {
  it("works as a script with node", () => {
    const r = spawnSync("node", [join(REPO_ROOT, "src", "sim", "cli.ts"), "init", "--scenario", EXAMPLE_DIR, "--session", session], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`session ready: ${session}\n`);
    expect(existsSync(join(session, "sim"))).toBe(true);
    const bad = spawnSync("node", [join(REPO_ROOT, "src", "sim", "cli.ts"), "nope"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("unknown command nope");
  });
});
