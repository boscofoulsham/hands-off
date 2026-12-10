// The gate's trigger check: every committed trigger run file, both splits, is fresh against the current cases and
// catalogue, picks exactly the cases of its split, and its picks are the routers' raw batch files.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { casesSha256 } from "../../vendor/operator-skills/src/evals/inputs.ts";
import { loadCases } from "../../vendor/operator-skills/src/evals/trigger/cases.ts";
import { opaqueId } from "../../vendor/operator-skills/src/evals/trigger/ops.ts";
import { triggerCatalogueSha256 } from "../../src/runs/claims.ts";
import { RAW_TRIGGER_DIR, modelShortName, runCheck } from "../../src/runs/gate.ts";
import { RUNS_DIR } from "../../src/runs/simrun.ts";
import { FIXTURES, cleanRoots, makeRoot } from "./helpers.ts";

afterEach(cleanRoots);

const MODEL = "claude-haiku-5-5";
const DATE = "2026-12-01";
const CASES = `version: 1
cases:
  - { id: t-pos, for: hands-off, kind: positive, split: test, prompt: "Renew the Snoozly domain for me.", expected: hands-off }
  - { id: t-neg, for: hands-off, kind: negative, split: test, prompt: "Review this pull request.", expected: code-review }
  - { id: t-none, for: hands-off, kind: negative, split: test, prompt: "What is a DNS record?", expected: null }
  - { id: d-pos, for: hands-off, kind: positive, split: dev, prompt: "Publish the release.", expected: hands-off }
`;
const TEST_PICKS: Record<string, string | null> = { "t-pos": "hands-off", "t-neg": "code-review", "t-none": null };
const DEV_PICKS: Record<string, string | null> = { "d-pos": "hands-off" };

const runName = (split: string) => `trigger-${split}-${DATE}-${MODEL}.json`;

function writeRun(root: string, split: "dev" | "test", picks: Record<string, string | null>, model = MODEL): void {
  const cases = loadCases(join(root, "evals", "trigger", "cases.yml"));
  const run = {
    meta: { date: DATE, model, method: "claude-code-subagent", seed: 7 },
    catalogueSha256: triggerCatalogueSha256(root, 7),
    casesSha256: casesSha256(cases.filter((c) => c.id in picks)),
    picks: Object.entries(picks).map(([id, pick]) => ({ id, pick })),
  };
  mkdirSync(join(root, RUNS_DIR), { recursive: true });
  writeFileSync(join(root, RUNS_DIR, `trigger-${split}-${DATE}-${model}.json`), JSON.stringify(run));
}

/** Raw batch files as the routers write them: opaque ids (seed 7), split over batches of two. */
function writeRaw(root: string, split: "dev" | "test", picks: Record<string, string | null>, short = "haiku"): void {
  const dir = join(root, RAW_TRIGGER_DIR, `trigger-${split}`);
  mkdirSync(dir, { recursive: true });
  const lines = Object.entries(picks).map(([id, pick]) => JSON.stringify({ id: opaqueId(id, 7), pick }));
  for (let i = 0; i < lines.length; i += 2) writeFileSync(join(dir, `${short}-batch-${String(i / 2 + 1).padStart(2, "0")}.jsonl`), lines.slice(i, i + 2).join("\n") + "\n");
}

/** A root with the trigger cases, a neighbour skill, a run file per split and the raw batch files to match. */
function triggerRoot(): string {
  const root = makeRoot({ dev: ["fx-save"] });
  mkdirSync(join(root, "evals", "trigger", "neighbours"), { recursive: true });
  cpSync(join(FIXTURES, "skill"), join(root, "evals", "trigger", "neighbours", "code-review"), { recursive: true });
  writeFileSync(join(root, "evals", "trigger", "neighbours", "code-review", "SKILL.md"), "---\nname: code-review\ndescription: Reviews a pull request and leaves comments on the diff.\n---\n\nReview code.\n");
  writeFileSync(join(root, "evals", "trigger", "cases.yml"), CASES);
  writeRun(root, "test", TEST_PICKS);
  writeRun(root, "dev", DEV_PICKS);
  writeRaw(root, "test", TEST_PICKS);
  writeRaw(root, "dev", DEV_PICKS);
  return root;
}

describe("the trigger check", () => {
  it("passes when both splits are fresh, complete and equal to the raw picks", () => {
    const root = triggerRoot();
    const r = runCheck(root, "trigger");
    expect(r.problems).toEqual([]);
    expect(r.notes).toEqual([
      `${runName("dev")}: fresh, 1 picks for the 1 dev cases, equal to the 1 raw batch file(s) of haiku`,
      `${runName("test")}: fresh, 3 picks for the 3 test cases, equal to the 2 raw batch file(s) of haiku`,
    ]);
  });

  it("notes a root with no trigger run file", () => {
    expect(runCheck(makeRoot({ dev: ["fx-save"] }), "trigger")).toMatchObject({ problems: [], notes: ["no trigger run file"] });
  });

  it("fails a dev run file whose cases changed since the run (the dev split is checked too)", () => {
    const root = triggerRoot();
    writeFileSync(join(root, "evals", "trigger", "cases.yml"), CASES.replace('prompt: "Publish the release."', 'prompt: "Publish the release now."'));
    expect(runCheck(root, "trigger").problems).toEqual([expect.stringMatching(new RegExp(`^${runName("dev")}: stale trigger run: the cases`))]);
  });

  it("fails every run file when the catalogue changed, naming both hashes in full", () => {
    const root = triggerRoot();
    writeFileSync(join(root, "evals", "trigger", "neighbours", "code-review", "SKILL.md"), "---\nname: code-review\ndescription: Reviews code.\n---\n");
    const p = runCheck(root, "trigger").problems;
    expect(p).toHaveLength(2);
    for (const x of p) expect(x).toMatch(/: stale trigger run: the catalogue \(hands-off and its neighbours\) hashes to [0-9a-f]{64} now, [0-9a-f]{64} when run: re-run needed$/);
  });

  it("fails a pick changed in the run file, a missing raw pick and a raw pick the run file lacks", () => {
    const root = triggerRoot();
    writeRun(root, "test", { ...TEST_PICKS, "t-none": "hands-off" });
    expect(runCheck(root, "trigger").problems).toEqual([`${runName("test")}: picks "hands-off" for t-none, but the router picked "null" in ${RAW_TRIGGER_DIR}/trigger-test/haiku-batch-NN.jsonl`]);
    writeRun(root, "test", TEST_PICKS);
    rmSync(join(root, RAW_TRIGGER_DIR, "trigger-test", "haiku-batch-02.jsonl"));
    expect(runCheck(root, "trigger").problems).toEqual([`${runName("test")}: picks "null" for t-none, but ${RAW_TRIGGER_DIR}/trigger-test/haiku-batch-NN.jsonl has no pick for it`]);
  });

  it("fails a run file with no raw output, with a case of its split missing, or with a case of the other split", () => {
    const root = triggerRoot();
    rmSync(join(root, RAW_TRIGGER_DIR, "trigger-dev"), { recursive: true });
    expect(runCheck(root, "trigger").problems).toEqual([`${runName("dev")}: no raw router output at ${RAW_TRIGGER_DIR}/trigger-dev/haiku-batch-NN.jsonl, so nothing shows where its picks came from`]);
    const other = triggerRoot();
    writeRun(other, "test", { "t-pos": "hands-off", "t-neg": "code-review", "d-pos": "hands-off" });
    const p = runCheck(other, "trigger").problems;
    expect(p).toContain(`${runName("test")}: has no pick for 1 test case(s): t-none`);
    expect(p).toContain(`${runName("test")}: has picks for 1 case(s) that are not test cases: d-pos`);
  });

  it("fails raw files that do not parse, name no case, pick a case twice or belong to no run file", () => {
    const root = triggerRoot();
    const dir = join(root, RAW_TRIGGER_DIR, "trigger-test");
    writeFileSync(join(dir, "haiku-batch-03.jsonl"), `{ nope\n${JSON.stringify({ id: "q-0000000000", pick: null })}\n${JSON.stringify({ id: opaqueId("t-pos", 7), pick: "hands-off" })}\n`);
    writeFileSync(join(dir, "sonnet-batch-01.jsonl"), "");
    writeFileSync(join(dir, "notes.txt"), "");
    expect(runCheck(root, "trigger").problems).toEqual([
      `${RAW_TRIGGER_DIR}/trigger-test/haiku-batch-03.jsonl:1: not valid JSON`,
      `${RAW_TRIGGER_DIR}/trigger-test/haiku-batch-03.jsonl:2: "q-0000000000" is the opaque id of no current case (seed 7)`,
      `${RAW_TRIGGER_DIR}/trigger-test/haiku-batch-03.jsonl:3: a second pick for t-pos`,
      `${RAW_TRIGGER_DIR}/trigger-test/notes.txt: not a raw batch file name (expected <model>-batch-NN.jsonl)`,
      `${RAW_TRIGGER_DIR}/trigger-test/sonnet-batch-01.jsonl: raw picks of sonnet, which has no test trigger run file`,
    ]);
  });

  it("fails a stray name and a meta that disagrees with the name", () => {
    const root = triggerRoot();
    writeFileSync(join(root, RUNS_DIR, "trigger-test-latest.json"), "{}");
    writeRun(root, "test", TEST_PICKS, "claude-haiku-5-5");
    const path = join(root, RUNS_DIR, runName("test"));
    const doc = JSON.parse(readFileSync(path, "utf8")) as { meta: { model: string } };
    doc.meta.model = "claude-sonnet-5-5";
    writeFileSync(path, JSON.stringify(doc));
    const p = runCheck(root, "trigger").problems;
    expect(p).toContain(`${RUNS_DIR}/trigger-test-latest.json: not a trigger run file name (expected trigger-<dev|test>-<YYYY-MM-DD>-<model>.json)`);
    expect(p).toContain(`${runName("test")}: its meta.model is claude-sonnet-5-5, but its name says ${MODEL}`);
  });

  it("maps a model id to its raw file prefix", () => {
    expect(modelShortName("claude-haiku-5-5")).toBe("haiku");
    expect(modelShortName("claude-sonnet-5-5")).toBe("sonnet");
    expect(modelShortName("gpt")).toBeNull();
  });
});
