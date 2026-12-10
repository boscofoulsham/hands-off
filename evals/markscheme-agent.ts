// The "agent" behind markscheme.yml. markscheme passes each case input in MARKSCHEME_INPUT (and on stdin).
// It runs one real repo check in process and prints the evidence, then the verdict. It calls no model and needs no
// API key. Exit 0 means it produced an answer (which may say FAIL); exit 3 means it could not run at all.
//
// The verdict is the LAST line, in a form only this script prints: `RESULT: PASS <case-hash>` or `RESULT: FAIL <case-hash>`,
// where case-hash is the first 8 hex digits of the sha256 of the case input. Every other line carries untrusted text
// (scenario text, recorded results, run file ids), so it is escaped (control, invisible and line characters, so it
// cannot start a new line) and any "RESULT:" in it is made inert, so it can never look like a verdict.
//
// Inputs:
//   validate         every scenario of every set against evals/scenarios.lock.yml, the claims, the sim run files and the trigger catalogue
//   vendor-hashes    vendor/operator-skills/src is exactly what vendor/operator-skills/SHA256SUMS lists
//   gate <check>     one gate check (src/runs/gate.ts CHECKS): no problems
// HANDS_OFF_ROOT names another repo root (the tests use a temp copy); the default is this repo.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { escapeUnsafe } from "../vendor/operator-skills/src/scan/text.ts";
import { CHECKS, isCheckName, runCheck } from "../src/runs/gate.ts";
import { validateAll } from "../src/runs/validate.ts";
import { vendorHashProblems } from "../src/runs/vendorhash.ts";

const root = process.env.HANDS_OFF_ROOT ?? fileURLToPath(new URL("..", import.meta.url));

/** Makes an untrusted string safe to print inside one line: escapes control, invisible and line characters, then defuses any verdict marker. */
export function sanitise(text: string): string {
  return escapeUnsafe(text).replace(/result\s*:/gi, "result(colon)");
}

/** The first 8 hex digits of the sha256 of the case input (trimmed): ties a verdict line to its own case. */
export function caseHash(input: string): string {
  return createHash("sha256").update(input.trim()).digest("hex").slice(0, 8);
}

interface Verdict {
  evidence: string[];
  pass: boolean;
  why: string;
}

function judge(problems: readonly string[], notes: readonly string[], what: string): Verdict {
  return {
    evidence: [...notes, ...problems.map((p) => `FAIL ${p}`)],
    pass: problems.length === 0,
    why: problems.length === 0 ? `${what}: no problems` : `${what}: ${problems.length} problem(s)`,
  };
}

function decide(input: string): Verdict {
  const [cmd, arg, extra] = input.split(/\s+/);
  if (extra === undefined && cmd === "validate" && arg === undefined) {
    const v = validateAll(root);
    return judge(v.problems, v.notes, "validate");
  }
  if (extra === undefined && cmd === "vendor-hashes" && arg === undefined) {
    const v = vendorHashProblems(root);
    return judge(v.problems, [`files under vendor/operator-skills/src: ${v.files}`], "vendor hashes");
  }
  if (extra === undefined && cmd === "gate" && arg !== undefined) {
    if (!isCheckName(arg)) throw new Error(`unknown gate check "${arg}" (checks: ${CHECKS.join(", ")})`);
    const r = runCheck(root, arg);
    return judge(r.problems, r.notes, `gate ${arg}`);
  }
  throw new Error(`unrecognised input "${input}"`);
}

/** The printed answer: escaped evidence, a verdict summary, then the only line this script writes unescaped. */
export function answer(v: Verdict, input: string): string {
  return [...v.evidence.map(sanitise), `verdict: ${v.pass ? "pass" : "fail"} (${sanitise(v.why)})`, `RESULT: ${v.pass ? "PASS" : "FAIL"} ${caseHash(input)}`].join("\n");
}

if (import.meta.main) {
  const input = (process.env.MARKSCHEME_INPUT ?? readFileSync(0, "utf8")).trim();
  try {
    console.log(answer(decide(input), input));
  } catch (e) {
    console.log(`AGENT ERROR: ${sanitise((e as Error).message)}`);
    process.exit(3);
  }
}
