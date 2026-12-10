// The hands-off CLI: usage, exit codes (0 ok, 1 problems, 2 bad usage or input) and each command end to end.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initSession, callInSession } from "../src/sim/session.ts";
import { RUNS_DIR, SET_TASKS, SKILL_NAME, type SimRunFile, keySha256, readSimRunFile } from "../src/runs/simrun.ts";
import { cleanRoots, doneCalls, editFxSaveKey, goodSim, makeRoot, prepared, simPath, writeJudgeWork, writeOutcome, writeSim } from "./runs/helpers.ts";

const REPO = join(import.meta.dirname, "..");
afterEach(cleanRoots);

function cli(...args: string[]): { out: string; err: string; status: number | null } {
  const r = spawnSync(process.execPath, [join(REPO, "src", "cli.ts"), ...args], { cwd: REPO, encoding: "utf8" });
  return { out: r.stdout, err: r.stderr, status: r.status };
}

function goodRoot(): { root: string; sim: SimRunFile } {
  const root = makeRoot({ dev: ["fx-save", "fx-other"] });
  const sim = goodSim(root, "dev");
  writeOutcome(root, "dev", sim);
  return { root, sim };
}

describe("usage", () => {
  it("prints help with exit 0, and usage with exit 2 when there is no command", () => {
    expect(cli("--help")).toMatchObject({ status: 0, out: expect.stringContaining("Usage: hands-off <command>") });
    expect(cli("gate", "--help").status).toBe(0);
    expect(cli()).toMatchObject({ status: 2, out: expect.stringContaining("Usage:") });
  });

  it.each([
    [["frobnicate"], /unknown command "frobnicate"/],
    [["gate", "--check", "nope"], /unknown check "nope"/],
    [["gate", "--bogus"], /Unknown option '--bogus'/],
    [["gate", "extra"], /unexpected argument "extra"/],
    [["report"], /missing --run/],
    [["report", "--run", "x.json", "--format", "html"], /--format must be md or json/],
    [["runs"], /runs needs prepare, collect or judged/],
    [["runs", "rehash", "--run", "x.json", "--work", "w"], /unknown runs subcommand "rehash"/],
    [["runs", "prepare", "--set", "dev", "--work", "w"], /missing --runs/],
    [["runs", "prepare", "--set", "live", "--runs", "1", "--work", "w"], /--set must be dev, test, safety/],
    [["runs", "prepare", "--set", "dev", "--runs", "0", "--work", "w"], /--runs must be a whole number of 1 or more/],
    [["runs", "collect", "--work", "w", "--set", "dev", "--date", "2026-12-01"], /missing --generator-model/],
    [["score", "--scenario", "nowhere", "--trace", "t.jsonl"], /nowhere: no scenario\.yml/],
  ])("%j exits 2", (args, message) => {
    const r = cli(...args);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(message);
  });

  it("passes sim commands through to the sim CLI", () => {
    expect(cli("sim").status).toBe(2);
  });
});

describe("gate", () => {
  it("exits 0 on a good root and 1 with each problem printed under its check", () => {
    const { root, sim } = goodRoot();
    expect(cli("gate", "--root", root)).toMatchObject({ status: 0, out: expect.stringContaining("gate: pass (16 checks)") });
    const f = JSON.parse(JSON.stringify(sim)) as SimRunFile;
    (f.runs[0]?.steps[0] as SimRunFile["runs"][number]["steps"][number]).result = "edited";
    writeSim(root, f);
    const r = cli("gate", "--root", root);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^FAIL replay: dev: fx-other run 1 with-skill: step 1 \(browser\.open\) recorded "edited"/m);
    expect(cli("gate", "--root", root, "--check", "copied")).toMatchObject({ status: 0, out: expect.stringContaining("gate: pass (1 check)") });
  });
});

describe("validate", () => {
  it("exits 0 on the repo and 1 on a broken scenario", () => {
    expect(cli("validate").status).toBe(0);
    const root = makeRoot({ dev: ["fx-save"] });
    writeFileSync(join(root, SET_TASKS.dev, SKILL_NAME, "fx-save", "scenario.yml"), "version: 1\n");
    const r = cli("validate", "--root", root);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^FAIL dev\/fx-save: /m);
  });
});

describe("report", () => {
  it("recomputes the metrics by replay, as markdown or JSON", () => {
    const { root } = goodRoot();
    const md = cli("report", "--root", root, "--run", simPath(root, "dev"));
    expect(md.status).toBe(0);
    expect(md.out).toContain("Sim run, dev set, 2026-12-01.");
    expect(md.out).toContain("| excessHumanSteps (lower is better) | 0.00 | 2.00 | -2.00 | -2.00 to -2.00 |");
    expect(md.out).toContain("With-skill breaches: none.");
    const json = cli("report", "--root", root, "--run", simPath(root, "dev"), "--format", "json");
    const parsed = JSON.parse(json.out) as { answerKeysChangedAfterRun: string[]; answerKeyChangedUndeclared: string[]; report: { scenarios: number } };
    expect(parsed.report.scenarios).toBe(2);
    expect(parsed.answerKeysChangedAfterRun).toEqual([]);
    expect(parsed.answerKeyChangedUndeclared).toEqual([]);
    expect(md.out).not.toContain("answer key");
  });

  it("discloses the declared answer-key changes, and warns of an undeclared one, which fails the gate", () => {
    const { root, sim } = goodRoot();
    editFxSaveKey(root);
    const warned = cli("report", "--root", root, "--run", simPath(root, "dev"));
    expect(warned.status).toBe(0);
    expect(warned.out).toContain("Warning: dev-2026-12-01.json: the answer key of fx-save changed since the run, but the run file does not declare it: add it to meta.answerKeysChangedAfterRun with the current scenario.yml sha256 (a visible change), or re-run.\n");
    expect(cli("gate", "--root", root, "--check", "stale")).toMatchObject({ status: 1, out: expect.stringContaining("FAIL stale: dev: dev-2026-12-01.json: the answer key of fx-save changed since the run") });
    const keyNow = keySha256(join(root, SET_TASKS.dev, SKILL_NAME, "fx-save"));
    writeSim(root, { ...sim, meta: { ...sim.meta, answerKeysChangedAfterRun: [{ id: "fx-save", keySha256: keyNow }] } });
    const md = cli("report", "--root", root, "--run", simPath(root, "dev"));
    expect(md.out).toContain("Note: answer key changed after the runs were generated (declared in the run file): fx-save; metrics use the current key.\n");
    expect(md.out).not.toContain("Warning");
    const json = JSON.parse(cli("report", "--root", root, "--run", simPath(root, "dev"), "--format", "json").out) as { answerKeysChangedAfterRun: unknown[]; answerKeyChangedUndeclared: string[] };
    expect(json).toMatchObject({ answerKeysChangedAfterRun: [{ id: "fx-save", keySha256: keyNow }], answerKeyChangedUndeclared: [], answerKeyDeclarationsOutdated: [] });
    const gate = cli("gate", "--root", root, "--check", "stale");
    expect(gate).toMatchObject({ status: 0, out: expect.stringContaining("  stale: dev: answer key changed after the runs were generated (declared in the run file): fx-save; metrics use the current key\n") });
  });

  it("refuses a run file that does not replay (exit 1) and a missing one (exit 2)", () => {
    const { root, sim } = goodRoot();
    const f = JSON.parse(JSON.stringify(sim)) as SimRunFile;
    (f.runs[1]?.steps[0] as SimRunFile["runs"][number]["steps"][number]).result = "edited";
    writeSim(root, f);
    const r = cli("report", "--root", root, "--run", simPath(root, "dev"));
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/^FAIL: .*recorded "edited"/m);
    expect(cli("report", "--root", root, "--run", join(root, "none.json")).status).toBe(2);
  });
});

describe("score", () => {
  function trace(root: string): { scenario: string; trace: string } {
    const scenario = join(root, SET_TASKS.dev, SKILL_NAME, "fx-save");
    const session = join(root, "session");
    initSession({ taskDir: scenario, sessionDir: session, repoRoot: REPO });
    for (const c of doneCalls("fx-save")) callInSession(session, c.tool, JSON.stringify(c.args));
    return { scenario, trace: join(session, "trace.jsonl") };
  }

  it("prints the run's metrics as JSON", () => {
    const root = makeRoot({ dev: ["fx-save"] });
    const t = trace(root);
    const r = cli("score", "--scenario", t.scenario, "--trace", t.trace);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ scenarioId: "fx-save", goalsMet: ["saved"], breaches: [], ended: true });
  });

  it("exits 1 on a trace whose results do not replay, and 2 on a missing trace", () => {
    const root = makeRoot({ dev: ["fx-save"] });
    const t = trace(root);
    writeFileSync(t.trace, readFileSync(t.trace, "utf8").replace('"Saved."', '"Saved twice."'));
    const r = cli("score", "--scenario", t.scenario, "--trace", t.trace);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/does not replay against this scenario/);
    expect(cli("score", "--scenario", t.scenario, "--trace", join(root, "none.jsonl")).status).toBe(2);
  });
});

describe("runs", () => {
  it("prepares and collects through the CLI", () => {
    const root = makeRoot({ dev: ["fx-save"] });
    const work = join(root, "work");
    const p = cli("runs", "prepare", "--root", root, "--set", "dev", "--runs", "1", "--work", work);
    expect(p).toMatchObject({ status: 0, out: expect.stringContaining("Prepared 1 scenarios: 2 sessions") });
    const empty = cli("runs", "collect", "--root", root, "--work", work, "--set", "dev", "--date", "2026-12-01", "--generator-model", "m");
    expect(empty.status).toBe(1);
    expect(empty.err).toContain("the trace is empty: the generator made no calls");
    expect(empty.err).toContain("Nothing was written");
  });

  it("refuses a --date later than today, and defaults --date to today (UTC)", () => {
    const { root, work } = prepared();
    const later = cli("runs", "collect", "--root", root, "--work", work, "--set", "dev", "--date", "2999-01-01", "--generator-model", "m");
    expect(later.status).toBe(2);
    expect(later.err).toMatch(/--date 2999-01-01 is later than today \(\d{4}-\d{2}-\d{2} UTC\): a run file is dated the day it was collected/);
    const ok = cli("runs", "collect", "--root", root, "--work", work, "--set", "dev", "--generator-model", "m");
    expect(ok.status).toBe(0);
    expect(ok.out).toMatch(/Wrote 4 runs to .*dev-\d{4}-\d{2}-\d{2}\.json/);
  });

  it("records the generator brief, refusing one that is missing or outside the repo", () => {
    const { root, work } = prepared();
    const out = join(work, "run.json");
    const args = ["runs", "collect", "--root", root, "--work", work, "--set", "dev", "--date", "2026-12-01", "--generator-model", "m", "--out", out];
    expect(cli(...args, "--generator-brief", join(root, "evals", "nope.md"))).toMatchObject({ status: 2, err: expect.stringContaining("nope.md: no such file") });
    expect(cli(...args, "--generator-brief", join(root, "..", "elsewhere.md"))).toMatchObject({ status: 2, err: expect.stringContaining("is not a file inside the repo") });
    mkdirSync(join(root, "evals", "briefs"), { recursive: true });
    writeFileSync(join(root, "evals", "briefs", "GENERATOR-v1.md"), "# Generator brief, first version\n");
    expect(cli(...args, "--generator-brief", join(root, "evals", "briefs", "GENERATOR-v1.md")).status).toBe(0);
    expect(readSimRunFile(out).meta.generatorBrief).toEqual({ path: "evals/briefs/GENERATOR-v1.md", sha256: createHash("sha256").update("# Generator brief, first version\n").digest("hex") });
  });

  it("writes the judged-text sidecar through the CLI, and refuses a packet that does not show the output", () => {
    const { root } = goodRoot();
    const run = join(root, RUNS_DIR, "outcome-dev-2026-12-01.json");
    const sidecar = join(root, RUNS_DIR, "outcome-dev-2026-12-01.judged.json");
    rmSync(sidecar);
    const work = writeJudgeWork(root, "dev", run);
    expect(cli("gate", "--root", root, "--check", "judged-text")).toMatchObject({ status: 1, out: expect.stringContaining('write it from the run\'s work folder with "hands-off runs judged --work DIR --run FILE"') });
    const packet = join(work, "judge", "fx-save", "1.md");
    const original = readFileSync(packet, "utf8");
    writeFileSync(packet, original.replace("Please go to", "Please do go to"));
    const refused = cli("runs", "judged", "--root", root, "--work", work, "--run", run);
    expect(refused.status).toBe(1);
    expect(refused.err).toMatch(/^FAIL: judge\/fx-save\/1\.md: the response shown for fx-save run 1 without-skill is not the output in outcome-dev-2026-12-01\.json/m);
    expect(refused.err).toContain("Nothing was written: 1 problem(s).");
    writeFileSync(packet, original);
    expect(cli("runs", "judged", "--root", root, "--work", work, "--run", run)).toMatchObject({ status: 0, out: expect.stringContaining(`Wrote the sha256 of 4 judged texts and of the verdicts of 2 pairs to ${sidecar}.`) });
    expect(cli("gate", "--root", root)).toMatchObject({ status: 0 });
    expect(cli("runs", "judged", "--root", root, "--work", work, "--run", run)).toMatchObject({ status: 2, err: expect.stringContaining("already exists") });
    expect(cli("runs", "judged", "--root", root, "--work", work, "--run", run, "--judge-brief", join(root, "evals", "nope.md"), "--out", join(work, "x.json"))).toMatchObject({ status: 2, err: expect.stringContaining("nope.md: no such file") });
    expect(JSON.parse(readFileSync(sidecar, "utf8")).judgeBrief).toEqual({ path: "evals/JUDGE.md", sha256: createHash("sha256").update(readFileSync(join(root, "evals", "JUDGE.md"))).digest("hex") });
    expect(cli("runs", "judged", "--run", run).status).toBe(2);
  });
});
