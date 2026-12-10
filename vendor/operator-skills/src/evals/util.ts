// Small shared helpers for the eval harness: seeded shuffling, hashing, strict JSON-lines reading
// and a typed error that the CLI turns into a plain message with exit code 2.
import { createHash } from "node:crypto";
import type { ZodType } from "zod";

/** Thrown for bad input (missing files, invalid picks, unknown skills). The CLI prints the message and exits 2. */
export class EvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalError";
  }
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** mulberry32: a tiny seeded generator returning floats in [0, 1). Same seed, same sequence, on every platform. */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle returning a new array. Deterministic for a given seed and input order. */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rng = makeRng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** Parses JSON lines strictly: every non-blank line must be valid JSON that matches the schema. */
export function parseJsonLines<T>(text: string, schema: ZodType<T>, label: string): T[] {
  const out: T[] = [];
  const problems: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      problems.push(`${label}:${i + 1}: not valid JSON`);
      return;
    }
    const r = schema.safeParse(raw);
    if (r.success) out.push(r.data);
    else problems.push(`${label}:${i + 1}: ${r.error.issues.map((x) => `${x.path.join(".") || "(line)"} ${x.message}`).join("; ")}`);
  });
  if (problems.length > 0) throw new EvalError(`${problems.slice(0, 10).join("\n")}${problems.length > 10 ? `\n...and ${problems.length - 10} more` : ""}`);
  return out;
}

export function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** Rounds for display only. Stored and compared values are never rounded. */
export function fmt(n: number | null, digits = 3): string {
  return n === null ? "n/a" : n.toFixed(digits);
}
