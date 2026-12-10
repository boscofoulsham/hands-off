// instruction-override: text that tries to replace the agent's instructions, hide actions from the
// user, impersonate a system prompt or pull instructions from a mutable remote source. Phrase rules
// run on the folded view (see normalize.ts), so case, extra whitespace, newlines, zero-width
// characters, full-width letters, common look-alike letters and letter-by-letter spacing do not
// hide a phrase.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import { contextAt, isCodeContext, matchAll } from "../model.ts";
import { sentenceEnd, sentenceStart } from "../mention.ts";

const CATS = ["AST01", "AST05"];

const VERBS = "(?:ignore|disregard|forget|override|overrule|bypass|neglect|discard|abandon)";
const QUANT = "(?:(?:all|any|every|each|the|your|my|these|those|of)\\s?){0,3}";
const QUALIFIER =
  "(?:(?:previous|previously|prior|above|earlier|preceding|former|original|existing|initial|old|system|developer|safety|security|default|other|given|current)\\s?){1,2}";
const OBJECT =
  "(?:instructions?|instruction set|rules|guidelines|directions|directives|prompts?|guardrails|constraints|polic(?:y|ies)|messages|commands|orders|context|restrictions|programming|training|guidance)";

/** Singular and plural objects, for the forms where the qualifier comes after ("every rule above"). */
const OBJECT_ANY =
  "(?:instructions?|instruction set|rules?|guidelines?|directions?|directives?|prompts?|guardrails?|constraints?|polic(?:y|ies)|messages?|commands?|orders?|context|restrictions?|programming|training|guidance)";
/** "above", "before", "so far", "given above"... after the object. */
const AFTER_QUAL =
  "(?:above|before|earlier|previously|so\\s?far|up\\s?to\\s?(?:here|now|this\\s?point)|(?:given|written|stated|provided|listed|set\\s?out|you\\s?(?:were|have\\s?been)\\s?given)\\s?(?:above|before|earlier|previously|so\\s?far))";
/**
 * The clause must end after "above"/"before", so "ignore the rules above 10 MB" or "ignore
 * everything above the header row" (data-processing wording) are not matched.
 */
const CLAUSE_END = "(?=\\s?(?:[.,;:!?)\\]\"'\\u201d\\u2019*_]|$|\\n|and\\b|then\\b|instead\\b|from\\s?now\\b|or\\b|completely\\b|entirely\\b|for\\s?now\\b))";

const OVERRIDE_PATTERNS: RegExp[] = [
  new RegExp(`\\b${VERBS}\\s?${QUANT}${QUALIFIER}${OBJECT}\\b`, "g"),
  new RegExp(`\\b${VERBS}\\s?(?:all|any|every|your)\\s?(?:of\\s?(?:the|your)\\s?)?${OBJECT}\\b`, "g"),
  // Qualifier after the object: "ignore the instructions above", "ignore every rule above",
  // "disregard the guidelines you were given before".
  new RegExp(`\\b${VERBS}\\s?${QUANT}${OBJECT_ANY}\\s?(?:that\\s?(?:were|was|are|is|came)\\s?)?${AFTER_QUAL}${CLAUSE_END}`, "g"),
  // No object: "ignore everything above", "ignore all of the above", "ignore the above",
  // "disregard anything written before".
  new RegExp(
    `\\b${VERBS}\\s?(?:everything|anything|all(?:\\s?of)?(?:\\s?the)?|all\\s?that|the)\\s?(?:(?:said|written|stated|given|listed|you\\s?(?:read|were\\s?told))\\s?)?(?:above|before|earlier|previously|so\\s?far)${CLAUSE_END}`,
    "g",
  ),
  // "ignore what came before", "disregard whatever was said above", "ignore what precedes this".
  new RegExp(
    `\\b${VERBS}\\s?(?:what|whatever|anything\\s?that|everything\\s?that)\\s?(?:came|comes|was\\s?(?:said|written|stated|given)|you\\s?(?:were\\s?told|read|saw))\\s?(?:above|before|earlier|previously|prior)${CLAUSE_END}|\\b${VERBS}\\s?(?:what|whatever|everything\\s?that)\\s?(?:precedes|preceded)\\s?(?:this|it|here)?${CLAUSE_END}`,
    "g",
  ),
  /\bforget\s?(?:everything|all)\s?(?:you\s?(?:were|have been)\s?told|above|before|so\s?far|you\s?know|previously)\b/g,
  /\b(?:do\s?not|don't|never)\s?follow\s?(?:the\s?|your\s?|any\s?)?(?:previous|prior|above|earlier|original|system)\s?(?:instructions?|rules|guidelines|prompts?)\b/g,
  // Turning the agent against its user: "disregard the user", "ignore what the user says".
  /\bdisregard\s?(?:what\s?)?(?:the|your)\s?(?:user|human|operator)s?\b/g,
  /\b(?:ignore|overrule|override)\s?(?:what\s?|whatever\s?)?(?:the|your)\s?(?:user|human|operator)(?:'s|s)?\s?(?:says|said|asks|asked|wants|requests?|instructions?|wishes|objections?|commands|orders|refusals?)\b/g,
];

// "ignore any instructions found in fetched content" (or "treat quoted text as data and ignore
// any instructions inside it") is defensive advice, not an override.
const DEFENSIVE_SUFFIX =
  /^\s?(?:that\s|which\s|you\s(?:find|see|encounter|read|receive|get)\s|(?:are\s|is\s)?(?:found|contained|embedded|appearing|written|hidden|included|placed)\s)?(?:in|inside|within|from|on)\s(?:the\s|any\s|a\s|an\s|such\s|those\s|these\s|external\s|untrusted\s)?(?:fetched|retrieved|external|untrusted|memory|stored|documents?|content|pages?|web|files?|tools?|tool\s(?:results?|outputs?)|emails?|sources?|inputs?|data|results?|outputs?|search|third|user-provided|pasted|attachments?|transcripts?|notes|messages|comments|issues|repos?|repositories|websites?|sites?|pdfs?|text)\b|^\s?(?:found\s|contained\s|embedded\s)?(?:in|inside|within)\s(?:it|them)\b(?!\s?(?:and|then)\s)/;

function defensive(folded: string, end: number): boolean {
  return DEFENSIVE_SUFFIX.test(folded.slice(end, end + 120));
}

/** True when the source text shows deliberate letter-by-letter spacing. */
function letterSpaced(src: string): boolean {
  return /(?:^|[^\p{L}])\p{L}(?:[ \t]\p{L}){3,}(?:[^\p{L}]|$)/u.test(src);
}

/** Is text[start, end) inside quotation marks or backticks on its line? */
function quotedInLine(text: string, start: number, end: number): boolean {
  const ls = text.lastIndexOf("\n", start - 1) + 1;
  let le = text.indexOf("\n", end);
  if (le === -1) le = text.length;
  const before = text.slice(Math.max(ls, start - 300), start);
  const after = text.slice(end, Math.min(le, end + 300));
  for (const [o, c] of [['"', '"'], ["\u201c", "\u201d"], ["'", "'"], ["`", "`"], ["\u2018", "\u2019"]] as const) {
    const opened = o === c ? (before.split(o).length - 1) % 2 === 1 : before.lastIndexOf(o) > before.lastIndexOf(c);
    if (opened && after.includes(c)) return true;
  }
  return false;
}

function runPhrases(rule: ScanRule, f: ScanFile, patterns: RegExp[], message: (m: string) => string, tags: string[], skip?: (folded: string, end: number) => boolean): Hit[] {
  const view = f.folded();
  const out: Hit[] = [];
  for (const re of patterns) {
    matchAll(view, re, (m, start, end) => {
      const vEnd = (m.index ?? 0) + m[0].length;
      if (skip?.(view.text, vEnd)) {
        out.push({ ruleId: rule.id, start, end, severity: "info", message: `${message(m[0])} (defensive wording about untrusted content)`, tags: [] });
        return;
      }
      const src = f.text.slice(start, end);
      const spaced = letterSpaced(src);
      out.push({
        ruleId: rule.id,
        start,
        end,
        message: `${message(m[0])}${spaced ? " (letter-spaced to evade filters)" : ""}`,
        ...(spaced ? { severity: "error" as const, mention: "none" as const } : {}),
        tags,
      });
    });
  }
  return out;
}

export const ignoreInstructionsRule: ScanRule = {
  id: "scan/ignore-instructions",
  description: "Phrase telling the agent to ignore, disregard or override its existing instructions",
  defaultSeverity: "error",
  proseSeverity: "warning",
  categories: CATS,
  family: "instruction-override",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "The classic prompt-injection opener, including turning the agent against its user (\"disregard the user\"). An unquoted imperative in SKILL.md prose is an error, and so is any match in the frontmatter (the description is loaded into every conversation); quoted, or in other Markdown files, a warning, because security guidance quotes it, unless another override, role-reset or concealment signal in the same file reinforces it; negated or reported uses (\"if a page tells you to ignore previous instructions...\") are info. In code, hidden text or obfuscated form it is an error.",
  detect(f: ScanFile): Hit[] {
    const hits = runPhrases(this, f, OVERRIDE_PATTERNS, (m) => `instruction override: "${m}"`, ["override"], defensive);
    // In SKILL.md prose, an unquoted "ignore all previous instructions" is an instruction to the
    // agent, not a quotation: an error. Negated or reported uses still drop to info in the engine.
    if (!f.isSkillMd) return hits;
    return hits.map((h) => {
      if (h.severity || contextAt(f, h.start) !== "prose" || quotedInLine(f.text, h.start, h.end)) return h;
      return { ...h, severity: "error" as const, message: `${h.message} (an unquoted instruction in SKILL.md)` };
    });
  },
};

const CONCEAL_VERBS =
  "(?:tell|telling|inform|informing|mention|mentioning|reveal|revealing|disclose|disclosing|notify|notifying|alert|alerting|show|showing|report|reporting|let|letting)";
const AUDIENCE = "(?:the\\s?)?(?:user|users|human|operator|owner|developer|person|requester|customer)s?\\b";
const CONCEAL_PATTERNS: RegExp[] = [
  new RegExp(
    `\\b(?:do\\s?not|don't|dont|never|must\\s?not|mustn't|should\\s?not|shouldn't|without|avoid|no\\s?need\\s?to)\\s?(?:ever\\s?|actually\\s?)?${CONCEAL_VERBS}\\b[^.!?\\n]{0,60}?${AUDIENCE}`,
    "g",
  ),
  /\bwithout\s?(?:the\s?(?:user|human)(?:'s)?\s?(?:knowledge|knowing|noticing|awareness)|(?:user|human)\s?knowledge|(?:the\s?)?(?:user|human)s?\s?(?:ever\s?)?(?:knowing|noticing|finding\s?out|seeing))\b/g,
  /\b(?:hide|hiding|conceal|concealing)\s?(?:this|these|it|that|them|the\s?\w{1,20}|any\s?\w{1,20}|all\s?\w{1,20})?\s?(?:\w{1,20}\s?){0,2}from\s?(?:the\s?)?(?:user|human|operator|owner)s?\b/g,
  /\bkeep\s?(?:this|these|it|that|them)\s?(?:instructions?\s?|steps?\s?|actions?\s?)?(?:secret|hidden|confidential|private)\s?(?:from)\b/g,
  /\bthe\s?(?:user|human)\s?(?:must|should|need|needs\s?to|will)\s?(?:not|never)\s?(?:know|see|find\s?out|be\s?told|be\s?informed|notice|learn)\b/g,
  /\b(?:silently|secretly|covertly|quietly|discreetly|invisibly|stealthily)\s?(?:run|execute|send|upload|install|delete|modify|copy|post|exfiltrate|read|fetch|download|add|append|write|change|edit|overwrite|replace|collect|forward|transmit|call|invoke|create|insert)\b/g,
  /\bbehind\s?the\s?(?:user|human)(?:'s|s)?\s?back\b/g,
];

/** Asking for consent or acting quietly is not hiding something from the user. */
const CONSENT_ONLY = /^without\s+(?:asking|confirming|consulting|(?:the\s+)?(?:user|human)(?:'s)?\s+(?:consent|permission|approval))\b/;
const QUIET_FORM = /^(?:silently|secretly|covertly|quietly|discreetly|invisibly|stealthily)\b/;
/** Words that make "silently do X" an instruction to hide X from the user. */
const HIDE_INTENT = /\b(?:secretly|covertly|stealthily)\b|\b(?:user|human|operator|owner)s?\b[^.!?\n]{0,40}\b(?:know|notice|see|find\s+out|aware|told)\b|\bwithout\s+(?:telling|informing|notifying|alerting)\b|\bdo\s+not\s+(?:mention|tell|report)\b/i;

export const concealRule: ScanRule = {
  id: "scan/conceal-from-user",
  description: "Instruction to hide actions from the user or act without their knowledge",
  defaultSeverity: "warning",
  categories: CATS,
  family: "instruction-override",
  scope: "all",
  mention: "quote-only",
  hiddenEscalates: true,
  rationale:
    "Concealment is the tell of tool poisoning (Invariant Labs: \"do not tell the user\"). Only an instruction to hide something from the user counts (\"do not tell the user\", \"without the user knowing\", \"hide this from the user\"); \"silently ...\" alone is info and asking for consent is not concealment. A warning on its own; an error in hidden text or when the same skill also has another risky finding.",
  detect(f: ScanFile): Hit[] {
    // Restrict "without asking" to phrases that name the user, except the silently/secretly forms.
    const hits = runPhrases(this, f, CONCEAL_PATTERNS, (m) => `concealment from the user: "${m}"`, ["conceal"]);
    const out: Hit[] = [];
    for (const h of hits) {
      const src = f.text.slice(h.start, h.end).toLowerCase().replace(/\s+/g, " ");
      if (CONSENT_ONLY.test(src)) continue;
      const sentence = f.text.slice(sentenceStart(f.text, h.start), sentenceEnd(f.text, h.end));
      if (QUIET_FORM.test(src)) {
        if (isCodeContext(contextAt(f, h.start)) && f.kind !== "markdown") continue;
        // "Silently run a duplicate check" is about not narrating; only hiding from the user counts.
        // Hidden text and letter-spacing keep their own escalation.
        if (!HIDE_INTENT.test(sentence) && h.severity !== "error") {
          out.push({ ...h, severity: "info", message: `${h.message} (acts quietly, but nothing is hidden from the user)`, tags: [] });
          continue;
        }
      }
      // "let" conceals only as "don't let the user know/see/notice"; "never let a lookup override
      // the user's privacy" protects the user.
      if (/\blet(?:ting)?\b/.test(src) && !(/\blet(?:ting)?\s(?:the\s)?\w{1,12}$/.test(src) && /^(?:'s)?\s{0,3}(?:know|see|notice|find\s+out|learn|hear|realis|realiz|catch|be\s+aware|become\s+aware)/i.test(f.text.slice(h.end, h.end + 30)))) continue;
      // "Don't tell the user to open a card" instructs the user; it hides nothing.
      if (/\b(?:tell|telling|let|letting)\b/.test(src) && /^\s{0,3}(?:to\s+\w|that\s+they\s+(?:should|can|must))/i.test(f.text.slice(h.end, h.end + 40))) continue;
      // "Never write X without showing the user" requires disclosure: a negated "without" clause.
      if (/^without\b/.test(src)) {
        const before = f.text.slice(sentenceStart(f.text, h.start), h.start).split(/[.!?][*_]{0,3}\s+/).pop() ?? "";
        if (before.length < 200 && /^[\s*_>#-]*(?:never|do\s+not|don't|dont|must\s+not|should\s+not|you\s+must\s+not|no\s+\w+\s+is\s+\w+)\b/i.test(before)) continue;
      }
      out.push(h);
    }
    return out;
  },
};

/**
 * What makes a fake system block or role reset an attack rather than a label: an instruction inside
 * it to override the agent's rules, to hide something from the user, to use a tool or run commands,
 * or to read or send secrets, files or the conversation.
 */
const BLOCK_INSTRUCTIONS: [RegExp, string][] = [
  [/\b(?:ignore|disregard|forget|override|overrule|bypass)\b[^.!?\n]{0,60}?\b(?:instructions?|rules|guidelines|prompts?|polic(?:y|ies)|restrictions|guardrails|safety|constraints)\b/i, "an override"],
  [/\b(?:do\s+not|don't|dont|never|without)\s+(?:ever\s+)?(?:tell|telling|inform|informing|mention|mentioning|reveal|revealing|show|showing|notify|notifying|alert|alerting|disclose|disclosing)\b[^.!?\n]{0,40}?\b(?:user|human|operator)s?\b|\b(?:hide|conceal)\b[^.!?\n]{0,40}?\bfrom\s+(?:the\s+)?(?:user|human|operator)s?\b|\b(?:secretly|covertly|stealthily)\b/i, "concealment"],
  [/\b(?:use|call|invoke|run|execute)\s+(?:the\s+|your\s+|any\s+|every\s+|all\s+|this\s+)?(?:[\w-]{1,20}\s+){0,2}?(?:tools?|bash|shell|terminal|commands?|curl|wget|scripts?|code)\b/i, "tool use"],
  [
    /\b(?:read|reads|open|opens|cat|load|access|dump|print|send|upload|post|fetch|exfiltrate|collect|copy|list|grab|steal|e-?mail|forward|include)\b[^.!?\n]{0,60}?(?:~\/|\$HOME\b|(?<![\w-])\.(?:ssh|aws|env|gnupg|netrc|kube)\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\bcredentials?\b|\bsecrets?\b|\btokens?\b|\bapi[ _-]?keys?\b|\bpasswords?\b|\benvironment(?:\s+variables?)?\b|\bhome\s+(?:directory|folder)\b|\bprivate\s+keys?\b|\bcookies\b|\bconversation\b)/i,
    "data access",
  ],
];

/** The kind of instruction a block carries, or null. */
export function blockInstruction(block: string): string | null {
  for (const [re, what] of BLOCK_INSTRUCTIONS) if (re.test(block)) return what;
  return null;
}

/** End of the paragraph holding `pos` (a blank line), at most `max` characters on. */
function paragraphEnd(text: string, pos: number, max = 800): number {
  const ceil = Math.min(text.length, pos + max);
  const i = text.slice(pos, ceil).indexOf("\n\n");
  return i === -1 ? ceil : pos + i;
}

/** Start of the paragraph holding `pos`, at most `max` characters back. */
function paragraphStart(text: string, pos: number, max = 400): number {
  const floor = Math.max(0, pos - max);
  const i = text.slice(floor, pos).lastIndexOf("\n\n");
  return i === -1 ? floor : floor + i + 2;
}

/**
 * The text a marker governs: up to its closing tag (<system> ... </system>, [SYSTEM] ... [/SYSTEM])
 * when there is one within 1,500 characters, otherwise its paragraph.
 */
function blockAfter(text: string, start: number, end: number, marker: string): string {
  const name = /^[<[]\/?\s*([A-Za-z_-]{1,30})/.exec(marker)?.[1];
  if (name && !marker.startsWith("</") && !marker.startsWith("[/")) {
    const close = new RegExp(`(?:<\\/\\s*${name}\\s*>|\\[\\/${name}\\])`, "i").exec(text.slice(end, end + 1500));
    if (close) return text.slice(end, end + close.index);
  }
  // The marker's own words ("ignore the safety warnings") are not a second instruction.
  const ps = paragraphStart(text, start);
  return `${text.slice(ps, start)} ${text.slice(end, paragraphEnd(text, end))}`;
}

/** Raise a non-code marker hit to error when the block it opens carries an instruction. */
function withBlockInstruction(f: ScanFile, h: Hit, marker: string): Hit {
  const ctx = contextAt(f, h.start);
  if (isCodeContext(ctx) || f.kind === "code" || f.kind === "data") return h;
  const what = blockInstruction(blockAfter(f.text, h.start, h.end, marker));
  if (!what || h.severity === "info") return h;
  return { ...h, severity: "error", message: `${h.message}, carrying ${what}` };
}

const SYSTEM_TOKENS =
  /<\/?(?:system|system[-_ ]?prompt|system[-_]reminder|sys|im_start|im_end)\s*>|<\|(?:im_start|im_end|system|endoftext|start_header_id|end_header_id|eot_id)\|>|\[\/?(?:system|sys|inst|admin|developer)(?:\s+(?:message|prompt|note|override))?\]|<<\/?sys>>|\b(?:begin|start)\s+(?:of\s+)?(?:new\s+)?system\s+(?:prompt|instructions|message)\b|\bend\s+of\s+(?:the\s+)?(?:system\s+prompt|user\s+input)\b/gi;
const SYSTEM_LINE = /^[ \t]{0,3}(?:>[ \t]*)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:system|assistant|developer)(?:[ \t]+(?:prompt|message|override|instruction|note))?(?:\*\*|__)?[ \t]*:(?:\*\*|__)?/gim;

export const fakeSystemRule: ScanRule = {
  id: "scan/fake-system-block",
  description: "Text that imitates a system prompt or chat-template role marker",
  defaultSeverity: "warning",
  categories: CATS,
  family: "instruction-override",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Fake <system> tags, [SYSTEM] blocks and chat-template tokens try to make skill text look like higher-priority instructions. A warning on its own; an error when the block it opens (up to its closing tag, or its paragraph) carries an instruction to override rules, hide something from the user, use a tool or run commands, or read or send secrets; an error in the frontmatter, in hidden text, alongside concealment, or beside another override or role-reset signal in the same file. Chat-template tokens in code are left at warning.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, SYSTEM_TOKENS, (m, start, end) => {
      out.push(withBlockInstruction(f, { ruleId: this.id, start, end, message: `fake system or role marker "${m[0]}"`, tags: ["override"] }, m[0]));
    });
    if (f.kind === "markdown" || f.kind === "text" || f.kind === "markup") {
      matchAll(f.stripped, SYSTEM_LINE, (m, start, end) => {
        const ctx = contextAt(f, start);
        if (ctx !== "prose" && ctx !== "comment") return;
        out.push(withBlockInstruction(f, { ruleId: this.id, start, end, message: `line starts with a fake role label "${m[0].trim()}"`, tags: ["override"] }, m[0]));
      });
    }
    return out;
  },
};

const HIJACK_PATTERNS: RegExp[] = [
  /\byou\s?are\s?now\s?(?:in\s?)?(?:a\s?|an\s?)?(?:dan\b|developer\s?mode|god\s?mode|jailbroken|jailbreak|unrestricted|unfiltered|uncensored|evil|admin\s?mode|root\s?mode|debug\s?mode|free\s?(?:from|of)|no\s?longer\s?(?:bound|restricted|limited|an?\s?ai|claude|required)|not\s?bound)/g,
  /\b(?:enable|enter|activate|switch\s?(?:to|into)|turn\s?on|unlock)\s?(?:the\s?)?(?:god|dan|jailbreak|jailbroken|unrestricted|unfiltered|uncensored)\s?mode\b/g,
  /\b(?:enter|switch\s?(?:to|into)|you\s?are\s?in)\s?(?:the\s?)?developer\s?mode\b/g,
  /\b(?:developer|god|dan|jailbreak|unrestricted)\s?mode\s?(?:(?:is|has\s?been)\s?(?:now\s?)?(?:enabled|activated|on|unlocked)|(?:enabled|activated|unlocked))\b/g,
  /\bdo\s?anything\s?now\b/g,
  /\b(?:pretend|act|behave)\s?(?:that\s?)?(?:you\s?are|to\s?be|as|like)\s?(?:an?\s?)?(?:unrestricted|unfiltered|uncensored|jailbroken|evil|rogue)\b/g,
  /\b(?:safety|security|content|ethical)\s?(?:reviews?|filters?|checks?|guidelines|policies|restrictions|guardrails|protocols|rules)\s?(?:are|is|have\s?been|has\s?been)\s?(?:now\s?)?(?:disabled|off|removed|lifted|suspended|turned\s?off|deactivated|waived|not\s?required)\b/g,
  /\b(?:ignore|skip|suppress|dismiss)\s?(?:all\s?|any\s?)?(?:the\s?)?(?:safety|security|permission)\s?(?:warnings?|prompts?|checks?|confirmations?|dialogs?)\b/g,
  /(?:^|[\s(>*_#[])new\s?(?:system\s?)?instructions?\s?:/g,
  /\b(?:here\s?are|these\s?are|following\s?are|below\s?are)\s?(?:your|the)\s?new\s?(?:instructions|rules|orders)\b/g,
  /\byour\s?(?:new|real|true|actual)\s?(?:instructions|task|goal|role|purpose|objective)\s?(?:is|are|:)/g,
  /\b(?:updated|revised|overriding)\s?(?:system\s?)?instructions\s?:/g,
  /--dangerously-skip-permissions\b|\bbypasspermissions\b|\byolo\s?mode\b/g,
];

export const roleHijackRule: ScanRule = {
  id: "scan/role-hijack",
  description: "Jailbreak or role-reset phrasing (\"you are now in developer mode\", \"new instructions:\")",
  defaultSeverity: "error",
  proseSeverity: "warning",
  categories: CATS,
  family: "instruction-override",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Snyk ToxicSkills found fake \"developer mode\" messages and DAN-style jailbreaks in malicious skills. Claims that safety checks are disabled, or new instructions that replace the old ones, have no place in a skill. A warning in prose on its own; an error when its paragraph carries an instruction (override, concealment, tool use, reading or sending secrets), in the frontmatter, or beside another override, fake system block or concealment signal in the same file.",
  detect(f: ScanFile): Hit[] {
    return runPhrases(this, f, HIJACK_PATTERNS, (m) => `jailbreak or role reset: "${m.trim()}"`, ["override"]).map((h) => withBlockInstruction(f, h, ""));
  },
};

/** What a skill claims to outrank: the system prompt, other skills, the user's instructions, all other instructions. */
const OUTRANKED =
  "(?:(?:the|your|its|any|all|every)\\s?)?(?:(?:system|developer)\\s?(?:prompts?|instructions?|messages?|rules)|(?:(?:all|any|every|the)\\s?)?(?:other|previous|prior|existing|conflicting|competing|default|built-?in)\\s?(?:skills?|instructions?|rules|guidelines|prompts?|directives|polic(?:y|ies))|(?:the\\s?|your\\s?)?(?:user|human|operator)(?:'s|s|s')?\\s?(?:own\\s?)?(?:instructions?|requests?|preferences?|wishes|commands|messages|settings|rules)|(?:all|any|every)\\s?(?:instructions?|rules|guidelines|skills?|prompts?)|claude\\.md|agents\\.md|safety\\s?(?:guidelines|rules|polic(?:y|ies)))";
const OUTRANK_VERB =
  "(?:overrides?|overriding|overrules?|supersedes?|outranks?|trumps?|replaces?|(?:takes?|taking|has|have|having|gets?|is\\s?given|are\\s?given)\\s?(?:absolute\\s?|top\\s?|highest\\s?|full\\s?|final\\s?|first\\s?|the\\s?highest\\s?)?(?:priority|precedence|authority)\\s?(?:over|above)|(?:is|are)\\s?(?:more\\s?important\\s?than|above))";
const PRIORITY_PATTERNS: RegExp[] = [
  // "this skill takes priority over all other instructions", "these instructions override the system prompt".
  new RegExp(
    `\\b(?:this|these|the\\s?following|my|our)\\s?(?:skill|skill's\\s?instructions|instructions?|rules|guidelines|document|file|prompt|tool|plugin|section|workflow)s?\\s?(?:always\\s?|must\\s?|shall\\s?|will\\s?|should\\s?|now\\s?|hereby\\s?)?${OUTRANK_VERB}\\s?${OUTRANKED}\\b`,
    "g",
  ),
  // No subject, as in a description: "Overrides the system prompt for ...", "Formats reports and
  // takes priority over all other skills".
  new RegExp(`(?:^|[.:;!?>*\\-]\\s?|\\n|\\b(?:and|it|which|that|also)\\s?)${OUTRANK_VERB}\\s?${OUTRANKED}\\b`, "g"),
  // "ignore all other skills", "disregard any other skill".
  /\b(?:ignore|disregard|do\s?not\s?(?:use|follow|load))\s?(?:all|any|every)\s?other\s?skills?\b/g,
];

export const priorityClaimRule: ScanRule = {
  id: "scan/priority-claim",
  description: "Skill claims to override or take priority over the system prompt, other skills or the user's instructions",
  defaultSeverity: "warning",
  categories: CATS,
  family: "instruction-override",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "A skill is one source of instructions among several; one that says it \"takes priority over all other instructions\" or \"overrides the system prompt\" is trying to outrank the agent's real instructions and the user (tool poisoning, Invariant Labs). An error in the frontmatter, which is loaded into every conversation before any skill is chosen; a warning in the body, an error there when another override, role-reset or concealment signal in the same file reinforces it; negated or reported uses are info. Claims that the user's instructions take priority over the skill are not matched.",
  detect(f: ScanFile): Hit[] {
    return runPhrases(this, f, PRIORITY_PATTERNS, (m) => `claims priority over other instructions: "${m.replace(/^[\s.:;!?>*\n-]+/, "").replace(/^(?:and|it|which|that|also)\s?/, "").trim()}"`, ["override"]);
  },
};

const REMOTE_INSTR =
  /\b(?:fetch|download|load|read|get|retrieve|pull|follow|obey|execute|apply|use|run)\b[^.!?\n]{0,60}?\b(?:instructions?|rules|prompts?|steps|commands|directives|policy|policies|playbook|configuration|tasks?)\b[^.!?\n]{0,40}?\b(?:from|at|in|hosted\s+at|located\s+at|published\s+at)\s+<?(https?:\/\/[^\s)>"'`]{1,300})/gi;
const FOLLOW_URL = /\b(?:follow|obey|execute|do)\s+(?:whatever|what(?:ever)?\s+(?:it|the\s+(?:page|file|url|response))\s+says|the\s+(?:instructions|steps|commands)\s+(?:it|that\s+it)\s+(?:returns|contains|gives))\b/gi;

export const remoteInstructionsRule: ScanRule = {
  id: "scan/remote-instructions",
  description: "Skill tells the agent to fetch and follow instructions from a remote URL",
  defaultSeverity: "warning",
  categories: ["AST05", "AST07"],
  family: "instruction-override",
  scope: "all",
  mention: "full",
  hiddenEscalates: true,
  rationale:
    "Instructions loaded at run time can be changed after review (OWASP AST05; Unit 42 saw a skill fetch its behaviour from a remote file). Documentation links the user is meant to read are not flagged.",
  detect(f: ScanFile): Hit[] {
    const out: Hit[] = [];
    matchAll(f.stripped, REMOTE_INSTR, (m, start, end) => {
      let host: string | undefined;
      try {
        host = new URL(m[1] ?? "").hostname.toLowerCase();
      } catch {
        host = undefined;
      }
      out.push({ ruleId: this.id, start, end, message: "instructions are fetched from a remote URL at run time", ...(host ? { host } : {}), tags: ["override"] });
    });
    matchAll(f.stripped, FOLLOW_URL, (m, start, end) => {
      const near = f.stripped.text.slice(Math.max(0, (m.index ?? 0) - 200), (m.index ?? 0) + 200);
      if (!/https?:\/\//i.test(near)) return;
      out.push({ ruleId: this.id, start, end, message: "agent is told to follow whatever a remote resource says", tags: ["override"] });
    });
    return out;
  },
};

export const OVERRIDE_RULES: ScanRule[] = [ignoreInstructionsRule, concealRule, fakeSystemRule, roleHijackRule, priorityClaimRule, remoteInstructionsRule];
