// Trigger eval operations: prepare packets, score picks, run through the API, and read run files.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { RunMeta, TriggerCase, TriggerPick, TriggerRunFile } from "../../types.ts";
import { CallCapError, type ModelClient, mapConcurrent, parseModelJson } from "../anthropic.ts";
import { runMetaShape } from "../schemas.ts";
import { EvalError, pad, parseJsonLines, seededShuffle, sha256 } from "../util.ts";
import {
  ANSWER_FORMAT_BATCH,
  ANSWER_FORMAT_SINGLE,
  ROUTER_INSTRUCTIONS,
  type CatalogueEntry,
  buildCatalogue,
  catalogueSha256,
} from "./cases.ts";

/**
 * Packets use opaque ids because case ids such as "iu-pos-01" reveal the expected skill to whoever
 * answers. The id is a seeded one-way hash, so `score` can map answers back without a key file.
 */
export function opaqueId(caseId: string, seed: number): string {
  return `q-${sha256(`${seed}:${caseId}`).slice(0, 10)}`;
}

/** A trigger run file. casesSha256 is absent in files committed before it was recorded: the lock file vouches for those. */
export type TriggerRunRecord = TriggerRunFile & { casesSha256?: string };

export interface Manifest {
  seed: number;
  catalogueSha256: string;
  skills: string[];
  /** Opaque ids per batch file, in order. */
  batches: Array<{ file: string; ids: string[] }>;
}

export interface PrepareOptions {
  entries: readonly CatalogueEntry[];
  cases: readonly TriggerCase[];
  outDir: string;
  seed: number;
  batchSize: number;
}

/** Writes the work folder. No expected label, case id or skill-per-case information is written. */
export function prepareTrigger(o: PrepareOptions): Manifest {
  if (!Number.isInteger(o.batchSize) || o.batchSize < 1) throw new EvalError("--batch must be a whole number of 1 or more");
  const catalogue = buildCatalogue(o.entries, o.seed);
  const opaque = new Map<string, string>();
  for (const c of o.cases) {
    const id = opaqueId(c.id, o.seed);
    if (opaque.has(id)) throw new EvalError(`opaque id collision for ${c.id}; choose another seed`);
    opaque.set(id, c.id);
  }
  const order = seededShuffle(o.cases, o.seed + 1);
  const batches: Manifest["batches"] = [];
  mkdirSync(join(o.outDir, "batches"), { recursive: true });
  for (let i = 0; i < order.length; i += o.batchSize) {
    const slice = order.slice(i, i + o.batchSize);
    const file = `batches/batch-${pad(batches.length + 1)}.jsonl`;
    const ids = slice.map((c) => opaqueId(c.id, o.seed));
    writeFileSync(join(o.outDir, file), slice.map((c, k) => JSON.stringify({ id: ids[k], prompt: c.prompt })).join("\n") + "\n");
    batches.push({ file, ids });
  }
  writeFileSync(join(o.outDir, "catalogue.md"), catalogue);
  writeFileSync(join(o.outDir, "router-instructions.md"), `${ROUTER_INSTRUCTIONS}\n\n${ANSWER_FORMAT_BATCH}\n`);
  const manifest: Manifest = { seed: o.seed, catalogueSha256: catalogueSha256(catalogue), skills: o.entries.map((e) => e.name), batches };
  writeFileSync(join(o.outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

const pickLine = z.strictObject({ id: z.string().min(1), pick: z.string().min(1).nullable() });

/**
 * Validates a picks file: every case exactly once, each pick a known skill or null. Ids may be the
 * opaque packet ids or the real case ids. Returns picks keyed by real case id, in case order.
 */
export function validatePicks(text: string, label: string, cases: readonly TriggerCase[], skills: readonly string[], seed: number): TriggerPick[] {
  const lines = parseJsonLines(text, pickLine, label);
  const toReal = new Map<string, string>();
  for (const c of cases) {
    toReal.set(c.id, c.id);
    toReal.set(opaqueId(c.id, seed), c.id);
  }
  const picks: TriggerPick[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const real = toReal.get(l.id);
    if (real === undefined) problems.push(`pick for unknown id "${l.id}"`);
    else if (seen.has(real)) problems.push(`duplicate pick for id "${l.id}"`);
    else if (l.pick !== null && !skills.includes(l.pick)) problems.push(`id "${l.id}": "${l.pick}" is not a known skill (known: ${skills.join(", ")}, or null)`);
    else {
      seen.add(real);
      picks.push({ id: real, pick: l.pick });
    }
  }
  const missing = cases.filter((c) => !seen.has(c.id)).length;
  if (missing > 0) problems.push(`${missing} case(s) have no pick (every case needs exactly one)`);
  if (problems.length > 0) throw new EvalError(`invalid picks file ${label}:\n${problems.slice(0, 10).map((m) => `  - ${m}`).join("\n")}`);
  const order = new Map(cases.map((c, i) => [c.id, i]));
  return picks.sort((a, b) => (order.get(a.id) as number) - (order.get(b.id) as number));
}

export function readManifest(workDir: string): Manifest {
  try {
    return JSON.parse(readFileSync(join(workDir, "manifest.json"), "utf8")) as Manifest;
  } catch {
    throw new EvalError(`no manifest.json in ${workDir}; run "trigger prepare" first`);
  }
}

export interface ScoreInput {
  meta: RunMeta;
  /** The sha the router saw (from the manifest in packet mode), recorded in the run file. */
  seenSha256: string;
  currentSha256: string;
  picks: TriggerPick[];
  /** casesSha256 of the cases that were scored. */
  casesSha256?: string;
}

export interface ScoreResult {
  run: TriggerRunRecord;
  /** Non-empty when the descriptions changed since the picks were made. */
  warnings: string[];
}

export function buildRunFile(i: ScoreInput): ScoreResult {
  const warnings: string[] = [];
  if (i.seenSha256 !== i.currentSha256) {
    warnings.push(
      `WARNING: the skill descriptions have changed since these picks were made (catalogue sha256 ${i.seenSha256.slice(0, 12)} then, ${i.currentSha256.slice(0, 12)} now). ` +
        `The numbers describe the OLD descriptions. Re-run "trigger prepare" and get fresh picks before publishing them.`,
    );
  }
  return { run: { meta: i.meta, catalogueSha256: i.seenSha256, ...(i.casesSha256 ? { casesSha256: i.casesSha256 } : {}), picks: i.picks }, warnings };
}

const apiAnswer = z.strictObject({ skill: z.string().min(1).nullable() });

export interface ApiRunOptions {
  client: ModelClient;
  model: string;
  entries: readonly CatalogueEntry[];
  cases: readonly TriggerCase[];
  seed: number;
  concurrency: number;
}

/** One request per case. Any malformed or out-of-set answer fails the whole run: nothing is silently treated as "none". */
export async function runTriggerApi(o: ApiRunOptions): Promise<{ picks: TriggerPick[]; catalogueSha256: string }> {
  const catalogue = buildCatalogue(o.entries, o.seed);
  const system = `${ROUTER_INSTRUCTIONS}\n\n${catalogue}\n${ANSWER_FORMAT_SINGLE}`;
  const names = o.entries.map((e) => e.name);
  const errors: string[] = [];
  const picks = await mapConcurrent(o.cases, o.concurrency, async (c): Promise<TriggerPick> => {
    try {
      // One retry on an unparseable or out-of-set answer: a format slip is
      // not a routing decision. A second failure fails the run rather than counting as "none".
      let last: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // The retry repeats the message with a one-line format reminder; the routing question is unchanged.
          const user = attempt === 0 ? c.prompt : `${c.prompt}\n\n(Reply with only the JSON object.)`;
          const text = await o.client.complete({ model: o.model, system, user, maxTokens: 2048 });
          const { skill } = parseModelJson(text, apiAnswer);
          if (skill !== null && !names.includes(skill)) throw new EvalError(`"${skill}" is not a known skill`);
          return { id: c.id, pick: skill };
        } catch (e) {
          if (e instanceof CallCapError) throw e;
          last = e;
        }
      }
      throw last;
    } catch (e) {
      if (e instanceof CallCapError) throw e;
      errors.push(`${c.id}: ${(e as Error).message}`);
      return { id: c.id, pick: null };
    }
  });
  if (errors.length > 0) throw new EvalError(`${errors.length} of ${o.cases.length} requests failed, so no run file was written:\n${errors.slice(0, 10).map((m) => `  - ${m}`).join("\n")}`);
  return { picks, catalogueSha256: catalogueSha256(catalogue) };
}

const runFileSchema = z.object({
  meta: z.object(runMetaShape),
  catalogueSha256: z.string().regex(/^[0-9a-f]{64}$/),
  casesSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  picks: z.array(z.object({ id: z.string(), pick: z.string().nullable() })),
});

export function readTriggerRunFile(path: string): TriggerRunRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new EvalError(`cannot read run file ${path}: ${(e as NodeJS.ErrnoException).code ?? "invalid JSON"}`);
  }
  const r = runFileSchema.safeParse(raw);
  if (!r.success) throw new EvalError(`run file ${path} is not a trigger run file: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
  return r.data;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
