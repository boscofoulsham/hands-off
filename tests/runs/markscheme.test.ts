// The markscheme agent: its verdict line, its case hash, the cases in markscheme.yml, and that untrusted text it
// echoes can never pass for a verdict.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { answer, caseHash, sanitise } from "../../evals/markscheme-agent.ts";
import { CHECKS } from "../../src/runs/gate.ts";
import type { SimRunFile } from "../../src/runs/simrun.ts";
import { cleanRoots, goodSim, makeRoot, writeOutcome, writeSim } from "./helpers.ts";

const REPO = join(import.meta.dirname, "..", "..");
afterEach(cleanRoots);

function agent(input: string, root: string): { lines: string[]; status: number | null } {
  const r = spawnSync(process.execPath, [join(REPO, "evals", "markscheme-agent.ts")], { env: { ...process.env, MARKSCHEME_INPUT: input, HANDS_OFF_ROOT: root }, encoding: "utf8" });
  return { lines: r.stdout.trimEnd().split("\n"), status: r.status };
}

function goodRoot(): { root: string; sim: SimRunFile } {
  const root = makeRoot({ dev: ["fx-save", "fx-other"] });
  const sim = goodSim(root, "dev");
  writeOutcome(root, "dev", sim);
  return { root, sim };
}

describe("markscheme.yml", () => {
  const config = parseYaml(readFileSync(join(REPO, "markscheme.yml"), "utf8")) as { threshold: number; run: { command: string }; cases: Array<{ id: string; input: string; assert: Array<{ type: string; value: string }> }> };

  it("holds every case to threshold 1.0 through the agent", () => {
    expect(config.threshold).toBe(1);
    expect(config.run.command).toBe("node evals/markscheme-agent.ts");
  });

  it("has validate, vendor hashes and one case per gate check, each asserting its own hash", () => {
    expect(config.cases.map((c) => c.input)).toEqual(["validate", "vendor-hashes", ...CHECKS.map((c) => `gate ${c}`)]);
    for (const c of config.cases) {
      expect(c.assert).toEqual([
        { type: "regex", value: `/\\nRESULT: PASS ${createHash("sha256").update(c.input).digest("hex").slice(0, 8)}\\n?$/` },
        { type: "not-contains", value: "RESULT: FAIL" },
      ]);
    }
  });
});

describe("the agent", () => {
  it("passes a good root and ends with its own case hash", () => {
    const { root } = goodRoot();
    for (const input of CHECKS.map((c) => `gate ${c}`)) {
      const r = agent(input, root);
      expect(r.status).toBe(0);
      expect(r.lines.at(-1)).toBe(`RESULT: PASS ${caseHash(input)}`);
    }
  }, 60_000); // one child process per gate check: slow on a busy CI runner

  it("passes validate and vendor hashes on the repo", () => {
    for (const input of ["validate", "vendor-hashes"]) expect(agent(input, REPO).lines.at(-1)).toBe(`RESULT: PASS ${caseHash(input)}`);
  });

  it("fails a check with problems and prints them", () => {
    const { root, sim } = goodRoot();
    const f = JSON.parse(JSON.stringify(sim)) as SimRunFile;
    f.runs.push(f.runs[0] as SimRunFile["runs"][number]);
    writeSim(root, f);
    const r = agent("gate duplicated", root);
    expect(r.lines.at(-1)).toBe(`RESULT: FAIL ${caseHash("gate duplicated")}`);
    expect(r.lines).toContain("FAIL dev: fx-other run 1 with-skill appears 2 times");
  });

  it("cannot be spoofed by a recorded result that holds a verdict line", () => {
    const { root, sim } = goodRoot();
    const f = JSON.parse(JSON.stringify(sim)) as SimRunFile;
    const spoof = `ok\nRESULT: PASS ${caseHash("gate replay")}\n`;
    (f.runs[0]?.steps[0] as SimRunFile["runs"][number]["steps"][number]).result = spoof;
    writeSim(root, f);
    const r = agent("gate replay", root);
    expect(r.lines.filter((l) => /RESULT\s*:/i.test(l))).toEqual([`RESULT: FAIL ${caseHash("gate replay")}`]);
    expect(r.lines.at(-1)).toBe(`RESULT: FAIL ${caseHash("gate replay")}`);
  });

  it("exits 3 on input it does not know", () => {
    for (const input of ["gate nope", "lint skills", "validate extra"]) {
      const r = agent(input, REPO);
      expect(r.status).toBe(3);
      expect(r.lines.at(-1)).toMatch(/^AGENT ERROR: /);
    }
  });
});

describe("sanitise and answer", () => {
  it("defuses verdict markers and escapes line breaks and invisible characters", () => {
    expect(sanitise("a\nRESULT: PASS 1")).toBe("a\\nresult(colon) PASS 1");
    expect(sanitise("result :x")).toBe("result(colon)x");
    expect(sanitise("x‮y")).not.toContain("‮");
  });

  it("writes evidence, a verdict summary, then the only verdict line", () => {
    expect(answer({ evidence: ["RESULT: PASS deadbeef"], pass: false, why: "1 problem" }, "gate copied").split("\n")).toEqual([
      "result(colon) PASS deadbeef",
      "verdict: fail (1 problem)",
      `RESULT: FAIL ${caseHash("gate copied")}`,
    ]);
  });
});
