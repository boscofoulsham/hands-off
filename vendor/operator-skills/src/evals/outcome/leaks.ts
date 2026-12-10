// Blinding-leak detection. An output that names the skill, quotes SKILL.md, says it cannot run code,
// or mentions a script or skill name can tell the judge which condition it came from. Detection only:
// outputs are never edited and judging is unchanged.
import type { ParsedSkill } from "../../types.ts";
import type { LeakRecord, LeakTerms, OutcomeOutput } from "./types.ts";

const PATTERNS: Array<[RegExp, string]> = [
  [/\bthe skill\b/i, 'mentions "the skill"'],
  [/SKILL\.md/i, "mentions SKILL.md"],
  [/\bI (?:cannot|can[’']t|can not|am unable to|[’']m unable to) run (?:any )?code\b/i, "says it cannot run code"],
];

/** Skill names and script file names that a response should not contain. Scripts are listed by basename. */
export function leakTermsFor(skills: Iterable<ParsedSkill>): LeakTerms {
  const skillNames = new Set<string>();
  const scriptNames = new Set<string>();
  for (const s of skills) {
    skillNames.add(typeof s.frontmatter?.name === "string" ? s.frontmatter.name : s.folderName);
    for (const f of s.files) if (f.path.startsWith("scripts/")) scriptNames.add(f.path.split("/").pop() as string);
  }
  return { skillNames: [...skillNames].sort(), scriptNames: [...scriptNames].sort() };
}

/** Reasons the text could reveal that the skill was used. Empty when clean. */
export function detectLeaks(text: string, terms: LeakTerms): string[] {
  const lower = text.toLowerCase();
  const reasons = PATTERNS.filter(([re]) => re.test(text)).map(([, why]) => why);
  for (const n of terms.scriptNames) if (lower.includes(n.toLowerCase())) reasons.push(`mentions script "${n}"`);
  for (const n of terms.skillNames) if (lower.includes(n.toLowerCase())) reasons.push(`mentions skill name "${n}"`);
  return reasons;
}

export function findLeaks(outputs: readonly OutcomeOutput[], terms: LeakTerms): LeakRecord[] {
  const out: LeakRecord[] = [];
  for (const o of outputs) {
    const reasons = detectLeaks(o.text, terms);
    if (reasons.length > 0) out.push({ taskId: o.taskId, run: o.run, condition: o.condition, reasons });
  }
  return out;
}

export const leakLine = (l: LeakRecord): string => `${l.taskId}/${l.run}/${l.condition}: ${l.reasons.join("; ")}`;
