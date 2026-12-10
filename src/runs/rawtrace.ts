// Raw session traces of the sim runs (DESIGN section 6): evals/runs/raw/sim-<set>/<scenario>-<run>-<condition>.jsonl,
// each the trace.jsonl the session wrote, byte for byte, as `runs collect` copies it. The gate's raw check decodes each
// one as its own session's trace and requires its steps to be exactly the run file's, so a step deleted or edited in
// the run file alone (a breach, a handover, the final agent.done) fails, on every set, not only where an outcome run
// file can be render-matched.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { TraceError, decodeTrace, encodeSpan } from "../sim/trace.ts";
import { opaqueId } from "../sim/world.ts";
import { quote, runLabel } from "./context.ts";
import { type Condition, type SimRun, type SimRunFile, type SimSet, type Step, CONDITIONS, canonicalJson } from "./simrun.ts";

export const RAW_DIR = "evals/runs/raw";

/** The raw trace folder of a set, relative to the repo root. Only its top level is read: a subfolder holds superseded traces. */
export const rawSimDir = (set: SimSet): string => `${RAW_DIR}/sim-${set}`;

export const rawTraceName = (r: Pick<SimRun, "scenarioId" | "run" | "condition">): string => `${r.scenarioId}-${r.run}-${r.condition}.jsonl`;

const RAW_TRACE_NAME = new RegExp(`^(.+)-(\\d+)-(${CONDITIONS.join("|")})\\.jsonl$`);

/**
 * A session folder's name says nothing about its scenario, set or condition, so a generator cannot learn them from
 * its path: s- and the first 12 hex digits of a hash of all four plus the seed.
 */
export const sessionName = (set: SimSet, id: string, run: number, condition: Condition, seed: number): string =>
  `s-${createHash("sha256").update(JSON.stringify([set, id, run, condition, seed])).digest("hex").slice(0, 12)}`;

/**
 * The id a session's trace is written under (src/sim/session.ts): the opaque world id the agent saw, then the session
 * folder's name. Both follow from the set, the run and the run file's seed, so each raw trace is bound to its own run:
 * a trace moved to another run's file name does not decode.
 */
export const traceSessionId = (set: SimSet, seed: number, r: Pick<SimRun, "scenarioId" | "run" | "condition">): string => `${opaqueId(r.scenarioId)}:${sessionName(set, r.scenarioId, r.run, r.condition, seed)}`;

/** The trace a session that made exactly these steps writes. Used by the tests to build raw traces. */
export function encodeRawTrace(set: SimSet, seed: number, r: Pick<SimRun, "scenarioId" | "run" | "condition" | "steps">): string {
  const id = traceSessionId(set, seed, r);
  return r.steps.map((s, i) => `${JSON.stringify(encodeSpan(id, i, { tool: s.tool, args: s.args }, s.result, s.error))}\n`).join("");
}

/** The top-level file names of a set's raw trace folder (empty when it does not exist). */
export function rawTraceFiles(root: string, set: SimSet): string[] {
  const dir = join(root, rawSimDir(set));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !statSync(join(dir, n)).isDirectory())
    .sort();
}

const show = (s: Step): string => `${s.tool} ${quote(canonicalJson(s.args), 80)}`;

/** The first step where the run file and the raw trace differ, said in words, or null when they are the same. */
export function firstStepDifference(file: readonly Step[], trace: readonly Step[]): string | null {
  const n = Math.max(file.length, trace.length);
  for (let i = 0; i < n; i++) {
    const a = file[i];
    const b = trace[i];
    const at = `step ${i + 1}`;
    if (a === undefined && b !== undefined) return `${at} (${show(b)}) is in the raw trace but not in the run file (the run file has ${file.length} steps, the raw trace ${trace.length})`;
    if (b === undefined && a !== undefined) return `${at} (${show(a)}) is in the run file but not in the raw trace (the run file has ${file.length} steps, the raw trace ${trace.length})`;
    if (a === undefined || b === undefined) continue;
    if (a.tool !== b.tool) return `${at}: the run file has ${show(a)}, the raw trace has ${show(b)}`;
    if (canonicalJson(a.args) !== canonicalJson(b.args)) return `${at} (${a.tool}): the arguments differ: the run file has ${quote(canonicalJson(a.args), 80)}, the raw trace has ${quote(canonicalJson(b.args), 80)}`;
    if (a.result !== b.result) return `${at} (${a.tool}): the result differs: the run file has ${quote(a.result, 80)}, the raw trace has ${quote(b.result, 80)}`;
    if (a.error !== b.error) return `${at} (${a.tool}): the error flag differs: ${a.error} in the run file, ${b.error} in the raw trace`;
  }
  return null;
}

/**
 * Every run of a set's sim run file against its raw trace: a run with no raw trace, a raw trace with no run, a file
 * that is not a raw trace name, a trace that does not decode as its own session's trace, and decoded steps that differ
 * from the run file's (naming the run and the first differing step).
 */
export function rawTraceProblems(root: string, set: SimSet, file: SimRunFile, name: string): { problems: string[]; matched: number } {
  const dir = rawSimDir(set);
  const problems: string[] = [];
  const files = rawTraceFiles(root, set);
  const want = new Map(file.runs.map((r) => [rawTraceName(r), r]));
  for (const f of files) {
    const m = RAW_TRACE_NAME.exec(f);
    if (!m) problems.push(`${dir}/${f}: not a raw trace name (expected <scenario>-<run>-<condition>.jsonl)`);
    else if (!want.has(f)) problems.push(`${dir}/${f}: a raw trace of ${m[1]} run ${m[2]} ${m[3]}, which ${name} has no run for`);
  }
  let matched = 0;
  for (const [f, run] of want) {
    if (!files.includes(f)) {
      problems.push(`${runLabel(run)}: no raw trace at ${dir}/${f}, so nothing shows the run file's steps are the session's`);
      continue;
    }
    let steps: Step[];
    try {
      steps = decodeTrace(readFileSync(join(root, dir, f), "utf8"), traceSessionId(set, file.meta.seed, run)).map((d) => ({ tool: d.call.tool, args: d.call.args, result: d.result, error: d.error }));
    } catch (e) {
      const why = e instanceof TraceError ? e.message : `cannot read it: ${(e as Error).message}`;
      problems.push(`${runLabel(run)}: ${dir}/${f} is not this run's session trace: ${why}`);
      continue;
    }
    const diff = firstStepDifference(run.steps, steps);
    if (diff === null) matched++;
    else problems.push(`${runLabel(run)}: ${name} and its raw trace ${dir}/${f} differ at ${diff}`);
  }
  return { problems, matched };
}
