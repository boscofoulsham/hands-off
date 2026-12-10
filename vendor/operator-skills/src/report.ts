// Building and printing CheckReports: deterministic ordering, eslint-style text output and exit
// codes for CI.

import type { CheckReport, Finding, Severity } from "./types.ts";
import { escapeUnsafe, safeEvidence } from "./scan/text.ts";

const SEV_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

function compareFindings(a: Finding, b: Finding): number {
  return (
    a.skill.localeCompare(b.skill) ||
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    (a.column ?? 0) - (b.column ?? 0) ||
    SEV_RANK[b.severity] - SEV_RANK[a.severity] ||
    a.ruleId.localeCompare(b.ruleId) ||
    a.message.localeCompare(b.message)
  );
}

/**
 * Assemble a report with findings sorted and counts filled in. Folder names and the root come from
 * the file system and may hold escape sequences, so they are escaped like finding fields (lint and
 * scan already escape message, file and skill where findings are built).
 */
export function buildReport(tool: "lint" | "scan", root: string, skills: string[], findings: Finding[]): CheckReport {
  const sorted = [...findings].sort(compareFindings);
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of sorted) counts[f.severity]++;
  return { tool, root: escapeUnsafe(root), skills: skills.map((s) => escapeUnsafe(s)), findings: sorted, counts };
}

const ANSI = {
  red: "\u001b[31m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m",
  dim: "\u001b[2m",
  bold: "\u001b[1m",
  underline: "\u001b[4m",
  reset: "\u001b[0m",
};

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Format a report like eslint's stylish output, grouped by skill:
 *
 *   skill-name
 *     skill-name/SKILL.md:12:3  error  message  [scan/pipe-to-shell] (AST01, AST02)
 *       evidence: curl ... | sh
 *
 *   ✖ 3 problems (1 error, 1 warning, 1 info) in 2 skills
 *
 * Every string that came from a scanned file goes through safeEvidence, so a skill cannot inject
 * terminal escape sequences into the output.
 */
export function formatText(report: CheckReport, opts: { color?: boolean } = {}): string {
  const c = opts.color
    ? ANSI
    : { red: "", yellow: "", cyan: "", dim: "", bold: "", underline: "", reset: "" };
  const sevColor = (s: Severity): string => (s === "error" ? c.red : s === "warning" ? c.yellow : c.cyan);
  const lines: string[] = [];
  const bySkill = new Map<string, Finding[]>();
  for (const f of report.findings) {
    const list = bySkill.get(f.skill);
    if (list) list.push(f);
    else bySkill.set(f.skill, [f]);
  }
  for (const [skill, findings] of bySkill) {
    lines.push(`${c.underline}${safeEvidence(skill || "(root)", 200)}${c.reset}`);
    for (const f of findings) {
      const loc = `${safeEvidence(f.file, 300)}${f.line ? `:${f.line}${f.column ? `:${f.column}` : ""}` : ""}`;
      const cats = f.categories?.length ? ` ${c.dim}(${f.categories.join(", ")})${c.reset}` : "";
      lines.push(
        `  ${loc}  ${sevColor(f.severity)}${f.severity}${c.reset}  ${safeEvidence(f.message, 400)}  ${c.dim}[${f.ruleId}]${c.reset}${cats}`,
      );
      if (f.evidence) lines.push(`    ${c.dim}evidence: ${safeEvidence(f.evidence)}${c.reset}`);
    }
    lines.push("");
  }
  const { error, warning, info } = report.counts;
  const total = error + warning + info;
  const skills = plural(report.skills.length, "skill");
  if (total === 0) {
    lines.push(`${c.bold}✔ ${report.tool}: no problems in ${skills}${c.reset}`);
  } else {
    const color = error ? c.red : warning ? c.yellow : c.cyan;
    lines.push(
      `${color}${c.bold}✖ ${report.tool}: ${plural(total, "problem")} (${plural(error, "error")}, ${plural(warning, "warning")}, ${info} info) in ${skills}${c.reset}`,
    );
  }
  return lines.join("\n");
}

/** 0 when no finding is at or above `failOn`, else 1. "none" always returns 0. */
export function exitCodeFor(reports: CheckReport[], failOn: "error" | "warning" | "none"): number {
  if (failOn === "none") return 0;
  const threshold = SEV_RANK[failOn];
  for (const r of reports) {
    for (const f of r.findings) if (SEV_RANK[f.severity] >= threshold) return 1;
  }
  return 0;
}
