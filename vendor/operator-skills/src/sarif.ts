// SARIF 2.1.0 output for GitHub code scanning and other SARIF viewers.
//
// One run per file (GitHub rejects uploads with several runs of the same tool and category),
// holding the findings of every report passed in. Artifact URIs are relative to the current
// working directory, which is the repository root when run in CI, with uriBaseId %SRCROOT%.

import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { CheckReport, Finding, RuleMeta, Severity } from "./types.ts";
import { CATEGORIES, CATEGORY_VERSION } from "./scan/categories.ts";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const SPEC_URL = "https://agentskills.io/specification";

const LEVEL: Record<Severity, "error" | "warning" | "note"> = { error: "error", warning: "warning", info: "note" };
/** GitHub maps security-severity to critical (>= 9), high (7-8.9), medium (4-6.9), low (< 4). */
const SECURITY_SEVERITY: Record<Severity, string> = { error: "8.0", warning: "5.0", info: "2.0" };

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  helpUri: string;
  help: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
  properties: { tags: string[]; precision: string; "security-severity"?: string; family?: string };
}

function ruleName(id: string): string {
  return id
    .split(/[/-]/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join("");
}

function isScanRule(id: string): boolean {
  return id.startsWith("scan/");
}

function toSarifRule(r: RuleMeta & { family?: string }): SarifRule {
  const scan = isScanRule(r.id);
  const cats = r.categories ?? [];
  const firstCat = CATEGORIES.find((c) => c.id === cats[0]);
  const catText = cats.length
    ? ` Categories (${CATEGORY_VERSION}): ${cats.map((id) => `${id} ${CATEGORIES.find((c) => c.id === id)?.title ?? ""}`.trim()).join("; ")}.`
    : "";
  return {
    id: r.id,
    name: ruleName(r.id),
    shortDescription: { text: r.description },
    fullDescription: { text: `${r.description}.${catText}` },
    helpUri: scan ? (firstCat?.url ?? SPEC_URL) : SPEC_URL,
    help: { text: `${r.description}.${catText} See docs/rules.md in the skillcheck repository for the rationale and sources.` },
    defaultConfiguration: { level: LEVEL[r.defaultSeverity] },
    properties: {
      tags: scan ? ["security", ...cats, ...(r.family ? [r.family] : [])] : ["agent-skills", "correctness"],
      precision: scan ? "medium" : "high",
      ...(scan ? { "security-severity": SECURITY_SEVERITY[r.defaultSeverity] } : {}),
      ...(r.family ? { family: r.family } : {}),
    },
  };
}

/** URI of a finding's file relative to the working directory, forward slashes, percent-encoded. */
export function artifactUri(root: string, file: string): string {
  const abs = resolve(root, file);
  const rel = relative(process.cwd(), abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return pathToFileURL(abs).href;
  return rel.split(sep).map(encodeURIComponent).join("/");
}

/** Remove volatile parts (line numbers, counts) so a fingerprint survives unrelated edits. */
function stableMessage(m: string): string {
  return m.replace(/\d+/g, "#");
}

/** Convert reports to a SARIF 2.1.0 log. */
export function toSarif(reports: CheckReport[], rules: RuleMeta[], toolVersion: string): object {
  const sarifRules: SarifRule[] = [];
  const index = new Map<string, number>();
  const addRule = (r: RuleMeta): number => {
    const existing = index.get(r.id);
    if (existing !== undefined) return existing;
    index.set(r.id, sarifRules.length);
    sarifRules.push(toSarifRule(r));
    return sarifRules.length - 1;
  };
  for (const r of rules) addRule(r);

  const occurrences = new Map<string, number>();
  const results: object[] = [];
  for (const report of reports) {
    for (const f of report.findings) {
      const ruleIndex =
        index.get(f.ruleId) ??
        addRule({ id: f.ruleId, description: f.ruleId, defaultSeverity: f.severity, ...(f.categories ? { categories: f.categories } : {}) });
      const uri = artifactUri(report.root, f.file);
      const base = createHash("sha256")
        .update([f.ruleId, uri, stableMessage(f.message), f.evidence ?? ""].join("\u0000"))
        .digest("hex")
        .slice(0, 32);
      const n = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, n);
      results.push(toResult(f, ruleIndex, uri, `${base}:${n}`, report.tool));
    }
  }

  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "skillcheck",
            version: toolVersion,
            informationUri: SPEC_URL,
            rules: sarifRules,
          },
        },
        originalUriBaseIds: {
          "%SRCROOT%": { uri: pathToFileURL(process.cwd() + sep).href },
        },
        columnKind: "utf16CodeUnits",
        results,
        properties: { categoryVersion: CATEGORY_VERSION },
      },
    ],
  };
}

function toResult(f: Finding, ruleIndex: number, uri: string, fingerprint: string, tool: string): object {
  const region =
    f.line !== undefined && f.line >= 1
      ? { region: { startLine: f.line, ...(f.column !== undefined && f.column >= 1 ? { startColumn: f.column } : {}) } }
      : {};
  const relativeUri = !uri.startsWith("file:");
  return {
    ruleId: f.ruleId,
    ruleIndex,
    level: LEVEL[f.severity],
    message: { text: f.evidence ? `${f.message}. Evidence: ${f.evidence}` : f.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri, ...(relativeUri ? { uriBaseId: "%SRCROOT%" } : {}) },
          ...region,
        },
      },
    ],
    partialFingerprints: { "skillcheck/v1": fingerprint },
    properties: {
      tool,
      skill: f.skill,
      ...(f.family ? { family: f.family } : {}),
      ...(f.categories?.length ? { categories: f.categories } : {}),
      ...(isScanRule(f.ruleId) ? { "security-severity": SECURITY_SEVERITY[f.severity] } : {}),
    },
  };
}
