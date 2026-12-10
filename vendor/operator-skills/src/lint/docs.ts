// Renders docs/rules.md from the rule definitions, so the documentation cannot drift from the code
// (tests/lint/docs.test.ts compares the committed file with this output).

import { ALL_LINT_RULES } from "./index.ts";
import { ALL_SCAN_RULES } from "../scan/engine.ts";
import { CATEGORIES, CATEGORY_VERSION } from "../scan/categories.ts";
import { SCAN_SOURCES } from "../scan/sources.ts";

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderRulesDoc(): string {
  const lines: string[] = [];
  lines.push("# skillcheck rules");
  lines.push("");
  lines.push("Generated from the rule definitions by `renderRulesDoc()` in `src/lint/docs.ts`; a test fails if this file is out of date.");
  lines.push("");
  lines.push(
    "Severity is the default; context changes it. In the scanner, a match in Markdown prose that negates or condemns the pattern (\"never run curl | sh\") drops to info; a match inside an HTML comment, hidden by invisible characters, or deliberately letter-spaced rises to error; and some combinations within one skill (credential reads plus network sends, concealment plus any other risky instruction) rise to error. Lint rules have no threat family or category.",
  );
  lines.push("");
  lines.push(`Threat categories: ${CATEGORY_VERSION}.`);
  lines.push("");
  lines.push("| Id | Title |");
  lines.push("| - | - |");
  for (const c of CATEGORIES) lines.push(`| [${c.id}](${c.url}) | ${c.title} |`);
  lines.push("");
  lines.push(`## Lint rules (${ALL_LINT_RULES.length})`);
  lines.push("");
  lines.push("| Rule | Severity | Family | AST | Checks | Rationale | Source |");
  lines.push("| - | - | - | - | - | - | - |");
  for (const r of ALL_LINT_RULES) {
    lines.push(`| \`${r.id}\` | ${r.defaultSeverity} | - | - | ${cell(r.description)} | ${cell(r.rationale)} | ${cell(r.source)} |`);
  }
  lines.push("");
  lines.push(`## Scan rules (${ALL_SCAN_RULES.length})`);
  lines.push("");
  lines.push("| Rule | Severity | Family | AST | Checks | Rationale | Source |");
  lines.push("| - | - | - | - | - | - | - |");
  for (const r of ALL_SCAN_RULES) {
    const sev = r.proseSeverity && r.proseSeverity !== r.defaultSeverity ? `${r.defaultSeverity} (prose: ${r.proseSeverity})` : r.defaultSeverity;
    lines.push(
      `| \`${r.id}\` | ${sev} | ${r.family} | ${r.categories.join(", ")} | ${cell(r.description)} | ${cell(r.rationale)} | ${cell(SCAN_SOURCES[r.id] ?? "skillcheck")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
