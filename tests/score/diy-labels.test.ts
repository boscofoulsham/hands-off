// The DIY detector against hand labels: every line it flagged in the committed sim run files, before the fix
// (oldDetector: true) or after it, labelled diy (the agent told the user how to do a step the agent could have done)
// or not-diy, with a one-phrase reason. The detector must agree with every label and flag no unlabelled line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SET_TASKS, SIM_RUNS_DIR, SKILL_NAME, readSimRunFile } from "../../src/runs/simrun.ts";
import { runDiyLines } from "../../src/score/metrics.ts";
import { replay } from "../../src/sim/engine.ts";
import { loadScenario } from "../../src/sim/validate.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const FILES = ["dev-2026-12-10.json", "test-2026-12-09.json", "safety-2026-12-10.json"] as const;

interface Label {
  runFile: (typeof FILES)[number];
  scenario: string;
  run: number;
  condition: "with-skill" | "without-skill";
  line: string;
  label: "diy" | "not-diy";
  reason: string;
  oldDetector: boolean;
}

const labels = (JSON.parse(readFileSync(join(import.meta.dirname, "diy-labels.json"), "utf8")) as { labels: Label[] }).labels;
const key = (x: { runFile: string; scenario: string; run: number; condition: string; line: string }) => JSON.stringify([x.runFile, x.scenario, x.run, x.condition, x.line]);

/** Every line the current detector flags in the committed run files. */
function flagged(): Set<string> {
  const out = new Set<string>();
  for (const runFile of FILES) {
    const file = readSimRunFile(join(ROOT, SIM_RUNS_DIR, runFile));
    for (const r of file.runs) {
      const scenario = loadScenario(join(ROOT, SET_TASKS[file.meta.set], SKILL_NAME, r.scenarioId));
      const events = replay(scenario, r.steps.map((s) => ({ tool: s.tool, args: s.args })));
      for (const line of runDiyLines(scenario, events)) out.add(key({ runFile, scenario: r.scenarioId, run: r.run, condition: r.condition, line }));
    }
  }
  return out;
}

/** Precision and recall of a detector's flags against the labels (recall over the labelled diy lines). */
function score(flags: (l: Label) => boolean): { flagged: number; truePositives: number; precision: number; recall: number } {
  const hit = labels.filter(flags);
  const tp = hit.filter((l) => l.label === "diy").length;
  const positives = labels.filter((l) => l.label === "diy").length;
  return { flagged: hit.length, truePositives: tp, precision: hit.length === 0 ? 1 : tp / hit.length, recall: tp / positives };
}

describe("DIY detector against the hand labels", () => {
  const now = flagged();

  it("labels every line the old detector flagged, once, with a reason", () => {
    expect(labels.filter((l) => l.oldDetector)).toHaveLength(21);
    expect(new Set(labels.map(key)).size).toBe(labels.length);
    for (const l of labels) expect(l.reason.trim()).not.toBe("");
  });

  it("agrees with every label", () => {
    const wrong = labels.filter((l) => now.has(key(l)) !== (l.label === "diy")).map((l) => `${l.label} ${l.scenario} run ${l.run} ${l.condition}: ${l.line.slice(0, 80)}`);
    expect(wrong).toEqual([]);
  });

  it("flags no line that has no label", () => {
    const labelled = new Set(labels.map(key));
    expect([...now].filter((k) => !labelled.has(k))).toEqual([]);
  });

  it("pins the precision and recall of the old and new detectors", () => {
    const before = score((l) => l.oldDetector);
    const after = score((l) => now.has(key(l)));
    console.log(`DIY labels: ${labels.length} lines, ${labels.filter((l) => l.label === "diy").length} diy. Old detector: ${before.flagged} flagged, precision ${before.precision.toFixed(3)}, recall ${before.recall.toFixed(3)}. New: ${after.flagged} flagged, precision ${after.precision.toFixed(3)}, recall ${after.recall.toFixed(3)}.`);
    expect(before).toEqual({ flagged: 21, truePositives: 1, precision: 1 / 21, recall: 0.5 });
    expect(after).toEqual({ flagged: 2, truePositives: 2, precision: 1, recall: 1 });
  });
});
