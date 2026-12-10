// Public entry point of the spec and quality linter.

import type { CheckReport, Finding, ParsedSkill, RuleMeta } from "../types.ts";
import { loadSkills } from "../skill/parse.ts";
import { buildReport } from "../report.ts";
import { escapeUnsafe, safeEvidence } from "../scan/text.ts";
import { symlinkedSkillFolders } from "../scan/symlinks.ts";
import type { LintRule } from "./util.ts";
import { FRONTMATTER_RULES } from "./rules/frontmatter.ts";
import { DESCRIPTION_RULES } from "./rules/description.ts";
import { BODY_RULES } from "./rules/body.ts";
import { LINK_RULES } from "./rules/links.ts";
import { FILE_RULES } from "./rules/files.ts";

export const noSkillsFound: LintRule = {
  id: "lint/no-skills-found",
  description: "The path holds no skill folders",
  defaultSeverity: "error",
  rationale: "A typo in the path must not pass CI silently.",
  source: "skillcheck",
  check: () => [],
};

const MAX_PER_RULE_PER_FILE = 50;

export const ALL_LINT_RULES: LintRule[] = [noSkillsFound, ...FRONTMATTER_RULES, ...DESCRIPTION_RULES, ...BODY_RULES, ...LINK_RULES, ...FILE_RULES];

export const LINT_RULES: RuleMeta[] = ALL_LINT_RULES.map((r) => ({ id: r.id, description: r.description, defaultSeverity: r.defaultSeverity }));

/** Lint one parsed skill. Rule failures are reported as findings, never thrown. */
export function lintSkill(skill: ParsedSkill, root: string): Finding[] {
  const out: Finding[] = [];
  for (const rule of ALL_LINT_RULES) {
    try {
      out.push(...rule.check(skill, root));
    } catch (e) {
      out.push({ ruleId: rule.id, severity: "warning", message: `rule failed: ${(e as Error).message}`, skill: skill.folderName, file: skill.skillMdPath });
    }
  }
  // Cap repeats of one rule in one file (the rest fold into one summary that carries the highest
  // severity it covers, so the exit code never changes), then make every string that can come from the
  // skill (messages quote frontmatter values; paths and folder names are attacker-chosen) safe to print.
  const counts = new Map<string, number>();
  const summaries = new Map<string, { finding: Finding; count: number }>();
  const capped: Finding[] = [];
  for (const f of out) {
    const key = `${f.ruleId}|${f.file}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n <= MAX_PER_RULE_PER_FILE) {
      capped.push(f);
      continue;
    }
    const s = summaries.get(key);
    if (s) {
      s.count++;
      if (f.severity === "error" || (f.severity === "warning" && s.finding.severity === "info")) s.finding.severity = f.severity;
    } else {
      const finding: Finding = { ...f };
      delete finding.evidence;
      summaries.set(key, { finding, count: 1 });
      capped.push(finding);
    }
  }
  for (const { finding, count } of summaries.values()) {
    finding.message = `${count} more finding(s) of this rule in this file; further ones are not listed (highest severity among them: ${finding.severity})`;
  }
  return capped.map(sanitizeFinding);
}

/** Escape control and invisible characters in every printable field of a finding. */
export function sanitizeFinding(f: Finding): Finding {
  return {
    ...f,
    message: safeEvidence(f.message, 400),
    skill: escapeUnsafe(f.skill),
    file: escapeUnsafe(f.file),
    ...(f.evidence ? { evidence: safeEvidence(f.evidence) } : {}),
  };
}

/** Lint every skill under `root` (a folder of skills or a single skill folder). */
export function lintSkills(root: string): CheckReport {
  const skills = loadSkills(root, true);
  const findings = skills.flatMap((s) => lintSkill(s, root));
  const linked = symlinkedSkillFolders(root);
  for (const name of linked) {
    findings.push(sanitizeFinding({ ruleId: "lint/symlink", severity: "error", message: `skill folder "${name}" is a symbolic link; it was not linted`, skill: name, file: name }));
  }
  if (skills.length === 0 && linked.length === 0) {
    findings.push(sanitizeFinding({ ruleId: noSkillsFound.id, severity: "error", message: `no skill folders found under ${root}`, skill: "", file: "." }));
  }
  return buildReport("lint", root, skills.map((s) => s.folderName), findings);
}
