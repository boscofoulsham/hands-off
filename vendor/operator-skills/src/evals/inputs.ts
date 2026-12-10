// Hashes of the inputs a run file was made with, and the lock file that vouches for older run files.
// A run file records these hashes itself from now on. Files committed before that have none, so
// evals/runs/inputs.lock.json (written by `skillcheck evals lock`) holds them instead. The gate compares the
// current inputs with the recorded ones: editing an `expected` label or a task check without a re-run fails.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { OutcomeTask, TriggerCase } from "../types.ts";
import { EvalError, sha256 } from "./util.ts";

export const LOCK_NAME = "inputs.lock.json";

/** sha256 of the canonical parsed cases: id, expected, split and prompt of each case, sorted by id. */
export function casesSha256(cases: readonly TriggerCase[]): string {
  const rows = [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((c) => [c.id, c.expected, c.split, c.prompt]);
  return sha256(JSON.stringify(rows));
}

/** The cases a trigger run covered: the loaded cases whose ids have a pick. Throws if a pick names a case that no longer exists. */
export function casesForPicks(cases: readonly TriggerCase[], pickIds: readonly string[]): TriggerCase[] {
  const ids = new Set(pickIds);
  const known = new Set(cases.map((c) => c.id));
  const gone = [...ids].filter((id) => !known.has(id));
  if (gone.length > 0) throw new EvalError(`the run has picks for cases that no longer exist: ${gone.slice(0, 5).join(", ")}`);
  return cases.filter((c) => ids.has(c.id));
}

/** sha256 over task.yml (raw bytes) and each input file it lists, in sorted name order, with names and lengths framed. */
export function taskSha256(task: OutcomeTask): string {
  const h = createHash("sha256");
  for (const name of ["task.yml", ...[...task.inputs].sort()]) {
    const bytes = readFileSync(join(task.dir, name));
    h.update(`${name}\0${bytes.length}\0`);
    h.update(bytes);
    h.update("\0");
  }
  return h.digest("hex");
}

/** JSON with object keys sorted at every level, so the hash does not depend on key order in the YAML. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * sha256 of everything a run depends on except the deterministic checks: task.yml parsed with its `checks` key
 * removed (canonical JSON, so comments, spacing and key order do not matter) plus each input file (sorted, framed).
 * `outcome recheck` may only run when this is unchanged: a checks-only edit is the one change that needs no model call.
 */
export function taskBodySha256(task: OutcomeTask): string {
  const doc = parseYaml(readFileSync(join(task.dir, "task.yml"), "utf8")) as Record<string, unknown>;
  const body = Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "checks"));
  const h = createHash("sha256");
  h.update(`task.yml-without-checks\0${canonicalJson(body)}\0`);
  for (const name of [...task.inputs].sort()) {
    const bytes = readFileSync(join(task.dir, name));
    h.update(`${name}\0${bytes.length}\0`);
    h.update(bytes);
    h.update("\0");
  }
  return h.digest("hex");
}

export function taskBodyHashes(tasks: readonly OutcomeTask[]): Record<string, string> {
  return Object.fromEntries([...tasks].sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => [t.id, taskBodySha256(t)]));
}

export function taskHashes(tasks: readonly OutcomeTask[]): Record<string, string> {
  return Object.fromEntries([...tasks].sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => [t.id, taskSha256(t)]));
}

const hex = z.string().regex(/^[0-9a-f]{64}$/);
const lockSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.strictObject({ casesSha256: hex.optional(), taskSha256: z.record(z.string(), hex).optional(), taskBodySha256: z.record(z.string(), hex).optional() })),
});
export type LockFile = z.infer<typeof lockSchema>;
export type LockEntry = LockFile["files"][string];

/** Reads the lock file, or null if it does not exist. A lock file that exists but is invalid is an error, never "no lock". */
export function readLock(path: string): LockFile | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new EvalError(`cannot read lock file ${path}: invalid JSON`);
  }
  const r = lockSchema.safeParse(raw);
  if (!r.success) throw new EvalError(`lock file ${path} is invalid: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
  return r.data;
}

export function writeLock(path: string, lock: LockFile): void {
  const files = Object.fromEntries(Object.entries(lock.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, files }, null, 2) + "\n");
}

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export interface LockChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

/**
 * Merges freshly computed entries (only for run files that do not record their own hashes) into the existing lock.
 * The lock is append-only: without `force` an existing entry is never changed or dropped, so a conflict is returned
 * in `refused` and `merged` is the existing lock plus the entries that are new. With `force` the computed entries
 * replace the existing lock and every added, changed or removed entry is listed in `changes` for the caller to print.
 */
export function mergeLock(existing: LockFile["files"], computed: LockFile["files"], force: boolean): { merged: LockFile["files"]; changes: LockChanges; refused: string[] } {
  const changes: LockChanges = { added: [], changed: [], removed: [] };
  const refused: string[] = [];
  const merged: LockFile["files"] = force ? {} : { ...existing };
  for (const [name, entry] of Object.entries(computed)) {
    const old = existing[name];
    if (old === undefined) changes.added.push(name);
    else if (!sameJson(old, entry)) {
      if (force) changes.changed.push(name);
      else {
        refused.push(`${name}: the lock already has an entry that differs from the current inputs. The lock is a reviewed record and is not rewritten; use --force and review every changed entry.`);
        continue;
      }
    }
    merged[name] = entry;
  }
  if (force) for (const name of Object.keys(existing)) if (computed[name] === undefined) changes.removed.push(name);
  return { merged, changes, refused };
}

/** The part of a lock entry that can be compared with what a run file records itself. */
export interface OwnHashes {
  casesSha256?: string | undefined;
  taskSha256?: Record<string, string> | undefined;
  taskBodySha256?: Record<string, string> | undefined;
}

/**
 * Every lock entry must agree with what its run file records itself, and must name a run file that exists.
 * Returns one problem per disagreement (empty means consistent). `ownOf` returns the run file's own hashes, or null
 * if the file does not exist. A lock entry for a file that records nothing of its own has nothing to disagree with.
 */
export function lockConsistencyProblems(lock: LockFile, ownOf: (name: string) => OwnHashes | null): string[] {
  const problems: string[] = [];
  for (const [name, entry] of Object.entries(lock.files)) {
    const own = ownOf(name);
    if (own === null) {
      problems.push(`${name}: the lock has an entry for a run file that does not exist`);
      continue;
    }
    if (own.casesSha256 !== undefined && entry.casesSha256 !== undefined && own.casesSha256 !== entry.casesSha256) problems.push(`${name}: casesSha256 in the lock (${entry.casesSha256.slice(0, 12)}) disagrees with the run file's own (${own.casesSha256.slice(0, 12)})`);
    for (const field of ["taskSha256", "taskBodySha256"] as const) {
      const ours = own[field];
      const theirs = entry[field];
      if (ours === undefined || theirs === undefined) continue;
      for (const [id, h] of Object.entries(ours)) {
        const l = theirs[id];
        if (l !== undefined && l !== h) problems.push(`${name}: ${field} for ${id} in the lock (${l.slice(0, 12)}) disagrees with the run file's own (${h.slice(0, 12)})`);
      }
    }
  }
  return problems;
}

/** One line per hash that differs between two lock entries (added, changed or removed), short enough to review in a terminal. */
export function describeEntryChange(old: LockEntry | undefined, now: LockEntry | undefined): string[] {
  const lines: string[] = [];
  const h = (x: string | undefined) => (x === undefined ? "(none)" : x.slice(0, 12));
  if (old?.casesSha256 !== now?.casesSha256) lines.push(`casesSha256 ${h(old?.casesSha256)} -> ${h(now?.casesSha256)}`);
  for (const field of ["taskSha256", "taskBodySha256"] as const) {
    const a = old?.[field] ?? {};
    const b = now?.[field] ?? {};
    for (const id of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) if (a[id] !== b[id]) lines.push(`${field} ${id} ${h(a[id])} -> ${h(b[id])}`);
  }
  return lines;
}
