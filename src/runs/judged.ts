// The judged sidecar of an outcome run file: evals/runs/outcome-<set>-<date>.judged.json holds the sha256 of each
// response exactly as the blind judges saw it in their packets, and the sha256 of each pair's verdicts exactly as the
// judges gave them, with the condition shown as A. The outcome run file stores the outputs, the key and the verdicts
// but nothing ties them to what the judges saw and said; the sidecar does, so an output, a verdict or a blinding key
// edited after judging fails the gate. It also records the judge brief the judges read (path and sha256), which the
// gate's briefs check holds to the file in the repo. `hands-off runs judged` writes it from the work folder's judge
// packets, key.json and per-packet verdict files.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { readOutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/ops.ts";
import type { OutcomeRunFile } from "../../vendor/operator-skills/src/evals/outcome/types.ts";
import { verdictSchema } from "../../vendor/operator-skills/src/evals/schemas.ts";
import { parseJsonLines } from "../../vendor/operator-skills/src/evals/util.ts";
import type { DimensionVerdict } from "../../vendor/operator-skills/src/types.ts";
import { JUDGE_BRIEF, briefRecord } from "./brief.ts";
import { CONDITIONS, type Condition, RUNS_DIR, RunsError, briefSchema, canonicalJson } from "./simrun.ts";

/** The command that writes a sidecar, named in the gate's message when one is missing. */
const JUDGED_COMMAND = "hands-off runs judged --work DIR --run FILE";

/** outcome-test-2026-12-09.json -> outcome-test-2026-12-09.judged.json */
export const judgedSidecarName = (outcomeName: string): string => outcomeName.replace(/\.json$/, ".judged.json");

/**
 * The text a judge saw for one output. The vendored `outcome blind` (buildJudgePacket) embeds each output with its
 * trailing whitespace trimmed, between <response-a> or <response-b> tags; nothing else is changed.
 */
export const judgedText = (output: string): string => output.trimEnd();

export const judgedSha256 = (output: string): string => createHash("sha256").update(judgedText(output)).digest("hex");

/** The sidecar format version. Version 1 had no verdict hashes and version 2 no judge brief; the gate refuses both. */
const SIDECAR_VERSION = 3;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase sha256 hex digest");

const sidecarSchema = z.strictObject({
  version: z.literal(SIDECAR_VERSION),
  outcomeRun: z.string().min(1),
  /** The judge brief the judges read: its path in the repo and the sha256 of its bytes. */
  judgeBrief: briefSchema,
  judged: z.array(
    z.strictObject({
      taskId: z.string().min(1),
      run: z.number().int().min(1),
      condition: z.enum(CONDITIONS),
      sha256: hex64,
    }),
  ),
  /** Per judged pair: the condition shown as A, and the sha256 of the canonical JSON of the pair's verdict entries. */
  verdicts: z.array(z.strictObject({ taskId: z.string().min(1), run: z.number().int().min(1), A: z.enum(CONDITIONS), sha256: hex64 })),
});
type Sidecar = z.infer<typeof sidecarSchema>;

/**
 * A verdict line as the vendored `outcome score` (validateVerdicts) stores it in the run file: the parsed line, with
 * rationale dropped when the line has none. The run file's verdicts of one pair are these, in the order of the lines.
 */
const scoredVerdict = (v: DimensionVerdict): DimensionVerdict =>
  v.rationale === undefined ? { taskId: v.taskId, run: v.run, dimension: v.dimension, winner: v.winner, passA: v.passA, passB: v.passB } : { ...v };

/** sha256 of the canonical (key-sorted) JSON of one pair's verdict entries, in their order. */
export const verdictsSha256 = (entries: readonly DimensionVerdict[]): string => createHash("sha256").update(canonicalJson(entries)).digest("hex");

/** The run file's verdicts of one (task, run) pair, in file order. */
const pairVerdicts = (file: OutcomeRunFile, taskId: string, run: number): DimensionVerdict[] => file.verdicts.filter((v) => v.taskId === taskId && v.run === run);

const label = (x: { taskId: string; run: number; condition: string }): string => `${x.taskId} run ${x.run} ${x.condition}`;

/**
 * One problem per way the outcome file differs from what the judges saw and said: an output that is not the text a
 * judge saw, a pair whose verdicts are not the ones the judges gave, or a blinding key that shows another condition as
 * A than the one the verdicts were given for. Empty when everything matches.
 */
/** The judged sidecar of the outcome run file `name` in evals/runs of `root`, or why it cannot be read. */
export function readSidecar(root: string, name: string): Sidecar | string {
  const sidecar = judgedSidecarName(name);
  const path = join(root, RUNS_DIR, sidecar);
  if (!existsSync(path)) return `${name} has no ${sidecar}, so nothing ties its outputs and verdicts to what the judges saw and said: write it from the run's work folder with "${JUDGED_COMMAND}"`;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return `${sidecar} is not a valid judged-text file: not valid JSON`;
  }
  const version = (raw as { version?: unknown } | null)?.version;
  if (version !== SIDECAR_VERSION) return `${sidecar} is version ${JSON.stringify(version)}, not ${SIDECAR_VERSION}: it does not bind ${version === 2 ? "the judge brief" : "the verdicts or the judge brief"}: write it again with "${JUDGED_COMMAND}"`;
  const parsed = sidecarSchema.safeParse(raw);
  if (!parsed.success) return `${sidecar} is not a valid judged-text file: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`;
  return parsed.data;
}

export function judgedProblems(root: string, name: string, file: OutcomeRunFile): string[] {
  const sidecar = judgedSidecarName(name);
  const doc = readSidecar(root, name);
  if (typeof doc === "string") return [doc];
  const out: string[] = [];
  if (doc.outcomeRun !== name) out.push(`${sidecar} is for ${doc.outcomeRun}, not ${name}`);
  const judged = new Map<string, string>();
  for (const j of doc.judged) {
    if (judged.has(label(j))) out.push(`${sidecar} lists ${label(j)} twice`);
    judged.set(label(j), j.sha256);
  }
  const outputs = new Set<string>();
  for (const o of file.outputs) {
    outputs.add(label(o));
    const want = judged.get(label(o));
    const now = judgedSha256(o.text);
    if (want === undefined) out.push(`${name} has an output for ${label(o)}, which ${sidecar} does not list: it was not judged`);
    else if (now !== want) out.push(`${name} output for ${label(o)} is not the text the judges saw (sha256 ${now} now, ${want} judged): edited after judging`);
  }
  for (const k of judged.keys()) if (!outputs.has(k)) out.push(`${sidecar} lists ${k}, which ${name} has no output for`);
  out.push(...verdictProblems(name, sidecar, doc, file));
  return out;
}

const pairLabel = (x: { taskId: string; run: number }): string => `${x.taskId} run ${x.run}`;

/** The verdict half of judgedProblems: each pair of the run file's key, its verdicts and its A against the sidecar. */
function verdictProblems(name: string, sidecar: string, doc: Sidecar, file: OutcomeRunFile): string[] {
  const out: string[] = [];
  const scored = new Map<string, Sidecar["verdicts"][number]>();
  for (const v of doc.verdicts) {
    if (scored.has(pairLabel(v))) out.push(`${sidecar} lists the verdicts of ${pairLabel(v)} twice`);
    scored.set(pairLabel(v), v);
  }
  const keyed = new Set<string>();
  for (const k of file.key) {
    keyed.add(pairLabel(k));
    const want = scored.get(pairLabel(k));
    if (want === undefined) {
      out.push(`${name} has a blinding key for ${pairLabel(k)}, which ${sidecar} lists no verdicts for: it was not judged`);
      continue;
    }
    if (k.A !== want.A) out.push(`${name} shows ${k.A} as response A of ${pairLabel(k)}, but the judges' verdicts were given with ${want.A} as A: the blinding key was edited after judging`);
    const now = verdictsSha256(pairVerdicts(file, k.taskId, k.run));
    if (now !== want.sha256) out.push(`${name} verdicts for ${pairLabel(k)} are not the verdicts the judges gave (sha256 ${now} now, ${want.sha256} judged): edited after judging`);
  }
  for (const k of scored.keys()) if (!keyed.has(k)) out.push(`${sidecar} lists verdicts for ${k}, which ${name} has no blinding key for`);
  const stray = file.verdicts.filter((v) => !keyed.has(pairLabel(v)));
  if (stray.length > 0) out.push(`${name} has ${stray.length} verdict(s) for pairs it has no blinding key for, for example ${pairLabel(stray[0] as DimensionVerdict)}`);
  return out;
}

/** Where the judges' verdicts of one pair are in an outcome work folder: verdicts/<task>-<run>.jsonl, one line per dimension. */
const verdictsFile = (taskId: string, run: number): string => `verdicts/${taskId}-${run}.jsonl`;

const keySchema = z.array(z.strictObject({ taskId: z.string().min(1), run: z.number().int().min(1), A: z.enum(CONDITIONS) }));

/** How buildJudgePacket (vendored) lays out the two responses in a packet. */
const A_START = "\n## Response A\n\n<response-a>\n";
const A_END_B_START = "\n</response-a>\n\n## Response B\n\n<response-b>\n";
const B_END = "\n</response-b>\n\n## Rubric\n";

/** The A and B texts of a judge packet, or why they cannot be read unambiguously. */
export function packetResponses(packet: string): { A: string; B: string } | string {
  const once = (m: string) => packet.indexOf(m) >= 0 && packet.indexOf(m) === packet.lastIndexOf(m);
  if (![A_START, A_END_B_START, B_END].every(once)) return "its response markers do not each appear exactly once";
  const a = packet.indexOf(A_START) + A_START.length;
  const mid = packet.indexOf(A_END_B_START);
  const end = packet.indexOf(B_END);
  if (!(a <= mid && mid + A_END_B_START.length <= end)) return "its response markers are out of order";
  return { A: packet.slice(a, mid), B: packet.slice(mid + A_END_B_START.length, end) };
}

interface JudgedOptions {
  /** The repo root: the judge brief is recorded relative to it. */
  root: string;
  /** The judge brief the judges read: absolute, or relative to root; default evals/JUDGE.md. */
  judgeBrief?: string | undefined;
  /** The outcome work folder: judge/<task>/<run>.md, verdicts/<task>-<run>.jsonl and key.json. */
  work: string;
  /** The outcome run file. */
  run: string;
  /** Where to write; default <run file without .json>.judged.json beside it. Never overwritten. */
  out?: string | undefined;
}

/**
 * Writes the judged sidecar of an outcome run file from its work folder, with the judge brief's path and sha256. Refuses (writes nothing, returns the
 * problems) unless key.json is the run file's key, every packet's A and B texts are exactly the run file's outputs
 * with trailing whitespace trimmed (which is how the vendored packet builder embeds them), and every pair's verdict
 * file, each line parsed and kept as the vendored `outcome score` keeps it, is exactly that pair's verdicts in the run
 * file, in order.
 */
export function writeJudgedSidecar(o: JudgedOptions): { path: string; judged: number; pairs: number; problems: string[] } {
  const file = readOutcomeRunFile(o.run);
  const name = basename(o.run);
  const path = o.out ?? join(dirname(o.run), judgedSidecarName(name));
  if (existsSync(path)) throw new RunsError(`${path} already exists: a sidecar is never overwritten (use another --out)`);
  const judgeBrief = briefRecord(o.root, o.judgeBrief ?? JUDGE_BRIEF, "judge-brief");
  const keyPath = join(o.work, "key.json");
  if (!existsSync(keyPath)) throw new RunsError(`no key.json in ${o.work}: is this the run's outcome work folder?`);
  let key: z.infer<typeof keySchema>;
  try {
    key = keySchema.parse(JSON.parse(readFileSync(keyPath, "utf8")));
  } catch {
    throw new RunsError(`${keyPath} is not a valid blinding key`);
  }
  const problems: string[] = [];
  const pair = (k: { taskId: string; run: number; A: string }) => `${k.taskId} run ${k.run} A=${k.A}`;
  const fileKey = file.key.map(pair).sort();
  if (key.map(pair).sort().join("\n") !== fileKey.join("\n")) problems.push(`${keyPath} is not the blinding key recorded in ${name}`);
  const judged: Array<{ taskId: string; run: number; condition: Condition; sha256: string }> = [];
  const seen = new Set<string>();
  for (const k of key) {
    const where = `judge/${k.taskId}/${k.run}.md`;
    const packetPath = join(o.work, "judge", k.taskId, `${k.run}.md`);
    if (!existsSync(packetPath)) {
      problems.push(`${where} is missing`);
      continue;
    }
    const r = packetResponses(readFileSync(packetPath, "utf8"));
    if (typeof r === "string") {
      problems.push(`${where}: ${r}`);
      continue;
    }
    const other: Condition = k.A === "with-skill" ? "without-skill" : "with-skill";
    for (const [condition, text] of [[k.A, r.A], [other, r.B]] as const) {
      const x = { taskId: k.taskId, run: k.run, condition };
      const output = file.outputs.find((y) => y.taskId === k.taskId && y.run === k.run && y.condition === condition);
      seen.add(label(x));
      if (!output) problems.push(`${where}: ${name} has no output for ${label(x)}`);
      else if (judgedText(output.text) !== text) problems.push(`${where}: the response shown for ${label(x)} is not the output in ${name} with trailing whitespace trimmed`);
      else judged.push({ ...x, sha256: createHash("sha256").update(text).digest("hex") });
    }
  }
  for (const y of file.outputs) if (!seen.has(label(y))) problems.push(`${name} has an output for ${label(y)} that no judge packet shows`);
  const verdicts: Sidecar["verdicts"] = [];
  for (const k of key) {
    const r = scoredPairVerdicts(o.work, k.taskId, k.run);
    if (typeof r === "string") problems.push(r);
    else if (canonicalJson(r) !== canonicalJson(pairVerdicts(file, k.taskId, k.run))) problems.push(`${verdictsFile(k.taskId, k.run)}: the verdicts for ${pairLabel(k)} in ${name} are not the lines of this file`);
    else verdicts.push({ taskId: k.taskId, run: k.run, A: k.A, sha256: verdictsSha256(r) });
  }
  const named = new Set(key.map((k) => verdictsFile(k.taskId, k.run)));
  const dir = join(o.work, "verdicts");
  for (const f of existsSync(dir) ? readdirSync(dir).sort() : []) if (!named.has(`verdicts/${f}`)) problems.push(`verdicts/${f} is not the verdict file of any pair in key.json`);
  if (problems.length > 0) return { path, judged: 0, pairs: 0, problems };
  const byPair = <T extends { taskId: string; run: number }>(x: T, y: T): number => (x.taskId < y.taskId ? -1 : x.taskId > y.taskId ? 1 : x.run - y.run);
  judged.sort((x, y) => byPair(x, y) || (x.condition < y.condition ? -1 : x.condition > y.condition ? 1 : 0));
  verdicts.sort(byPair);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(sidecarSchema.parse({ version: SIDECAR_VERSION, outcomeRun: name, judgeBrief, judged, verdicts }), null, 2) + "\n");
  return { path, judged: judged.length, pairs: verdicts.length, problems: [] };
}

/**
 * One pair's verdict file read as the vendored `outcome score` reads a verdicts file: each non-empty line parsed with
 * its verdict schema and kept as validateVerdicts keeps it. Every line must be for that pair. Returns the entries in
 * line order, or why they cannot be read.
 */
function scoredPairVerdicts(work: string, taskId: string, run: number): DimensionVerdict[] | string {
  const rel = verdictsFile(taskId, run);
  const path = join(work, rel);
  if (!existsSync(path)) return `${rel} is missing`;
  let lines: DimensionVerdict[];
  try {
    lines = parseJsonLines(readFileSync(path, "utf8"), verdictSchema, rel) as DimensionVerdict[];
  } catch (e) {
    return `${rel}: ${(e as Error).message.split("\n")[0]}`;
  }
  const foreign = lines.find((l) => l.taskId !== taskId || l.run !== run);
  if (foreign) return `${rel} has a verdict for ${pairLabel(foreign)}, not ${pairLabel({ taskId, run })}`;
  return lines.map(scoredVerdict);
}
