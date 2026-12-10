// Builds the skill catalogue folder the vendored trigger harness reads: hands-off plus every neighbour, one
// <name>/SKILL.md each. Files are copied byte for byte, so the same inputs always give the same folder.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "hands-off";

export class CatalogueError extends Error {}

export interface CatalogueOptions {
  /** Repo root holding skills/ and evals/trigger/neighbours/. */
  root: string;
  out: string;
  force: boolean;
}

/** Names of the neighbour skills, sorted, each of which must hold a SKILL.md. */
function neighbourNames(neighboursDir: string): string[] {
  if (!existsSync(neighboursDir)) throw new CatalogueError(`${neighboursDir} is missing`);
  const names = readdirSync(neighboursDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    if (!existsSync(join(neighboursDir, name, "SKILL.md"))) throw new CatalogueError(`neighbour ${name} has no SKILL.md`);
  }
  return names;
}

/** Copies the catalogue into `out` and returns the skill names it holds, sorted. */
export function buildCatalogue(o: CatalogueOptions): string[] {
  const own = join(o.root, "skills", SKILL_NAME, "SKILL.md");
  if (!existsSync(own)) throw new CatalogueError(`${own} does not exist yet: write the skill before building the catalogue`);
  const neighbours = neighbourNames(join(o.root, "evals", "trigger", "neighbours"));
  if (neighbours.includes(SKILL_NAME)) throw new CatalogueError(`a neighbour is called ${SKILL_NAME}`);
  if (existsSync(o.out) && readdirSync(o.out).length > 0) {
    if (!o.force) throw new CatalogueError(`${o.out} is not empty: pass --force to replace it`);
    rmSync(o.out, { recursive: true });
  }
  const sources: Array<[string, string]> = [[SKILL_NAME, own], ...neighbours.map((n): [string, string] => [n, join(o.root, "evals", "trigger", "neighbours", n, "SKILL.md")])];
  for (const [name, file] of sources) {
    mkdirSync(join(o.out, name), { recursive: true });
    cpSync(file, join(o.out, name, "SKILL.md"));
  }
  return sources.map(([name]) => name).sort();
}

function parseArgs(argv: string[]): { out: string; force: boolean } {
  let out: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") force = true;
    else if (a === "--out") out = argv[++i];
    else throw new CatalogueError(`unknown argument ${String(a)}`);
  }
  if (!out) throw new CatalogueError("usage: node scripts/build-catalogue.ts --out DIR [--force]");
  return { out: resolve(out), force };
}

if (import.meta.main) {
  try {
    const { out, force } = parseArgs(process.argv.slice(2));
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const names = buildCatalogue({ root, out, force });
    console.log(`Catalogue of ${names.length} skills written to ${out}: ${names.join(", ")}`);
  } catch (e) {
    if (!(e instanceof CatalogueError)) throw e;
    console.error(`build-catalogue: ${e.message}`);
    process.exitCode = 1;
  }
}
