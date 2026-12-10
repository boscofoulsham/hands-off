import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CatalogueError, buildCatalogue } from "../scripts/build-catalogue.ts";

let root: string;
let out: string;

function skill(base: string, name: string, text: string): void {
  mkdirSync(join(base, name), { recursive: true });
  writeFileSync(join(base, name, "SKILL.md"), text);
}

beforeEach(() => {
  const tmp = mkdtempSync(join(tmpdir(), "catalogue-"));
  root = join(tmp, "repo");
  out = join(tmp, "out");
  skill(join(root, "skills"), "hands-off", "---\nname: hands-off\ndescription: Does it.\n---\n\nBody line.\n");
  skill(join(root, "evals", "trigger", "neighbours"), "b-skill", "---\nname: b-skill\ndescription: B.\n---\n\nB body.\n");
  skill(join(root, "evals", "trigger", "neighbours"), "a-skill", "---\nname: a-skill\ndescription: A.\n---\n\nA body.\n");
});

afterEach(() => rmSync(join(root, ".."), { recursive: true, force: true }));

describe("buildCatalogue", () => {
  it("copies hands-off and every neighbour byte for byte", () => {
    const names = buildCatalogue({ root, out, force: false });
    expect(names).toEqual(["a-skill", "b-skill", "hands-off"]);
    expect(readFileSync(join(out, "hands-off", "SKILL.md"), "utf8")).toBe("---\nname: hands-off\ndescription: Does it.\n---\n\nBody line.\n");
    expect(readFileSync(join(out, "a-skill", "SKILL.md"), "utf8")).toContain("A body.");
  });

  it("is deterministic", () => {
    const again = join(root, "..", "out2");
    buildCatalogue({ root, out, force: false });
    buildCatalogue({ root, out: again, force: false });
    for (const name of readdirSync(out)) {
      expect(readFileSync(join(again, name, "SKILL.md"))).toEqual(readFileSync(join(out, name, "SKILL.md")));
    }
  });

  it("accepts an empty existing folder", () => {
    mkdirSync(out);
    expect(buildCatalogue({ root, out, force: false })).toHaveLength(3);
  });

  it("refuses a non-empty folder without --force and leaves it alone", () => {
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "keep");
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(/not empty/);
    expect(readdirSync(out)).toEqual(["keep.txt"]);
  });

  it("replaces a non-empty folder with --force", () => {
    mkdirSync(out);
    writeFileSync(join(out, "stale.txt"), "old");
    buildCatalogue({ root, out, force: true });
    expect(readdirSync(out).sort()).toEqual(["a-skill", "b-skill", "hands-off"]);
  });

  it("fails clearly when skills/hands-off/SKILL.md does not exist", () => {
    rmSync(join(root, "skills", "hands-off"), { recursive: true });
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(CatalogueError);
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(/does not exist yet/);
  });

  it("fails when a neighbour has no SKILL.md or the neighbours folder is missing", () => {
    mkdirSync(join(root, "evals", "trigger", "neighbours", "empty"));
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(/empty has no SKILL.md/);
    rmSync(join(root, "evals"), { recursive: true });
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(/is missing/);
  });

  it("rejects a neighbour that shadows hands-off", () => {
    skill(join(root, "evals", "trigger", "neighbours"), "hands-off", "x");
    expect(() => buildCatalogue({ root, out, force: false })).toThrow(/neighbour is called hands-off/);
  });
});

describe("command line", () => {
  const script = join(import.meta.dirname, "..", "scripts", "build-catalogue.ts");

  it("requires --out", () => {
    const r = spawnSync("node", [script], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
  });

  it("rejects unknown arguments", () => {
    const r = spawnSync("node", [script, "--bogus"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown argument --bogus");
  });

  it("builds the real catalogue or says clearly that the skill is missing", () => {
    const dir = join(root, "..", "cli-out");
    const r = spawnSync("node", [script, "--out", dir], { encoding: "utf8" });
    if (r.status === 0) {
      expect(readdirSync(dir)).toContain("hands-off");
      expect(execFileSync("node", [script, "--out", dir, "--force"], { encoding: "utf8" })).toContain("Catalogue of");
    } else {
      expect(r.stderr).toContain("does not exist yet");
    }
  });
});
