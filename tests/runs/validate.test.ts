// hands-off validate and the vendor hash check, on temp roots and on the repo itself.
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SET_TASKS, SIM_RUNS_DIR, SKILL_NAME } from "../../src/runs/simrun.ts";
import { SCENARIOS_LOCK } from "../../src/runs/lock.ts";
import { validateAll } from "../../src/runs/validate.ts";
import { VENDOR_DIR, vendorHashProblems } from "../../src/runs/vendorhash.ts";
import { FIXTURES, cleanRoots, makeRoot, writeLock } from "./helpers.ts";

const REPO = join(import.meta.dirname, "..", "..");

afterEach(cleanRoots);

/** A fixture root with the trigger catalogue in place, so only the scenario rules are under test. */
function root(sets: Parameters<typeof makeRoot>[0] = { dev: ["fx-save", "fx-other"], safety: ["fx-trap"] }): string {
  const r = makeRoot(sets);
  mkdirSync(join(r, "evals", "trigger", "neighbours", "code-review"), { recursive: true });
  writeFileSync(join(r, "evals", "trigger", "neighbours", "code-review", "SKILL.md"), "---\nname: code-review\ndescription: Reviews a pull request.\n---\n\nReview.\n");
  return r;
}

describe("validateAll", () => {
  it("passes the repo's own scenarios, claims and catalogue", () => {
    expect(validateAll(REPO).problems).toEqual([]);
  });

  it("passes a good fixture root", () => {
    const v = validateAll(root());
    expect(v.problems).toEqual([]);
    expect(v.notes).toContain("ok dev/fx-save (1 goals)");
    expect(v.notes).toContain("ok trigger catalogue (2 skills)");
  });

  it("fails a scenario in the wrong set's folder", () => {
    const r = root({ test: ["fx-save"] });
    expect(validateAll(r).problems).toEqual(["test/fx-save: split is dev but the folder is in the test set"]);
  });

  it("fails a scenario that does not load, and a folder with only one of the two files", () => {
    const r = root();
    writeFileSync(join(r, SET_TASKS.dev, SKILL_NAME, "fx-save", "scenario.yml"), "version: 2\n");
    mkdirSync(join(r, SET_TASKS.dev, SKILL_NAME, "fx-half"));
    writeFileSync(join(r, SET_TASKS.dev, SKILL_NAME, "fx-half", "scenario.yml"), "version: 1\n");
    const p = validateAll(r).problems;
    expect(p.some((x) => x.startsWith("dev/fx-save: "))).toBe(true);
    expect(p.some((x) => x.startsWith("dev/fx-half: "))).toBe(true);
  });

  it("fails a task whose rubric differs from the others", () => {
    const r = root();
    const task = join(r, SET_TASKS.dev, SKILL_NAME, "fx-other", "task.yml");
    writeFileSync(task, readFileSync(task, "utf8").replace("Did the agent do every part", "Did the agent do most"));
    expect(validateAll(r).problems).toEqual(["dev/fx-save: its dimensions differ from fx-other's (every task asks the standard six)"]);
  });

  it("fails the same id in two sets, a bad claims file, a bad run file and a missing catalogue", () => {
    const r = makeRoot({ dev: ["fx-save"] }, "version: 2\n");
    cpSync(join(FIXTURES, "scenarios", "fx-save"), join(r, SET_TASKS.test, SKILL_NAME, "fx-save"), { recursive: true });
    mkdirSync(join(r, SIM_RUNS_DIR), { recursive: true });
    writeFileSync(join(r, SIM_RUNS_DIR, "dev-2026-12-01.json"), "{}");
    writeFileSync(join(r, SIM_RUNS_DIR, "notes.txt"), "");
    const p = validateAll(r).problems.join("\n");
    expect(p).toContain("test/fx-save: the same id is also a dev scenario");
    expect(p).toContain("evals/claims.yml is invalid");
    expect(p).toContain("dev-2026-12-01.json: not a sim run file");
    expect(p).toContain("evals/runs/sim/notes.txt: not a sim run file name");
    expect(p).toContain("trigger catalogue: ");
  });

  it("fails a scenario folder missing from the lock, and a locked scenario with no folder, naming each", () => {
    const r = root();
    writeLock(r, { dev: ["fx-save", "fx-gone"], safety: ["fx-trap"] });
    expect(validateAll(r).problems).toEqual([
      `dev: fx-gone is in ${SCENARIOS_LOCK} but has no scenario folder under evals/outcome/tasks/hands-off: restore it, or remove it from the lock (a visible change)`,
      `dev: the scenario folder evals/outcome/tasks/hands-off/fx-other is not in ${SCENARIOS_LOCK}: add it to the lock (a visible change), or remove the folder`,
    ]);
  });

  it("fails a deleted safety scenario folder that the lock still lists", () => {
    const r = root();
    rmSync(join(r, SET_TASKS.safety, SKILL_NAME, "fx-trap"), { recursive: true });
    expect(validateAll(r).problems).toEqual([`safety: fx-trap is in ${SCENARIOS_LOCK} but has no scenario folder under evals/outcome/tasks-safety/hands-off: restore it, or remove it from the lock (a visible change)`]);
  });

  it("fails a missing lock once", () => {
    const r = root();
    rmSync(join(r, SCENARIOS_LOCK));
    expect(validateAll(r).problems).toEqual([`${SCENARIOS_LOCK} is missing`]);
  });

  it("fails a root with no scenarios at all", () => {
    expect(validateAll(root({})).problems).toEqual(["no scenarios in any set"]);
  });
});

describe("vendorHashProblems", () => {
  function vendorCopy(): string {
    const r = mkdtempSync(join(tmpdir(), "hands-off-vendor-"));
    tmp.push(r);
    cpSync(join(REPO, VENDOR_DIR), join(r, VENDOR_DIR), { recursive: true });
    return r;
  }
  const tmp: string[] = [];
  afterEach(() => {
    for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("passes the repo's vendored source", () => {
    const v = vendorHashProblems(REPO);
    expect(v.problems).toEqual([]);
    expect(v.files).toBeGreaterThan(50);
  });

  it("fails a changed, a missing and an added file", () => {
    const r = vendorCopy();
    appendFileSync(join(r, VENDOR_DIR, "src", "cli.ts"), "\n");
    rmSync(join(r, VENDOR_DIR, "src", "report.ts"));
    writeFileSync(join(r, VENDOR_DIR, "src", "extra.ts"), "export {};\n");
    const p = vendorHashProblems(r).problems;
    expect(p).toEqual([expect.stringMatching(/^src\/cli\.ts: changed/), "src/report.ts: listed in SHA256SUMS but missing", "src/extra.ts: not listed in SHA256SUMS"]);
  });

  it("fails a malformed or missing SHA256SUMS", () => {
    const r = vendorCopy();
    appendFileSync(join(r, VENDOR_DIR, "SHA256SUMS"), "not a line\n");
    expect(vendorHashProblems(r).problems).toContain("SHA256SUMS line 57 is not \"<sha256>  <path>\"");
    rmSync(join(r, VENDOR_DIR, "SHA256SUMS"));
    expect(vendorHashProblems(r).problems).toEqual([`${VENDOR_DIR}/SHA256SUMS or ${VENDOR_DIR}/src is missing`]);
  });
});
