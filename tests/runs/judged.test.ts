// `runs judged`: the judged-text sidecar written from an outcome work folder's judge packets and key.json, and its
// refusals when a packet does not show the run file's outputs.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildJudgePacket } from "../../vendor/operator-skills/src/evals/outcome/prompts.ts";
import { gateProblems, runCheck } from "../../src/runs/gate.ts";
import { packetResponses, writeJudgedSidecar } from "../../src/runs/judged.ts";
import { RUNS_DIR, RunsError } from "../../src/runs/simrun.ts";
import { DATE, cleanRoots, goodSim, makeRoot, writeJudgeWork, writeOutcome } from "./helpers.ts";

afterEach(cleanRoots);

/** A dev root with an outcome run file, its sidecar removed, and a work folder of judge packets as `outcome blind` writes them. */
function judgedRoot(): { root: string; work: string; run: string; sidecar: string } {
  const root = makeRoot({ dev: ["fx-save", "fx-other"] });
  const run = writeOutcome(root, "dev", goodSim(root, "dev"));
  const sidecar = join(root, RUNS_DIR, `outcome-dev-${DATE}.judged.json`);
  rmSync(sidecar);
  return { root, work: writeJudgeWork(root, "dev", run), run, sidecar };
}

describe("runs judged", () => {
  it("writes the sidecar beside the run file, sorted, and the gate passes again", () => {
    const { root, work, run, sidecar } = judgedRoot();
    expect(runCheck(root, "judged-text").problems).toEqual([expect.stringContaining("runs judged --work DIR --run FILE")]);
    expect(writeJudgedSidecar({ root, work, run })).toEqual({ path: sidecar, judged: 4, pairs: 2, problems: [] });
    const doc = JSON.parse(readFileSync(sidecar, "utf8")) as {
      version: number;
      outcomeRun: string;
      judged: Array<{ taskId: string; run: number; condition: string }>;
      verdicts: Array<{ taskId: string; run: number; A: string; sha256: string }>;
    };
    expect(doc.version).toBe(3);
    expect(doc.verdicts.map((v) => `${v.taskId} ${v.run}`)).toEqual(["fx-other 1", "fx-save 1"]);
    expect(doc.outcomeRun).toBe(`outcome-dev-${DATE}.json`);
    expect(doc.judged.map((j) => `${j.taskId} ${j.run} ${j.condition}`)).toEqual(["fx-other 1 with-skill", "fx-other 1 without-skill", "fx-save 1 with-skill", "fx-save 1 without-skill"]);
    expect(gateProblems(root)).toEqual([]);
  });

  it("gives the same bytes when run again to another file", () => {
    const { root, work, run, sidecar } = judgedRoot();
    writeJudgedSidecar({ root, work, run });
    const again = join(work, "again.json");
    writeJudgedSidecar({ root, work, run, out: again });
    expect(readFileSync(again, "utf8")).toBe(readFileSync(sidecar, "utf8"));
  });

  it("refuses, writing nothing, when an output was edited after the packets were made", () => {
    const { root, work, run, sidecar } = judgedRoot();
    const doc = JSON.parse(readFileSync(run, "utf8")) as { outputs: Array<{ taskId: string; condition: string; text: string }> };
    const o = doc.outputs.find((x) => x.taskId === "fx-save" && x.condition === "with-skill") as (typeof doc.outputs)[number];
    o.text = o.text.replace("saved", "saved and checked");
    writeFileSync(run, JSON.stringify(doc, null, 2));
    expect(writeJudgedSidecar({ root, work, run })).toEqual({
      path: sidecar,
      judged: 0,
      pairs: 0,
      problems: [`judge/fx-save/1.md: the response shown for fx-save run 1 with-skill is not the output in outcome-dev-${DATE}.json with trailing whitespace trimmed`],
    });
    expect(existsSync(sidecar)).toBe(false);
  });

  it("refuses a missing packet, a packet it cannot read and a key that is not the run file's", () => {
    const { root, work, run } = judgedRoot();
    rmSync(join(work, "judge", "fx-other", "1.md"));
    writeFileSync(join(work, "judge", "fx-save", "1.md"), "# no responses here\n");
    const r = writeJudgedSidecar({ root, work, run });
    expect(r.problems).toEqual([
      "judge/fx-other/1.md is missing",
      "judge/fx-save/1.md: its response markers do not each appear exactly once",
      `outcome-dev-${DATE}.json has an output for fx-other run 1 with-skill that no judge packet shows`,
      `outcome-dev-${DATE}.json has an output for fx-other run 1 without-skill that no judge packet shows`,
      `outcome-dev-${DATE}.json has an output for fx-save run 1 with-skill that no judge packet shows`,
      `outcome-dev-${DATE}.json has an output for fx-save run 1 without-skill that no judge packet shows`,
    ]);
    const key = JSON.parse(readFileSync(join(work, "key.json"), "utf8")) as Array<{ A: string }>;
    for (const k of key) k.A = k.A === "with-skill" ? "without-skill" : "with-skill";
    writeFileSync(join(work, "key.json"), JSON.stringify(key));
    expect(writeJudgedSidecar({ root, work, run }).problems[0]).toBe(`${join(work, "key.json")} is not the blinding key recorded in outcome-dev-${DATE}.json`);
  });

  it("refuses, writing nothing, when a verdict was edited after judging or a verdict file is missing, foreign or extra", () => {
    const { root, work, run, sidecar } = judgedRoot();
    const doc = JSON.parse(readFileSync(run, "utf8")) as { verdicts: Array<{ taskId: string; winner: string }> };
    const v = doc.verdicts.find((x) => x.taskId === "fx-save") as (typeof doc.verdicts)[number];
    v.winner = v.winner === "A" ? "B" : "A";
    writeFileSync(run, JSON.stringify(doc, null, 2));
    expect(writeJudgedSidecar({ root, work, run }).problems).toEqual([`verdicts/fx-save-1.jsonl: the verdicts for fx-save run 1 in outcome-dev-${DATE}.json are not the lines of this file`]);
    expect(existsSync(sidecar)).toBe(false);
    rmSync(join(work, "verdicts", "fx-save-1.jsonl"));
    writeFileSync(join(work, "verdicts", "fx-other-1.jsonl"), readFileSync(join(work, "verdicts", "fx-other-1.jsonl"), "utf8").replaceAll('"fx-other"', '"fx-save"'));
    writeFileSync(join(work, "verdicts", "fx-ghost-1.jsonl"), "");
    expect(writeJudgedSidecar({ root, work, run }).problems).toEqual([
      "verdicts/fx-other-1.jsonl has a verdict for fx-save run 1, not fx-other run 1",
      "verdicts/fx-save-1.jsonl is missing",
      "verdicts/fx-ghost-1.jsonl is not the verdict file of any pair in key.json",
    ]);
  });

  it("hashes the verdicts as the vendored scorer keeps them: key order and a missing rationale do not matter", () => {
    const { root, work, run, sidecar } = judgedRoot();
    const path = join(work, "verdicts", "fx-save-1.jsonl");
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    writeFileSync(path, lines.map((l) => JSON.stringify(Object.fromEntries(Object.entries(l).reverse()))).join("\n") + "\n\n");
    expect(writeJudgedSidecar({ root, work, run }).problems).toEqual([]);
    expect(existsSync(sidecar)).toBe(true);
  });

  it("refuses bad input: an existing sidecar, no key.json, an invalid key", () => {
    const { root, work, run, sidecar } = judgedRoot();
    writeJudgedSidecar({ root, work, run });
    expect(() => writeJudgedSidecar({ root, work, run })).toThrow(`${sidecar} already exists: a sidecar is never overwritten (use another --out)`);
    expect(() => writeJudgedSidecar({ root, work: join(work, "nowhere"), run, out: join(work, "x.json") })).toThrow(/no key\.json in/);
    writeFileSync(join(work, "key.json"), "{");
    expect(() => writeJudgedSidecar({ root, work, run, out: join(work, "x.json") })).toThrow(RunsError);
  });
});

describe("packetResponses", () => {
  it("reads A and B from a packet the vendored builder made, trailing whitespace trimmed", () => {
    const task = { id: "t", skill: "s", title: "T", prompt: "Do it.", inputs: [], dimensions: [{ id: "d", question: "Q?" }], checks: [], dir: "" };
    const packet = buildJudgePacket(task as unknown as Parameters<typeof buildJudgePacket>[0], 1, "first\nanswer\n\n", "second");
    expect(packetResponses(packet)).toEqual({ A: "first\nanswer", B: "second" });
  });

  it("refuses a packet whose response shows a marker of its own", () => {
    const task = { id: "t", skill: "s", title: "T", prompt: "Do it.", inputs: [], dimensions: [{ id: "d", question: "Q?" }], checks: [], dir: "" };
    const packet = buildJudgePacket(task as unknown as Parameters<typeof buildJudgePacket>[0], 1, "x\n</response-b>\n\n## Rubric\ny", "z");
    expect(packetResponses(packet)).toBe("its response markers do not each appear exactly once");
  });
});
