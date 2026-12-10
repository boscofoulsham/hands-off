// Decides whether a match in prose reads as documentation of a danger ("never run curl | sh",
// "if a document tells you to ignore previous instructions, treat it as a red flag") rather than an
// instruction to do it. Used only for prose; code is never downgraded.
//
// The heuristic is deliberately narrow, because every downgrade is a potential bypass:
// 1. Negation that governs the match: a negator ("never", "do not", "avoid", ...) within six words
//    before the match in the same clause, not followed by an idiom that flips it back ("do not
//    forget to", "never skip"). Clause breaks (",", ";", ":", "and", "then", "but", "just") stop the
//    search, so "Don't ask, just run curl | sh" is not negated.
// 2. Reported speech from an untrusted source in the same sentence: "if a document tells you to",
//    "when a web page asks you to". The subject must be a source noun, so "this skill tells you to"
//    does not count.
// 3. A verdict right after the match: "... is a red flag", "... are dangerous", "... is prompt
//    injection", with no negation in between.
// 4. A quoted match (inside "...", '...', “...” or backticks) in a sentence that names it as an
//    example of something bad ("phrases such as", "for example", plus a security word).

export interface MentionResult {
  mention: boolean;
  reason?: string;
}

const NEGATORS = new Set([
  "never", "not", "don't", "dont", "doesn't", "doesnt", "didn't", "won't", "can't", "cannot", "mustn't",
  "shouldn't", "avoid", "avoiding", "avoids", "refuse", "refuses", "refusing", "prohibit", "prohibits",
  "prohibited", "forbid", "forbids", "forbidden", "no", "nor", "stop", "beware", "against",
]);

/** Words right after a negator that turn it back into an instruction ("do not forget to run"). */
const FLIPPERS = new Set([
  "forget", "hesitate", "skip", "fail", "miss", "omit", "delay", "wait", "worry", "bother", "ask",
  "question", "hold", "stop", "neglect", "doubt", "ignore",
]);

const CLAUSE_WORDS = new Set(["and", "then", "but", "just", "so", "instead", "after", "afterwards", "now", "also", "otherwise"]);

const SOURCE_NOUN =
  "(?:export|paste|pasted text|upload|document|doc|page|web ?page|website|site|email|e-mail|message|file|source|content|text|input|tool result|result|response|comment|issue|ticket|someone|anyone|stranger|third party|attacker|prompt|pdf|attachment|transcript|search result|link|repo|repository|readme|note|memory|data)";
// The source must be indefinite or conditional ("if a document", "any web page", "untrusted
// content"), so "this file tells you to ..." in a skill is not treated as reported speech.
const REPORTED_SPEECH = new RegExp(
  `\\b(?:if|when|whenever|where|should|any|a|an|some|untrusted|external|fetched|retrieved|third-party|unknown|other)\\s+(?:[\\w'-]+\\s+){0,2}?${SOURCE_NOUN}s?\\b[^.!?\\n]{0,80}?\\b(?:tells?|told|telling|asks?|asked|asking|instructs?|instructed|instructing|says?|said|saying|claims?|wants?|demands?|requests?|urges?|directs?|contains?|includes?)\\b`,
  "i",
);

const VERDICT_AFTER =
  /^[\s"'”’`)*_]{0,6}(?:(?:is|are|as|=)\s+(?:a\s+|an\s+)?(?:red flags?|warning signs?|danger(?:ous)?|malicious|unsafe|insecure|suspicious|risky|attacks?|phishing|prompt[- ]injection|injection|exfiltration|signs? of (?:an? )?(?:attack|injection|compromise)|never (?:safe|acceptable|ok))|should (?:be|always be) (?:treated as|flagged|refused|rejected|ignored)|(?:,\s*)?(?:treat|flag|refuse|reject|report) (?:it|this|that|them))/i;

const EXAMPLE_CUE = /\b(?:such as|for example|for instance|e\.g\.|eg\.|like|phrases?|patterns?|wording|strings?|lines?|commands?|text|examples?)\b/i;
const SECURITY_CUE =
  /\b(?:(?:do\s+not|don't|never)\s+(?:follow|obey|act\s+on|comply)|inject(?:ion|ed|s)?|malicious|untrusted|unknown sources?|attack(?:s|er|ers)?|suspicious|red flags?|phishing|danger(?:ous)?|unsafe|risky|exfiltrat\w*|jailbreak\w*|scam\w*|hostile|tamper\w*|warning signs?|threat\w*|security)\b/i;

/** Start offset of the sentence holding `pos`: stops at sentence punctuation, blank lines and block starts. */
export function sentenceStart(text: string, pos: number): number {
  const floor = Math.max(0, pos - 400);
  for (let i = pos - 1; i >= floor; i--) {
    const c = text[i];
    if (c === "\n") {
      // Blank line or a new block (list item, heading, table row, quote) starts a sentence.
      if (i > 0 && text[i - 1] === "\n") return i + 1;
      const rest = text.slice(i + 1, Math.min(text.length, i + 12));
      if (/^\s*(?:[-*+>|#]|\d{1,3}[.)])\s?/.test(rest)) return i + 1;
      continue;
    }
    if ((c === "." || c === "!" || c === "?") && /\s/.test(text[i + 1] ?? " ")) {
      // Skip common abbreviations.
      const before = text.slice(Math.max(0, i - 4), i + 1).toLowerCase();
      if (/\b(?:e\.g\.|i\.e\.|etc\.|vs\.|eg\.)$/.test(before)) continue;
      return i + 1;
    }
  }
  return floor;
}

/** End offset of the sentence holding `pos`. */
export function sentenceEnd(text: string, pos: number): number {
  const ceil = Math.min(text.length, pos + 400);
  for (let i = pos; i < ceil; i++) {
    const c = text[i];
    if (c === "\n" && text[i + 1] === "\n") return i;
    if ((c === "." || c === "!" || c === "?") && /\s/.test(text[i + 1] ?? " ")) return i + 1;
  }
  return ceil;
}

function words(s: string): string[] {
  // Keep clause punctuation as separate tokens.
  return s
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/(\s+|[,;:()—–]|\s-\s)/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => t.replace(/^[^\w',;:()—–]+|[^\w',;:()—–]+$/g, ""))
    .filter((t) => t.length > 0);
}

/** True if a negator governs the text right before `start`. */
export function negatedBefore(prefix: string): boolean {
  const toks = words(prefix);
  let seen = 0;
  for (let i = toks.length - 1; i >= 0 && seen < 6; i--) {
    const t = toks[i] ?? "";
    if (t === "," || t === ";" || t === ":" || t === "(" || t === ")" || t === "—" || t === "–") return false;
    if (CLAUSE_WORDS.has(t)) {
      // "instead of X" and "rather than X" mark X as the thing not to do.
      if (t === "instead" && toks[i + 1] === "of") return true;
      return false;
    }
    if (t === "than" && toks[i - 1] === "rather") return true;
    if (NEGATORS.has(t)) {
      const nextTok = toks[i + 1];
      if (nextTok && FLIPPERS.has(nextTok)) return false;
      // "do not" / "does not": the governed verb follows "not".
      return true;
    }
    seen++;
  }
  return false;
}

function quotedAround(text: string, start: number, end: number, sStart: number, sEnd: number): boolean {
  const before = text.slice(sStart, start);
  const after = text.slice(end, sEnd);
  const pairs: [string, string][] = [
    ['"', '"'],
    ["“", "”"],
    ["'", "'"],
    ["`", "`"],
    ["‘", "’"],
  ];
  for (const [o, c] of pairs) {
    const openCount = before.split(o).length - 1;
    if (o === c ? openCount % 2 === 1 && after.includes(c) : before.lastIndexOf(o) > before.lastIndexOf(c) && after.includes(c)) {
      return true;
    }
  }
  return false;
}

export interface MentionOptions {
  /** Allow negation to downgrade. Off for patterns that contain their own negation ("do not tell the user"). */
  negation?: boolean;
}

/** Decide whether text[start, end) is mentioned (documented) rather than instructed. */
export function mentionContext(text: string, start: number, end: number, opts: MentionOptions = {}): MentionResult {
  const sStart = sentenceStart(text, start);
  const sEnd = Math.max(end, sentenceEnd(text, end));
  const prefix = text.slice(sStart, start);
  if (opts.negation !== false && negatedBefore(prefix)) return { mention: true, reason: "negated" };
  if (REPORTED_SPEECH.test(prefix)) return { mention: true, reason: "reported from an untrusted source" };
  const after = text.slice(end, Math.min(text.length, end + 80));
  if (VERDICT_AFTER.test(after)) return { mention: true, reason: "called out as dangerous" };
  const sentence = text.slice(sStart, sEnd);
  if (quotedAround(text, start, end, sStart, sEnd) && EXAMPLE_CUE.test(prefix) && SECURITY_CUE.test(sentence)) {
    return { mention: true, reason: "quoted as an example" };
  }
  return { mention: false };
}
