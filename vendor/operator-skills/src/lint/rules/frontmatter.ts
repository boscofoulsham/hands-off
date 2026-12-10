// Structure and frontmatter rules: SKILL.md present, frontmatter valid, spec fields only, and the
// name, compatibility, metadata, license and allowed-tools fields.

import type { Finding, ParsedSkill } from "../../types.ts";
import { BEST, CC_DOCS, CLAUDE_UPLOAD, SPEC, finding, frontmatterLines, keyLine, type LintRule } from "../util.ts";

export const SPEC_FIELDS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"] as const;

/** Claude Code extension fields (outside the spec) that break claude.ai and Skills API uploads. */
export const CLAUDE_CODE_FIELDS = [
  "when_to_use", "argument-hint", "arguments", "disable-model-invocation", "user-invocable", "disallowed-tools",
  "model", "effort", "context", "agent", "background", "hooks", "paths", "shell",
];

function fm(skill: ParsedSkill): Record<string, unknown> | null {
  return skill.frontmatter;
}

export const skillMdMissing: LintRule = {
  id: "lint/skill-md-missing",
  description: "Skill folder has no SKILL.md",
  defaultSeverity: "error",
  rationale: "A skill is a folder containing SKILL.md; it is the one required file, and claude.ai lists a missing SKILL.md as a common upload failure.",
  source: `${SPEC} ; ${CLAUDE_UPLOAD}`,
  check(skill) {
    if (!skill.parseErrors.some((e) => e === "SKILL.md not found")) return [];
    const near = skill.files.find((f) => f.path.toLowerCase() === "skill.md");
    const msg = near ? `SKILL.md not found (found "${near.path}"; the file name is case-sensitive)` : "SKILL.md not found";
    return [finding(this, skill, skill.skillMdPath, msg)];
  },
};

export const frontmatterMissing: LintRule = {
  id: "lint/frontmatter-missing",
  description: "SKILL.md does not start with YAML frontmatter between --- lines",
  defaultSeverity: "error",
  rationale: "name and description are required and live in the frontmatter; without it no platform can list or trigger the skill.",
  source: SPEC,
  check(skill) {
    if (!skill.parseErrors.some((e) => e.startsWith("SKILL.md has no YAML frontmatter"))) return [];
    return [finding(this, skill, skill.skillMdPath, "SKILL.md has no YAML frontmatter between --- lines at the top", { line: 1 })];
  },
};

export const frontmatterInvalid: LintRule = {
  id: "lint/frontmatter-invalid",
  description: "Frontmatter is not valid YAML or not a mapping (duplicate keys included)",
  defaultSeverity: "error",
  rationale: "The reference validator rejects a skill whose frontmatter does not parse.",
  source: SPEC,
  check(skill) {
    return skill.parseErrors
      .filter((e) => e.startsWith("frontmatter is not"))
      .map((e) => finding(this, skill, skill.skillMdPath, e, { line: 1 }));
  },
};

export const parseError: LintRule = {
  id: "lint/parse-error",
  description: "The skill folder could not be read completely",
  defaultSeverity: "error",
  rationale: "Unreadable directories or more files than the parser lists mean parts of the skill were not checked.",
  source: "skillcheck",
  check(skill) {
    const known = (e: string): boolean =>
      e === "SKILL.md not found" || e.startsWith("SKILL.md has no YAML frontmatter") || e.startsWith("frontmatter is not");
    return [...new Set(skill.parseErrors.filter((e) => !known(e)))].map((e) => finding(this, skill, skill.skillMdPath, e));
  },
};

export const unknownKey: LintRule = {
  id: "lint/frontmatter-unknown-key",
  description: "Frontmatter key outside the spec (name, description, license, compatibility, metadata, allowed-tools)",
  defaultSeverity: "warning",
  rationale:
    "The reference validator reports any other key as unexpected, and the Claude Code docs say claude.ai and Skills API uploads fail when other keys are present. Claude Code extension fields work only in Claude Code; put portable extras under metadata.",
  source: `${SPEC} ; ${CC_DOCS}`,
  check(skill) {
    const f = fm(skill);
    if (!f) return [];
    const out: Finding[] = [];
    for (const key of Object.keys(f)) {
      if ((SPEC_FIELDS as readonly string[]).includes(key)) continue;
      const cc = CLAUDE_CODE_FIELDS.includes(key);
      out.push(
        finding(
          this,
          skill,
          skill.skillMdPath,
          cc
            ? `"${key}" is a Claude Code extension field, not in the Agent Skills spec; claude.ai and Skills API uploads reject non-spec keys`
            : `unknown frontmatter key "${key}"; claude.ai and Skills API uploads reject non-spec keys (move it under metadata)`,
          { line: keyLine(skill, key) },
        ),
      );
    }
    return out;
  },
};

export const nameMissing: LintRule = {
  id: "lint/name-missing",
  description: "Frontmatter has no name",
  defaultSeverity: "error",
  rationale: "name is required by the spec; platforms list and invoke skills by it.",
  source: SPEC,
  check(skill) {
    const f = fm(skill);
    if (!f || (f.name !== undefined && f.name !== null && f.name !== "")) return [];
    return [finding(this, skill, skill.skillMdPath, "frontmatter has no name", { line: keyLine(skill, "name") ?? 1 })];
  },
};

const NAME_CHARS = /^[a-z0-9-]+$/;

/** Problems with a name value, empty when valid. */
export function nameProblems(name: unknown): string[] {
  if (typeof name !== "string") return [`name must be a string, got ${Array.isArray(name) ? "a list" : typeof name}`];
  const out: string[] = [];
  if (name.length > 64) out.push(`name is ${name.length} characters (max 64)`);
  if (!NAME_CHARS.test(name)) {
    const bad = [...new Set([...name].filter((c) => !/[a-z0-9-]/.test(c)))].slice(0, 5);
    out.push(`name may only contain lowercase letters a-z, digits and hyphens (found ${bad.map((c) => JSON.stringify(c)).join(", ")})`);
  }
  if (name.startsWith("-") || name.endsWith("-")) out.push("name must not start or end with a hyphen");
  if (name.includes("--")) out.push('name must not contain consecutive hyphens ("--")');
  return out;
}

export const nameInvalid: LintRule = {
  id: "lint/name-invalid",
  description: "name is not 1-64 characters of [a-z0-9-] without leading, trailing or doubled hyphens",
  defaultSeverity: "error",
  rationale:
    "Spec constraints. The spec allows Unicode lowercase letters, but Anthropic documents lowercase letters, numbers and hyphens, and ASCII is the portable subset; XML tags are excluded by the same rule.",
  source: `${SPEC} ; ${BEST}`,
  check(skill) {
    const f = fm(skill);
    if (!f || f.name === undefined || f.name === null || f.name === "") return [];
    return nameProblems(f.name).map((p) => finding(this, skill, skill.skillMdPath, p, { line: keyLine(skill, "name") }));
  },
};

export const nameMatchesFolder: LintRule = {
  id: "lint/name-matches-folder",
  description: "name differs from the skill folder name",
  defaultSeverity: "error",
  rationale: "The spec requires name to match the parent directory; a mismatch is the first upload failure claude.ai lists.",
  source: `${SPEC} ; ${CLAUDE_UPLOAD}`,
  check(skill) {
    const f = fm(skill);
    if (!f || typeof f.name !== "string" || f.name === "" || f.name === skill.folderName) return [];
    return [
      finding(this, skill, skill.skillMdPath, `name "${f.name}" does not match the folder name "${skill.folderName}"`, { line: keyLine(skill, "name") }),
    ];
  },
};

export const nameReserved: LintRule = {
  id: "lint/name-reserved-word",
  description: 'name contains a reserved word ("anthropic", "claude")',
  defaultSeverity: "warning",
  rationale: "Anthropic's best practices list anthropic and claude as reserved words for skill names; such names also read as vendor endorsement (OWASP AST04 brand impersonation).",
  source: BEST,
  check(skill) {
    const f = fm(skill);
    if (!f || typeof f.name !== "string") return [];
    const hit = /anthropic|claude/i.exec(f.name);
    if (!hit) return [];
    return [finding(this, skill, skill.skillMdPath, `name contains the reserved word "${hit[0].toLowerCase()}"`, { line: keyLine(skill, "name") })];
  },
};

const VAGUE_NAMES = new Set(["helper", "helpers", "utils", "util", "utilities", "tools", "tool", "documents", "data", "files", "misc", "stuff", "skill", "my-skill", "test"]);

export const nameVague: LintRule = {
  id: "lint/name-vague",
  description: "name is vague (helper, utils, tools, documents, data, files)",
  defaultSeverity: "info",
  rationale: "Best practices advise against vague or overly generic names and suggest gerund or noun-phrase names (processing-pdfs, pdf-processing).",
  source: BEST,
  check(skill) {
    const f = fm(skill);
    if (!f || typeof f.name !== "string" || !VAGUE_NAMES.has(f.name)) return [];
    return [finding(this, skill, skill.skillMdPath, `name "${f.name}" is vague; say what the skill does (e.g. processing-pdfs)`, { line: keyLine(skill, "name") })];
  },
};

export const compatibilityInvalid: LintRule = {
  id: "lint/compatibility-invalid",
  description: "compatibility is not a non-empty string of at most 500 characters",
  defaultSeverity: "error",
  rationale: "Spec: optional, max 500 characters; the reference validator checks it is a string within that length.",
  source: SPEC,
  check(skill) {
    const f = fm(skill);
    if (!f || !("compatibility" in f)) return [];
    const v = f.compatibility;
    const line = keyLine(skill, "compatibility");
    if (typeof v !== "string") return [finding(this, skill, skill.skillMdPath, `compatibility must be a string, got ${v === null ? "null" : typeof v}`, { line })];
    if (v.trim() === "") return [finding(this, skill, skill.skillMdPath, "compatibility is empty; remove it or describe the requirement", { line })];
    if (v.length > 500) return [finding(this, skill, skill.skillMdPath, `compatibility is ${v.length} characters (max 500)`, { line })];
    return [];
  },
};

export const metadataInvalid: LintRule = {
  id: "lint/metadata-invalid",
  description: "metadata is not a mapping of string keys to string values",
  defaultSeverity: "warning",
  rationale:
    "The spec defines metadata as a map from string keys to string values. YAML turns version: 1.0 into a number, which strict consumers may reject; quote it. A warning because the reference validator does not check metadata.",
  source: SPEC,
  check(skill) {
    const f = fm(skill);
    if (!f || !("metadata" in f)) return [];
    const v = f.metadata;
    const line = keyLine(skill, "metadata");
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      return [finding(this, skill, skill.skillMdPath, `metadata must be a mapping, got ${v === null ? "null" : Array.isArray(v) ? "a list" : typeof v}`, { line })];
    }
    const out: Finding[] = [];
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val !== "string") {
        out.push(
          finding(this, skill, skill.skillMdPath, `metadata.${k} must be a string, got ${val === null ? "null" : Array.isArray(val) ? "a list" : typeof val}${typeof val === "number" ? " (quote it)" : ""}`, {
            line: line !== undefined ? findSubkeyLine(skill, line, k) : undefined,
          }),
        );
      }
    }
    return out;
  },
};

function findSubkeyLine(skill: ParsedSkill, from: number, key: string): number {
  const lines = frontmatterLines(skill);
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s+["']?${esc}["']?\\s*:`);
  for (let i = from; i < Math.min(lines.length, skill.bodyStartLine - 1); i++) {
    if (re.test(lines[i] ?? "")) return i + 1;
  }
  return from;
}

export const allowedToolsType: LintRule = {
  id: "lint/allowed-tools-type",
  description: "allowed-tools is not a space-separated string",
  defaultSeverity: "warning",
  rationale: "The spec defines allowed-tools as a space-separated string (experimental). Some agents accept a YAML list, others do not.",
  source: SPEC,
  check(skill) {
    const f = fm(skill);
    if (!f || !("allowed-tools" in f)) return [];
    const v = f["allowed-tools"];
    if (typeof v === "string") return [];
    return [
      finding(this, skill, skill.skillMdPath, `allowed-tools should be a space-separated string, got ${v === null ? "null" : Array.isArray(v) ? "a list" : typeof v}`, {
        line: keyLine(skill, "allowed-tools"),
      }),
    ];
  },
};

export const licenseType: LintRule = {
  id: "lint/license-type",
  description: "license is not a short string",
  defaultSeverity: "warning",
  rationale: "The spec describes license as a license name or a reference to a bundled license file, recommended to be short.",
  source: SPEC,
  check(skill) {
    const f = fm(skill);
    if (!f || !("license" in f)) return [];
    const v = f.license;
    const line = keyLine(skill, "license");
    if (typeof v !== "string" || v.trim() === "") return [finding(this, skill, skill.skillMdPath, "license must be a non-empty string", { line })];
    if (v.length > 200) return [finding(this, skill, skill.skillMdPath, `license is ${v.length} characters; name the license or point to a bundled LICENSE file`, { line })];
    return [];
  },
};

export const FRONTMATTER_RULES: LintRule[] = [
  skillMdMissing,
  frontmatterMissing,
  frontmatterInvalid,
  parseError,
  unknownKey,
  nameMissing,
  nameInvalid,
  nameMatchesFolder,
  nameReserved,
  nameVague,
  compatibilityInvalid,
  metadataInvalid,
  allowedToolsType,
  licenseType,
];
