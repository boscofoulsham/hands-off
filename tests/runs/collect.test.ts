// prepare and collect end to end, with the real sim sessions: generators are played by direct ./sim calls.
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { outputPath, prepareRuns, readSessions, sessionDir } from "../../src/runs/collect.ts";
import { runCheck, gateProblems } from "../../src/runs/gate.ts";
import { expectedPromptHashes, promptSha256 } from "../../src/runs/prompt.ts";
import { RunsError, SET_TASKS, SKILL_NAME, keySha256, readSimRunFile, taskSha256, worldSha256, writeSimRunFile } from "../../src/runs/simrun.ts";
import { initSession } from "../../src/sim/session.ts";
import { loadScenario } from "../../src/sim/validate.ts";
import { DATE, cleanRoots, collect, dirOf, editFxSaveKey, editFxSaveWorld, makeRoot, prepared, simPath, writeOutcome } from "./helpers.ts";

afterEach(cleanRoots);

const fxSave = (root: string): string => join(root, SET_TASKS.dev, SKILL_NAME, "fx-save");

describe("runs prepare", () => {
  it("counts the scenarios and sessions it prepared, and records each scenario's task, world and key hashes", () => {
    const root = makeRoot({ dev: ["fx-save", "fx-other"] });
    const work = join(root, "w");
    expect(prepareRuns({ root, set: "dev", runs: 1, seed: 7, work }, initSession)).toEqual({ scenarios: 2, sessions: 4 });
    const m = JSON.parse(readFileSync(join(work, "sim-manifest.json"), "utf8")) as { scenarios: Record<string, unknown> };
    expect(m.scenarios["fx-save"]).toEqual({ taskSha256: taskSha256(fxSave(root)), worldSha256: worldSha256(loadScenario(fxSave(root))), keySha256: keySha256(fxSave(root)) });
  });

  it("writes the outcome prompts, a sim manifest and one session per scenario, run and condition", () => {
    const { work } = prepared();
    expect(readFileSync(join(work, "gen", "fx-save", "1", "with-skill.md"), "utf8")).toContain("<skill-context>");
    expect(readFileSync(join(work, "gen", "fx-save", "1", "without-skill.md"), "utf8")).not.toContain("<skill-context>");
    expect(existsSync(join(work, "sim-manifest.json"))).toBe(true);
    expect(existsSync(join(dirOf(work, "fx-other", 1, "without-skill"), "sim"))).toBe(true);
  });

  it("names session folders opaquely and gives each its own prompt as prompt.md", () => {
    const { work } = prepared();
    const sessions = readSessions(work);
    expect(sessions).toHaveLength(4);
    for (const x of sessions) {
      expect(x.session).toMatch(/^s-[0-9a-f]{12}$/);
      const dir = sessionDir(work, x.session);
      expect(readFileSync(join(dir, "prompt.md"), "utf8")).toBe(readFileSync(join(work, "gen", x.scenarioId, String(x.run), `${x.condition}.md`), "utf8"));
      expect(readFileSync(join(dir, "world.json"), "utf8")).not.toContain(x.scenarioId);
    }
    expect(new Set(sessions.map((x) => x.session)).size).toBe(4);
  });

  it("refuses a work folder that already has sessions", () => {
    const { root, work } = prepared();
    expect(() => prepareRuns({ root, set: "dev", runs: 1, seed: 7, work }, initSession)).toThrow(/is not empty/);
  });

  it("refuses a set with no scenarios and a bad run count", () => {
    const root = makeRoot({ dev: ["fx-save"] });
    expect(() => prepareRuns({ root, set: "test", runs: 1, seed: 7, work: join(root, "w") }, initSession)).toThrow(RunsError);
    expect(() => prepareRuns({ root, set: "dev", runs: 0, seed: 7, work: join(root, "w") }, initSession)).toThrow(/--runs/);
  });
});

describe("runs collect", () => {
  it("writes the sim run file and the transcripts, and the result passes the gate", () => {
    const { root, work } = prepared();
    const r = collect(root, work);
    expect(r).toEqual({ path: simPath(root, "dev"), runs: 4, problems: [] });
    const file = readSimRunFile(r.path);
    expect(file.meta).toMatchObject({ set: "dev", date: DATE, generatorModel: "claude-sonnet-5-5", method: "claude-code-subagent", runs: 1, seed: 7, notes: ["fixture run"] });
    expect(file.meta.generatorBrief).toEqual({ path: "evals/GENERATOR.md", sha256: createHash("sha256").update(readFileSync(join(root, "evals", "GENERATOR.md"))).digest("hex") });
    expect(file.runs.find((x) => x.scenarioId === "fx-save" && x.condition === "with-skill")?.steps.map((s) => s.result)[2]).toBe("Saved.");
    const transcript = readFileSync(outputPath(work, "fx-save", 1, "with-skill"), "utf8");
    expect(transcript).toContain("Switch my Snoozly theme to dark");
    expect(transcript).not.toContain("simulated environment");
    writeOutcome(root, "dev", file);
    expect(gateProblems(root)).toEqual([]);
  });

  it("refuses a trace whose recorded result was edited, and writes nothing", () => {
    const { root, work } = prepared();
    const trace = join(dirOf(work, "fx-save", 1, "with-skill"), "trace.jsonl");
    writeFileSync(trace, readFileSync(trace, "utf8").replace('"Saved."', '"Saved and published."'));
    const r = collect(root, work);
    expect(r.problems).toEqual([expect.stringMatching(/^fx-save run 1 with-skill: step 3 \(browser\.click\) recorded "Saved and published\."/)]);
    expect(existsSync(r.path)).toBe(false);
    expect(existsSync(outputPath(work, "fx-other", 1, "with-skill"))).toBe(false);
  });

  it("refuses a trace whose error flag was edited", () => {
    const { root, work } = prepared();
    const trace = join(dirOf(work, "fx-other", 1, "with-skill"), "trace.jsonl");
    const lines = readFileSync(trace, "utf8").trimEnd().split("\n");
    lines[0] = lines[0]?.replace('"error.type":null', '"error.type":"tool_error"') ?? "";
    writeFileSync(trace, `${lines.join("\n")}\n`);
    expect(collect(root, work).problems).toEqual([expect.stringMatching(/^fx-other run 1 with-skill: step 1 \(browser\.open\) recorded error true but replays as error false/)]);
  });

  it("refuses a missing or undecodable trace", () => {
    const { root, work } = prepared();
    rmSync(join(dirOf(work, "fx-save", 1, "with-skill"), "trace.jsonl"));
    writeFileSync(join(dirOf(work, "fx-save", 1, "without-skill"), "trace.jsonl"), "not json\n");
    expect(collect(root, work).problems.sort()).toEqual([expect.stringMatching(/^fx-save run 1 with-skill \(s-[0-9a-f]{12}\): no trace at /), expect.stringMatching(/^fx-save run 1 without-skill \(s-[0-9a-f]{12}\): cannot decode .*not valid JSON/)]);
  });

  it("refuses when a scenario's world, a task or the skill changed since prepare", () => {
    const { root, work } = prepared();
    editFxSaveWorld(root);
    appendFileSync(join(root, SET_TASKS.dev, SKILL_NAME, "fx-other", "task.yml"), "# changed\n");
    appendFileSync(join(root, "skills", SKILL_NAME, "SKILL.md"), "changed\n");
    expect(collect(root, work).problems).toEqual(["the skill changed since prepare: prepare again and re-run", "fx-other/task.yml changed since prepare", "fx-save: the agent's world changed since prepare"]);
  });

  it("refuses a scenario that no longer loads", () => {
    const { root, work } = prepared();
    writeFileSync(join(fxSave(root), "scenario.yml"), "version: 1\nid: fx-save\n");
    expect(collect(root, work).problems).toEqual([expect.stringMatching(/^fx-save\/scenario\.yml does not load: /)]);
  });

  it("writes the task, world and key hashes, keeping the key from prepare when only the answer key changed", () => {
    const { root, work } = prepared();
    const before = keySha256(fxSave(root));
    editFxSaveKey(root);
    const r = collect(root, work);
    expect(r.problems).toEqual([]);
    const h = readSimRunFile(r.path).scenarios["fx-save"];
    expect(h).toEqual({ taskSha256: taskSha256(fxSave(root)), worldSha256: worldSha256(loadScenario(fxSave(root))), keySha256: before });
    const file = readSimRunFile(r.path);
    writeOutcome(root, "dev", file);
    // The change is visible to the gate, which fails until the committer declares it.
    expect(runCheck(root, "stale").problems).toEqual([expect.stringContaining("the answer key of fx-save changed since the run, but the run file does not declare it")]);
    writeSimRunFile(r.path, { ...file, meta: { ...file.meta, answerKeysChangedAfterRun: [{ id: "fx-save", keySha256: keySha256(fxSave(root)) }] } });
    expect(gateProblems(root)).toEqual([]);
    expect(runCheck(root, "stale").notes[0]).toBe("dev: answer key changed after the runs were generated (declared in the run file): fx-save; metrics use the current key");
  });

  it("writes each run's prompt.md sha256, which is the prompt of its scenario and condition", () => {
    const { root, work } = prepared();
    const r = collect(root, work);
    expect(r.problems).toEqual([]);
    const want = expectedPromptHashes(root, "dev");
    for (const run of readSimRunFile(r.path).runs) {
      expect(run.promptSha256).toBe(promptSha256(readFileSync(join(dirOf(work, run.scenarioId, run.run, run.condition), "prompt.md"))));
      expect(run.promptSha256).toBe(want.get(run.scenarioId)?.[run.condition]);
    }
    expect(runCheck(root, "prompt").problems).toEqual([]);
  });

  it("refuses a session whose prompt.md is the other condition's, writing nothing", () => {
    const { root, work } = prepared();
    const withDir = dirOf(work, "fx-save", 1, "with-skill");
    copyFileSync(join(dirOf(work, "fx-save", 1, "without-skill"), "prompt.md"), join(withDir, "prompt.md"));
    const r = collect(root, work);
    expect(r.problems).toEqual([expect.stringMatching(/^fx-save run 1 with-skill \(s-[0-9a-f]{12}\): prompt\.md \(sha256 [0-9a-f]{64}\) is not the with-skill prompt of fx-save \(sha256 [0-9a-f]{64}\): the session's condition does not match the prompt the agent saw$/)]);
    expect(existsSync(r.path)).toBe(false);
  });

  it("refuses a manifest from before world hashes", () => {
    const { root, work } = prepared();
    const path = join(work, "sim-manifest.json");
    const m = JSON.parse(readFileSync(path, "utf8")) as { scenarios: Record<string, { taskSha256: string; keySha256: string }> };
    const scenarios = Object.fromEntries(Object.entries(m.scenarios).map(([id, h]) => [id, { taskSha256: h.taskSha256, scenarioSha256: h.keySha256 }]));
    writeFileSync(path, JSON.stringify({ ...m, scenarios }, null, 2));
    expect(() => collect(root, work)).toThrow(/is not a valid sim manifest/);
  });

  it("dates the run file today (UTC) by default, and refuses a later date", () => {
    const { root, work } = prepared();
    const clock = () => new Date("2026-12-03T23:30:00-05:00"); // 04:30 on 4 December in UTC
    expect(() => collect(root, work, { date: "2026-12-05", clock })).toThrow("--date 2026-12-05 is later than today (2026-12-04 UTC): a run file is dated the day it was collected");
    const r = collect(root, work, { date: undefined, clock });
    expect(r.problems).toEqual([]);
    expect(r.path).toBe(simPath(root, "dev", "2026-12-04"));
    expect(readSimRunFile(r.path).meta.date).toBe("2026-12-04");
  });

  it("accepts a date earlier than today", () => {
    const { root, work } = prepared();
    const r = collect(root, work, { date: "2026-11-20", clock: () => new Date("2026-12-04T00:00:00Z") });
    expect(r.path).toBe(simPath(root, "dev", "2026-11-20"));
  });

  it("refuses bad options and never overwrites a run file", () => {
    const { root, work } = prepared();
    expect(() => collect(root, work, { date: "2026-13-01" })).toThrow(/--date/);
    expect(() => collect(root, work, { generatorModel: " " })).toThrow(/--generator-model/);
    expect(() => collect(root, work, { set: "test" })).toThrow(/prepared for the dev set/);
    expect(collect(root, work).problems).toEqual([]);
    expect(() => collect(root, work)).toThrow(/already exists/);
    expect(() => collect(root, join(root, "nowhere"))).toThrow(/no sim-manifest\.json/);
  });

  it("copies each session's trace, byte for byte, to evals/runs/raw/sim-<set>/, and refuses to overwrite raw traces", () => {
    const { root, work } = prepared();
    expect(collect(root, work).problems).toEqual([]);
    const raw = join(root, "evals", "runs", "raw", "sim-dev");
    expect(readdirSync(raw).sort()).toEqual(["fx-other-1-with-skill.jsonl", "fx-other-1-without-skill.jsonl", "fx-save-1-with-skill.jsonl", "fx-save-1-without-skill.jsonl"]);
    expect(readFileSync(join(raw, "fx-save-1-with-skill.jsonl"), "utf8")).toBe(readFileSync(join(dirOf(work, "fx-save", 1, "with-skill"), "trace.jsonl"), "utf8"));
    expect(runCheck(root, "raw").problems).toEqual([]);
    expect(() => collect(root, work, { date: "2026-11-30" })).toThrow(/sim-dev already holds 4 raw trace\(s\): move the superseded traces into a subfolder/);
    expect(existsSync(simPath(root, "dev", "2026-11-30"))).toBe(false);
  });

  it("refuses a sessions file that does not cover the prepared runs", () => {
    const { root, work } = prepared();
    const path = join(work, "sessions.json");
    const doc = JSON.parse(readFileSync(path, "utf8")) as { sessions: unknown[] };
    doc.sessions = doc.sessions.slice(1);
    writeFileSync(path, JSON.stringify(doc));
    expect(collect(root, work).problems).toEqual([expect.stringMatching(/^sessions\.json has no session for fx-other run 1 with-skill$/)]);
  });
});
