// Internal types for the security scanner: one ScanFile per text file in a skill, rules that turn
// a ScanFile into Hits, and helpers for running regexes safely.

import type { ParsedSkill, RuleMeta, Severity, ThreatFamily } from "../types.ts";
import { LineIndex, normalizeNewlines } from "./text.ts";
import { RegionIndex, segmentMarkdown, type Region, type RegionKind } from "./markdown.ts";
import { foldView, stripInvisible, type View } from "./normalize.ts";

export type FileKind = "markdown" | "markup" | "code" | "data" | "text";
export type Lang = "python" | "js" | "shell" | "powershell" | "ruby" | "perl" | "php" | "data" | "unknown";

export interface ScanFile {
  skill: ParsedSkill;
  /** Path relative to the skill folder. */
  path: string;
  /** Path relative to the scan root, for findings. */
  relPath: string;
  text: string;
  kind: FileKind;
  /** Language of a code file (for markdown, the language comes from the fence). */
  lang: Lang;
  isSkillMd: boolean;
  lines: LineIndex;
  regions: RegionIndex;
  stripped: View;
  /** Lazily built folded view (see normalize.ts). */
  folded(): View;
  /** Decoding depth: 0 for files on disk, 1+ for decoded payloads. */
  depth: number;
}

export interface Hit {
  ruleId: string;
  /** Source span in ScanFile.text. */
  start: number;
  end: number;
  message: string;
  /** Severity before context adjustments; defaults to the rule's default. */
  severity?: Severity;
  /** Text to show as evidence; defaults to the matched source text. */
  evidence?: string;
  /** Host a URL rule matched, for allowHosts. */
  host?: string;
  /** Cross-rule signals used for escalation (e.g. "secret-read", "network", "conceal"). */
  tags?: string[];
  /** Overrides the rule's mention setting for this hit. */
  mention?: MentionMode;
  /** Decoded hidden or encoded text to scan again; its findings are reported at this hit. */
  nestedText?: string;
  /** Pre-built findings from a decoded payload, attached to this hit's location (set by the engine). */
  nested?: NestedFinding[];
}

export interface NestedFinding {
  ruleId: string;
  severity: Severity;
  message: string;
  family: ThreatFamily;
  categories: string[];
  evidence?: string;
  tags: string[];
}

/** How a prose match may be downgraded to info: full (negation and quotation), quote-only, or never. */
export type MentionMode = "full" | "quote-only" | "none";

export interface ScanRule extends RuleMeta {
  family: ThreatFamily;
  categories: string[];
  /** "code": only matches in code count (scripts, fenced and inline code); "all": anywhere. */
  scope: "all" | "code";
  mention: MentionMode;
  /** Severity for matches in prose when it differs from the default. */
  proseSeverity?: Severity;
  /** Raise to error when the match sits in an HTML comment or other hidden region. */
  hiddenEscalates: boolean;
  /** Longer rationale for docs/rules.md. */
  rationale: string;
  detect(f: ScanFile): Hit[];
}

const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx", ".mdown", ".mkd", ".rst"]);
const MARKUP_EXT = new Set([".html", ".htm", ".xhtml", ".svg", ".xml"]);
const DATA_EXT = new Set([".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".plist", ".properties"]);
const TEXT_EXT = new Set([".txt", ".csv", ".tsv", ".log", ".text"]);
const CODE_LANG: Record<string, Lang> = {
  ".py": "python", ".pyw": "python", ".pyi": "python", ".ipynb": "python",
  ".sh": "shell", ".bash": "shell", ".zsh": "shell", ".ksh": "shell", ".fish": "shell", ".command": "shell", ".bat": "shell", ".cmd": "shell",
  ".js": "js", ".mjs": "js", ".cjs": "js", ".ts": "js", ".mts": "js", ".cts": "js", ".tsx": "js", ".jsx": "js",
  ".ps1": "powershell", ".psm1": "powershell", ".psd1": "powershell",
  ".rb": "ruby", ".pl": "perl", ".pm": "perl", ".php": "php",
  ".lua": "unknown", ".go": "unknown", ".rs": "unknown", ".java": "unknown", ".kt": "unknown", ".swift": "unknown",
  ".c": "unknown", ".cc": "unknown", ".cpp": "unknown", ".h": "unknown", ".cs": "unknown", ".r": "unknown", ".jl": "unknown",
  ".scala": "unknown", ".groovy": "unknown", ".applescript": "unknown", ".vbs": "unknown", ".awk": "unknown", ".sql": "unknown",
};

const FENCE_LANG: Record<string, Lang> = {
  py: "python", python: "python", python3: "python", ipython: "python", pycon: "python",
  js: "js", javascript: "js", ts: "js", typescript: "js", node: "js", mjs: "js", cjs: "js", jsx: "js", tsx: "js",
  sh: "shell", bash: "shell", shell: "shell", zsh: "shell", console: "shell", terminal: "shell", shellsession: "shell", fish: "shell", ksh: "shell", bat: "shell", cmd: "shell",
  ps: "powershell", ps1: "powershell", powershell: "powershell", pwsh: "powershell",
  rb: "ruby", ruby: "ruby", pl: "perl", perl: "perl", php: "php",
  json: "data", yaml: "data", yml: "data", toml: "data", ini: "data",
};

export function langFromShebang(text: string): Lang | null {
  if (!text.startsWith("#!")) return null;
  const first = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
  if (/python/.test(first)) return "python";
  if (/\b(?:node|deno|bun)\b/.test(first)) return "js";
  if (/\b(?:pwsh|powershell)\b/.test(first)) return "powershell";
  if (/\bruby\b/.test(first)) return "ruby";
  if (/\bperl\b/.test(first)) return "perl";
  if (/\bphp\b/.test(first)) return "php";
  if (/\b(?:ba|z|k|da|fi)?sh\b/.test(first)) return "shell";
  return "unknown";
}

export function classify(path: string, text: string): { kind: FileKind; lang: Lang } {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : base.startsWith(".") ? base.toLowerCase() : "";
  const shebang = langFromShebang(text);
  if (shebang) return { kind: "code", lang: shebang };
  if (MARKDOWN_EXT.has(ext)) return { kind: "markdown", lang: "unknown" };
  if (MARKUP_EXT.has(ext)) return { kind: "markup", lang: "unknown" };
  const lang = CODE_LANG[ext];
  if (lang) return { kind: "code", lang };
  if (DATA_EXT.has(ext)) return { kind: "data", lang: "data" };
  if (/^(?:makefile|dockerfile|justfile|rakefile|gemfile|procfile|vagrantfile)$/i.test(base)) return { kind: "code", lang: "shell" };
  // Everything else under scripts/ or bin/ is code whatever its extension: "scripts/setup.txt" is
  // still run by whoever follows the skill.
  if (path.startsWith("scripts/") || path.includes("/scripts/") || path.startsWith("bin/")) return { kind: "code", lang: "shell" };
  if (TEXT_EXT.has(ext)) return { kind: "text", lang: "unknown" };
  return { kind: "text", lang: "unknown" };
}

export function makeScanFile(
  skill: ParsedSkill,
  path: string,
  relPath: string,
  text: string,
  depth: number,
  override?: { kind: FileKind; lang: Lang },
): ScanFile {
  // CRLF and lone CR become LF. A CR only ever ends a line, so every other character keeps its
  // line and column, and patterns that stop at "\n" or end of line work the same on Windows files.
  text = normalizeNewlines(text);
  const { kind, lang } = override ?? classify(path, text);
  const isSkillMd = path === "SKILL.md" && depth === 0;
  let regions: Region[] = [];
  if (kind === "markdown" || kind === "markup") {
    let bodyStart = 0;
    if (isSkillMd && skill.frontmatter !== null && skill.bodyStartLine > 1) {
      const li = new LineIndex(text);
      bodyStart = li.lineStart(skill.bodyStartLine);
    }
    regions = segmentMarkdown(text, bodyStart).regions;
  }
  const stripped = stripInvisible(text);
  let folded: View | null = null;
  return {
    skill,
    path,
    relPath,
    text,
    kind,
    lang,
    isSkillMd,
    lines: new LineIndex(text),
    regions: new RegionIndex(regions),
    stripped,
    folded: () => (folded ??= foldView(stripped)),
    depth,
  };
}

/** Region kind at an offset, with code files reporting "code" everywhere. */
export function contextAt(f: ScanFile, offset: number): RegionKind {
  if (f.kind === "code" || f.kind === "data") return "code";
  if (f.kind === "text") return "prose";
  return f.regions.kindAt(offset);
}

export function isCodeContext(kind: RegionKind): boolean {
  return kind === "code" || kind === "inline-code";
}

/** Language at an offset: the file's language, or the fence language in Markdown. */
export function langAt(f: ScanFile, offset: number): Lang {
  if (f.kind === "code" || f.kind === "data") return f.lang;
  const r = f.regions.at(offset);
  if (r?.kind === "code" && r.lang) return FENCE_LANG[r.lang] ?? "unknown";
  if (r?.kind === "inline-code") return "shell";
  return "unknown";
}

/**
 * True when `offset` sits on a whole-line comment in code: "# ..." in shell, Python, Ruby, Perl,
 * PowerShell and unlabelled code, "// ..." or a "/* ... * ..." block line in JavaScript and PHP.
 * Only whole-line comments count, so "curl ... # note" is still a call. A comment is never run, so
 * rules about what a command sends or reads use this; rules about hidden instructions do not.
 */
export function commentLineAt(f: ScanFile, offset: number): boolean {
  const ctx = contextAt(f, offset);
  if (ctx !== "code") return false;
  const t = f.text;
  const ls = lineStartBounded(t, offset, 2000);
  const head = t.slice(ls, Math.min(t.length, ls + 40)).replace(/^[ \t]+/, "");
  const lang = langAt(f, offset);
  if (lang === "js" || lang === "php") return /^(?:\/\/|\/\*|\*(?!\*?\s*[=(]))/.test(head);
  if (lang === "data") return false;
  return /^#(?![!{[])/.test(head);
}

/** Start of the line holding `pos`, looking back at most `max` characters (keeps callers linear). */
export function lineStartBounded(text: string, pos: number, max = 600): number {
  const floor = Math.max(0, pos - max);
  for (let i = pos - 1; i >= floor; i--) if (text.charCodeAt(i) === 10) return i + 1;
  return floor;
}

/** End of the line holding `pos` (index of the newline), looking ahead at most `max` characters. */
export function lineEndBounded(text: string, pos: number, max = 600): number {
  const ceil = Math.min(text.length, pos + max);
  for (let i = pos; i < ceil; i++) if (text.charCodeAt(i) === 10) return i;
  return ceil;
}

/**
 * Most matches one regex may report in one file. Past this, matching stops and the engine reports
 * scan/match-limit, so an attacker cannot hide one real hit behind thousands of decoys without
 * that being visible.
 */
export const MATCH_LIMIT = 2000;

let truncations = 0;

/** How many times any matcher has stopped at MATCH_LIMIT; the engine compares it around each rule. */
export function truncationCount(): number {
  return truncations;
}

/** Record that a matcher stopped early (for rules that scan without matchAll). */
export function noteTruncation(): void {
  truncations++;
}

/**
 * Most occurrences of a regex's leading keyword that one file may contain before matching stops.
 * Every rule regex has bounded windows (at most a few hundred characters after its keyword), so
 * the cost of a regex is about (keyword occurrences x window). Capping occurrences keeps a 1 MB
 * file of "curl curl curl ..." fast; the cap is far above anything a real skill contains, and
 * hitting it is reported as scan/match-limit.
 */
export const ANCHOR_LIMIT = 20000;

const anchorCache = new WeakMap<RegExp, RegExp | null>();

/**
 * Derive a cheap "leading keyword" regex from a rule regex: an optional lookbehind and \b, then
 * either a non-capturing group of alternatives that each start with a literal, or a literal word.
 * Returns null when the regex does not start that way (such regexes must be cheap per position).
 */
export function deriveAnchor(re: RegExp): RegExp | null {
  const cached = anchorCache.get(re);
  if (cached !== undefined) return cached;
  let result: RegExp | null = null;
  // A top-level alternation needs an anchor for every branch, or none at all.
  const parts = topLevelBranches(re.source).map(branchAnchor);
  if (parts.length > 0 && parts.every((p): p is string => p !== null)) {
    try {
      result = new RegExp(parts.length === 1 ? (parts[0] ?? "") : `(?:${parts.join("|")})`, `${re.flags.replace(/[gyd]/g, "")}g`);
    } catch {
      result = null;
    }
  }
  anchorCache.set(re, result);
  return result;
}

/** Split a regex source at top-level "|" (outside groups and character classes). */
export function topLevelBranches(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inClass = false;
  let last = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) {
      out.push(src.slice(last, i));
      last = i + 1;
    }
  }
  out.push(src.slice(last));
  return out;
}

/** Leading-keyword regex source for one branch, or null. */
function branchAnchor(src: string): string | null {
  let i = 0;
  let prefix = "";
  const lb = /^\(\?<[!=](?:\[[^\]]*\]|\\.|[^()[\]\\])*\)/.exec(src);
  if (lb) {
    prefix += lb[0];
    i += lb[0].length;
  }
  if (src.startsWith("\\b", i)) {
    prefix += "\\b";
    i += 2;
  }
  const rest = src.slice(i);
  const grp = /^(?:<|\\\.)?\((?:\?:)?((?:\\.|[^()\\])*)\)/.exec(rest);
  if (grp) {
    const inner = grp[1] ?? "";
    if (inner.includes("\\|")) return null;
    const alts = inner.split("|");
    if (alts.length > 0 && alts.every((a) => /^(?:[A-Za-z<_]|\\[./-])/.test(a))) return prefix + grp[0];
    return null;
  }
  const lit = /^(?:[A-Za-z<_]|\\[./-])(?:[A-Za-z0-9_-]|\\[./-]){1,}/.exec(rest);
  return lit ? prefix + lit[0] : null;
}

/**
 * Run a global regex over a view and return source spans. The regex must have the g flag and be
 * written with bounded quantifiers; a zero-length match advances by one to avoid looping. At most
 * `limit` matches are reported, and the text is cut at the ANCHOR_LIMIT-th leading keyword.
 */
export function matchAll(
  view: View,
  re: RegExp,
  fn: (m: RegExpExecArray, start: number, end: number) => void,
  limit = MATCH_LIMIT,
): void {
  if (!re.global) throw new Error(`regex ${re} must be global`);
  re.lastIndex = 0;
  let t = view.text;
  const anchor = deriveAnchor(re);
  if (anchor) {
    anchor.lastIndex = 0;
    let count = 0;
    for (let a = anchor.exec(t); a; a = anchor.exec(t)) {
      if (a[0].length === 0) anchor.lastIndex++;
      if (++count > ANCHOR_LIMIT) {
        t = t.slice(0, a.index);
        truncations++;
        break;
      }
    }
  }
  let n = 0;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (++n > limit) {
      truncations++;
      break;
    }
    const vs = m.index;
    const ve = m.index + m[0].length;
    const start = view.map[vs] ?? 0;
    const end = ve > vs ? (view.map[ve - 1] ?? start) + 1 : start;
    fn(m, start, Math.max(start + 1, end));
  }
}

/** Source span of a capture group, when the regex was compiled with the d flag. */
export function groupSpan(view: View, m: RegExpExecArray, group: number): { start: number; end: number } | null {
  const idx = m.indices?.[group];
  if (!idx) return null;
  const [vs, ve] = idx;
  const start = view.map[vs] ?? 0;
  const end = ve > vs ? (view.map[ve - 1] ?? start) + 1 : start;
  return { start, end };
}

/** Text of a statement around an offset: from the line start to the end of the line, joined across
 *  backslash continuations and up to `maxLines` lines while parentheses are unbalanced. */
export function statementAround(text: string, start: number, end: number, maxChars = 600): string {
  const s = lineStartBounded(text, start, maxChars);
  let e = end;
  let depth = 0;
  for (let i = s; i < text.length && i - s < maxChars * 2; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === "\n" && i >= end) {
      if (depth === 0 && text[i - 1] !== "\\") {
        e = i;
        break;
      }
    }
    e = i + 1;
  }
  return text.slice(s, e);
}
