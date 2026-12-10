// The briefs the generators and judges read (DESIGN section 6). A sim run file records the generator brief in
// meta.generatorBrief and a judged sidecar records the judge brief in judgeBrief, each as its path in the repo and the
// sha256 of its bytes. Every version a committed run used stays in the repo: the current one at evals/GENERATOR.md or
// evals/JUDGE.md, older ones under evals/briefs/. The gate fails when a recorded brief is gone or its bytes differ.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Brief, RunsError } from "./simrun.ts";

export const GENERATOR_BRIEF = "evals/GENERATOR.md";
export const JUDGE_BRIEF = "evals/JUDGE.md";

const fileSha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The record of a brief: `path` (absolute, or relative to `root`) as a forward-slash path relative to `root`, and the
 * sha256 of its bytes. Throws RunsError when the file does not exist or is not inside the repo.
 */
export function briefRecord(root: string, path: string, option: string): Brief {
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new RunsError(`--${option} ${path} is not a file inside the repo (${root}): a brief must be committed with the runs that used it`);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new RunsError(`--${option} ${path}: no such file`);
  return { path: rel.split(sep).join("/"), sha256: fileSha256(abs) };
}

/** Why a recorded brief does not hold in the repo at `root` now, or null when its file is there with the same bytes. */
export function briefProblem(root: string, brief: Brief): string | null {
  const parts = brief.path.split("/");
  if (isAbsolute(brief.path) || brief.path.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..")) return `path ${JSON.stringify(brief.path)} is not a plain path inside the repo`;
  const abs = join(root, ...parts);
  if (!existsSync(abs) || !statSync(abs).isFile()) return `${brief.path} does not exist: keep every brief a committed run used (an older version under evals/briefs/)`;
  const now = fileSha256(abs);
  if (now !== brief.sha256) return `${brief.path} changed since the run (sha256 ${brief.sha256} then, ${now} now): restore it, or keep the version the run used under evals/briefs/ and record that path`;
  return null;
}
