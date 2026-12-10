// The vendored operator-skills source must stay exactly as released: any extra, missing or changed file fails here.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const VENDOR = join(import.meta.dirname, "..", "vendor", "operator-skills");

/** Parses `sha256sum` output: "<hash>  <path>" per line, paths relative to the vendor folder. */
function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (!m) throw new Error(`SHA256SUMS line ${i + 1} is not "<sha256>  <path>"`);
    const [, hash, path] = m as unknown as [string, string, string];
    if (sums.has(path)) throw new Error(`SHA256SUMS lists ${path} twice`);
    sums.set(path, hash);
  }
  return sums;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

/** sha256 of every file under `<base>/src`, keyed by path relative to `base` with forward slashes. */
function hashTree(base: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of filesUnder(join(base, "src")).sort()) {
    out.set(relative(base, file).split(sep).join("/"), createHash("sha256").update(readFileSync(file)).digest("hex"));
  }
  return out;
}

/** One line per difference, each naming the file. Empty when the tree matches the sums exactly. */
function differences(expected: Map<string, string>, actual: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, hash] of expected) {
    const have = actual.get(path);
    if (have === undefined) out.push(`missing: ${path}`);
    else if (have !== hash) out.push(`changed: ${path}`);
  }
  for (const path of actual.keys()) if (!expected.has(path)) out.push(`extra: ${path}`);
  return out.sort();
}

describe("vendored operator-skills", () => {
  it("matches SHA256SUMS exactly: no extra, missing or changed file", () => {
    const expected = parseSums(readFileSync(join(VENDOR, "SHA256SUMS"), "utf8"));
    expect(expected.size).toBeGreaterThan(0);
    expect(differences(expected, hashTree(VENDOR))).toEqual([]);
  });

  it("ships the licence and the vendoring record", () => {
    expect(readFileSync(join(VENDOR, "LICENSE"), "utf8")).toContain("MIT License");
    expect(readFileSync(join(VENDOR, "VENDORED.md"), "utf8")).toContain("3f66e82388e70abf6256c41d881d6bc44c2f6e07");
  });
});

describe("the checker itself", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function tree(files: Record<string, string>): string {
    const base = mkdtempSync(join(tmpdir(), "vendor-"));
    dirs.push(base);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), text);
    }
    return base;
  }
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");

  it("reports a changed, a missing and an extra file by name", () => {
    const base = tree({ "src/a.ts": "A2", "src/sub/c.ts": "C" });
    const expected = new Map([
      ["src/a.ts", sha("A")],
      ["src/b.ts", sha("B")],
    ]);
    expect(differences(expected, hashTree(base))).toEqual(["changed: src/a.ts", "extra: src/sub/c.ts", "missing: src/b.ts"]);
  });

  it("reports nothing for a matching tree", () => {
    const base = tree({ "src/a.ts": "A", "src/sub/b.ts": "B" });
    expect(differences(new Map([["src/a.ts", sha("A")], ["src/sub/b.ts", sha("B")]]), hashTree(base))).toEqual([]);
  });

  it("rejects a malformed or duplicated sums file", () => {
    expect(() => parseSums("not a sum\n")).toThrow(/line 1/);
    const line = `${sha("A")}  src/a.ts`;
    expect(() => parseSums(`${line}\n${line}\n`)).toThrow(/twice/);
    expect(parseSums(`${line}\n\n`).get("src/a.ts")).toBe(sha("A"));
  });
});
