// Body rules: present, under 500 lines and under ~5,000 tokens.

import { BEST, SKILL_CREATOR, SPEC, finding, type LintRule } from "../util.ts";

export const MAX_BODY_LINES = 500;
export const MAX_BODY_TOKENS = 5000;

/** Rough token estimate (characters / 4). Real tokenizers differ by up to about 30% for English. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function bodyLines(body: string): number {
  const trimmed = body.replace(/\s+$/, "");
  return trimmed === "" ? 0 : trimmed.split(/\r?\n/).length;
}

export const bodyEmpty: LintRule = {
  id: "lint/body-empty",
  description: "SKILL.md has no instructions after the frontmatter",
  defaultSeverity: "warning",
  rationale: "The body holds the instructions loaded when the skill activates; an empty body gives the agent nothing to follow.",
  source: SPEC,
  check(skill) {
    if (!skill.frontmatter || skill.raw === "") return [];
    if (skill.body.trim() !== "") return [];
    return [finding(this, skill, skill.skillMdPath, "SKILL.md has no body after the frontmatter", { line: skill.bodyStartLine })];
  },
};

export const bodyTooLong: LintRule = {
  id: "lint/body-too-long",
  description: `SKILL.md body is over ${MAX_BODY_LINES} lines`,
  defaultSeverity: "warning",
  rationale: "Spec, best practices and skill-creator all say to keep the SKILL.md body under 500 lines and move detail into reference files.",
  source: `${SPEC} ; ${BEST} ; ${SKILL_CREATOR}`,
  check(skill) {
    if (skill.raw === "") return [];
    const n = bodyLines(skill.body);
    if (n <= MAX_BODY_LINES) return [];
    return [
      finding(this, skill, skill.skillMdPath, `body is ${n} lines (recommended under ${MAX_BODY_LINES}); move detail into references/`, {
        line: skill.bodyStartLine + MAX_BODY_LINES,
      }),
    ];
  },
};

export const bodyTooManyTokens: LintRule = {
  id: "lint/body-too-many-tokens",
  description: `SKILL.md body is over about ${MAX_BODY_TOKENS} tokens (estimated as characters / 4)`,
  defaultSeverity: "warning",
  rationale: 'Spec: instructions "< 5000 tokens recommended". skillcheck estimates tokens as characters / 4, which is approximate.',
  source: SPEC,
  check(skill) {
    if (skill.raw === "") return [];
    const n = estimateTokens(skill.body);
    if (n <= MAX_BODY_TOKENS) return [];
    return [
      finding(this, skill, skill.skillMdPath, `body is about ${n} tokens (estimate: ${skill.body.length} characters / 4; recommended under ${MAX_BODY_TOKENS})`, {
        line: skill.bodyStartLine,
      }),
    ];
  },
};

export const BODY_RULES: LintRule[] = [bodyEmpty, bodyTooLong, bodyTooManyTokens];
