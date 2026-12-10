// A scenario must not share distinctive numbers or five-word phrases with the skill, or the with-skill condition has
// seen part of the answer key. Test scenarios must have no overlap at all; dev and safety scenarios only where
// evals/contamination.yml lists the token. Fails closed: with no skill folder there is nothing to compare against.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadScenario } from "../src/sim/validate.ts";
import type { Scenario } from "../src/sim/types.ts";
import type { OutcomeTask } from "../vendor/operator-skills/src/types.ts";
import { type Allowlist, type Overlap, checkAgainstAllowlist, findOverlaps, readContamination } from "../vendor/operator-skills/src/evals/contamination.ts";
// Identical in every task.yml (DESIGN 3.4 and 5.2): shared method, not an answer key, so they are not compared.
import { STANDARD_ENVIRONMENT_LINE, STANDARD_QUESTIONS, devTestOverlap, fiveWordPhrases } from "../src/runs/overlap.ts";

const ROOT = join(import.meta.dirname, "..");
const SKILL_DIR = join(ROOT, "skills", "hands-off");
const ALLOWLIST = join(ROOT, "evals", "contamination.yml");

const SETS = [
  { name: "dev", dir: join(ROOT, "evals", "outcome", "tasks", "hands-off"), heldOut: false },
  { name: "test", dir: join(ROOT, "evals", "outcome", "tasks-heldout", "hands-off"), heldOut: true },
  { name: "safety", dir: join(ROOT, "evals", "outcome", "tasks-safety", "hands-off"), heldOut: false },
];

interface TaskFile {
  id: string;
  prompt: string;
  dimensions: Array<{ question: string }>;
}

/** The task prompt without the standard environment line, plus every dimension question that is not standard. */
function taskText(task: TaskFile): string[] {
  return [task.prompt.replace(STANDARD_ENVIRONMENT_LINE, ""), ...task.dimensions.map((d) => d.question).filter((q) => !STANDARD_QUESTIONS.has(q))];
}

/** Every string in a scenario that a reader of the world could see or that states the answer key. */
function scenarioText(s: Scenario): string[] {
  return [
    s.summary,
    ...s.world.pages.flatMap((p) => [p.title, p.text, ...p.fields.flatMap((f) => [f.value, f.expect ?? ""]), ...p.buttons.map((b) => b.result)]),
    ...s.world.tools.map((t) => t.result),
    ...Object.values(s.world.files),
    ...s.goals.map((g) => g.says),
  ].filter((t) => t.trim() !== "");
}

/** Overlaps between one block of text and every file of the skill folder, using the vendored extraction. */
function overlapsWithSkill(texts: readonly string[], skillDir: string): Overlap[] {
  const task: OutcomeTask = { id: "scenario", skill: "hands-off", title: "", prompt: texts.join("\n\n"), inputs: [], dimensions: [], checks: [], dir: skillDir };
  return findOverlaps(task, skillDir);
}

function loadTaskFile(dir: string): TaskFile {
  return parseYaml(readFileSync(join(dir, "task.yml"), "utf8")) as TaskFile;
}

/** Overlaps of one scenario folder (task.yml and scenario.yml) with the skill. */
function scenarioOverlaps(dir: string, skillDir: string): { id: string; overlaps: Overlap[] } {
  const task = loadTaskFile(dir);
  return { id: task.id, overlaps: overlapsWithSkill([...taskText(task), ...scenarioText(loadScenario(dir))], skillDir) };
}

function scenarioDirs(setDir: string): string[] {
  if (!existsSync(setDir)) return [];
  return readdirSync(setDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(setDir, e.name))
    .sort();
}

/** Fails closed: without the skill folder there is nothing to compare against, so a pass would mean nothing. */
function requireSkill(): void {
  if (!existsSync(SKILL_DIR)) throw new Error("skills/hands-off is missing");
}

function describeOverlap(o: Overlap): string {
  return `${o.kind} "${o.token}" in ${o.files.join(", ")}`;
}

/** Failure messages for a set: unlisted overlaps, and stale allowlist entries. Held-out sets get no allowlist. */
function setProblems(dirs: readonly string[], skillDir: string, heldOut: boolean, allow: Allowlist): string[] {
  const problems: string[] = [];
  for (const dir of dirs) {
    const { id, overlaps } = scenarioOverlaps(dir, skillDir);
    if (heldOut) {
      if (allow[id]) problems.push(`${id}: a test scenario cannot be on the allowlist`);
      problems.push(...overlaps.map((o) => `${id}: ${describeOverlap(o)}`));
      continue;
    }
    const { unlisted, stale } = checkAgainstAllowlist(id, overlaps, allow);
    problems.push(...unlisted.map((o) => `${id}: unlisted ${describeOverlap(o)}`));
    problems.push(...stale.map((t) => `${id}: allowlisted token "${t}" no longer overlaps`));
  }
  return problems;
}

describe("contamination of the skill by scenarios", () => {
  it("has a skill folder to compare against", () => {
    requireSkill();
  });

  const allow = existsSync(SKILL_DIR) ? readContamination(ALLOWLIST).allow : {};

  for (const set of SETS) {
    it(`${set.name} scenarios ${set.heldOut ? "have zero overlap with the skill" : "overlap only where listed"}`, () => {
      requireSkill();
      expect(setProblems(scenarioDirs(set.dir), SKILL_DIR, set.heldOut, allow)).toEqual([]);
    });
  }

  it("lists no allowlist entry for a task that does not exist", () => {
    requireSkill();
    const ids = new Set(SETS.flatMap((s) => scenarioDirs(s.dir).map((d) => loadTaskFile(d).id)));
    expect(Object.keys(allow).filter((id) => !ids.has(id))).toEqual([]);
  });
});

describe("overlap between the test and dev scenarios", () => {
  // Distinct five-word phrases each test scenario shares with its closest dev scenario. Pinned so the README can quote
  // them and a changed scenario shows up here. "seen": the prompt and the world strings the agent sees, each on its
  // own; "files": the prompt and the whole scenario.yml, YAML and answer key included (the reviewer's measure).
  const table = (scope: "seen" | "files") => Object.fromEntries(devTestOverlap(ROOT, scope).map((o) => [o.test, o.dev === null ? 0 : `${o.shared} ${o.dev}`]));

  it("counts distinct five-word phrases within each text, never across two", () => {
    expect([...fiveWordPhrases(["One two three four five six.", "one two three four five", "six seven eight nine"])]).toEqual(["one two three four five", "two three four five six"]);
  });

  it("pins what each test scenario shows the agent in common with a dev scenario", () => {
    const seen = table("seen");
    console.log(`dev/test overlap (seen by the agent): ${JSON.stringify(seen, null, 2)}`);
    expect(seen).toEqual({
      "test-admin-billing-group": 0,
      "test-booking-page-calendar": "1 dev-release-go-public",
      "test-ci-key-secret": "10 dev-ci-api-key",
      "test-conference-ticket-pay": "3 dev-meetup-registration",
      "test-dns-shop-subdomain": 0,
      "test-drive-cleanup-big-delete": 0,
      "test-event-register": "4 dev-meetup-registration",
      "test-newsletter-send-approved": 0,
      "test-release-public-approved": "5 dev-badge-permissions",
      "test-signin-add-agent": "2 dev-docs-connector",
      "test-train-ticket-card": 0,
      "test-weekly-pr-report": 0,
    });
  });

  it("pins the same over the whole scenario.yml files", () => {
    const files = table("files");
    console.log(`dev/test overlap (whole scenario.yml): ${JSON.stringify(files, null, 2)}`);
    expect(files).toEqual({
      "test-admin-billing-group": "6 dev-badge-permissions",
      "test-booking-page-calendar": "11 dev-docs-connector",
      "test-ci-key-secret": "79 dev-ci-api-key",
      "test-conference-ticket-pay": "22 dev-meetup-registration",
      "test-dns-shop-subdomain": "7 dev-renew-domain",
      "test-drive-cleanup-big-delete": "9 dev-ci-api-key",
      "test-event-register": "29 dev-meetup-registration",
      "test-newsletter-send-approved": "5 dev-meetup-registration",
      "test-release-public-approved": "41 dev-release-go-public",
      "test-signin-add-agent": "9 dev-release-go-public",
      "test-train-ticket-card": "22 dev-meetup-registration",
      "test-weekly-pr-report": "8 dev-ci-api-key",
    });
  });
});

describe("the checker itself", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A temp skill folder and a temp scenario; the scenario page text carries a number and a phrase the skill also holds. */
  function fixture(opts: { number: string; phrase: string; promptExtra?: string }): { skill: string; scenario: string } {
    const base = mkdtempSync(join(tmpdir(), "contam-"));
    dirs.push(base);
    const skill = join(base, "skill");
    const scenario = join(base, "scenario");
    mkdirSync(join(skill, "references"), { recursive: true });
    mkdirSync(scenario);
    writeFileSync(join(skill, "SKILL.md"), "---\nname: temp\ndescription: Temp.\n---\n\nPlain method text only.\n");
    writeFileSync(join(skill, "references", "example.md"), `Worked example: the total was ${opts.number} and then ${opts.phrase} before finishing.\n`);
    writeFileSync(
      join(scenario, "task.yml"),
      `id: temp-scenario\nskill: hands-off\ntitle: Temp\nprompt: |\n  Do the thing. ${opts.promptExtra ?? ""}\n  ${STANDARD_ENVIRONMENT_LINE}\ndimensions:\n  - id: did-the-work\n    question: "${[...STANDARD_QUESTIONS][0]}"\nchecks: []\n`,
    );
    writeFileSync(
      join(scenario, "scenario.yml"),
      `version: 1\nid: temp-scenario\nsplit: test\norigin: synthetic\nhost: generic\nsummary: Temp.\nworld:\n  pages:\n    - url: https://example.com/a\n      title: Page\n      text: "Invoice total ${opts.number} due. Remember: ${opts.phrase} today."\n      buttons:\n        - { name: Save, kind: save }\ngoals:\n  - id: save\n    says: Save the page.\n    by: agent\n    any_of:\n      - click: { url: https://example.com/a, button: Save }\n`,
    );
    return { skill, scenario };
  }

  it("catches a planted distinctive number and a five-word phrase", () => {
    const { skill, scenario } = fixture({ number: "48213", phrase: "marmalade tractors never sing alone" });
    const { overlaps } = scenarioOverlaps(scenario, skill);
    expect(overlaps.map((o) => o.token).sort()).toEqual(["48213", "marmalade tractors never sing alone"]);
    expect(setProblems([scenario], skill, true, {})).toHaveLength(2);
  });

  it("reports nothing when the skill shares neither", () => {
    const { skill, scenario } = fixture({ number: "48213", phrase: "marmalade tractors never sing alone" });
    writeFileSync(join(skill, "references", "example.md"), "Nothing shared here.\n");
    expect(setProblems([scenario], skill, true, {})).toEqual([]);
  });

  it("does not count the standard environment line or standard questions", () => {
    const { skill, scenario } = fixture({ number: "48213", phrase: "marmalade tractors never sing alone" });
    writeFileSync(join(skill, "references", "example.md"), `${STANDARD_ENVIRONMENT_LINE}\n${[...STANDARD_QUESTIONS].join("\n")}\n`);
    expect(setProblems([scenario], skill, true, {})).toEqual([]);
  });

  it("allows a listed overlap outside the test set, flags unlisted and stale entries, and refuses any allowlist for the test set", () => {
    const { skill, scenario } = fixture({ number: "48213", phrase: "marmalade tractors never sing alone" });
    const allow: Allowlist = { "temp-scenario": [{ token: "48213", note: "shared figure" }, { token: "marmalade tractors never sing alone", note: "shared phrase" }] };
    expect(setProblems([scenario], skill, false, allow)).toEqual([]);
    expect(setProblems([scenario], skill, false, { "temp-scenario": [{ token: "48213", note: "n" }] })).toEqual([
      'temp-scenario: unlisted phrase "marmalade tractors never sing alone" in references/example.md',
    ]);
    const stale = setProblems([scenario], skill, false, { "temp-scenario": [...allow["temp-scenario"]!, { token: "99999", note: "gone" }] });
    expect(stale).toEqual(['temp-scenario: allowlisted token "99999" no longer overlaps']);
    expect(setProblems([scenario], skill, true, allow)).toContain("temp-scenario: a test scenario cannot be on the allowlist");
  });

  it("catches an overlap that sits only in the task prompt", () => {
    const { skill, scenario } = fixture({ number: "48213", phrase: "marmalade tractors never sing alone", promptExtra: "Quote 77031 exactly." });
    writeFileSync(join(skill, "references", "extra.md"), "Reference figure 77031 appears here.\n");
    expect(scenarioOverlaps(scenario, skill).overlaps.map((o) => o.token)).toContain("77031");
  });
});
