// Public entry point of the security scanner.

import type { CheckReport, Finding, RuleMeta } from "../types.ts";
import { loadSkills } from "../skill/parse.ts";
import { buildReport } from "../report.ts";
import { ALL_SCAN_RULES, scanSkill, type ScanOptions } from "./engine.ts";
import { symlinkedSkillFolders } from "./symlinks.ts";
import { incompleteRule } from "./rules/size.ts";
import { escapeUnsafe, safeEvidence } from "./text.ts";

export { CATEGORY_VERSION, CATEGORIES } from "./categories.ts";

/** Metadata for every scan rule (id, description, default severity, AST categories, family). */
export const SCAN_RULES: RuleMeta[] = ALL_SCAN_RULES.map((r) => ({
  id: r.id,
  description: r.description,
  defaultSeverity: r.defaultSeverity,
  categories: [...r.categories],
  family: r.family,
})) as RuleMeta[];

/**
 * Scan every skill under `root` (a folder of skills or a single skill folder). Child folders
 * without SKILL.md are scanned too, so nothing beside the skills is skipped silently.
 */
export function scanSkills(root: string, opts: ScanOptions = {}): CheckReport {
  const skills = loadSkills(root, true);
  const findings = skills.flatMap((s) => scanSkill(s, root, opts));
  // The parser skips symlinked skill folders; some agents follow them, so say so loudly.
  for (const name of symlinkedSkillFolders(root)) {
    const f: Finding = {
      ruleId: incompleteRule.id,
      severity: "error",
      message: safeEvidence(`skill folder "${name}" is a symbolic link and was not scanned; skillcheck does not follow symlinks, but some agents do`, 400),
      skill: escapeUnsafe(name),
      file: escapeUnsafe(name),
      categories: incompleteRule.categories,
      family: incompleteRule.family,
    };
    findings.push(f);
  }
  return buildReport("scan", root, skills.map((s) => s.folderName), findings);
}
