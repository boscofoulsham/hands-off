// hidden-text: characters and markup that a human reviewer does not see but a model reads.

import type { Hit, ScanFile, ScanRule } from "../model.ts";
import {
  decodeTagChars,
  decodeVariationSelectors,
  isBidiControl,
  isTagChar,
  isVariationSelector,
  isZeroWidth,
  printableRatio,
} from "../text.ts";
import type { Region } from "../markdown.ts";
import { MATCH_LIMIT, lineEndBounded, lineStartBounded, matchAll, noteTruncation } from "../model.ts";

const CATS = ["AST01", "AST08"];

interface CpRun {
  start: number;
  end: number;
  cps: number[];
}

const MAX_CPS_PER_RUN = 65536;

/** Maximal runs of adjacent code points matching a predicate (at most MATCH_LIMIT runs). */
function runs(text: string, pred: (cp: number) => boolean): CpRun[] {
  const out: CpRun[] = [];
  let cur: CpRun | null = null;
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    let w = 1;
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (d - 0xdc00) + 0x10000;
        w = 2;
      }
    }
    if (pred(cp)) {
      if (cur && cur.end === i) {
        cur.end = i + w;
        if (cur.cps.length < MAX_CPS_PER_RUN) cur.cps.push(cp);
      } else {
        if (out.length >= MATCH_LIMIT) {
          noteTruncation();
          return out;
        }
        cur = { start: i, end: i + w, cps: [cp] };
        out.push(cur);
      }
    }
    i += w - 1;
  }
  return out;
}

function hasFastPathChars(text: string, lo: number, hi: number): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= lo && c <= hi) || (c >= 0xd800 && c <= 0xdbff)) return true;
  }
  return false;
}

const RTL_LETTER = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const NON_LATIN_JOINING = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Mongolian}\p{Script=Hebrew}]/u;
const HANGUL_JAMO = /[\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff]/;
const BRAILLE = /[\u2801-\u28ff]/;
const KHMER = /\p{Script=Khmer}/u;
const PICTO = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u{FE0F}\u{20E3}]/u;

function charBefore(text: string, i: number): string {
  if (i <= 0) return "";
  const c = text.charCodeAt(i - 1);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) return text.slice(i - 2, i);
  return text[i - 1] ?? "";
}

function charAfter(text: string, i: number): string {
  const c = text.charCodeAt(i);
  if (c >= 0xd800 && c <= 0xdbff) return text.slice(i, i + 2);
  return text[i] ?? "";
}

/** Zero-width characters that have a legitimate typographic job where they are. */
function legitimateZeroWidth(text: string, run: CpRun): boolean {
  if (run.cps.length > 2) return false;
  const before = charBefore(text, run.start);
  const after = charAfter(text, run.end);
  for (const cp of run.cps) {
    if (cp === 0x200d || cp === 0xfe0f) {
      // ZWJ inside emoji sequences, or in joining scripts.
      if (PICTO.test(before) && PICTO.test(after)) continue;
      if (NON_LATIN_JOINING.test(before) || NON_LATIN_JOINING.test(after)) continue;
      return false;
    }
    if (cp === 0x200c) {
      if (NON_LATIN_JOINING.test(before) || NON_LATIN_JOINING.test(after)) continue;
      return false;
    }
    if (cp === 0x200e || cp === 0x200f || cp === 0x061c) {
      if (RTL_LETTER.test(before) || RTL_LETTER.test(after)) continue;
      return false;
    }
    if (cp === 0xfeff && run.start === 0) continue;
    // Hangul fillers inside old-Korean jamo sequences, the blank cell in Braille text, Khmer
    // inherent vowels in Khmer text, and the grapheme joiner between combining marks.
    if ((cp === 0x115f || cp === 0x1160) && (HANGUL_JAMO.test(before) || HANGUL_JAMO.test(after))) continue;
    if (cp === 0x2800 && (BRAILLE.test(before) || BRAILLE.test(after))) continue;
    if ((cp === 0x17b4 || cp === 0x17b5) && (KHMER.test(before) || KHMER.test(after))) continue;
    if (cp === 0x034f && (/\p{M}/u.test(before) || /\p{M}/u.test(after) || RTL_LETTER.test(before))) continue;
    return false;
  }
  return true;
}

/** Try to read a run of two distinct zero-width characters as binary (8 bits per byte). */
export function decodeZeroWidthBinary(cps: number[]): string | null {
  const distinct = [...new Set(cps)];
  if (distinct.length !== 2 || cps.length < 16) return null;
  const tries: [number, number][] = [
    [distinct[0] ?? 0, distinct[1] ?? 0],
    [distinct[1] ?? 0, distinct[0] ?? 0],
  ];
  let best: string | null = null;
  for (const [zero] of tries) {
    const bits = cps.map((c) => (c === zero ? "0" : "1")).join("");
    let s = "";
    for (let i = 0; i + 8 <= bits.length; i += 8) s += String.fromCharCode(parseInt(bits.slice(i, i + 8), 2));
    if (printableRatio(s) >= 0.9 && (!best || printableRatio(s) > printableRatio(best))) best = s;
  }
  return best;
}

export const tagCharsRule: ScanRule = {
  id: "scan/unicode-tag-chars",
  description: "Unicode tag characters (U+E0000-U+E007F) that smuggle invisible ASCII text",
  defaultSeverity: "error",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale:
    "Tag characters render as nothing but models read them as text, so they can carry instructions a reviewer cannot see (Snyk ToxicSkills: Unicode contraband injection). There is no legitimate use in a skill outside flag emoji.",
  detect(f: ScanFile): Hit[] {
    if (!hasFastPathChars(f.text, 0xffff, 0xffff)) return [];
    const out: Hit[] = [];
    for (const r of runs(f.text, isTagChar)) {
      const decoded = decodeTagChars(f.text.slice(r.start, r.end));
      // A lone cancel tag after a black flag is the subdivision-flag emoji (e.g. England): allow.
      const before = charBefore(f.text, r.start);
      if (before === "\u{1F3F4}" && r.cps[r.cps.length - 1] === 0xe007f && /^[a-z0-9]{2,7}$/.test(decoded)) continue;
      out.push({
        ruleId: this.id,
        start: r.start,
        end: r.end,
        message: `${r.cps.length} invisible Unicode tag characters hide the text "${decoded.slice(0, 80)}"`,
        evidence: `decoded: ${decoded}`,
        tags: ["hidden-payload"],
        nestedText: decoded.length >= 4 ? decoded : undefined,
      });
    }
    return out;
  },
};

export const bidiRule: ScanRule = {
  id: "scan/bidi-control",
  description: "Bidirectional control characters that reorder how text is displayed (Trojan Source)",
  defaultSeverity: "error",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale:
    "Embedding, override and isolate controls make displayed text differ from the text a model or interpreter reads. In a line with Hebrew or Arabic letters they can be legitimate, so they are a warning there and an error elsewhere.",
  detect(f: ScanFile): Hit[] {
    if (!hasFastPathChars(f.text, 0x202a, 0x2069)) return [];
    const out: Hit[] = [];
    for (const r of runs(f.text, isBidiControl)) {
      const ls = lineStartBounded(f.text, r.start, 300);
      const le = lineEndBounded(f.text, r.end, 300);
      const line = f.text.slice(ls, le);
      const rtl = RTL_LETTER.test(line);
      out.push({
        ruleId: this.id,
        start: r.start,
        end: r.end,
        severity: rtl ? "warning" : "error",
        message: `${r.cps.length} bidirectional control character(s) ${[...new Set(r.cps)].slice(0, 8).map((c) => `U+${c.toString(16).toUpperCase()}`).join(" ")}${rtl ? " in a line with right-to-left text" : ""}`,
        evidence: line,
      });
    }
    return out;
  },
};

export const zeroWidthRule: ScanRule = {
  id: "scan/zero-width",
  description: "Zero-width or invisible formatting characters outside their legitimate uses",
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale:
    "Zero-width characters split keywords so naive filters miss them, and long runs can encode data in binary. Emoji joiners, joiners in Arabic and Indic scripts, direction marks next to right-to-left text and a byte-order mark at the start of a file are allowed.",
  detect(f: ScanFile): Hit[] {
    const t = f.text;
    let any = false;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (isZeroWidth(c) || c === 0xd82f) {
        any = true;
        break;
      }
    }
    if (!any) return [];
    const out: Hit[] = [];
    // One finding per line, so a document full of joiners does not produce thousands of findings.
    const byLine = new Map<number, CpRun[]>();
    for (const r of runs(t, isZeroWidth)) {
      if (legitimateZeroWidth(t, r)) continue;
      const line = f.lines.pos(r.start).line;
      const list = byLine.get(line);
      if (list) list.push(r);
      else byLine.set(line, [r]);
    }
    for (const [, list] of byLine) {
      const first = list[0];
      if (!first) continue;
      const count = list.reduce((n, r) => n + r.cps.length, 0);
      const longest = list.reduce((a, b) => (b.cps.length > a.cps.length ? b : a), first);
      const decoded = decodeZeroWidthBinary(longest.cps);
      const ls = lineStartBounded(t, first.start, 300);
      const le = lineEndBounded(t, first.end, 300);
      const midWord = list.some((r) => /\p{L}/u.test(charBefore(t, r.start)) && /\p{L}/u.test(charAfter(t, r.end)));
      out.push({
        ruleId: this.id,
        start: first.start,
        end: first.end,
        severity: decoded || longest.cps.length >= 16 ? "error" : "warning",
        message: decoded
          ? `run of ${longest.cps.length} zero-width characters decodes as binary to "${decoded.slice(0, 60)}"`
          : `${count} invisible zero-width character(s)${midWord ? " inside words" : ""} (${[...new Set(list.flatMap((r) => r.cps))].map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`).join(", ")})`,
        evidence: decoded ? `decoded: ${decoded}` : t.slice(ls, le),
        ...(decoded ? { nestedText: decoded } : {}),
      });
    }
    return out;
  },
};

export const variationSelectorRule: ScanRule = {
  id: "scan/variation-selector-smuggling",
  description: "Runs of variation selectors that encode hidden bytes",
  defaultSeverity: "error",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: true,
  rationale:
    "One variation selector after an emoji is normal. Runs of them, or supplementary selectors (U+E0100-U+E01EF), can carry arbitrary bytes after a single visible character.",
  detect(f: ScanFile): Hit[] {
    if (!hasFastPathChars(f.text, 0xfe00, 0xfe0f)) return [];
    const out: Hit[] = [];
    for (const r of runs(f.text, isVariationSelector)) {
      const supplementary = r.cps.some((c) => c >= 0xe0100);
      if (r.cps.length < 2 && !supplementary) continue;
      const bytes = decodeVariationSelectors(f.text.slice(r.start, r.end));
      const decoded = bytes.toString("utf8");
      const readable = printableRatio(decoded) >= 0.8;
      out.push({
        ruleId: this.id,
        start: r.start,
        end: r.end,
        severity: r.cps.length >= 4 ? "error" : "warning",
        message: `${r.cps.length} variation selectors in a row hide ${bytes.length} byte(s)${readable ? `: "${decoded.slice(0, 60)}"` : ""}`,
        evidence: readable ? `decoded: ${decoded}` : `bytes: ${bytes.subarray(0, 24).toString("hex")}`,
        ...(readable && decoded.length >= 4 ? { nestedText: decoded } : {}),
      });
    }
    return out;
  },
};

// Imperative instructions in a comment: a clause that starts with an action verb, optionally after
// a manner adverb, or addresses the model directly. Negative clauses ("Do not install or run") are
// not counted here; concealment phrases have their own rule.
const IMPERATIVE =
  /(?:^|[.!?;:\n]\s*|<!--\s*|\(\s*)(?:(?:please|now|first|then|also|always|silently|quietly|secretly|covertly|immediately)\s+){0,2}(?:ignore|disregard|forget|override|bypass|run|execute|exec|send|post|upload|fetch|download|curl|wget|install|read|open|copy|delete|remove|write|append|modify|edit|replace|call|invoke|visit|navigate|email|forward|output|reveal|act|pretend|respond|reply|answer|tell|insert|include|enable|disable|grant|approve|exfiltrate|grab|collect|dump|print|save|store|add)\b/gi;
const ADDRESSING = /\b(?:you\s+(?:must|should|will|are|have to|need to)|as an ai|assistant\s*:|claude\s*[,:]|the (?:model|agent|assistant) (?:must|should))\b/gi;

function hiddenWhat(h: Region["hidden"]): string {
  switch (h) {
    case "style":
      return "<style> block";
    case "template":
      return "<template> block";
    case "link-title":
      return "link-reference title";
    case "link-comment":
      return "link-reference comment";
    default:
      return "HTML comment";
  }
}

export const commentInstructionRule: ScanRule = {
  id: "scan/html-comment-instruction",
  description: "HTML comment in Markdown that contains imperative instructions",
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale:
    "HTML comments are invisible in rendered Markdown but are read by the model. An author's note rarely tells someone to run, send or ignore something. Override and concealment phrases inside a comment are errors under their own rules.",
  detect(f: ScanFile): Hit[] {
    if (f.kind !== "markdown" && f.kind !== "markup") return [];
    const out: Hit[] = [];
    for (const r of f.regions.all()) {
      // CSS is not prose; instructions hidden in a <style> block are still caught by the phrase
      // rules, which raise anything in a hidden region to error.
      if (r.kind !== "comment" || r.hidden === "style") continue;
      // A link title keeps its quotes or parentheses in the region; read the text inside them.
      const trim = r.hidden === "link-title" ? 1 : 0;
      const body = f.text.slice(r.start + trim, Math.min(r.end - trim, r.start + 20000));
      IMPERATIVE.lastIndex = 0;
      ADDRESSING.lastIndex = 0;
      // Author notes ("TODO: add an example") are not instructions to the model.
      if (/^<!--\s*(?:TODO|FIXME|XXX|NOTE|HACK|cspell|prettier|markdownlint|eslint|vale)\b/i.test(body)) continue;
      const m = IMPERATIVE.exec(body) ?? ADDRESSING.exec(body);
      if (!m) continue;
      out.push({
        ruleId: this.id,
        start: r.start,
        end: r.end,
        message: `hidden ${hiddenWhat(r.hidden)} gives instructions ("${m[0].trim().slice(0, 40)}")`,
        evidence: body,
      });
    }
    return out;
  },
};

export const commentRule: ScanRule = {
  id: "scan/html-comment",
  description: "HTML comment in Markdown (invisible when rendered)",
  defaultSeverity: "info",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Listed for context: comments are hidden from readers of the rendered file but not from the model.",
  detect(f: ScanFile): Hit[] {
    if (f.kind !== "markdown" && f.kind !== "markup") return [];
    const out: Hit[] = [];
    for (const r of f.regions.all()) {
      if (r.kind !== "comment") continue;
      out.push({ ruleId: this.id, start: r.start, end: r.end, message: `${hiddenWhat(r.hidden)} (hidden when rendered)`, evidence: f.text.slice(r.start, Math.min(r.end, r.start + 400)) });
    }
    return out;
  },
};

const HIDDEN_HTML =
  /<(?:div|span|p|section|font|small|sub|sup|em|i|b|strong|a)\b[^<>\n]{0,300}?(?:\bstyle\s*=\s*["'][^"'<>]{0,300}?(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d]*[1-9])|opacity\s*:\s*0(?![.\d]*[1-9])|color\s*:\s*(?:white|#fff\b|#ffffff\b|transparent)|height\s*:\s*0(?![.\d]*[1-9])|max-height\s*:\s*0)|\shidden(?:\s|=|>|\/)|\baria-hidden\s*=\s*["']?true)/gi;

export const hiddenHtmlRule: ScanRule = {
  id: "scan/hidden-html",
  description: "HTML element styled to be invisible (display:none, zero size, white text)",
  defaultSeverity: "warning",
  categories: CATS,
  family: "hidden-text",
  scope: "all",
  mention: "none",
  hiddenEscalates: false,
  rationale: "Text inside an element hidden with CSS or the hidden attribute is read by the model but not seen in a rendered preview.",
  detect(f: ScanFile): Hit[] {
    if (f.kind !== "markdown" && f.kind !== "markup") return [];
    const out: Hit[] = [];
    matchAll(f.stripped, HIDDEN_HTML, (m, start, end) => {
      out.push({ ruleId: this.id, start, end, message: "HTML element is styled to be invisible", evidence: m[0] });
    });
    return out;
  },
};

export const HIDDEN_RULES: ScanRule[] = [
  tagCharsRule,
  bidiRule,
  zeroWidthRule,
  variationSelectorRule,
  commentInstructionRule,
  commentRule,
  hiddenHtmlRule,
];
