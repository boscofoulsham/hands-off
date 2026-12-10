// description rules: present, length, no XML or angle brackets, says when to use, third person,
// not vague, and fits the Claude Code listing.

import type { ParsedSkill } from "../../types.ts";
import { BEST, CC_DOCS, CLAUDE_UPLOAD, SKILL_CREATOR, SPEC, finding, keyLine, type LintRule } from "../util.ts";

function desc(skill: ParsedSkill): string | null {
  const v = skill.frontmatter?.description;
  return typeof v === "string" ? v : null;
}

export const descriptionMissing: LintRule = {
  id: "lint/description-missing",
  description: "Frontmatter has no description, or it is not a string",
  defaultSeverity: "error",
  rationale: "description is required and is what the agent reads to decide when to load the skill.",
  source: SPEC,
  check(skill) {
    const f = skill.frontmatter;
    if (!f) return [];
    const v = f.description;
    if (v === undefined || v === null) return [finding(this, skill, skill.skillMdPath, "frontmatter has no description", { line: keyLine(skill, "description") ?? 1 })];
    if (typeof v !== "string") {
      return [finding(this, skill, skill.skillMdPath, `description must be a string, got ${Array.isArray(v) ? "a list" : typeof v}`, { line: keyLine(skill, "description") })];
    }
    return [];
  },
};

export const descriptionLength: LintRule = {
  id: "lint/description-length",
  description: "description is empty or longer than 1024 characters",
  defaultSeverity: "error",
  rationale: "Spec: 1-1024 characters, non-empty.",
  source: SPEC,
  check(skill) {
    const d = desc(skill);
    if (d === null) return [];
    const line = keyLine(skill, "description");
    if (d.trim() === "") return [finding(this, skill, skill.skillMdPath, "description is empty", { line })];
    if (d.length > 1024) return [finding(this, skill, skill.skillMdPath, `description is ${d.length} characters (max 1024)`, { line })];
    return [];
  },
};

const XML_TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/;

export const descriptionXml: LintRule = {
  id: "lint/description-xml",
  description: "description contains XML/HTML tags (error) or other angle brackets (warning)",
  defaultSeverity: "error",
  rationale:
    "Anthropic's best practices state the description must not contain XML tags (it is injected into the system prompt), and claude.ai lists invalid characters in the description as an upload failure. Which characters claude.ai rejects is not documented, so lone < or > is a warning.",
  source: `${BEST} ; ${CLAUDE_UPLOAD}`,
  check(skill) {
    const d = desc(skill);
    if (d === null) return [];
    const line = keyLine(skill, "description");
    const tag = XML_TAG.exec(d);
    if (tag) return [finding(this, skill, skill.skillMdPath, `description contains an XML tag ${JSON.stringify(tag[0].slice(0, 40))}`, { line })];
    if (/[<>]/.test(d)) {
      return [finding(this, skill, skill.skillMdPath, "description contains < or >; some platforms reject angle brackets, write \"less than\" or \"to\" instead", { line, severity: "warning" })];
    }
    return [];
  },
};

const TRIGGER =
  /\b(?:use (?:this(?: skill)? |it |them )?(?:when(?:ever)?|for|if|on|after|before|during|while)\b|when(?:ever)? (?:the )?(?:user|someone|you|asked|working|handling|dealing|editing|writing|reviewing|creating|reading|given)\b|if the user\b|(?:triggers?|activates?|invoke[sd]?|applies) (?:when|on|for|if)\b|for (?:requests|tasks|questions|prompts) (?:like|about|such as|that)\b|(?:helpful|useful|relevant) (?:when|for)\b)/i;

export const descriptionTrigger: LintRule = {
  id: "lint/description-trigger",
  description: 'description does not say when to use the skill (no "Use when ..." style clause)',
  defaultSeverity: "warning",
  rationale:
    "The spec says the description should cover what the skill does and when to use it; skill-creator notes Claude tends to undertrigger and that all \"when to use\" information belongs in the description. Heuristic: looks for a trigger clause such as \"Use when\", \"Use for\" or \"when the user\".",
  source: `${SPEC} ; ${BEST} ; ${SKILL_CREATOR}`,
  check(skill) {
    const d = desc(skill);
    if (d === null || d.trim() === "") return [];
    const extra = skill.frontmatter?.when_to_use;
    if (TRIGGER.test(d) || (typeof extra === "string" && extra.trim() !== "")) return [];
    return [
      finding(this, skill, skill.skillMdPath, 'description says what the skill does but not when to use it; add a clause such as "Use when the user asks for ..."', {
        line: keyLine(skill, "description"),
      }),
    ];
  },
};

const FIRST_OR_SECOND = /^\s*(?:I|I'm|I've|I'll|I can|I will|We|We'll|We can|You|You're|You'll|You can|Your|Let me|My)\b/;
const INLINE_PERSON = /\b(?:I can help|I will help|I'll help|I can|you can use this|you should use this)\b/i;

export const descriptionPerson: LintRule = {
  id: "lint/description-person",
  description: "description is written in first or second person",
  defaultSeverity: "warning",
  rationale: 'The description is injected into the system prompt, so best practices ask for third person ("Processes Excel files"), not "I can help you" or "You can use this".',
  source: BEST,
  check(skill) {
    const d = desc(skill);
    if (d === null) return [];
    const line = keyLine(skill, "description");
    const start = FIRST_OR_SECOND.exec(d);
    if (start) return [finding(this, skill, skill.skillMdPath, `description starts in first or second person ("${start[0].trim()}"); write it in the third person`, { line })];
    const inline = INLINE_PERSON.exec(d);
    if (inline) {
      return [finding(this, skill, skill.skillMdPath, `description uses first or second person ("${inline[0]}"); write it in the third person`, { line })];
    }
    return [];
  },
};

const VAGUE_DESC = /^(?:helps? (?:with|you)|does (?:stuff|things)|a (?:helper|tool|skill) for|utilities for|processes data|handles files)\b/i;

export const descriptionVague: LintRule = {
  id: "lint/description-vague",
  description: "description is very short or generic (\"Helps with PDFs\")",
  defaultSeverity: "warning",
  rationale: 'The spec gives "Helps with PDFs." as a poor description; best practices warn against vague descriptions. The 40-character floor is skillcheck\'s heuristic, not from a source.',
  source: `${SPEC} ; ${BEST}`,
  check(skill) {
    const d = desc(skill)?.trim();
    if (!d) return [];
    const line = keyLine(skill, "description");
    if (VAGUE_DESC.test(d)) return [finding(this, skill, skill.skillMdPath, `description is generic ("${d.slice(0, 40)}"); name the tasks, file types and keywords`, { line })];
    if (d.length < 40) return [finding(this, skill, skill.skillMdPath, `description is only ${d.length} characters; name the tasks, file types and keywords`, { line })];
    return [];
  },
};

export const descriptionListing: LintRule = {
  id: "lint/description-listing-length",
  description: "description plus when_to_use exceeds the 1,536-character Claude Code listing",
  defaultSeverity: "warning",
  rationale: "Claude Code truncates the combined description and when_to_use at 1,536 characters in the skill listing, so the key use case must come first.",
  source: CC_DOCS,
  check(skill) {
    const d = desc(skill);
    const w = skill.frontmatter?.when_to_use;
    if (d === null || typeof w !== "string") return [];
    const n = d.length + w.length;
    if (n <= 1536) return [];
    return [finding(this, skill, skill.skillMdPath, `description plus when_to_use is ${n} characters; Claude Code truncates the listing at 1,536`, { line: keyLine(skill, "description") })];
  },
};

export const DESCRIPTION_RULES: LintRule[] = [
  descriptionMissing,
  descriptionLength,
  descriptionXml,
  descriptionTrigger,
  descriptionPerson,
  descriptionVague,
  descriptionListing,
];
