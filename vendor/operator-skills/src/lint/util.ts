// Helpers shared by lint rules.

import { join, relative, resolve, sep } from "node:path";
import type { Finding, ParsedSkill, Rule, Severity } from "../types.ts";

/** A lint rule with the documentation fields docs/rules.md is generated from. */
export interface LintRule extends Rule {
  rationale: string;
  /** Where the limit or advice comes from (URLs from docs/research/spec-and-platforms.md). */
  source: string;
}

export const SPEC = "https://agentskills.io/specification";
export const BEST = "https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices";
export const CLAUDE_UPLOAD = "https://support.claude.com/en/articles/12512180-using-skills-in-claude";
export const CC_DOCS = "https://code.claude.com/docs/en/skills";
export const SKILL_CREATOR = "https://github.com/anthropics/skills/blob/main/skills/skill-creator/SKILL.md";

const relCache = new WeakMap<ParsedSkill, Map<string, string>>();

/** Path of a skill file relative to the scan root, forward slashes (memoised per skill). */
export function relFile(skill: ParsedSkill, root: string, path: string): string {
  let m = relCache.get(skill);
  if (!m) {
    m = new Map();
    relCache.set(skill, m);
  }
  const key = `${root}\u0000${path}`;
  let v = m.get(key);
  if (v === undefined) {
    v = relative(resolve(root), join(skill.dir, path)).split(sep).join("/");
    m.set(key, v);
  }
  return v;
}

export function finding(
  rule: { id: string; defaultSeverity: Severity },
  skill: ParsedSkill,
  file: string,
  message: string,
  extra: { line?: number; column?: number; severity?: Severity; evidence?: string } = {},
): Finding {
  return {
    ruleId: rule.id,
    severity: extra.severity ?? rule.defaultSeverity,
    message,
    skill: skill.folderName,
    file,
    ...(extra.line !== undefined ? { line: extra.line } : {}),
    ...(extra.column !== undefined ? { column: extra.column } : {}),
    ...(extra.evidence !== undefined ? { evidence: extra.evidence } : {}),
  };
}

const fmLinesCache = new WeakMap<ParsedSkill, string[]>();

/** The lines of SKILL.md up to the end of the frontmatter (memoised; never the whole body). */
export function frontmatterLines(skill: ParsedSkill): string[] {
  let lines = fmLinesCache.get(skill);
  if (!lines) {
    const raw = skill.raw.replace(/^\uFEFF/, "");
    let end = -1;
    for (let i = 0; i < skill.bodyStartLine - 1; i++) {
      end = raw.indexOf("\n", end + 1);
      if (end === -1) break;
    }
    lines = (end === -1 ? (skill.bodyStartLine > 1 ? raw : "") : raw.slice(0, end)).split(/\r?\n/);
    fmLinesCache.set(skill, lines);
  }
  return lines;
}

/** 1-based line of a top-level frontmatter key in SKILL.md, or undefined. */
export function keyLine(skill: ParsedSkill, key: string): number | undefined {
  const lines = frontmatterLines(skill);
  const end = Math.max(1, skill.bodyStartLine - 1);
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(?:["']${esc}["']|${esc})\\s*:`);
  for (let i = 1; i < Math.min(end, lines.length); i++) {
    if (re.test(lines[i] ?? "")) return i + 1;
  }
  return undefined;
}

/** Normalise a relative POSIX path; returns null if it escapes upward past the start. */
export function normalizeRel(base: string, target: string): { path: string; escapes: boolean } {
  const parts = base ? base.split("/").filter(Boolean) : [];
  let escapes = false;
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) escapes = true;
      else parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return { path: parts.join("/"), escapes };
}

export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}
